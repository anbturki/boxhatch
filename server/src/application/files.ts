import { type DirectoryListing, ENTRY_KINDS, type ErrorCode } from "boxhatch";
import { TEMP, WORKSPACE } from "../constants.ts";
import { AppError } from "../errors.ts";
import { FRAME_KIND } from "../frames.ts";
import type { Commands } from "./commands.ts";
import type { SandboxRuntime } from "./sandbox-runtime.ts";

const MAX_PATH_LENGTH = 1_024;
const MAX_ENTRIES = 1_000;
const ROOTS = [WORKSPACE, TEMP];

/** How our scripts say what went wrong. */
const REFUSED: Readonly<Record<number, ErrorCode>> = {
  40: "file_not_found",
  41: "not_a_file",
  42: "write_failed",
  43: "disk_full",
};

const READ = '[ -e "$1" ] || exit 40; [ -f "$1" ] || exit 41; exec cat -- "$1"';
/** Written beside its place and moved there whole, so a reader never sees half of it. */
const WRITE = `[ -d "$1" ] && exit 41
folder=$(dirname -- "$1"); part="$folder/.part-$$"
mkdir -p -- "$folder" && : >"$part" || exit 42
head -c "$2" >"$part" 2>/dev/null
if [ "$(wc -c <"$part")" -ne "$2" ]; then rm -f -- "$part"; exit 43; fi
mv -f -- "$part" "$1" || { rm -f -- "$part"; exit 42; }`;
const REMOVE =
  '[ -e "$1" ] || [ -L "$1" ] || exit 40; rm -rf -- "$1" || exit 42';
const LIST = `[ -e "$1" ] || exit 40; [ -d "$1" ] && cd -- "$1" || exit 41
count=0
for name in .* *; do
  [ "$name" = . ] || [ "$name" = .. ] && continue
  if [ -L "$name" ]; then kind=symlink
  elif [ -d "$name" ]; then kind=directory
  elif [ -f "$name" ]; then kind=file
  elif [ -e "$name" ]; then kind=other
  else continue; fi
  [ "$count" -lt "$2" ] || { printf 'more\\0\\0'; break; }
  count=$((count + 1))
  printf '%s\\0%s\\0' "$kind" "$name"
done`;

function hasControlCharacter(text: string): boolean {
  return [...text].some((character) => character < " " || character === "\x7f");
}

/** A path from a caller. It keeps mistakes out; what holds a sandbox in is the sandbox, which can follow its own links. */
export function requirePath(path: string): string {
  const isShaped =
    path.length <= MAX_PATH_LENGTH &&
    !hasControlCharacter(path) &&
    path
      .split("/")
      .slice(1)
      .every((part) => part !== "" && part !== "." && part !== "..");
  const isInside = ROOTS.some(
    (root) => path === root || path.startsWith(`${root}/`),
  );
  if (!isShaped || !isInside) throw new AppError("path_not_allowed");
  return path;
}

function requireDone(exitCode: number | null): void {
  if (exitCode === 0) return;
  throw new AppError(REFUSED[exitCode ?? 0] ?? "unavailable");
}

export class Files {
  readonly #runtime: SandboxRuntime;
  readonly #commands: Commands;

  constructor(runtime: SandboxRuntime, commands: Commands) {
    this.#runtime = runtime;
    this.#commands = commands;
  }

  async *read(
    id: string,
    path: string,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const argv = ["/bin/sh", "-c", READ, "sh", requirePath(path)];
    const frames = this.#runtime.run(id, { argv, env: {} }, { signal });
    for await (const frame of frames) {
      if (frame.kind === FRAME_KIND.stdout) yield frame.bytes;
      if (frame.kind === FRAME_KIND.exit) requireDone(frame.exitCode);
    }
  }

  async write(
    id: string,
    path: string,
    size: number,
    content: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const args = [this.#below(path), String(size)];
    const written = await this.#commands.capture(id, WRITE, args, content);
    requireDone(written.exitCode);
  }

  async remove(id: string, path: string): Promise<void> {
    const args = [this.#below(path)];
    requireDone((await this.#commands.capture(id, REMOVE, args)).exitCode);
  }

  async list(id: string, path: string): Promise<DirectoryListing> {
    const args = [requirePath(path), String(MAX_ENTRIES)];
    const listed = await this.#commands.capture(id, LIST, args);
    requireDone(listed.exitCode);
    const fields = listed.stdout.toString("utf8").split("\0");
    const entries = [];
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const kind = ENTRY_KINDS.find((known) => known === fields[at]);
      const name = fields[at + 1];
      if (kind === undefined || name === undefined) {
        return { entries, truncated: true };
      }
      entries.push({ name, kind });
    }
    return { entries, truncated: false };
  }

  #below(path: string): string {
    if (ROOTS.includes(path)) throw new AppError("path_not_allowed");
    return requirePath(path);
  }
}
