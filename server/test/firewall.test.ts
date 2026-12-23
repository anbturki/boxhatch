import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { client, withSandbox } from "./stack.ts";

const run = promisify(execFile);
const PORT = 3895;
/** The rule in README.md, under "Running it". */
const RULE = ["INPUT", "-i", "sbx+", "-j", "DROP"];

/** A broadcast, since gVisor sends nothing else to an address it has no route to. */
const SEND = `
import socket, sys, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"eth0")
s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
for _ in range(4):
    s.sendto(sys.argv[1].encode(), ("255.255.255.255", ${PORT}))
    time.sleep(0.5)
`;

const iptables = (action: string) =>
  run("sudo", ["iptables", "-w", action, ...RULE]);

/** Any other value makes the kernel drop the packets by itself, and the rule would prove nothing. */
const FILTERS = ["all", "default"].map((of) => `net.ipv4.conf.${of}.rp_filter`);

async function withoutPathFilter(work: () => Promise<void>): Promise<void> {
  const { stdout } = await run("sysctl", FILTERS);
  const before = stdout.trim().replaceAll(" ", "").split("\n");
  const set = (values: string[]) => run("sudo", ["sysctl", "-w", ...values]);
  await set(FILTERS.map((name) => `${name}=0`));
  try {
    await work();
  } finally {
    await set(before);
  }
}

test("the firewall rule in the README stops what a sandbox addresses to the host", () =>
  withoutPathFilter(() =>
    withSandbox({ image: "python" }, async ({ id }) => {
      let arrived = 0;
      const mark = randomUUID();
      const listener = createSocket("udp4", (message) => {
        if (message.toString() === mark) arrived += 1;
      });
      listener.bind(PORT);
      await once(listener, "listening");
      const send = async () => {
        arrived = 0;
        const sent = await client.run(id, {
          command: ["python", "-c", SEND, mark],
        });
        assert.equal(sent.exitCode, 0, sent.stderr);
        await sleep(500);
        return arrived;
      };
      try {
        assert.notEqual(
          await send(),
          0,
          "nothing arrives even without the rule",
        );
        await iptables("-I");
        try {
          assert.equal(await send(), 0);
        } finally {
          await iptables("-D");
        }
      } finally {
        listener.close();
      }
    }),
  ));
