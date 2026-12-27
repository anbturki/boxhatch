#!/usr/bin/env node
import { LIFECYCLE_USAGE, start, stop, uninstall } from "./setup/lifecycle.ts";
import { COMMAND } from "./setup/product.ts";
import { setup } from "./setup/setup.ts";
import { UsageError } from "./setup/usage-error.ts";

const EXIT = { failed: 1, usage: 2 } as const;
const USAGE = `Usage:
  ${COMMAND} setup [FOLDER]             Installs boxhatch with Docker. --help lists the settings.
${LIFECYCLE_USAGE.replace("Usage:\n", "")}`;

const COMMANDS: ReadonlyMap<string, (args: string[]) => Promise<void>> =
  new Map([
    ["setup", setup],
    ["start", start],
    ["stop", stop],
    ["uninstall", uninstall],
  ]);

async function main([command = "", ...args]: string[]): Promise<void> {
  if (command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return;
  }
  const perform = COMMANDS.get(command);
  if (perform === undefined) throw new UsageError(USAGE);
  await perform(args);
}

function isUsageProblem(error: unknown): boolean {
  if (error instanceof UsageError) return true;
  const code = error instanceof Error && "code" in error ? error.code : "";
  return String(code).startsWith("ERR_PARSE_ARGS");
}

await main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = isUsageProblem(error) ? EXIT.usage : EXIT.failed;
});
