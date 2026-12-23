import { apiErrorOf } from "./api-error.ts";
import { COMMAND_EVENT } from "./closed-sets.ts";
import { jsonLines } from "./json-lines.ts";
import type {
  BackgroundCommand,
  CommandEvent,
  CommandResult,
  CreatePreviewInput,
  CreateSandboxInput,
  DirectoryListing,
  ForegroundCommandInput,
  Preview,
  RunCommandInput,
  Sandbox,
  ServerInfo,
} from "./types.ts";

export interface SandboxClientOptions {
  readonly url: string;
  /** Reaches every sandbox: keep it on a server. */
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
}

export interface RunOptions {
  readonly signal?: AbortSignal;
  /** How many characters of output to keep in memory; 10 million when left out. */
  readonly maxOutput?: number;
}

export interface ReadFileOptions {
  /** 100 million when left out. */
  readonly maxBytes?: number;
}

const DEFAULT_MAX_OUTPUT = 10_000_000;
const DEFAULT_MAX_BYTES = 100_000_000;

interface Call {
  readonly method?: string;
  readonly json?: unknown;
  readonly body?: Uint8Array<ArrayBuffer> | Blob | string;
  readonly signal?: AbortSignal;
}

/** A file can grow while it is read, so its end is not a given. */
async function bytesOf(response: Response, maxBytes: number) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new RangeError(`The file has more than ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

export function createSandboxClient(options: SandboxClientOptions) {
  const base = options.url.replace(/\/+$/, "");
  const send = options.fetch ?? fetch;

  async function call(path: string, request: Call = {}): Promise<Response> {
    const headers = new Headers({ authorization: `Bearer ${options.apiKey}` });
    const isJson = request.json !== undefined;
    if (isJson) headers.set("content-type", "application/json");
    const response = await send(`${base}/v1${path}`, {
      method: request.method ?? "GET",
      headers,
      body: isJson ? JSON.stringify(request.json) : request.body,
      signal: request.signal,
    });
    if (!response.ok) throw await apiErrorOf(response);
    return response;
  }

  async function read<T>(path: string, request?: Call): Promise<T> {
    const response = await call(path, request);
    return (await response.json()) as T;
  }

  const pathOf = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;
  const filePath = (id: string, kind: string, path: string) =>
    `${pathOf(id)}/${kind}?path=${encodeURIComponent(path)}`;

  async function* streamCommand(
    id: string,
    input: ForegroundCommandInput,
    signal?: AbortSignal,
  ): AsyncGenerator<CommandEvent> {
    const response = await call(`${pathOf(id)}/commands`, {
      method: "POST",
      json: input,
      signal,
    });
    if (response.body === null) return;
    yield* jsonLines<CommandEvent>(response.body);
  }

  return {
    info: () => read<ServerInfo>("/info"),

    create: (input: CreateSandboxInput = {}) =>
      read<Sandbox>("/sandboxes", { method: "POST", json: input }),

    get: (id: string) => read<Sandbox>(pathOf(id)),

    list: async () => (await read<{ data: Sandbox[] }>("/sandboxes")).data,

    remove: async (id: string) => {
      await call(pathOf(id), { method: "DELETE" });
    },

    /** Runs a command and hands over its output as it comes. Leaving the loop early ends the command. */
    stream: streamCommand,

    /** Runs a command to its end and keeps all it printed. One that prints more than `maxOutput` is ended, and the call fails. */
    run: async (
      id: string,
      input: ForegroundCommandInput,
      { signal, maxOutput = DEFAULT_MAX_OUTPUT }: RunOptions = {},
    ): Promise<CommandResult> => {
      let stdout = "";
      let stderr = "";
      for await (const event of streamCommand(id, input, signal)) {
        if (event.type === COMMAND_EVENT.stdout) stdout += event.text;
        if (event.type === COMMAND_EVENT.stderr) stderr += event.text;
        if (stdout.length + stderr.length > maxOutput) {
          throw new RangeError(`The command printed more than ${maxOutput}`);
        }
        if (event.type === COMMAND_EVENT.exit) {
          const { exitCode, reason } = event;
          return { stdout, stderr, exitCode, reason };
        }
      }
      throw new Error("The answer ended before the command did");
    },

    /** Starts a command that keeps running, such as a web server. */
    start: (id: string, input: RunCommandInput) =>
      read<BackgroundCommand>(`${pathOf(id)}/commands`, {
        method: "POST",
        json: { ...input, background: true },
      }),

    kill: async (id: string, commandId: string) => {
      await call(`${pathOf(id)}/commands/${encodeURIComponent(commandId)}`, {
        method: "DELETE",
      });
    },

    /** Reads a whole file into memory. The call fails when there is more than `maxBytes`. */
    readFile: async (
      id: string,
      path: string,
      { maxBytes = DEFAULT_MAX_BYTES }: ReadFileOptions = {},
    ) => {
      const response = await call(filePath(id, "files", path));
      return bytesOf(response, maxBytes);
    },

    /** Makes the folders on the way. */
    writeFile: async (
      id: string,
      path: string,
      content: Uint8Array<ArrayBuffer> | Blob | string,
    ) => {
      await call(filePath(id, "files", path), { method: "PUT", body: content });
    },

    /** Deletes a file, or a folder with all it holds. */
    deleteFile: async (id: string, path: string) => {
      await call(filePath(id, "files", path), { method: "DELETE" });
    },

    listDirectory: (id: string, path: string) =>
      read<DirectoryListing>(filePath(id, "directory", path)),

    preview: (id: string, input: CreatePreviewInput) =>
      read<Preview>(`${pathOf(id)}/previews`, { method: "POST", json: input }),
  };
}

export type SandboxClient = ReturnType<typeof createSandboxClient>;
