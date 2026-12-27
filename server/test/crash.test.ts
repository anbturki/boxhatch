import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { client, SMALL } from "./stack.ts";

const PROJECT = "boxhatch-test";
const INSTALL = "test";
const NAME = `boxhatch-${INSTALL}-`;
const SANDBOX_NAME = new RegExp(`^${NAME}s[0-9a-f]{24}$`);
const run = promisify(execFile);

async function docker(...args: string[]): Promise<string> {
  return (await run("docker", args)).stdout.trim();
}

async function namesOf(kind: "container" | "network"): Promise<string[]> {
  const all = kind === "container" ? ["--all"] : [];
  const listed = await docker(
    kind,
    "ls",
    ...all,
    "--filter",
    `name=${NAME}`,
    "--format",
    kind === "container" ? "{{.Names}}" : "{{.Name}}",
  );
  return listed.split("\n").filter((name) => SANDBOX_NAME.test(name));
}

const labels = (id: string) =>
  ["install=test", "role=sandbox", `id=${id}`].flatMap((label) => [
    "--label",
    `boxhatch.${label}`,
  ]);

test("after a crash it finds its sandboxes again and clears what was half made", async () => {
  const kept = await client.create({ ...SMALL, allowedHosts: ["example.com"] });
  const ended = await client.create({ ...SMALL, lifetimeSeconds: 10 });
  await client.writeFile(kept.id, "/workspace/note", "still here");

  const parts = ["server", "driver", "gate"].map(
    (part) => `${PROJECT}-${part}-1`,
  );
  await docker("kill", ...parts);
  const half = `s${"0".repeat(24)}`;
  await docker(
    "network",
    "create",
    "--internal",
    ...labels(half),
    `${NAME}${half}`,
  );
  await docker(
    "container",
    "create",
    ...labels(half),
    "--name",
    `${NAME}${half}`,
    "--network",
    `${NAME}${half}`,
    "node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202",
    "true",
  );
  const isEnded = async () =>
    !(await namesOf("container")).includes(`${NAME}${ended.id}`);
  const lateAt = Date.parse(ended.expiresAt) + 10_000;
  while (!(await isEnded()) && Date.now() < lateAt) await sleep(500);
  assert.ok(
    await isEnded(),
    "a sandbox outlived its time while the server was down",
  );

  await docker("start", ...parts);
  let found = await client.list().catch(() => null);
  for (let tries = 0; found === null && tries < 60; tries += 1) {
    await sleep(500);
    found = await client.list().catch(() => null);
  }
  assert.deepEqual(found, [kept]);
  const note = await client.readFile(kept.id, "/workspace/note");
  assert.equal(Buffer.from(note).toString(), "still here");
  const outside = await client.run(kept.id, {
    command: [
      "node",
      "-e",
      'fetch("https://example.com").then((r)=>console.log(r.status))',
    ],
  });
  assert.equal(outside.stdout.trim(), "200");

  assert.deepEqual(await namesOf("container"), [`${NAME}${kept.id}`]);
  assert.deepEqual(await namesOf("network"), [`${NAME}${kept.id}`]);
  await client.remove(kept.id);
  assert.deepEqual(await namesOf("container"), []);
  assert.deepEqual(await namesOf("network"), []);
});
