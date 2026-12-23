import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { client, withSandbox } from "./stack.ts";

const run = promisify(execFile);
const PORT = 3895;
/** The rule in README.md, under "Running it". */
const RULE = ["INPUT", "-i", "sbx+", "-j", "DROP"];

const SEND = `
import socket, sys, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"eth0")
for _ in range(4):
    s.sendto(b"out", (sys.argv[1], ${PORT}))
    time.sleep(0.5)
`;

const iptables = (action: string) =>
  run("sudo", ["iptables", "-w", action, ...RULE]);

test("the firewall rule in the README stops what a sandbox addresses to the host", () =>
  withSandbox({ image: "python" }, async ({ id }) => {
    const host = networkInterfaces().docker0?.find(
      ({ family }) => family === "IPv4",
    )?.address;
    assert.ok(host, "this test needs a Linux host with Docker's own bridge");
    let arrived = 0;
    const listener = createSocket("udp4", () => {
      arrived += 1;
    });
    await new Promise<void>((resolve) => listener.bind(PORT, host, resolve));
    const send = async () => {
      arrived = 0;
      const sent = await client.run(id, {
        command: ["python", "-c", SEND, host],
      });
      assert.equal(sent.exitCode, 0, sent.stderr);
      await sleep(500);
      return arrived;
    };
    try {
      assert.notEqual(await send(), 0, "nothing arrives even without the rule");
      await iptables("-I");
      try {
        assert.equal(await send(), 0);
      } finally {
        await iptables("-D");
      }
    } finally {
      listener.close();
    }
  }));
