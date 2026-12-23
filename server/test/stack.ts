import { type IncomingMessage, request } from "node:http";
import { text } from "node:stream/consumers";
import { createSandboxClient, type Sandbox } from "boxhatch";

const {
  SANDBOX_API_KEY,
  SANDBOX_PORT,
  SANDBOX_PREVIEW_PORT,
  SANDBOX_MAX_MEMORY_MB,
  SANDBOX_MAX_PROCESSES,
} = process.env;
if (SANDBOX_API_KEY === undefined) throw new Error("Run sh scripts/test.sh");

export const API_URL = `http://127.0.0.1:${SANDBOX_PORT}`;
export const client = createSandboxClient({
  url: API_URL,
  apiKey: SANDBOX_API_KEY,
});

/** Small on purpose: hostile programs run inside. */
export const SMALL = {
  image: "node",
  cpus: 0.5,
  memoryMb: Number(SANDBOX_MAX_MEMORY_MB),
  diskMb: 16,
  maxProcesses: Number(SANDBOX_MAX_PROCESSES),
  lifetimeSeconds: 180,
};

export async function withSandbox<T>(
  input: Parameters<typeof client.create>[0],
  work: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  const sandbox = await client.create({ ...SMALL, ...input });
  try {
    return await work(sandbox);
  } finally {
    await client.remove(sandbox.id).catch(() => undefined);
  }
}

/** A request to the preview port with a `Host` of our choice, so no name has to resolve. */
export function previewRequest(
  address: string,
  headers: Record<string, string> = {},
) {
  const url = new URL(address);
  return request({
    host: "127.0.0.1",
    port: SANDBOX_PREVIEW_PORT,
    path: `${url.pathname}${url.search}`,
    headers: { host: url.host, ...headers },
    agent: false,
  });
}

export async function openPreview(
  address: string,
  headers?: Record<string, string>,
) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    previewRequest(address, headers)
      .on("response", resolve)
      .on("error", reject)
      .end();
  });
  return {
    status: response.statusCode,
    headers: response.headers,
    body: await text(response),
  };
}
