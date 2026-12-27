import type { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { Isolation } from "boxhatch";
import type {
  RunOptions,
  RuntimeFacts,
  SandboxCommand,
  SandboxRecord,
  SandboxRuntime,
  SandboxSpec,
} from "../application/sandbox-runtime.ts";
import { requireWithin } from "../application/sandbox-spec.ts";
import { HTTP_STATUS, SANDBOX_UID, WORKSPACE } from "../constants.ts";
import type { SandboxMaximums } from "../env.ts";
import { AppError } from "../errors.ts";
import { FRAME_KIND, type Frame, readFrames } from "../frames.ts";
import { drained } from "../http.ts";
import type { Logger } from "../logger.ts";
import { LABEL_PREFIX } from "../product.ts";
import { type DockerEngine, DockerError } from "./docker-engine.ts";
import {
  containerConfig,
  LABEL,
  type Labels,
  ROLE,
  recordFromLabels,
  recordOf,
} from "./sandbox-container.ts";
import { type Subnet, subnetsOf } from "./subnets.ts";

const RUNNING = "running";
const BRIDGE_PREFIX = "sbx";
const OVERLAP = /overlap/i;
const EXIT_CODE_POLLS = 40;
const EXIT_CODE_POLL_MS = 25;
const NETWORK_REMOVE_ATTEMPTS = 20;
const NETWORK_REMOVE_PAUSE_MS = 250;

interface ContainerSummary {
  readonly Id: string;
  readonly State: string;
  readonly Labels: Labels;
  readonly NetworkSettings: {
    readonly Networks: Readonly<
      Record<string, { readonly IPAMConfig: { IPv4Address?: string } | null }>
    >;
  };
}

interface NetworkSummary {
  readonly Name: string;
  readonly Labels: Labels;
  readonly IPAM: { readonly Config: readonly { readonly Subnet: string }[] };
}

interface NetworkDetail {
  readonly Containers: Readonly<Record<string, unknown>> | null;
}

export interface DockerRuntimeOptions {
  readonly engine: DockerEngine;
  readonly install: string;
  readonly isolation: Isolation;
  readonly dockerRuntime: string;
  readonly images: ReadonlyMap<string, string>;
  readonly networkPool: string;
  readonly maximums: SandboxMaximums;
  readonly logger: Logger;
}

/** One prefix for all, so that one firewall rule on the host covers them. Linux allows 15 characters. */
function bridgeNameOf(id: string): string {
  return `${BRIDGE_PREFIX}${id.slice(1, 13)}`;
}

function hasStatus(error: unknown, ...statuses: number[]): boolean {
  return error instanceof DockerError && statuses.includes(error.status);
}

async function ignoreMissing(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (!hasStatus(error, HTTP_STATUS.notFound)) throw error;
  }
}

export class DockerRuntime implements SandboxRuntime {
  readonly #options: DockerRuntimeOptions;
  readonly #engine: DockerEngine;
  readonly #creating = new Set<string>();
  #networkTurn: Promise<unknown> = Promise.resolve();

  constructor(options: DockerRuntimeOptions) {
    this.#options = options;
    this.#engine = options.engine;
  }

  async facts(): Promise<RuntimeFacts> {
    const { isolation, dockerRuntime } = this.#options;
    const info = await this.#engine.read<{
      Runtimes: Record<string, unknown>;
      ServerVersion: string;
    }>("/info");
    if (!(dockerRuntime in info.Runtimes)) {
      throw new Error(
        `Docker has no runtime "${dockerRuntime}". Install gVisor, or set SANDBOX_ISOLATION=container and read what that gives up`,
      );
    }
    return { isolation, dockerRuntime, dockerVersion: info.ServerVersion };
  }

  async create(spec: SandboxSpec): Promise<SandboxRecord> {
    const { images, maximums } = this.#options;
    requireWithin(spec, maximums);
    const image = images.get(spec.image);
    if (image === undefined) throw new AppError("image_not_allowed");
    const name = this.#nameOf(spec.id);
    if (this.#creating.has(spec.id)) throw new AppError("unavailable");
    if (this.#creating.size >= maximums.sandboxes) {
      throw new AppError("too_many_sandboxes");
    }
    this.#creating.add(spec.id);
    try {
      const running = (await this.#containers()).length;
      if (running + this.#creating.size > maximums.sandboxes) {
        throw new AppError("too_many_sandboxes");
      }
      await this.#requireImage(image);
      const subnet = await this.#makeNetwork(name, spec.id);
      return await this.#startContainer(spec, image, name, subnet);
    } catch (error) {
      await this.#clear(name).catch((cause) =>
        this.#options.logger.warn({ cause, id: spec.id }, "clean-up is late"),
      );
      throw error;
    } finally {
      this.#creating.delete(spec.id);
    }
  }

  async list(): Promise<readonly SandboxRecord[]> {
    const records: SandboxRecord[] = [];
    for (const container of await this.#containers()) {
      const record = this.#recordOf(container);
      const isUp = container.State === RUNNING && record !== null;
      if (isUp && !this.#creating.has(record.id)) records.push(record);
    }
    return records;
  }

  async remove(id: string): Promise<void> {
    await this.#clear(this.#nameOf(id));
  }

  async *run(
    id: string,
    command: SandboxCommand,
    options: RunOptions = {},
  ): AsyncGenerator<Frame> {
    const execId = await this.#makeExec(id, command, options.stdin);
    const socket = await this.#engine.attach(execId);
    const stop = () => socket.destroy();
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted === true) stop();
    socket.on("error", () => undefined);
    void this.#feed(socket, options.stdin);
    try {
      for await (const { kind, bytes } of readFrames(socket)) {
        const isOutput =
          kind === FRAME_KIND.stdout || kind === FRAME_KIND.stderr;
        if (isOutput) yield { kind, bytes };
      }
      const exitCode = await this.#exitCodeOf(execId);
      yield { kind: FRAME_KIND.exit, exitCode };
    } finally {
      options.signal?.removeEventListener("abort", stop);
      socket.destroy();
    }
  }

  /** Clears what a crash or an expired sandbox left behind, and joins a gate that was made anew to every sandbox. */
  async tidy(): Promise<void> {
    const kept = new Set<string>();
    for (const container of await this.#containers()) {
      const id = container.Labels[LABEL.id];
      if (id === undefined || this.#creating.has(id)) continue;
      if (this.#isLive(container) || (await this.#isLiveNow(id))) {
        kept.add(this.#nameOf(id));
        continue;
      }
      this.#options.logger.info(
        { id },
        "removing a sandbox that has ended or was made another way",
      );
      await this.#clear(this.#nameOf(id));
    }
    await this.#tidyNetworks(kept);
  }

  #isLive(container: ContainerSummary): boolean {
    const record = this.#recordOf(container);
    if (container.State !== RUNNING || record === null) return false;
    return Date.parse(record.expiresAt) > Date.now();
  }

  /** A list can show a sandbox as half made when it has been finished since. */
  async #isLiveNow(id: string): Promise<boolean> {
    const containers = await this.#containers();
    return containers.some(
      (container) =>
        container.Labels[LABEL.id] === id && this.#isLive(container),
    );
  }

  async #tidyNetworks(kept: ReadonlySet<string>): Promise<void> {
    const gate = await this.#gateId();
    for (const network of await this.#networks()) {
      const id = network.Labels[LABEL.id];
      if (id === undefined || this.#creating.has(id)) continue;
      if (!kept.has(network.Name)) {
        const isMadeSince = (await this.#containers()).some(
          (container) => container.Labels[LABEL.id] === id,
        );
        if (!isMadeSince) await this.#clear(network.Name);
        continue;
      }
      const address = network.Labels[LABEL.gate];
      if (address === undefined) continue;
      const detail = await this.#engine
        .read<NetworkDetail>(`/networks/${network.Name}`)
        .catch(() => null);
      const isJoined = detail === null || gate in (detail.Containers ?? {});
      if (!isJoined) await this.#joinGate(network.Name, gate, address);
    }
  }

  async removeAll(): Promise<number> {
    const networks = await this.#networks();
    for (const network of networks) await this.#clear(network.Name);
    return networks.length;
  }

  #nameOf(id: string): string {
    return `${LABEL_PREFIX}-${this.#options.install}-${id}`;
  }

  #recordOf(container: ContainerSummary): SandboxRecord | null {
    const id = container.Labels[LABEL.id] ?? "";
    const network = container.NetworkSettings.Networks[this.#nameOf(id)];
    const address = network?.IPAMConfig?.IPv4Address;
    if (address === undefined) return null;
    // One made under another isolation is not held to be what the server now says it runs.
    if (container.Labels[LABEL.runtime] !== this.#options.dockerRuntime) {
      return null;
    }
    return recordFromLabels(container.Labels, address);
  }

  #filters(role?: string): Record<string, string> {
    const label = [`${LABEL.install}=${this.#options.install}`];
    if (role !== undefined) label.push(`${LABEL.role}=${role}`);
    return { filters: JSON.stringify({ label }) };
  }

  #containers(): Promise<ContainerSummary[]> {
    const query = { ...this.#filters(ROLE.sandbox), all: "true" };
    return this.#engine.read("/containers/json", query);
  }

  #networks(): Promise<NetworkSummary[]> {
    return this.#engine.read("/networks", this.#filters(ROLE.sandbox));
  }

  async #gateId(): Promise<string> {
    const [gate] = await this.#engine.read<ContainerSummary[]>(
      "/containers/json",
      this.#filters(ROLE.gate),
    );
    if (gate === undefined) throw new Error("The gate is not running");
    return gate.Id;
  }

  async #requireImage(image: string): Promise<void> {
    const path = `/images/${encodeURIComponent(image)}/json`;
    const inspect = () =>
      this.#engine.read<{ Config: { Volumes?: object | null } | null }>(path);
    try {
      const found = await inspect().catch(async (error) => {
        if (!hasStatus(error, HTTP_STATUS.notFound)) throw error;
        this.#options.logger.info({ image }, "pulling an image");
        await this.#engine.pull(image);
        return inspect();
      });
      if (Object.keys(found.Config?.Volumes ?? {}).length > 0) {
        throw new Error("The image declares a VOLUME, which has no size limit");
      }
    } catch (error) {
      this.#options.logger.error({ err: error, image }, "image not usable");
      throw new AppError("image_unavailable");
    }
  }

  /** One at a time, so two sandboxes never pick the same block. */
  #makeNetwork(name: string, id: string): Promise<Subnet> {
    const turn = this.#networkTurn.then(() => this.#takeSubnet(name, id));
    this.#networkTurn = turn.catch(() => undefined);
    return turn;
  }

  async #takeSubnet(name: string, id: string): Promise<Subnet> {
    const taken = new Set<string>();
    for (const network of await this.#networks()) {
      for (const { Subnet } of network.IPAM.Config) taken.add(Subnet);
    }
    for (const subnet of subnetsOf(this.#options.networkPool)) {
      if (taken.has(subnet.cidr)) continue;
      if (await this.#createNetwork(name, id, subnet)) {
        await this.#joinGate(name, await this.#gateId(), subnet.gate);
        return subnet;
      }
    }
    throw new Error("No subnet is free in SANDBOX_NETWORK_POOL");
  }

  /** `false` when another network on this host already covers the block. */
  async #createNetwork(
    name: string,
    id: string,
    subnet: Subnet,
  ): Promise<boolean> {
    const json = {
      Name: name,
      Driver: "bridge",
      Internal: true,
      EnableIPv6: false,
      IPAM: { Driver: "default", Config: [{ Subnet: subnet.cidr }] },
      Options: {
        "com.docker.network.bridge.gateway_mode_ipv4": "isolated",
        "com.docker.network.bridge.name": bridgeNameOf(id),
      },
      Labels: {
        [LABEL.install]: this.#options.install,
        [LABEL.role]: ROLE.sandbox,
        [LABEL.id]: id,
        [LABEL.gate]: subnet.gate,
      },
    };
    try {
      await this.#engine.call("POST", "/networks/create", { json });
      return true;
    } catch (error) {
      if (error instanceof DockerError && OVERLAP.test(error.message)) {
        return false;
      }
      throw error;
    }
  }

  async #joinGate(network: string, gate: string, address: string) {
    await this.#engine.call("POST", `/networks/${network}/connect`, {
      json: {
        Container: gate,
        EndpointConfig: { IPAMConfig: { IPv4Address: address } },
      },
    });
  }

  async #startContainer(
    spec: SandboxSpec,
    image: string,
    name: string,
    subnet: Subnet,
  ): Promise<SandboxRecord> {
    const createdAt = new Date();
    const { install, dockerRuntime } = this.#options;
    await this.#engine.call("POST", "/containers/create", {
      query: { name },
      json: containerConfig({
        spec,
        image,
        install,
        dockerRuntime,
        network: name,
        subnet,
        createdAt,
      }),
    });
    await this.#engine.call("POST", `/containers/${name}/start`);
    return recordOf(spec, createdAt, subnet.sandbox);
  }

  /** A container and its network share one name. */
  async #clear(name: string): Promise<void> {
    await this.#engine
      .call("DELETE", `/containers/${name}`, { query: { force: "true" } })
      .catch((error) => {
        const isGoing = hasStatus(
          error,
          HTTP_STATUS.notFound,
          HTTP_STATUS.conflict,
        );
        if (!isGoing) throw error;
      });
    await this.#removeNetwork(name);
  }

  async #leaveGate(network: string): Promise<void> {
    const gate = await this.#gateId().catch(() => null);
    if (gate === null) return;
    await this.#engine
      .call("POST", `/networks/${network}/disconnect`, {
        json: { Container: gate, Force: true },
      })
      .catch(() => undefined);
  }

  /** The gate and a container that is still going away can hold the network for a moment. */
  async #removeNetwork(name: string): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      await this.#leaveGate(name);
      try {
        return await ignoreMissing(
          this.#engine.call("DELETE", `/networks/${name}`),
        );
      } catch (error) {
        const isHeld = hasStatus(error, HTTP_STATUS.forbidden);
        if (!isHeld || attempt === NETWORK_REMOVE_ATTEMPTS) throw error;
        await sleep(NETWORK_REMOVE_PAUSE_MS);
      }
    }
  }

  async #makeExec(
    id: string,
    command: SandboxCommand,
    stdin: RunOptions["stdin"],
  ): Promise<string> {
    const json = {
      AttachStdin: stdin !== undefined,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Privileged: false,
      User: `${SANDBOX_UID}:${SANDBOX_UID}`,
      WorkingDir: WORKSPACE,
      Cmd: command.argv,
      Env: Object.entries(command.env).map(
        ([name, value]) => `${name}=${value}`,
      ),
    };
    try {
      const path = `/containers/${this.#nameOf(id)}/exec`;
      const made = await this.#engine.call("POST", path, { json });
      return (JSON.parse(made) as { Id: string }).Id;
    } catch (error) {
      if (hasStatus(error, HTTP_STATUS.notFound, HTTP_STATUS.conflict)) {
        throw new AppError("sandbox_not_found");
      }
      throw error;
    }
  }

  async #feed(socket: Socket, stdin: RunOptions["stdin"]): Promise<void> {
    if (stdin === undefined) return;
    try {
      for await (const chunk of stdin) {
        if (socket.destroyed) return;
        if (!socket.write(chunk)) await drained(socket);
      }
    } catch {
      socket.destroy();
      return;
    }
    socket.end();
  }

  /** The output can end a moment before the engine has noted the exit. `null` when the container went first. */
  async #exitCodeOf(execId: string): Promise<number | null> {
    for (let poll = 0; poll < EXIT_CODE_POLLS; poll += 1) {
      const state = await this.#engine
        .read<{ Running: boolean; ExitCode: number | null }>(
          `/exec/${execId}/json`,
        )
        .catch(() => null);
      if (state === null) return null;
      if (!state.Running) return state.ExitCode;
      await sleep(EXIT_CODE_POLL_MS);
    }
    return null;
  }
}
