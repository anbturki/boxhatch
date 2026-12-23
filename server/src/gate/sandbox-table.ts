import type { Socket } from "node:net";
import { z } from "zod";

const MAX_CONNECTIONS = 128;

export const tableSchema = z.array(
  z.strictObject({
    id: z.string(),
    address: z.ipv4(),
    allowedHosts: z.array(z.string()).readonly(),
  }),
);
export type TableEntry = z.output<typeof tableSchema>[number];

/** The sandboxes the gate serves, as the server last gave them, and the connections open for each. */
export class SandboxTable {
  readonly #byId = new Map<string, TableEntry>();
  readonly #byAddress = new Map<string, TableEntry>();
  readonly #connections = new Map<string, Set<Socket>>();

  replace(entries: readonly TableEntry[]): void {
    this.#byId.clear();
    this.#byAddress.clear();
    for (const entry of entries) {
      this.#byId.set(entry.id, entry);
      this.#byAddress.set(entry.address, entry);
    }
    for (const [id, sockets] of this.#connections) {
      if (this.#byId.has(id)) continue;
      for (const socket of sockets) socket.destroy();
      this.#connections.delete(id);
    }
  }

  withId(id: string): TableEntry | undefined {
    return this.#byId.get(id);
  }

  withAddress(address: string | undefined): TableEntry | undefined {
    return this.#byAddress.get(address ?? "");
  }

  /** `false` when the sandbox already has as many connections as it may. */
  hold(id: string, socket: Socket): boolean {
    const held = this.#connections.get(id) ?? new Set<Socket>();
    if (held.size >= MAX_CONNECTIONS) return false;
    this.#connections.set(id, held);
    held.add(socket);
    socket.once("close", () => held.delete(socket));
    return true;
  }
}
