import { DriverClient } from "../src/adapters/driver-client.ts";
import { describeSandboxRuntime } from "../src/testing/sandbox-runtime-contract.ts";

describeSandboxRuntime(
  "Docker, through the driver",
  new DriverClient("/run/driver/driver.sock"),
  "node",
  {
    cpus: 0.5,
    memoryMb: Number(process.env.SANDBOX_MAX_MEMORY_MB),
    diskMb: 16,
    maxProcesses: Number(process.env.SANDBOX_MAX_PROCESSES),
  },
);
