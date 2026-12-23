import { z } from "zod";
import type { SandboxMaximums } from "../env.ts";
import { AppError } from "../errors.ts";
import { isHostRule } from "./outbound-rules.ts";
import type { SandboxSpec } from "./sandbox-runtime.ts";

const ID_BYTES = 12;
export const SANDBOX_ID = /^s[0-9a-f]{24}$/;
const MAX_ALLOWED_HOSTS = 50;

export function newSandboxId(): string {
  const bytes = crypto.getRandomValues(Buffer.alloc(ID_BYTES));
  return `s${bytes.toString("hex")}`;
}

export const allowedHostsSchema = z
  .array(
    z.string().refine(isHostRule, {
      message:
        "use a host name such as example.com, *.example.com or example.com:8443",
    }),
  )
  .max(MAX_ALLOWED_HOSTS);

/** What the driver takes. It holds whatever the server sends to the same limits. */
export const sandboxSpecSchema: z.ZodType<SandboxSpec> = z.strictObject({
  id: z.string().regex(SANDBOX_ID),
  image: z.string(),
  limits: z.strictObject({
    cpus: z.number().min(0.1),
    memoryMb: z.number().int().min(64),
    diskMb: z.number().int().min(8),
    maxProcesses: z.number().int().min(16),
  }),
  lifetimeSeconds: z.number().int().min(10),
  idleSeconds: z.number().int().min(5),
  allowedHosts: allowedHostsSchema,
});

export function requireWithin(spec: SandboxSpec, most: SandboxMaximums): void {
  const checks = [
    ["cpus", spec.limits.cpus, most.limits.cpus],
    ["memoryMb", spec.limits.memoryMb, most.limits.memoryMb],
    ["diskMb", spec.limits.diskMb, most.limits.diskMb],
    ["maxProcesses", spec.limits.maxProcesses, most.limits.maxProcesses],
    ["lifetimeSeconds", spec.lifetimeSeconds, most.lifetimeSeconds],
  ] as const;
  for (const [name, asked, allowed] of checks) {
    if (asked > allowed) {
      throw new AppError("limit_exceeded", `${name} may be ${allowed} at most`);
    }
  }
}
