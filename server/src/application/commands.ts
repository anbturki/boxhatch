import { setTimeout as sleep } from "node:timers/promises";
import {
  type BackgroundCommand,
  COMMAND_EVENT,
  type CommandEndReason,
  type CommandEvent,
  type RunCommandInput,
} from "boxhatch";
import { BACKGROUND_LOGS, SECOND_MS, WORKSPACE } from "../constants.ts";
import { AppError } from "../errors.ts";
import { FRAME_KIND, type Frame } from "../frames.ts";
import type {
  RunOptions,
  SandboxCommand,
  SandboxRuntime,
} from "./sandbox-runtime.ts";
import type { Sandboxes } from "./sandboxes.ts";

const SHELL = "/bin/sh";
const KILL_GRACE_MS = 5 * SECOND_MS;
/** A script of ours is quick. One that hangs was held up from inside. */
const SCRIPT_TIMEOUT_MS = 30 * SECOND_MS;
/** One that takes a caller's bytes goes as fast as the caller sends them. */
const INPUT_TIMEOUT_MS = 600 * SECOND_MS;
/** The most `setTimeout` takes; a longer one would end at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** A sandbox's own first process group: ending it would end the sandbox. */
const FIRST_GROUP = 1;
const COMMAND_ID = /^[1-9]\d{0,9}$/;
const NEWLINE = 0x0a;
const ID_LINE_MAX_BYTES = 16;
const CAPTURE_MAX_BYTES = 1_048_576;

/** An exec starts a session of its own, so the shell's process id names the group of all it starts. */
const FOREGROUND =
  'printf "%s\\n" "$$"; cd -- "$1" || exit 126; shift; exec "$@"';
const BACKGROUND =
  'mkdir -p -- "$1" && log="$1/$$.log" && cd -- "$2" && shift 2 && { "$@" >"$log" 2>&1 </dev/null & } && printf "%s\\n" "$$"';
const KILL = 'kill -s KILL -- "-$1"';

export interface Captured {
  readonly stdout: Buffer;
  readonly exitCode: number | null;
}

export interface CommandsOptions {
  readonly runtime: SandboxRuntime;
  readonly sandboxes: Sandboxes;
  readonly maxCommands: number;
}

const script = (text: string, ...args: string[]) => [
  SHELL,
  "-c",
  text,
  "sh",
  ...args,
];

export class Commands {
  readonly #options: CommandsOptions;
  readonly #running = new Map<string, number>();

  constructor(options: CommandsOptions) {
    this.#options = options;
  }

  /** One place in the sandbox's count of commands, and a sign that it is in use. */
  hold(id: string): () => void {
    const count = this.#running.get(id) ?? 0;
    if (count >= this.#options.maxCommands) {
      throw new AppError("too_many_commands");
    }
    const release = this.#options.sandboxes.use(id);
    this.#running.set(id, count + 1);
    return () => {
      release();
      const left = (this.#running.get(id) ?? 1) - 1;
      if (left > 0) this.#running.set(id, left);
      else this.#running.delete(id);
    };
  }

  /** Runs a short script of ours and keeps what it prints. */
  async capture(
    id: string,
    text: string,
    args: readonly string[],
    stdin?: AsyncIterable<Uint8Array>,
  ): Promise<Captured> {
    const command = { argv: script(text, ...args), env: {} };
    return this.#collect(id, command, CAPTURE_MAX_BYTES, {
      stdin,
      signal: AbortSignal.timeout(
        stdin === undefined ? SCRIPT_TIMEOUT_MS : INPUT_TIMEOUT_MS,
      ),
    });
  }

  /** What runs inside can write to our script's output too, so neither its size nor its end is a given. */
  async #collect(
    id: string,
    command: SandboxCommand,
    maxBytes: number,
    options: RunOptions,
  ): Promise<Captured> {
    const chunks: Buffer[] = [];
    let size = 0;
    let exitCode: number | null = null;
    const frames = this.#options.runtime.run(id, command, options);
    for await (const frame of frames) {
      if (frame.kind === FRAME_KIND.exit) exitCode = frame.exitCode;
      if (frame.kind !== FRAME_KIND.stdout) continue;
      size += frame.bytes.length;
      if (size > maxBytes) throw new AppError("unavailable");
      chunks.push(frame.bytes);
    }
    return { stdout: Buffer.concat(chunks), exitCode };
  }

  async start(id: string, input: RunCommandInput): Promise<BackgroundCommand> {
    const argv = script(
      BACKGROUND,
      BACKGROUND_LOGS,
      input.cwd ?? WORKSPACE,
      ...input.command,
    );
    const command = { argv, env: input.env ?? {} };
    const { stdout, exitCode } = await this.#collect(
      id,
      command,
      ID_LINE_MAX_BYTES,
      { signal: AbortSignal.timeout(SCRIPT_TIMEOUT_MS) },
    );
    const commandId = stdout.toString().trim();
    if (exitCode !== 0 || !COMMAND_ID.test(commandId)) {
      throw new AppError(
        "invalid_request",
        "The command could not start: check that cwd is there and that /tmp has space",
      );
    }
    return { commandId, logPath: `${BACKGROUND_LOGS}/${commandId}.log` };
  }

  async kill(id: string, commandId: string): Promise<void> {
    if (!COMMAND_ID.test(commandId) || Number(commandId) <= FIRST_GROUP) {
      throw new AppError("command_not_found");
    }
    const { exitCode } = await this.capture(id, KILL, [commandId]);
    if (exitCode !== 0) throw new AppError("command_not_found");
  }

  /** Runs a command until it ends, its time is up or `gone` says nobody listens. One that cannot be ended takes the sandbox with it. */
  async *stream(
    id: string,
    input: RunCommandInput,
    timeoutSeconds: number,
    gone: AbortSignal,
  ): AsyncGenerator<CommandEvent> {
    const { runtime } = this.#options;
    const ended = new AbortController();
    const isOver = new AbortController();
    const started = Promise.withResolvers<string | null>();
    let reason: CommandEndReason = "exited";

    const end = async () => {
      void started.promise.then((commandId) => {
        isOver.abort();
        if (commandId !== null) this.kill(id, commandId).catch(() => undefined);
      });
      // The engine closes the output soon after the command's own process is
      // gone, whoever else holds it: the one sign nothing inside can fake.
      const isEnded = await sleep(KILL_GRACE_MS, false, {
        signal: ended.signal,
      }).catch(() => true);
      if (!isEnded) await this.#removeStuck(id);
    };
    const onGone = () => void end();
    const timer = setTimeout(
      () => {
        reason = "timed_out";
        void end();
      },
      Math.min(timeoutSeconds * SECOND_MS, MAX_TIMER_MS),
    );
    gone.addEventListener("abort", onGone, { once: true });

    const argv = script(FOREGROUND, input.cwd ?? WORKSPACE, ...input.command);
    try {
      const command = { argv, env: input.env ?? {} };
      const frames = readToEnd(runtime.run(id, command), isOver.signal, () =>
        ended.abort(),
      );
      yield* eventsOf(frames, started.resolve, () => reason);
    } finally {
      clearTimeout(timer);
      gone.removeEventListener("abort", onGone);
      started.resolve(null);
      ended.abort();
    }
  }

  async #removeStuck(id: string): Promise<void> {
    await this.#options.sandboxes.remove(id).catch(() => undefined);
  }
}

/**
 * Hands frames on at the reader's pace. Once `isOver`, it reads to the end by
 * itself and drops the output that is left, so a slow reader is not taken for
 * a command that cannot be ended.
 */
async function* readToEnd(
  frames: AsyncIterable<Frame>,
  isOver: AbortSignal,
  onEnd: () => void,
): AsyncGenerator<Frame> {
  const source = frames[Symbol.asyncIterator]();
  const rest = Promise.withResolvers<Frame | null>();
  rest.promise.catch(() => undefined);
  const drain = async () => {
    let exit: Frame | null = null;
    try {
      let next = await source.next();
      while (!next.done) {
        if (next.value.kind === FRAME_KIND.exit) exit = next.value;
        next = await source.next();
      }
    } finally {
      onEnd();
    }
    return exit;
  };
  const onOver = () => rest.resolve(drain());
  isOver.addEventListener("abort", onOver, { once: true });
  try {
    while (!isOver.aborted) {
      const next = await source.next();
      if (next.done) return;
      yield next.value;
    }
    const exit = await rest.promise;
    if (exit !== null) yield exit;
  } finally {
    isOver.removeEventListener("abort", onOver);
    source.return?.().catch(() => undefined);
  }
}

const NOT_STARTED =
  "The sandbox could not start the command; it may have no process or memory left";

/** Reads the first line, the command's id, off the output and turns the rest into events. */
async function* eventsOf(
  frames: AsyncIterable<Frame>,
  onStarted: (commandId: string) => void,
  reasonOf: () => CommandEndReason,
): AsyncGenerator<CommandEvent> {
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let firstLine: Buffer | null = Buffer.alloc(0);
  let exitCode: number | null = null;
  try {
    for await (const frame of frames) {
      if (frame.kind === FRAME_KIND.exit) {
        exitCode = frame.exitCode;
        break;
      }
      if (frame.kind === FRAME_KIND.stderr) {
        const text = decoders.stderr.decode(frame.bytes, { stream: true });
        if (text !== "") yield { type: COMMAND_EVENT.stderr, text };
        continue;
      }
      let bytes = frame.bytes;
      if (firstLine !== null) {
        firstLine = Buffer.concat([firstLine, bytes]);
        const at = firstLine.indexOf(NEWLINE);
        if (at < 0 && firstLine.length < ID_LINE_MAX_BYTES) continue;
        const commandId = firstLine.subarray(0, Math.max(at, 0)).toString();
        if (!COMMAND_ID.test(commandId)) {
          throw new AppError("unavailable", NOT_STARTED);
        }
        onStarted(commandId);
        yield { type: COMMAND_EVENT.started, commandId };
        bytes = firstLine.subarray(at + 1);
        firstLine = null;
      }
      const text = decoders.stdout.decode(bytes, { stream: true });
      if (text !== "") yield { type: COMMAND_EVENT.stdout, text };
    }
  } catch (error) {
    if (firstLine !== null) throw error;
  }
  if (firstLine !== null) throw new AppError("unavailable", NOT_STARTED);
  const isCut = exitCode === null && reasonOf() === "exited";
  const reason = isCut ? "sandbox_ended" : reasonOf();
  yield { type: COMMAND_EVENT.exit, exitCode, reason };
}
