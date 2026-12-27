import { randomBytes } from "node:crypto";
import type { Isolation } from "../closed-sets.ts";
import { VERSION } from "./product.ts";

export interface Places {
  readonly ports: { readonly api: number; readonly previews: number };
  readonly previewUrl: string;
  /** Whether previews are opened at other names than those of this machine. */
  readonly needsProxy: boolean;
}

export interface Plan {
  readonly project: string;
  readonly places: Places;
  readonly isolation: Isolation;
  /** Empty for the usual place. */
  readonly socket: string;
}

const random = (bytes: number) => randomBytes(bytes).toString("hex");

export function envText({ project, places, isolation, socket }: Plan): string {
  const { ports, previewUrl } = places;
  return `# Whoever has the key can run programs in every sandbox.
SANDBOX_URL=http://127.0.0.1:${ports.api}
SANDBOX_API_KEY=${random(32)}
SANDBOX_SIGNING_SECRET=${random(32)}
SANDBOX_ISOLATION=${isolation}
# Where the socket of Docker is. Empty: /var/run/docker.sock
DOCKER_SOCKET=${socket}

# Tells this install apart from others. Its containers go by this name: do not change it.
COMPOSE_PROJECT_NAME=${project}
SANDBOX_INSTALL=${project}

SANDBOX_SERVER_IMAGE=ghcr.io/anbturki/boxhatch:${VERSION}
SANDBOX_PORT=${ports.api}
SANDBOX_PREVIEW_PORT=${ports.previews}
SANDBOX_PREVIEW_URL=${previewUrl}
`;
}
