import {
  Agent,
  type ClientRequest,
  type IncomingMessage,
  request,
} from "node:http";
import { text } from "node:stream/consumers";
import { ERROR_CODES, type ErrorCode } from "boxhatch";
import type {
  RunOptions,
  RuntimeFacts,
  SandboxCommand,
  SandboxRecord,
  SandboxRuntime,
  SandboxSpec,
} from "../application/sandbox-runtime.ts";
import { HTTP_STATUS } from "../constants.ts";
import {
  COMMAND_HEADER,
  encodeCommand,
  INPUT_HEADER,
} from "../driver-protocol.ts";
import { AppError } from "../errors.ts";
import { FRAME_KIND, type Frame, readFrames } from "../frames.ts";
import { drained } from "../http.ts";

function codeOf(value: unknown): ErrorCode {
  return ERROR_CODES.find((known) => known === value) ?? "unavailable";
}

async function refusalOf(response: IncomingMessage): Promise<AppError> {
  const body: unknown = JSON.parse(await text(response));
  const isProblem = typeof body === "object" && body !== null;
  const code = codeOf(isProblem ? Reflect.get(body, "code") : null);
  const detail: unknown = isProblem ? Reflect.get(body, "detail") : null;
  return new AppError(code, typeof detail === "string" ? detail : undefined);
}

/** The runtime as the server sees it: calls to the driver, the one part that holds the Docker socket. */
export class DriverClient implements SandboxRuntime {
  readonly #socketPath: string;
  readonly #agent = new Agent({ maxSockets: Number.POSITIVE_INFINITY });

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  async #send(
    method: string,
    path: string,
    headers: Record<string, string>,
    write: (outgoing: ClientRequest) => void,
    signal?: AbortSignal,
  ): Promise<IncomingMessage> {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.#socketPath,
          agent: this.#agent,
          method,
          path,
          headers,
          signal,
        },
        resolve,
      );
      outgoing.on("error", reject);
      write(outgoing);
    });
    if ((response.statusCode ?? 0) >= HTTP_STATUS.badRequest) {
      throw await refusalOf(response);
    }
    return response;
  }

  async #call(method: string, path: string, json?: unknown): Promise<string> {
    const body = json === undefined ? "" : JSON.stringify(json);
    const response = await this.#send(method, path, {}, (outgoing) =>
      outgoing.end(body),
    );
    return text(response);
  }

  async facts(): Promise<RuntimeFacts> {
    return JSON.parse(await this.#call("GET", "/facts")) as RuntimeFacts;
  }

  async create(spec: SandboxSpec): Promise<SandboxRecord> {
    const made = await this.#call("POST", "/sandboxes", spec);
    return JSON.parse(made) as SandboxRecord;
  }

  async list(): Promise<readonly SandboxRecord[]> {
    return JSON.parse(await this.#call("GET", "/sandboxes")) as SandboxRecord[];
  }

  async remove(id: string): Promise<void> {
    await this.#call("DELETE", `/sandboxes/${id}`);
  }

  async *run(
    id: string,
    command: SandboxCommand,
    options: RunOptions = {},
  ): AsyncGenerator<Frame> {
    const { stdin, signal } = options;
    const headers = {
      [COMMAND_HEADER]: encodeCommand({
        argv: [...command.argv],
        env: { ...command.env },
      }),
      [INPUT_HEADER]: String(stdin !== undefined),
    };
    const response = await this.#send(
      "POST",
      `/sandboxes/${id}/run`,
      headers,
      (outgoing) => {
        if (stdin === undefined) outgoing.end();
        else feed(outgoing, stdin);
      },
      signal,
    );
    try {
      for await (const { kind, bytes } of readFrames(response)) {
        if (kind === FRAME_KIND.error) throw new AppError(codeOf(`${bytes}`));
        if (kind === FRAME_KIND.exit) {
          const exitCode = JSON.parse(`${bytes}`) as number | null;
          yield { kind, exitCode };
        } else yield { kind, bytes };
      }
    } finally {
      response.destroy();
    }
  }
}

async function feed(
  outgoing: ClientRequest,
  stdin: AsyncIterable<Uint8Array>,
): Promise<void> {
  try {
    for await (const chunk of stdin) {
      if (outgoing.destroyed) return;
      if (!outgoing.write(chunk)) await drained(outgoing);
    }
    outgoing.end();
  } catch (error) {
    outgoing.destroy(error instanceof Error ? error : undefined);
  }
}
