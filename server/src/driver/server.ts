import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { SandboxRuntime } from "../application/sandbox-runtime.ts";
import { SANDBOX_ID, sandboxSpecSchema } from "../application/sandbox-spec.ts";
import { HTTP_STATUS, MEBIBYTE } from "../constants.ts";
import {
  COMMAND_HEADER,
  decodeCommand,
  INPUT_HEADER,
} from "../driver-protocol.ts";
import { AppError, appErrorOf } from "../errors.ts";
import { encodeFrame, FRAME_KIND, type Frame } from "../frames.ts";
import { drained, readJson, sendJson, sendProblem } from "../http.ts";
import type { Logger } from "../logger.ts";

const MAX_HEADER_BYTES = 2 * MEBIBYTE;

function encodeOutput(frame: Frame): Buffer {
  if (frame.kind !== FRAME_KIND.exit) {
    return encodeFrame(frame.kind, frame.bytes);
  }
  return encodeFrame(frame.kind, Buffer.from(JSON.stringify(frame.exitCode)));
}

async function serveRun(
  runtime: SandboxRuntime,
  id: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const command = decodeCommand(request.headers[COMMAND_HEADER]);
  const stdin = request.headers[INPUT_HEADER] === "true" ? request : undefined;
  const gone = new AbortController();
  response.on("close", () => gone.abort());
  const frames = runtime.run(id, command, { stdin, signal: gone.signal });
  try {
    for await (const frame of frames) {
      if (response.destroyed) return;
      if (!response.headersSent) response.writeHead(HTTP_STATUS.ok);
      if (!response.write(encodeOutput(frame))) await drained(response);
    }
  } catch (error) {
    if (!response.headersSent) throw error;
    response.write(
      encodeFrame(FRAME_KIND.error, Buffer.from(appErrorOf(error).code)),
    );
  }
  response.end();
}

async function route(
  runtime: SandboxRuntime,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { method, url = "/" } = request;
  if (method === "GET" && url === "/facts") {
    return sendJson(response, HTTP_STATUS.ok, await runtime.facts());
  }
  if (method === "GET" && url === "/sandboxes") {
    return sendJson(response, HTTP_STATUS.ok, await runtime.list());
  }
  if (method === "POST" && url === "/sandboxes") {
    const spec = sandboxSpecSchema.parse(await readJson(request, MEBIBYTE));
    return sendJson(response, HTTP_STATUS.created, await runtime.create(spec));
  }
  const [, collection, id = "", action] = url.split("/");
  const isSandbox = collection === "sandboxes" && SANDBOX_ID.test(id);
  if (isSandbox && method === "DELETE" && action === undefined) {
    await runtime.remove(id);
    response.writeHead(HTTP_STATUS.noContent).end();
    return;
  }
  if (isSandbox && method === "POST" && action === "run") {
    return serveRun(runtime, id, request, response);
  }
  throw new AppError("not_found");
}

/** Only ever listens on a Unix socket. */
export function createDriverServer(runtime: SandboxRuntime, logger: Logger) {
  const server = createServer(
    { maxHeaderSize: MAX_HEADER_BYTES, requestTimeout: 0 },
    (request, response) => {
      route(runtime, request, response).catch((error) => {
        if (!(error instanceof AppError)) {
          logger.error({ err: error, method: request.method }, "call failed");
        }
        sendProblem(response, error);
      });
    },
  );
  return server;
}
