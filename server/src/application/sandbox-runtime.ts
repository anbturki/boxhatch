import type { Isolation, Sandbox, SandboxLimits } from "boxhatch";
import type { Frame } from "../frames.ts";

export interface SandboxSpec {
  readonly id: string;
  /** One of the configured names, never an image reference. */
  readonly image: string;
  readonly limits: SandboxLimits;
  readonly lifetimeSeconds: number;
  readonly idleSeconds: number;
  readonly allowedHosts: readonly string[];
}

export interface SandboxRecord extends Sandbox {
  /** Where the gate reaches it; never shown to a caller. */
  readonly address: string;
}

export interface RuntimeFacts {
  readonly isolation: Isolation;
  readonly dockerRuntime: string;
  readonly dockerVersion: string;
}

export interface SandboxCommand {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface RunOptions {
  /** Its bytes become the command's input, which then ends. */
  readonly stdin?: AsyncIterable<Uint8Array>;
  /** Stops listening. It does not end the command. */
  readonly signal?: AbortSignal;
}

/** Runs sandboxes. A sandbox it does not hold is refused as `sandbox_not_found`. */
export interface SandboxRuntime {
  facts(): Promise<RuntimeFacts>;
  /** Makes and starts it, or leaves nothing behind. */
  create(spec: SandboxSpec): Promise<SandboxRecord>;
  /** Every running sandbox, those made before a restart included. */
  list(): Promise<readonly SandboxRecord[]>;
  /** Removes it with all it holds. Removing what is not there succeeds. */
  remove(id: string): Promise<void>;
  /** The command's output, then its exit code as the last frame. */
  run(
    id: string,
    command: SandboxCommand,
    options?: RunOptions,
  ): AsyncIterable<Frame>;
}
