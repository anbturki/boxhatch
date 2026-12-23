import { ISOLATIONS, type SandboxLimits } from "boxhatch";
import { z } from "zod";
import { LOG_LEVELS } from "./logger.ts";

const SECRET_MIN_LENGTH = 32;
const DEFAULT_IMAGES = [
  "node=node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202",
  "python=python:3.14-slim@sha256:f184ac0582d6fbb935f7398493e0e2dc0a378afb0ee0ce9fe9cf42529e419f76",
].join(",");

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Ends in a tag or a digest: the engine reads a bare name as every tag of the image. */
const IMAGE_REFERENCE =
  /^[a-z0-9][A-Za-z0-9._:/-]{0,190}(?::[\w.-]{1,128}|@sha256:[0-9a-f]{64})$/;
/** RFC 1918 ranges, /16 to /24. */
const PRIVATE_POOL =
  /^(10\.\d{1,3}|172\.(1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.0\/(1[6-9]|2[0-4])$/;

function whole(fallback: number, minimum: number, maximum: number) {
  return z.coerce.number().int().min(minimum).max(maximum).default(fallback);
}

/** `name=value` entries separated by commas, each name once. */
function pairs(value: z.ZodType<string>) {
  return z.string().transform((text, context) => {
    const entries = new Map<string, string>();
    for (const entry of text.split(",").map((part) => part.trim())) {
      const at = entry.indexOf("=");
      const name = entry.slice(0, at);
      const parsed = value.safeParse(entry.slice(at + 1));
      if (at < 1 || !NAME.test(name) || !parsed.success || entries.has(name)) {
        context.addIssue({
          code: "custom",
          message: "use name=value entries separated by commas, each name once",
        });
        return z.NEVER;
      }
      entries.set(name, parsed.data);
    }
    return entries;
  });
}

const common = {
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  SANDBOX_DRIVER_SOCKET: z.string().default("/run/driver/driver.sock"),
  SANDBOX_GATE_SOCKET: z.string().default("/run/gate/gate.sock"),
};

const limits = {
  SANDBOX_IMAGES: pairs(z.string().regex(IMAGE_REFERENCE)).prefault(
    DEFAULT_IMAGES,
  ),
  SANDBOX_MAX_SANDBOXES: whole(10, 1, 1_000),
  SANDBOX_MAX_CPUS: z.coerce.number().min(0.1).max(64).default(2),
  SANDBOX_MAX_MEMORY_MB: whole(2_048, 64, 262_144),
  SANDBOX_MAX_DISK_MB: whole(1_024, 8, 262_144),
  SANDBOX_MAX_PROCESSES: whole(512, 16, 32_768),
  SANDBOX_MAX_LIFETIME_SECONDS: whole(86_400, 10, 2_592_000),
};

const serverSchema = z.object({
  ...common,
  ...limits,
  SANDBOX_API_KEYS: pairs(z.string().min(SECRET_MIN_LENGTH)),
  SANDBOX_SIGNING_SECRET: z.string().min(SECRET_MIN_LENGTH),
  SANDBOX_PREVIEW_URL: z
    .url({ protocol: /^https?$/ })
    .default("http://localhost:3892"),
  SANDBOX_API_PORT: whole(3891, 1, 65_535),
  SANDBOX_PREVIEW_PORT: whole(3892, 1, 65_535),
  SANDBOX_DEFAULT_CPUS: z.coerce.number().min(0.1).max(64).default(1),
  SANDBOX_DEFAULT_MEMORY_MB: whole(1_024, 64, 262_144),
  SANDBOX_DEFAULT_DISK_MB: whole(512, 8, 262_144),
  SANDBOX_DEFAULT_PROCESSES: whole(256, 16, 32_768),
  SANDBOX_DEFAULT_LIFETIME_SECONDS: whole(3_600, 10, 2_592_000),
  SANDBOX_DEFAULT_IDLE_SECONDS: whole(600, 5, 2_592_000),
  SANDBOX_DEFAULT_COMMAND_SECONDS: whole(300, 1, 86_400),
  SANDBOX_MAX_COMMANDS: whole(16, 1, 256),
  SANDBOX_MAX_FILE_MB: whole(32, 1, 4_096),
  SANDBOX_PREVIEW_TTL_SECONDS: whole(3_600, 1, 2_592_000),
});

const driverSchema = z.object({
  ...common,
  ...limits,
  DOCKER_SOCKET: z.string().default("/var/run/docker.sock"),
  /** Tells apart two copies of the product on one Docker host. */
  SANDBOX_INSTALL: z.string().regex(NAME).default("default"),
  SANDBOX_ISOLATION: z.enum(ISOLATIONS).default("gvisor"),
  SANDBOX_GVISOR_RUNTIME: z.string().min(1).default("runsc"),
  SANDBOX_NETWORK_POOL: z.string().regex(PRIVATE_POOL).default("10.213.0.0/16"),
});

const gateSchema = z.object({
  ...common,
  /** Public addresses no sandbox may reach, such as the host's own. */
  SANDBOX_DENIED_ADDRESSES: z
    .string()
    .transform((text) => text.split(",").map((range) => range.trim()))
    .pipe(z.array(z.union([z.cidrv4(), z.cidrv6()])))
    .default([]),
});

/** An empty variable counts as one that is not set. */
function parse<T extends z.ZodType>(schema: T): z.output<T> {
  const given = Object.entries(process.env).filter(([, value]) => value !== "");
  const result = schema.safeParse(Object.fromEntries(given));
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (issue) => `${issue.path.join(".")}: ${issue.message}`,
  );
  throw new Error(`Settings are not valid. ${problems.join("; ")}`);
}

export const readServerEnv = () => parse(serverSchema);
export const readDriverEnv = () => parse(driverSchema);
export const readGateEnv = () => parse(gateSchema);

export type ServerEnv = ReturnType<typeof readServerEnv>;
export type DriverEnv = ReturnType<typeof readDriverEnv>;

export interface SandboxMaximums {
  readonly limits: SandboxLimits;
  readonly lifetimeSeconds: number;
  readonly sandboxes: number;
}

export function maximumsOf(env: ServerEnv | DriverEnv): SandboxMaximums {
  return {
    limits: {
      cpus: env.SANDBOX_MAX_CPUS,
      memoryMb: env.SANDBOX_MAX_MEMORY_MB,
      diskMb: env.SANDBOX_MAX_DISK_MB,
      maxProcesses: env.SANDBOX_MAX_PROCESSES,
    },
    lifetimeSeconds: env.SANDBOX_MAX_LIFETIME_SECONDS,
    sandboxes: env.SANDBOX_MAX_SANDBOXES,
  };
}
