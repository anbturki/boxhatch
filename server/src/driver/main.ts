import { chmod, rm } from "node:fs/promises";
import { DockerEngine } from "../adapters/docker-engine.ts";
import { DockerRuntime } from "../adapters/docker-runtime.ts";
import { maximumsOf, readDriverEnv } from "../env.ts";
import { createLogger } from "../logger.ts";
import { createDriverServer } from "./server.ts";

const TIDY_INTERVAL_MS = 10_000;
/** The socket's folder is shared with the server alone, which runs as another user. */
const SOCKET_MODE = 0o666;
const PLAIN_RUNTIME = "runc";
const REMOVE_ALL = "remove-all";

const env = readDriverEnv();
const logger = createLogger("driver", env.LOG_LEVEL);
const isGvisor = env.SANDBOX_ISOLATION === "gvisor";

const runtime = new DockerRuntime({
  engine: new DockerEngine(env.DOCKER_SOCKET),
  install: env.SANDBOX_INSTALL,
  isolation: env.SANDBOX_ISOLATION,
  dockerRuntime: isGvisor ? env.SANDBOX_GVISOR_RUNTIME : PLAIN_RUNTIME,
  images: env.SANDBOX_IMAGES,
  networkPool: env.SANDBOX_NETWORK_POOL,
  maximums: maximumsOf(env),
  logger,
});

async function serve(): Promise<void> {
  const facts = await runtime.facts();
  if (isGvisor) logger.info(facts, "sandboxes run under gVisor");
  else {
    logger.warn(
      facts,
      "sandboxes share the host's kernel: do not run code you do not trust. Set SANDBOX_ISOLATION=gvisor for a stronger boundary",
    );
  }

  let isTidying = false;
  const tidy = async () => {
    if (isTidying) return;
    isTidying = true;
    try {
      await runtime.tidy();
    } catch (error) {
      logger.warn({ err: error }, "tidying failed, trying again");
    } finally {
      isTidying = false;
    }
  };
  await tidy();
  setInterval(tidy, TIDY_INTERVAL_MS);

  await rm(env.SANDBOX_DRIVER_SOCKET, { force: true });
  const server = createDriverServer(runtime, logger);
  server.listen(env.SANDBOX_DRIVER_SOCKET, async () => {
    await chmod(env.SANDBOX_DRIVER_SOCKET, SOCKET_MODE);
    logger.info("ready");
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => process.exit(0));
  }
}

if (process.argv[2] === REMOVE_ALL) {
  logger.info({ removed: await runtime.removeAll() }, "removed every sandbox");
} else {
  await serve();
}
