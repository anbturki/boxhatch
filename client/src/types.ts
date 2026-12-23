import type {
  COMMAND_EVENT,
  CommandEndReason,
  EntryKind,
  Isolation,
} from "./closed-sets.ts";

export interface SandboxLimits {
  readonly cpus: number;
  readonly memoryMb: number;
  /** The size of `/workspace`. Files are kept in memory, so they count towards `memoryMb` too. */
  readonly diskMb: number;
  readonly maxProcesses: number;
}

export interface CreateSandboxInput extends Partial<SandboxLimits> {
  /** One of the names the server offers; its first one when left out. */
  readonly image?: string;
  /** The sandbox is removed this long after it was made, whatever it is doing. */
  readonly lifetimeSeconds?: number;
  /** The sandbox is removed after this long with no call, streamed command or preview request. A background command does not count. */
  readonly idleSeconds?: number;
  /** Hosts it may reach over HTTP and HTTPS: `example.com`, `*.example.com` or `example.com:8443`. None when left out. */
  readonly allowedHosts?: readonly string[];
}

export interface Sandbox {
  readonly id: string;
  readonly image: string;
  readonly limits: SandboxLimits;
  readonly lifetimeSeconds: number;
  readonly idleSeconds: number;
  readonly allowedHosts: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface RunCommandInput {
  /** The program and its arguments. There is no shell: use `["sh", "-c", "..."]` for one. */
  readonly command: readonly string[];
  /** Where it starts; `/workspace` when left out. */
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface ForegroundCommandInput extends RunCommandInput {
  readonly timeoutSeconds?: number;
}

export type CommandEvent =
  | { readonly type: typeof COMMAND_EVENT.started; readonly commandId: string }
  | {
      readonly type: typeof COMMAND_EVENT.stdout | typeof COMMAND_EVENT.stderr;
      readonly text: string;
    }
  | {
      readonly type: typeof COMMAND_EVENT.exit;
      readonly exitCode: number | null;
      readonly reason: CommandEndReason;
    };

export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly reason: CommandEndReason;
}

export interface BackgroundCommand {
  readonly commandId: string;
  /** What it prints is kept in this file in the sandbox. */
  readonly logPath: string;
}

export interface DirectoryEntry {
  readonly name: string;
  readonly kind: EntryKind;
}

export interface DirectoryListing {
  readonly entries: readonly DirectoryEntry[];
  readonly truncated: boolean;
}

export interface CreatePreviewInput {
  readonly port: number;
  readonly expiresInSeconds?: number;
}

export interface Preview {
  /** Opens the preview in a browser. Anyone who has it can. */
  readonly url: string;
  /** The same address with no token, for a caller that sends `x-preview-token`. */
  readonly address: string;
  readonly token: string;
  readonly expiresAt: string;
}

export interface ServerInfo {
  readonly isolation: Isolation;
  readonly dockerRuntime: string;
  readonly images: readonly string[];
  readonly maxSandboxes: number;
  readonly limits: {
    readonly default: SandboxLimits;
    readonly max: SandboxLimits;
  };
}
