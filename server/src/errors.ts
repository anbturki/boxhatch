import type { ErrorCode } from "boxhatch";
import { HTTP_STATUS } from "./constants.ts";

const PROBLEMS: Record<ErrorCode, { status: number; detail: string }> = {
  invalid_request: {
    status: HTTP_STATUS.badRequest,
    detail: "The request is not valid",
  },
  unauthorized: {
    status: HTTP_STATUS.unauthorized,
    detail: "Send a valid API key as `Authorization: Bearer <key>`",
  },
  not_found: { status: HTTP_STATUS.notFound, detail: "No such address" },
  sandbox_not_found: {
    status: HTTP_STATUS.notFound,
    detail: "No such sandbox, or it has ended",
  },
  command_not_found: {
    status: HTTP_STATUS.notFound,
    detail: "No such command",
  },
  file_not_found: { status: HTTP_STATUS.notFound, detail: "No such file" },
  not_a_file: {
    status: HTTP_STATUS.conflict,
    detail: "The path is not a regular file",
  },
  path_not_allowed: {
    status: HTTP_STATUS.badRequest,
    detail: "Use a path in /workspace or /tmp, with no . or .. in it",
  },
  write_failed: {
    status: HTTP_STATUS.conflict,
    detail: "The sandbox could not write to this path",
  },
  disk_full: {
    status: HTTP_STATUS.insufficientStorage,
    detail: "The sandbox has no disk space left for this file",
  },
  body_too_large: {
    status: HTTP_STATUS.tooLarge,
    detail: "The body is too large",
  },
  length_required: {
    status: HTTP_STATUS.lengthRequired,
    detail: "Send a Content-Length",
  },
  limit_exceeded: {
    status: HTTP_STATUS.badRequest,
    detail: "A limit is over what this server allows",
  },
  too_many_sandboxes: {
    status: HTTP_STATUS.tooMany,
    detail: "This server runs as many sandboxes as it may",
  },
  too_many_commands: {
    status: HTTP_STATUS.tooMany,
    detail: "This sandbox runs as many commands as it may",
  },
  image_not_allowed: {
    status: HTTP_STATUS.badRequest,
    detail: "The server does not offer this image",
  },
  image_unavailable: {
    status: HTTP_STATUS.unavailable,
    detail: "The image could not be used; the driver's log says why",
  },
  preview_token_invalid: {
    status: HTTP_STATUS.unauthorized,
    detail: "This preview needs a valid token",
  },
  preview_unreachable: {
    status: HTTP_STATUS.badGateway,
    detail: "Nothing in the sandbox answers on this port",
  },
  unavailable: {
    status: HTTP_STATUS.unavailable,
    detail: "The server could not do this now",
  },
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, detail?: string, options?: ErrorOptions) {
    super(detail ?? PROBLEMS[code].detail, options);
    this.name = "AppError";
    this.code = code;
    this.status = PROBLEMS[code].status;
  }
}

/** The refusal to show for any failure; what is not ours is said to be `unavailable`. */
export function appErrorOf(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError("unavailable", undefined, { cause: error });
}

/** RFC 9457. */
export function problemOf(error: AppError): string {
  return JSON.stringify({
    type: "about:blank",
    title: error.code,
    status: error.status,
    code: error.code,
    detail: error.message,
  });
}
