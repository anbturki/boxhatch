import { z } from "zod";
import { allowedHostsSchema } from "../application/sandbox-spec.ts";
import { AppError } from "../errors.ts";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ARGUMENTS = 1_000;
const NO_NUL = /^[^\0]*$/;
const PATH = /^\/[^\0]*$/;

const text = z.string().regex(NO_NUL, "may not hold a NUL character");

export const createSandboxSchema = z.strictObject({
  image: z.string().optional(),
  cpus: z.number().min(0.1).optional(),
  memoryMb: z.number().int().min(64).optional(),
  diskMb: z.number().int().min(8).optional(),
  maxProcesses: z.number().int().min(16).optional(),
  lifetimeSeconds: z.number().int().min(10).optional(),
  idleSeconds: z.number().int().min(5).optional(),
  allowedHosts: allowedHostsSchema.optional(),
});

const commandFields = {
  command: z.array(text).min(1).max(MAX_ARGUMENTS),
  cwd: z.string().regex(PATH, "use an absolute path").optional(),
  env: z.record(z.string().regex(ENV_NAME), text).optional(),
};

export const runCommandSchema = z.union([
  z.strictObject({ ...commandFields, background: z.literal(true) }),
  z.strictObject({
    ...commandFields,
    background: z.literal(false).optional(),
    timeoutSeconds: z.number().int().min(1).optional(),
  }),
]);

export const createPreviewSchema = z.strictObject({
  port: z.number().int().min(1).max(65_535),
  expiresInSeconds: z.number().int().min(1).optional(),
});

export function parseBody<T extends z.ZodType>(
  schema: T,
  body: unknown,
): z.output<T> {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const detail = z.prettifyError(result.error).replaceAll("\n", " ");
  throw new AppError("invalid_request", detail);
}
