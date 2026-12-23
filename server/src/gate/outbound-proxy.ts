import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  request as sendRequest,
} from "node:http";
import type { Socket } from "node:net";
import { pipeline } from "node:stream/promises";
import { isHostAllowed } from "../application/outbound-rules.ts";
import { HTTP_STATUS, SECOND_MS } from "../constants.ts";
import { forwardableHeaders, requestHeadersOf } from "../headers.ts";
import type { Logger } from "../logger.ts";
import { NameLookup } from "./name-lookup.ts";
import type { AddressCheck } from "./public-address.ts";
import { RefusalLog } from "./refusal-log.ts";
import type { SandboxTable, TableEntry } from "./sandbox-table.ts";
import { dial, joinTunnel, refuseTunnel } from "./tunnel.ts";

const LOOPBACK = "127.0.0.1";
const HTTP_PORT = 80;
const ANSWER_TIMEOUT_MS = 120 * SECOND_MS;

class Refusal extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sandboxOf(table: SandboxTable, socket: Socket): TableEntry {
  const sandbox = table.withAddress(socket.remoteAddress);
  if (sandbox === undefined) {
    throw new Refusal(HTTP_STATUS.forbidden, "not a sandbox");
  }
  return sandbox;
}

/** An outbound HTTP proxy that knows a caller by its address: each sandbox is alone on its network. */
export function createOutboundProxy(
  table: SandboxTable,
  mayDial: AddressCheck,
  logger: Logger,
) {
  const names = new NameLookup();
  const refusals = new RefusalLog(logger);

  /** The address to dial. One that is not public refuses them all, and the one checked is the one used. */
  async function publicAddressOf(
    sandbox: TableEntry,
    host: string,
    port: number,
    caller: Socket,
  ): Promise<string> {
    if (!isHostAllowed(sandbox.allowedHosts, host, port)) {
      throw new Refusal(HTTP_STATUS.forbidden, "host not allowed");
    }
    const found = await names.find(sandbox.id, host, caller).catch(() => {
      throw new Refusal(HTTP_STATUS.badGateway, "host not found");
    });
    const [first] = found;
    if (first === undefined) {
      throw new Refusal(HTTP_STATUS.badGateway, "host not found");
    }
    if (!found.every(mayDial)) {
      throw new Refusal(HTTP_STATUS.forbidden, "address not public");
    }
    return first;
  }

  function note(error: unknown, host: string, socket: Socket): number {
    const isRefusal = error instanceof Refusal;
    const id = table.withAddress(socket.remoteAddress)?.id;
    const reason = isRefusal ? error.message : "no connection";
    if (id !== undefined) refusals.add(id, host, reason);
    return isRefusal ? error.status : HTTP_STATUS.badGateway;
  }

  async function tunnel(target: string, client: Socket, head: Buffer) {
    const sandbox = sandboxOf(table, client);
    const at = target.lastIndexOf(":");
    const host = target.slice(0, at);
    const port = Number(target.slice(at + 1));
    const address = await publicAddressOf(sandbox, host, port, client);
    const upstream = await dial(address, port);
    if (client.destroyed) return void upstream.destroy();
    joinTunnel(client, upstream, head);
  }

  async function forward(request: IncomingMessage, response: ServerResponse) {
    const sandbox = sandboxOf(table, request.socket);
    const url = URL.parse(request.url ?? "");
    if (url?.protocol !== "http:") {
      throw new Refusal(HTTP_STATUS.badRequest, "not a proxy request");
    }
    const port = Number(url.port || HTTP_PORT);
    const address = await publicAddressOf(
      sandbox,
      url.hostname,
      port,
      request.socket,
    );
    const answer = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = sendRequest(
        {
          host: address,
          port,
          method: request.method,
          path: `${url.pathname}${url.search}`,
          headers: { ...requestHeadersOf(request.headers), host: url.host },
          agent: false,
          timeout: ANSWER_TIMEOUT_MS,
        },
        resolve,
      );
      outgoing.on("timeout", () => outgoing.destroy(new Error("No answer")));
      outgoing.on("error", reject);
      response.on("close", () => outgoing.destroy());
      request.pipe(outgoing);
    });
    response.writeHead(
      answer.statusCode ?? HTTP_STATUS.badGateway,
      forwardableHeaders(answer.headers),
    );
    await pipeline(answer, response);
  }

  const server = createServer((request, response) => {
    forward(request, response).catch((error) => {
      const status = note(
        error,
        URL.parse(request.url ?? "")?.hostname ?? "",
        request.socket,
      );
      if (response.headersSent) return void response.destroy();
      response.writeHead(status, { connection: "close" }).end();
    });
  });
  /** One request on each connection, so the count of connections bounds the work too. */
  server.keepAliveTimeout = 1;
  server.maxRequestsPerSocket = 1;
  server.on("connect", (request: IncomingMessage, client: Socket, head) => {
    client.on("error", () => client.destroy());
    const target = request.url ?? "";
    tunnel(target, client, head).catch((error) =>
      refuseTunnel(
        client,
        note(error, target.slice(0, target.lastIndexOf(":")), client),
      ),
    );
  });
  /** Counted from the first byte on, so one that sends nothing counts too. */
  server.on("connection", (socket: Socket) => {
    // The health check calls from here.
    if (socket.remoteAddress === LOOPBACK) return;
    const sandbox = table.withAddress(socket.remoteAddress);
    if (sandbox === undefined || !table.hold(sandbox.id, socket)) {
      socket.destroy();
    }
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  return server;
}
