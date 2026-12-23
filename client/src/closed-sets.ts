/** What stands between a sandbox and the host's kernel. */
export const ISOLATIONS = ["gvisor", "container"] as const;
export type Isolation = (typeof ISOLATIONS)[number];

export const COMMAND_EVENT = {
  started: "started",
  stdout: "stdout",
  stderr: "stderr",
  exit: "exit",
} as const;

/** `sandbox_ended`: the sandbox went away while the command ran. */
export const COMMAND_END_REASONS = [
  "exited",
  "timed_out",
  "sandbox_ended",
] as const;
export type CommandEndReason = (typeof COMMAND_END_REASONS)[number];

export const ENTRY_KINDS = ["file", "directory", "symlink", "other"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

export const ERROR_CODES = [
  "invalid_request",
  "unauthorized",
  "not_found",
  "sandbox_not_found",
  "command_not_found",
  "file_not_found",
  "not_a_file",
  "path_not_allowed",
  "write_failed",
  "disk_full",
  "body_too_large",
  "length_required",
  "limit_exceeded",
  "too_many_sandboxes",
  "too_many_commands",
  "image_not_allowed",
  "image_unavailable",
  "preview_token_invalid",
  "preview_unreachable",
  "unavailable",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
