import { readFileSync } from "node:fs";

interface Manifest {
  readonly version: string;
}

const manifest: Manifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);

export const VERSION = manifest.version;
export const NAME = "boxhatch";
const TAG = VERSION.includes("-") ? "@next" : "";
export const COMMAND = `npx ${NAME}${TAG}`;
/** What the server labels the containers with that it makes itself. */
export const INSTALL_LABELS = ["boxhatch.install"] as const;
/** What an uninstall deletes. */
export const DATA = "the sockets its parts talk through";
/** What a stop leaves, and what of value it deletes. */
export const KEPT_ON_STOP = "the folder with its keys";
export const LOST_ON_STOP: string | null = "every sandbox and its files";
/** Kept as they are in the repository, below `stack/` in the package. */
export const STACK_FILES = ["compose.yaml"] as const;
