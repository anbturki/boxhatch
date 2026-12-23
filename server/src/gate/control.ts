import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { HTTP_STATUS, MEBIBYTE } from "../constants.ts";
import { AppError } from "../errors.ts";
import { readJson, sendProblem } from "../http.ts";
import type { Logger } from "../logger.ts";
import { type SandboxTable, tableSchema } from "./sandbox-table.ts";
import { dial, joinTunnel, refuseTunnel } from "./tunnel.ts";

const TARGET = /^(s[0-9a-f]{24}):(\d{1,5})$/;
const TABLE_MAX_BYTES = 16 * MEBIBYTE;

/** For the server alone, on a Unix socket: sets the table, and opens a connection to a sandbox's port. */
export function createControlServer(table: SandboxTable, logger: Logger) {
  async function setTable(request: IncomingMessage): Promise<void> {
    if (request.method !== "PUT" || request.url !== "/sandboxes") {
      throw new AppError("not_found");
    }
    table.replace(tableSchema.parse(await readJson(request, TABLE_MAX_BYTES)));
  }

  async function open(target: string, client: Socket, head: Buffer) {
    const [, id = "", port] = TARGET.exec(target) ?? [];
    const sandbox = table.withId(id);
    if (sandbox === undefined) {
      return refuseTunnel(client, HTTP_STATUS.notFound);
    }
    if (!table.hold(id, client)) {
      return refuseTunnel(client, HTTP_STATUS.tooMany);
    }
    const upstream = await dial(sandbox.address, Number(port));
    if (client.destroyed) return void upstream.destroy();
    joinTunnel(client, upstream, head);
  }

  const server = createServer((request, response) => {
    setTable(request)
      .then(() => response.writeHead(HTTP_STATUS.noContent).end())
      .catch((error) => {
        logger.warn({ err: error }, "control call refused");
        sendProblem(response, error);
      });
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head) => {
    client.on("error", () => client.destroy());
    open(request.url ?? "", client, head).catch(() =>
      refuseTunnel(client, HTTP_STATUS.badGateway),
    );
  });
  return server;
}
