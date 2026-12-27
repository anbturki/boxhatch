import { relative } from "node:path";
import { parseOrigin } from "./address.ts";
import { requireDocker, startStack } from "./docker.ts";
import { envText, type Places } from "./env.ts";
import { newProject, parseNewFolder, quoted, writeFolder } from "./folder.ts";
import { askIsolation } from "./isolation.ts";
import { startProblem } from "./lifecycle.ts";
import { SETUP_USAGE } from "./options.ts";
import { busyPort, freePorts, parsePort } from "./ports.ts";
import { COMMAND, NAME } from "./product.ts";
import {
  type Answers,
  answersFrom,
  type Given,
  readGiven,
} from "./settings.ts";
import { givenSocket } from "./socket.ts";
import { openTerminal, print, type Terminal } from "./terminal.ts";
import { UsageError } from "./usage-error.ts";

const DEFAULT_PORT = 3891;
const PORTS = 2;
const DOCS = "https://github.com/anbturki/boxhatch#quickstart";

async function askPorts(answers: Answers) {
  const parse = async (text: string) => {
    const api = parsePort(text);
    const given = answers.given("preview-port");
    const previews = given === undefined ? api + 1 : parsePort(given);
    if (api === previews) throw new UsageError("The two ports have to differ.");
    const busy = await busyPort([api, previews]);
    if (busy === null) return { api, previews };
    const free = await freePorts(DEFAULT_PORT, PORTS);
    throw new UsageError(
      `Port ${busy} is in use on this machine. ${free} and ${free + 1} are free.`,
    );
  };
  const suggested =
    answers.terminal === null
      ? DEFAULT_PORT
      : await freePorts(DEFAULT_PORT, PORTS);
  return answers.read({
    name: "port",
    text: "Port for the API. Previews take the next one",
    parse,
    fallback: String(suggested),
  });
}

async function askPlaces(answers: Answers): Promise<Places> {
  const ports = await askPorts(answers);
  const local = `http://localhost:${ports.previews}`;
  const previewUrl = await answers.read({
    name: "preview-url",
    text: "Previews get names below this address. With a domain and a proxy of yours, such as https://example-previews.com",
    parse: parseOrigin,
    fallback: local,
  });
  return { ports, previewUrl, needsProxy: previewUrl !== local };
}

async function collect(given: Given, terminal: Terminal | null) {
  const { engine, compose, hasGvisor } = await requireDocker();
  print(`Found Docker ${engine} with Compose ${compose}.\n`);
  const folder =
    given.folder === undefined && terminal !== null
      ? await terminal.ask("Folder to make", parseNewFolder, NAME)
      : await parseNewFolder(given.folder ?? NAME);
  const socket = givenSocket();
  const answers = answersFrom(given, terminal);
  const places = await askPlaces(answers);
  const isolation = await askIsolation(answers, hasGvisor);
  return { folder, places, isolation, socket };
}

function printEnd(folder: string, { ports, previewUrl, needsProxy }: Places) {
  const at = quoted(relative(process.cwd(), folder) || ".");
  const file = at.startsWith("/") ? at : `./${at}`;
  print(`\nboxhatch runs, from ${folder}.\n`);
  print(`  API       http://127.0.0.1:${ports.api}`);
  print(`  Previews  names below ${previewUrl}`);
  if (needsProxy) {
    print(`            Point your proxy at 127.0.0.1:${ports.previews}`);
  }
  print("\nThe key is SANDBOX_API_KEY in the .env of that folder. Load it:\n");
  print(`  . ${file}/.env\n`);
  print("Then make a sandbox. The first one waits for its image:\n");
  print(
    `  curl -s $SANDBOX_URL/v1/sandboxes -H "authorization: Bearer $SANDBOX_API_KEY" -H 'content-type: application/json' -d '{"image":"node"}'\n`,
  );
  print(`More to try: ${DOCS}\n`);
  print(`Stop it, keeping the folder:  ${COMMAND} stop ${at}`);
  print(`Remove it:                    ${COMMAND} uninstall ${at}`);
}

export async function setup(args: string[]): Promise<void> {
  const given = await readGiven(args);
  if (given.switches.has("help")) return print(SETUP_USAGE);
  const asks = !given.switches.has("yes");
  if (asks && !process.stdin.isTTY) {
    throw new UsageError(
      `There is no terminal to ask in. Add --yes to take the defaults for what you leave out.\n\n${SETUP_USAGE}`,
    );
  }
  const terminal = asks ? openTerminal() : null;
  const plan = await collect(given, terminal).finally(() => terminal?.close());
  const { folder } = plan;
  const project = newProject(folder);
  await writeFolder(folder, project, envText({ ...plan, project }));
  print(`\nWrote ${folder}. Starting, which downloads about 85 MB once.`);
  if (await startStack(folder)) return printEnd(folder, plan.places);
  throw startProblem(folder);
}
