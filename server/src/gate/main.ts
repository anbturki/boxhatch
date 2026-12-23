import { rm } from "node:fs/promises";
import { PROXY_PORT } from "../constants.ts";
import { readGateEnv } from "../env.ts";
import { createLogger } from "../logger.ts";
import { createControlServer } from "./control.ts";
import { createOutboundProxy } from "./outbound-proxy.ts";
import { createAddressCheck } from "./public-address.ts";
import { SandboxTable } from "./sandbox-table.ts";

const env = readGateEnv();
const logger = createLogger("gate", env.LOG_LEVEL);
const table = new SandboxTable();
const mayDial = createAddressCheck(env.SANDBOX_DENIED_ADDRESSES);

await rm(env.SANDBOX_GATE_SOCKET, { force: true });
createControlServer(table, logger).listen(env.SANDBOX_GATE_SOCKET);
createOutboundProxy(table, mayDial, logger).listen(PROXY_PORT, "0.0.0.0", () =>
  logger.info("ready"),
);
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => process.exit(0));
}
