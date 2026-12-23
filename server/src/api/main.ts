import { setTimeout as sleep } from "node:timers/promises";
import { DriverClient } from "../adapters/driver-client.ts";
import { GateClient } from "../adapters/gate-client.ts";
import { Commands } from "../application/commands.ts";
import { Files } from "../application/files.ts";
import { Previews } from "../application/previews.ts";
import { Sandboxes } from "../application/sandboxes.ts";
import { MEBIBYTE, SECOND_MS } from "../constants.ts";
import { maximumsOf, readServerEnv } from "../env.ts";
import { createLogger } from "../logger.ts";
import { ApiKeys } from "./api-keys.ts";
import { createApiServer } from "./api-server.ts";
import { createPreviewServer } from "./preview-server.ts";

const SYNC_INTERVAL_MS = 5 * SECOND_MS;
const SWEEP_INTERVAL_MS = SECOND_MS;
const START_RETRY_MS = SECOND_MS;

const env = readServerEnv();
const logger = createLogger("server", env.LOG_LEVEL);
const runtime = new DriverClient(env.SANDBOX_DRIVER_SOCKET);
const gate = new GateClient(env.SANDBOX_GATE_SOCKET);
const images = [...env.SANDBOX_IMAGES.keys()];
const maximums = maximumsOf(env);
const most = maximums.limits;
/** A default over the maximum counts as the maximum. */
const defaults = {
  limits: {
    cpus: Math.min(env.SANDBOX_DEFAULT_CPUS, most.cpus),
    memoryMb: Math.min(env.SANDBOX_DEFAULT_MEMORY_MB, most.memoryMb),
    diskMb: Math.min(env.SANDBOX_DEFAULT_DISK_MB, most.diskMb),
    maxProcesses: Math.min(env.SANDBOX_DEFAULT_PROCESSES, most.maxProcesses),
  },
  lifetimeSeconds: Math.min(
    env.SANDBOX_DEFAULT_LIFETIME_SECONDS,
    maximums.lifetimeSeconds,
  ),
  idleSeconds: env.SANDBOX_DEFAULT_IDLE_SECONDS,
};

const sandboxes = new Sandboxes({
  runtime,
  publish: (records) => gate.setSandboxes(records),
  images,
  defaults,
  maximums,
  logger,
});

async function firstFacts() {
  while (true) {
    try {
      const facts = await runtime.facts();
      await sandboxes.sync();
      return facts;
    } catch (error) {
      logger.info({ err: error }, "waiting for the driver and the gate");
      await sleep(START_RETRY_MS);
    }
  }
}

/** Runs `work` again and again, each time a while after the last one ended. */
async function repeat(everyMs: number, work: () => Promise<void>) {
  while (true) {
    await sleep(everyMs);
    await work().catch((error) =>
      logger.warn({ err: error }, "a pass failed, trying again"),
    );
  }
}

const facts = await firstFacts();
const commands = new Commands({
  runtime,
  sandboxes,
  maxCommands: env.SANDBOX_MAX_COMMANDS,
});
const previews = new Previews(
  env.SANDBOX_SIGNING_SECRET,
  env.SANDBOX_PREVIEW_URL,
);

const api = createApiServer({
  keys: new ApiKeys(env.SANDBOX_API_KEYS),
  sandboxes,
  commands,
  files: new Files(runtime, commands),
  previews,
  runtime,
  info: {
    images,
    maxSandboxes: maximums.sandboxes,
    limits: { default: defaults.limits, max: maximums.limits },
  },
  commandSeconds: env.SANDBOX_DEFAULT_COMMAND_SECONDS,
  previewSeconds: env.SANDBOX_PREVIEW_TTL_SECONDS,
  maxFileBytes: env.SANDBOX_MAX_FILE_MB * MEBIBYTE,
  logger,
});
const preview = createPreviewServer({ previews, sandboxes, gate });

api.listen(env.SANDBOX_API_PORT);
preview.listen(env.SANDBOX_PREVIEW_PORT);
logger.info({ ...facts, sandboxes: sandboxes.list().length }, "ready");

void repeat(SYNC_INTERVAL_MS, () => sandboxes.sync());
void repeat(SWEEP_INTERVAL_MS, () => sandboxes.sweep());
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => process.exit(0));
}
