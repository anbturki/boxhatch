import type { CreateSandboxInput, SandboxLimits } from "boxhatch";
import { SECOND_MS } from "../constants.ts";
import type { SandboxMaximums } from "../env.ts";
import { AppError } from "../errors.ts";
import type { Logger } from "../logger.ts";
import type { SandboxRecord, SandboxRuntime } from "./sandbox-runtime.ts";
import { newSandboxId, requireWithin } from "./sandbox-spec.ts";

const IN_TOUCH_MS = 20 * SECOND_MS;

export interface SandboxDefaults {
  readonly limits: SandboxLimits;
  readonly lifetimeSeconds: number;
  readonly idleSeconds: number;
}

export interface SandboxesOptions {
  readonly runtime: SandboxRuntime;
  /** Tells the gate which sandboxes there are. */
  readonly publish: (sandboxes: readonly SandboxRecord[]) => Promise<void>;
  readonly images: readonly string[];
  readonly defaults: SandboxDefaults;
  readonly maximums: SandboxMaximums;
  readonly logger: Logger;
}

interface Live {
  readonly record: SandboxRecord;
  lastUsedAt: number;
  /** Calls, commands and preview connections under way: none of them lets it go idle. */
  uses: number;
}

/** The sandboxes there are, and when each has to go. */
export class Sandboxes {
  readonly #options: SandboxesOptions;
  readonly #live = new Map<string, Live>();
  readonly #removed = new Set<string>();
  #syncedAt = 0;

  constructor(options: SandboxesOptions) {
    this.#options = options;
  }

  list(): SandboxRecord[] {
    return [...this.#live.values()]
      .map(({ record }) => record)
      .filter((record) => !isExpired(record));
  }

  get(id: string): SandboxRecord {
    return this.#find(id).record;
  }

  /** Marks the sandbox as in use until the answer is called. */
  use(id: string): () => void {
    const live = this.#find(id);
    live.uses += 1;
    let isDone = false;
    return () => {
      if (isDone) return;
      isDone = true;
      live.uses -= 1;
      live.lastUsedAt = Date.now();
    };
  }

  async create(input: CreateSandboxInput): Promise<SandboxRecord> {
    const { runtime, images, defaults, maximums } = this.#options;
    const image = input.image ?? images[0] ?? "";
    if (!images.includes(image)) {
      throw new AppError(
        "image_not_allowed",
        `The server offers: ${images.join(", ")}`,
      );
    }
    const spec = {
      id: newSandboxId(),
      image,
      limits: {
        cpus: input.cpus ?? defaults.limits.cpus,
        memoryMb: input.memoryMb ?? defaults.limits.memoryMb,
        diskMb: input.diskMb ?? defaults.limits.diskMb,
        maxProcesses: input.maxProcesses ?? defaults.limits.maxProcesses,
      },
      lifetimeSeconds: input.lifetimeSeconds ?? defaults.lifetimeSeconds,
      idleSeconds: input.idleSeconds ?? defaults.idleSeconds,
      allowedHosts: input.allowedHosts ?? [],
    };
    requireWithin(spec, maximums);
    const record = await runtime.create(spec);
    this.#forgetAt(record.address);
    this.#live.set(spec.id, { record, lastUsedAt: Date.now(), uses: 0 });
    try {
      await this.#publish();
    } catch (error) {
      await this.remove(spec.id).catch(() => undefined);
      throw error;
    }
    return record;
  }

  async remove(id: string): Promise<void> {
    const live = this.#live.get(id);
    if (live === undefined) throw new AppError("sandbox_not_found");
    this.#live.delete(id);
    this.#removed.add(id);
    try {
      await this.#options.runtime.remove(id);
    } catch (error) {
      this.#removed.delete(id);
      this.#live.set(id, live);
      throw error;
    }
    await this.#publish().catch(() => undefined);
  }

  /** Takes in what the runtime holds: sandboxes from before a restart come back, those that ended go. */
  async sync(): Promise<void> {
    const known = [...this.#live.keys()];
    const records = await this.#options.runtime.list();
    const found = new Set(records.map(({ id }) => id));
    for (const id of known) if (!found.has(id)) this.#live.delete(id);
    for (const id of this.#removed) {
      if (!found.has(id)) this.#removed.delete(id);
    }
    for (const record of records) {
      if (this.#live.has(record.id) || this.#removed.has(record.id)) continue;
      this.#live.set(record.id, { record, lastUsedAt: Date.now(), uses: 0 });
    }
    await this.#publish();
    this.#syncedAt = Date.now();
  }

  /** Whether the driver and the gate both answered lately. */
  isInTouch(): boolean {
    return Date.now() - this.#syncedAt < IN_TOUCH_MS;
  }

  async sweep(): Promise<void> {
    const now = Date.now();
    for (const [id, live] of this.#live) {
      const idleMs = live.record.idleSeconds * SECOND_MS;
      const isIdle = live.uses === 0 && now - live.lastUsedAt >= idleMs;
      const isOver = isExpired(live.record);
      if (!isIdle && !isOver) continue;
      const reason = isOver ? "expired" : "idle";
      this.#options.logger.info({ id, reason }, "removing a sandbox");
      await this.remove(id).catch((error) =>
        this.#options.logger.warn({ err: error, id }, "removal failed"),
      );
    }
  }

  /** An address is given out again only when its sandbox is gone, which the next sync would tell us too late. */
  #forgetAt(address: string): void {
    for (const [id, live] of this.#live) {
      if (live.record.address !== address) continue;
      this.#live.delete(id);
      this.#removed.add(id);
    }
  }

  /** One that is past its time is gone to a caller, even before the sweep takes it away. */
  #find(id: string): Live {
    const live = this.#live.get(id);
    if (live === undefined || isExpired(live.record)) {
      throw new AppError("sandbox_not_found");
    }
    return live;
  }

  #publish(): Promise<void> {
    return this.#options.publish(this.list());
  }
}

function isExpired(record: SandboxRecord): boolean {
  return Date.parse(record.expiresAt) <= Date.now();
}
