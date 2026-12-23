import { request } from "node:http";
import type { Socket } from "node:net";
import type { SandboxRecord } from "../application/sandbox-runtime.ts";
import { HTTP_STATUS, SECOND_MS } from "../constants.ts";
import { AppError } from "../errors.ts";

const TIMEOUT_MS = 15 * SECOND_MS;

/** The gate, the one part that is on the sandboxes' networks. */
export class GateClient {
  readonly #socketPath: string;

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  /** Replaces what the gate knows; it forgets everything when it restarts. */
  setSandboxes(sandboxes: readonly SandboxRecord[]): Promise<void> {
    const table = sandboxes.map(({ id, address, allowedHosts }) => ({
      id,
      address,
      allowedHosts,
    }));
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: this.#socketPath,
          method: "PUT",
          path: "/sandboxes",
          timeout: TIMEOUT_MS,
        },
        (response) => {
          response.resume();
          if (response.statusCode === HTTP_STATUS.noContent) resolve();
          else reject(new Error(`The gate answered ${response.statusCode}`));
        },
      );
      outgoing.on("timeout", () => outgoing.destroy(new Error("No answer")));
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify(table));
    });
  }

  /** A connection to a port of the sandbox. */
  connect(id: string, port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const fail = () => reject(new AppError("preview_unreachable"));
      const outgoing = request({
        socketPath: this.#socketPath,
        method: "CONNECT",
        path: `${id}:${port}`,
        timeout: TIMEOUT_MS,
      });
      outgoing.on("connect", (response, socket: Socket, head) => {
        if (response.statusCode !== HTTP_STATUS.ok) {
          socket.destroy();
          return fail();
        }
        if (head.length > 0) socket.unshift(head);
        socket.setTimeout(0);
        resolve(socket);
      });
      outgoing.on("response", fail);
      outgoing.on("timeout", () => outgoing.destroy());
      outgoing.on("error", fail);
      outgoing.on("close", fail);
      outgoing.end();
    });
  }
}
