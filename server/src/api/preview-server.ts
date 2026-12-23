import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
  request as sendRequest,
} from "node:http";
import type { Socket } from "node:net";
import { pipeline } from "node:stream/promises";
import type { GateClient } from "../adapters/gate-client.ts";
import type { Previews, PreviewTarget } from "../application/previews.ts";
import type { Sandboxes } from "../application/sandboxes.ts";
import { HTTP_STATUS, SECOND_MS } from "../constants.ts";
import { AppError, appErrorOf } from "../errors.ts";
import { forwardableHeaders, requestHeadersOf } from "../headers.ts";
import { sendProblem } from "../http.ts";
import { PREVIEW_COOKIE, PREVIEW_HEADER, PREVIEW_QUERY } from "../product.ts";

const IDLE_TIMEOUT_MS = 600 * SECOND_MS;
const READ_METHODS = ["GET", "HEAD"];
/** Any host: only the path and the query of a request are read from it. */
const ANY_ORIGIN = "http://preview";

export interface PreviewServerOptions {
  readonly previews: Previews;
  readonly sandboxes: Sandboxes;
  readonly gate: GateClient;
}

interface Admitted {
  readonly target: PreviewTarget;
  /** Set when the token came in the address: it moves to a cookie and out of sight. */
  readonly redirect: { location: string; cookie: string } | null;
}

function cookiesOf(headers: IncomingHttpHeaders): string[] {
  return (headers.cookie ?? "")
    .split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie !== "");
}

/** Sandboxes are neighbours under one domain, so an app may only set cookies for its own host, and never ours. */
function isOwnCookie(cookie: string): boolean {
  const [pair = "", ...attributes] = cookie.split(";");
  const name = (pair.split("=")[0] ?? "").trim();
  const isOurs = name.endsWith(PREVIEW_COOKIE);
  const isWide = attributes.some((attribute) =>
    /^\s*domain\s*=/i.test(attribute),
  );
  return !isOurs && !isWide;
}

/**
 * Previews are one site to a browser, which adds a neighbour's cookie to what
 * another preview's page sends. A cookie counts for the preview's own pages,
 * and for opening it from a link or a frame.
 */
function mayUseCookie({ headers, method = "" }: IncomingMessage): boolean {
  const { host = "", origin } = headers;
  const site = headers["sec-fetch-site"];
  if (site === "same-origin") return true;
  if (origin !== undefined) {
    return URL.parse(origin)?.host === host.toLowerCase();
  }
  const isOwnPage = site === undefined || site === "none";
  const isOpening =
    headers["sec-fetch-mode"] === "navigate" && READ_METHODS.includes(method);
  return isOwnPage || isOpening;
}

/** Shows what runs in a sandbox to whoever holds a token for it. */
export function createPreviewServer(options: PreviewServerOptions) {
  const { previews, sandboxes, gate } = options;
  const cookieName = previews.isSecure
    ? `__Host-${PREVIEW_COOKIE}`
    : PREVIEW_COOKIE;
  /** `None` with `Partitioned` lets an app show the preview in a frame, on that app's pages alone. */
  const cookieRules = previews.isSecure
    ? "Path=/; HttpOnly; Secure; SameSite=None; Partitioned"
    : "Path=/; HttpOnly; SameSite=Lax";

  function admit(request: IncomingMessage): Admitted {
    const target = previews.targetOf(request.headers.host);
    if (target === null) throw new AppError("not_found");
    const url = URL.parse(request.url ?? "/", ANY_ORIGIN);
    if (url === null) throw new AppError("invalid_request");
    const inQuery = url.searchParams.get(PREVIEW_QUERY);
    if (inQuery !== null) {
      const left = previews.secondsLeft(target, inQuery);
      if (left === null) throw new AppError("preview_token_invalid");
      if (!READ_METHODS.includes(request.method ?? "")) {
        throw new AppError("invalid_request");
      }
      url.searchParams.delete(PREVIEW_QUERY);
      const path = `${url.pathname}${url.search}`.replace(/^\/+/, "/");
      const cookie = `${cookieName}=${inQuery}; Max-Age=${left}; ${cookieRules}`;
      return { target, redirect: { location: path, cookie } };
    }
    const header = request.headers[PREVIEW_HEADER];
    const cookies = mayUseCookie(request) ? cookiesOf(request.headers) : [];
    const tokens = cookies
      .filter((cookie) => cookie.startsWith(`${cookieName}=`))
      .map((cookie) => cookie.slice(cookieName.length + 1));
    if (typeof header === "string") tokens.push(header);
    const isKnown = tokens.some(
      (token) => previews.secondsLeft(target, token) !== null,
    );
    if (!isKnown) throw new AppError("preview_token_invalid");
    return { target, redirect: null };
  }

  /** The app never sees the token that opened it. */
  function headersFor(
    request: IncomingMessage,
    port: number,
  ): OutgoingHttpHeaders {
    const headers = requestHeadersOf(request.headers);
    delete headers[PREVIEW_HEADER];
    delete headers.cookie;
    const cookies = cookiesOf(request.headers).filter(
      (cookie) => !cookie.startsWith(`${cookieName}=`),
    );
    if (cookies.length > 0) headers.cookie = cookies.join("; ");
    return {
      ...headers,
      host: `localhost:${port}`,
      "x-forwarded-host": request.headers.host,
      "x-forwarded-proto": previews.isSecure ? "https" : "http",
    };
  }

  function answerHeaders(
    answer: IncomingMessage,
    port: number,
  ): OutgoingHttpHeaders {
    const headers = forwardableHeaders(answer.headers);
    const own = (answer.headers["set-cookie"] ?? []).filter(isOwnCookie);
    delete headers["set-cookie"];
    // It would clear the cookies of every host under the same domain.
    delete headers["clear-site-data"];
    if (own.length > 0) headers["set-cookie"] = own;
    const inside = `http://localhost:${port}/`;
    if (answer.headers.location?.startsWith(inside) === true) {
      headers.location = `/${answer.headers.location.slice(inside.length)}`;
    }
    headers["x-robots-tag"] = "noindex";
    return headers;
  }

  async function open(request: IncomingMessage, { id, port }: PreviewTarget) {
    const socket = await gate.connect(id, port);
    socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy());
    const headers = headersFor(request, port);
    return { socket, headers };
  }

  async function relay(
    request: IncomingMessage,
    response: ServerResponse,
    target: PreviewTarget,
  ): Promise<void> {
    const { socket, headers } = await open(request, target);
    if (response.destroyed) return void socket.destroy();
    const answer = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = sendRequest(
        {
          method: request.method,
          path: request.url,
          headers: { ...headers, connection: "close" },
          createConnection: () => socket,
        },
        resolve,
      );
      const fail = () => {
        socket.destroy();
        reject(new AppError("preview_unreachable"));
      };
      outgoing.on("error", fail);
      outgoing.on("upgrade", fail);
      response.on("close", () => outgoing.destroy());
      request.pipe(outgoing);
    });
    response.writeHead(
      answer.statusCode ?? HTTP_STATUS.badGateway,
      answerHeaders(answer, target.port),
    );
    await pipeline(answer, response);
  }

  async function serve(request: IncomingMessage, response: ServerResponse) {
    const { target, redirect } = admit(request);
    const release = sandboxes.use(target.id);
    response.on("close", release);
    if (redirect !== null) {
      response.writeHead(HTTP_STATUS.seeOther, {
        location: redirect.location,
        "set-cookie": redirect.cookie,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      response.end();
      return;
    }
    await relay(request, response, target);
  }

  /**
   * Joins the two sides only once the app has agreed to switch. Handing on any
   * other answer raw would leave a proxy in front free to send the next
   * person's request down a connection that ends in the sandbox.
   */
  async function upgrade(
    request: IncomingMessage,
    client: Socket,
    head: Buffer,
  ): Promise<void> {
    const { target } = admit(request);
    const release = sandboxes.use(target.id);
    client.on("close", release);
    const { socket, headers } = await open(request, target);
    if (client.destroyed) return void socket.destroy();
    client.on("close", () => socket.destroy());
    const outgoing = sendRequest({
      method: request.method,
      path: request.url,
      headers: {
        ...headers,
        connection: "Upgrade",
        upgrade: request.headers.upgrade,
      },
      createConnection: () => socket,
    });
    const refuse = () => {
      socket.destroy();
      refuseUpgrade(client, new AppError("preview_unreachable"));
    };
    outgoing.on("response", refuse);
    outgoing.on("error", refuse);
    outgoing.on("upgrade", (answer, upstream: Socket, rest) => {
      const lines = Object.entries(forwardableHeaders(answer.headers))
        .filter(([name]) => name !== "set-cookie")
        .map(([name, value]) => `${name}: ${String(value)}\r\n`);
      client.write(
        `HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: ${answer.headers.upgrade ?? ""}\r\n${lines.join("")}\r\n`,
      );
      if (rest.length > 0) client.write(rest);
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
      upstream.on("error", () => client.destroy());
      upstream.on("close", () => client.destroy());
    });
    outgoing.end();
  }

  const server = createServer((request, response) => {
    serve(request, response).catch((error) => sendProblem(response, error));
  });
  server.on("upgrade", (request: IncomingMessage, client: Socket, head) => {
    client.on("error", () => client.destroy());
    upgrade(request, client, head).catch((error) =>
      refuseUpgrade(client, error),
    );
  });
  return server;
}

function refuseUpgrade(client: Socket, failure: unknown): void {
  if (client.destroyed) return;
  const { status } = appErrorOf(failure);
  client.write(
    `HTTP/1.1 ${status} Refused\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`,
  );
  client.destroySoon();
}
