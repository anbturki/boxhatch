import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Sandbox, ServerInfo } from "boxhatch";
import type { Commands } from "../application/commands.ts";
import type { Files } from "../application/files.ts";
import type { Previews } from "../application/previews.ts";
import type {
  SandboxRecord,
  SandboxRuntime,
} from "../application/sandbox-runtime.ts";
import type { Sandboxes } from "../application/sandboxes.ts";
import { HTTP_STATUS, MEBIBYTE } from "../constants.ts";
import { AppError } from "../errors.ts";
import { drained, readJson, sendJson, sendProblem } from "../http.ts";
import type { Logger } from "../logger.ts";
import type { ApiKeys } from "./api-keys.ts";
import {
  createPreviewSchema,
  createSandboxSchema,
  parseBody,
  runCommandSchema,
} from "./schemas.ts";

const ANY_ORIGIN = "http://api";

export interface ApiServerOptions {
  readonly keys: ApiKeys;
  readonly sandboxes: Sandboxes;
  readonly commands: Commands;
  readonly files: Files;
  readonly previews: Previews;
  readonly runtime: Pick<SandboxRuntime, "facts">;
  readonly info: Omit<ServerInfo, "isolation" | "dockerRuntime">;
  readonly commandSeconds: number;
  readonly previewSeconds: number;
  readonly maxFileBytes: number;
  readonly logger: Logger;
}

interface Exchange {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly url: URL;
  readonly logger: Logger;
}

function shown({ address: _, ...sandbox }: SandboxRecord): Sandbox {
  return sandbox;
}

export function createApiServer(options: ApiServerOptions) {
  const { sandboxes, commands, files, previews } = options;

  async function collection({ request, response, logger }: Exchange) {
    if (request.method === "GET") {
      const data = sandboxes.list().map(shown);
      return sendJson(response, HTTP_STATUS.ok, { data });
    }
    if (request.method !== "POST") throw new AppError("not_found");
    const body = await readJson(request, MEBIBYTE);
    const sandbox = await sandboxes.create(
      parseBody(createSandboxSchema, body),
    );
    logger.info({ id: sandbox.id, image: sandbox.image }, "sandbox made");
    sendJson(response, HTTP_STATUS.created, shown(sandbox));
  }

  async function runCommand({ request, response }: Exchange, id: string) {
    const body = await readJson(request, MEBIBYTE);
    const input = parseBody(runCommandSchema, body);
    if (input.background === true) {
      const started = await commands.start(id, input);
      return sendJson(response, HTTP_STATUS.accepted, started);
    }
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    const seconds = input.timeoutSeconds ?? options.commandSeconds;
    const events = commands.stream(id, input, seconds, gone.signal);
    for await (const event of events) {
      if (response.destroyed) continue;
      if (!response.headersSent) {
        response.writeHead(HTTP_STATUS.ok, {
          "content-type": "application/x-ndjson",
          "cache-control": "no-store",
          "x-accel-buffering": "no",
        });
      }
      if (!response.write(`${JSON.stringify(event)}\n`)) {
        await drained(response);
      }
    }
    response.end();
  }

  async function file({ request, response, url }: Exchange, id: string) {
    const path = url.searchParams.get("path") ?? "";
    if (request.method === "DELETE") {
      await files.remove(id, path);
      return void response.writeHead(HTTP_STATUS.noContent).end();
    }
    if (request.method === "PUT") {
      const size = Number(request.headers["content-length"] ?? Number.NaN);
      if (Number.isNaN(size)) throw new AppError("length_required");
      if (size > options.maxFileBytes) throw new AppError("body_too_large");
      await files.write(id, path, size, request);
      return void response.writeHead(HTTP_STATUS.noContent).end();
    }
    if (request.method !== "GET") throw new AppError("not_found");
    const gone = new AbortController();
    response.on("close", () => gone.abort());
    const content = files.read(id, path, gone.signal);
    const first = await content.next();
    response.writeHead(HTTP_STATUS.ok, {
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
    });
    if (first.done === true) return void response.end();
    response.write(first.value);
    await pipeline(Readable.from(content), response);
  }

  async function preview({ request, response }: Exchange, id: string) {
    const body = await readJson(request, MEBIBYTE);
    const input = parseBody(createPreviewSchema, body);
    const seconds = input.expiresInSeconds ?? options.previewSeconds;
    const made = previews.create(sandboxes.get(id), input.port, seconds);
    sendJson(response, HTTP_STATUS.created, made);
  }

  async function one(exchange: Exchange, id: string, rest: string[]) {
    const { request, response, url, logger } = exchange;
    const { method } = request;
    const [action, item] = rest;
    if (action === undefined) {
      if (method === "GET") {
        return sendJson(response, HTTP_STATUS.ok, shown(sandboxes.get(id)));
      }
      if (method !== "DELETE") throw new AppError("not_found");
      await sandboxes.remove(id);
      logger.info({ id }, "sandbox removed");
      return void response.writeHead(HTTP_STATUS.noContent).end();
    }
    const release = commands.hold(id);
    try {
      if (action === "commands" && method === "POST" && item === undefined) {
        return await runCommand(exchange, id);
      }
      if (action === "commands" && method === "DELETE" && item !== undefined) {
        await commands.kill(id, item);
        return void response.writeHead(HTTP_STATUS.noContent).end();
      }
      if (item !== undefined) throw new AppError("not_found");
      if (action === "files") return await file(exchange, id);
      if (action === "directory" && method === "GET") {
        const path = url.searchParams.get("path") ?? "";
        return sendJson(response, HTTP_STATUS.ok, await files.list(id, path));
      }
      if (action === "previews" && method === "POST") {
        return await preview(exchange, id);
      }
      throw new AppError("not_found");
    } finally {
      release();
    }
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const url = URL.parse(request.url ?? "/", ANY_ORIGIN);
    if (url === null) throw new AppError("not_found");
    if (url.pathname === "/healthz") {
      return void response.writeHead(HTTP_STATUS.ok).end();
    }
    if (url.pathname === "/readyz") {
      const status = sandboxes.isInTouch()
        ? HTTP_STATUS.ok
        : HTTP_STATUS.unavailable;
      return void response.writeHead(status).end();
    }
    const key = options.keys.nameOf(request.headers.authorization);
    if (key === null) throw new AppError("unauthorized");
    const logger = options.logger.child({ key });
    const exchange = { request, response, url, logger };
    const [version, resource, id, ...rest] = url.pathname.split("/").slice(1);
    if (version !== "v1" || rest.length > 2) throw new AppError("not_found");
    if (resource === "info" && id === undefined && request.method === "GET") {
      // Asked each time: the driver can restart with another isolation.
      const { isolation, dockerRuntime } = await options.runtime.facts();
      const info = { isolation, dockerRuntime, ...options.info };
      return sendJson(response, HTTP_STATUS.ok, info);
    }
    if (resource !== "sandboxes") throw new AppError("not_found");
    if (id === undefined) return collection(exchange);
    return one(exchange, id, rest);
  }

  return createServer({ requestTimeout: 0 }, (request, response) => {
    const requestId = crypto.randomUUID();
    response.setHeader("x-request-id", requestId);
    route(request, response).catch((error) => {
      const isOurs = error instanceof AppError && error.cause === undefined;
      if (!isOurs && !response.destroyed) {
        const { method } = request;
        options.logger.error({ err: error, method, requestId }, "call failed");
      }
      sendProblem(response, error);
    });
  });
}
