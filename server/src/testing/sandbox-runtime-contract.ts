import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { SandboxLimits } from "boxhatch";
import type {
  SandboxRuntime,
  SandboxSpec,
} from "../application/sandbox-runtime.ts";
import { newSandboxId } from "../application/sandbox-spec.ts";
import { AppError } from "../errors.ts";
import { FRAME_KIND } from "../frames.ts";

/** What every runtime must do, whatever it is built on. `image` is a name it offers. */
export function describeSandboxRuntime(
  name: string,
  runtime: SandboxRuntime,
  image: string,
  limits: SandboxLimits,
): void {
  const made: string[] = [];

  function specOf(): SandboxSpec {
    const id = newSandboxId();
    made.push(id);
    return {
      id,
      image,
      limits,
      lifetimeSeconds: 120,
      idleSeconds: 120,
      allowedHosts: [],
    };
  }

  async function output(id: string, argv: string[], input?: string) {
    const stdin = input === undefined ? undefined : bytesOf(input);
    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    for await (const frame of runtime.run(id, { argv, env: {} }, { stdin })) {
      if (frame.kind === FRAME_KIND.stdout) stdout += frame.bytes.toString();
      if (frame.kind === FRAME_KIND.stderr) stderr += frame.bytes.toString();
      if (frame.kind === FRAME_KIND.exit) exitCode = frame.exitCode;
    }
    return { stdout, stderr, exitCode };
  }

  const isMissing = (error: unknown) =>
    error instanceof AppError && error.code === "sandbox_not_found";

  describe(name, () => {
    after(async () => {
      for (const id of made) await runtime.remove(id);
    });

    test("lists what it made, and removes it more than once", async () => {
      const spec = specOf();
      const record = await runtime.create(spec);
      assert.deepEqual(
        (await runtime.list()).find(({ id }) => id === spec.id),
        record,
      );
      await runtime.remove(spec.id);
      await runtime.remove(spec.id);
      const left = await runtime.list();
      assert.ok(!left.some(({ id }) => id === spec.id));
      await assert.rejects(output(spec.id, ["true"]), isMissing);
    });

    test("keeps the two outputs and the exit code apart, and feeds input", async () => {
      const spec = specOf();
      await runtime.create(spec);
      const ran = await output(
        spec.id,
        ["/bin/sh", "-c", "cat; echo oops >&2; exit 7"],
        "hello",
      );
      assert.deepEqual(ran, { stdout: "hello", stderr: "oops\n", exitCode: 7 });
    });

    test("leaves nothing behind when it refuses", async () => {
      const tooLarge = specOf();
      const huge = { ...limits, memoryMb: 1_000_000 };
      await assert.rejects(
        runtime.create({ ...tooLarge, limits: huge }),
        (error) => error instanceof AppError && error.code === "limit_exceeded",
      );
      await assert.rejects(
        runtime.create({ ...specOf(), image: "not-offered" }),
        (error) =>
          error instanceof AppError && error.code === "image_not_allowed",
      );
      const left = await runtime.list();
      assert.ok(!left.some(({ id }) => id === tooLarge.id));
    });
  });
}

async function* bytesOf(text: string) {
  yield Buffer.from(text);
}
