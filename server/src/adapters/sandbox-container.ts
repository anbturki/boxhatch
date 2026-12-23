import type {
  SandboxRecord,
  SandboxSpec,
} from "../application/sandbox-runtime.ts";
import { sandboxSpecSchema } from "../application/sandbox-spec.ts";
import {
  MEBIBYTE,
  PROXY_PORT,
  SANDBOX_UID,
  SECOND_MS,
  TEMP,
  TEMP_SHARE,
  WORKSPACE,
} from "../constants.ts";
import { LABEL_PREFIX } from "../product.ts";
import type { Subnet } from "./subnets.ts";

export const LABEL = {
  install: `${LABEL_PREFIX}.install`,
  role: `${LABEL_PREFIX}.role`,
  id: `${LABEL_PREFIX}.id`,
  spec: `${LABEL_PREFIX}.spec`,
  createdAt: `${LABEL_PREFIX}.created-at`,
  runtime: `${LABEL_PREFIX}.runtime`,
  gate: `${LABEL_PREFIX}.gate-address`,
} as const;

export const ROLE = { sandbox: "sandbox", gate: "gate" } as const;

const NANO = 1_000_000_000;
const SHARED_MEMORY_MB = 16;
const OPEN_FILES = 4_096;
/** The user of the process whose end is the sandbox's end. Commands run as another, so none can hold it back. */
const KEEPER_UID = 65_534;
/** Docker's resolver leaves out its own address, so a query is forwarded to nobody. */
const NO_RESOLVER = "127.0.0.11";
/** Under memory pressure on the host a sandbox goes before the host's own programs. */
const OOM_SCORE = 500;

export type Labels = Readonly<Record<string, string | undefined>>;

function tmpfs(sizeMb: number): string {
  const owner = `uid=${SANDBOX_UID},gid=${SANDBOX_UID},mode=0700`;
  return `rw,nosuid,nodev,size=${sizeMb}m,${owner}`;
}

function environmentOf(spec: SandboxSpec, subnet: Subnet): string[] {
  const home = [`HOME=${WORKSPACE}`];
  if (spec.allowedHosts.length === 0) return home;
  const proxy = `http://${subnet.gate}:${PROXY_PORT}`;
  const local = "localhost,127.0.0.1";
  return [
    ...home,
    `HTTP_PROXY=${proxy}`,
    `HTTPS_PROXY=${proxy}`,
    `NO_PROXY=${local}`,
    `http_proxy=${proxy}`,
    `https_proxy=${proxy}`,
    `no_proxy=${local}`,
    "NODE_USE_ENV_PROXY=1",
  ];
}

export interface ContainerPlan {
  readonly spec: SandboxSpec;
  readonly image: string;
  readonly install: string;
  readonly dockerRuntime: string;
  readonly network: string;
  readonly subnet: Subnet;
  readonly createdAt: Date;
}

/** Everything that holds a sandbox in is set here, and none of it comes from a caller but the numbers. */
export function containerConfig(plan: ContainerPlan) {
  const { spec, subnet } = plan;
  const memory = spec.limits.memoryMb * MEBIBYTE;
  const tempMb = Math.ceil(spec.limits.diskMb / TEMP_SHARE);
  return {
    Image: plan.image,
    Hostname: "sandbox",
    User: `${KEEPER_UID}:${KEEPER_UID}`,
    WorkingDir: "/",
    Env: environmentOf(spec, subnet),
    Entrypoint: ["sleep"],
    Cmd: [String(spec.lifetimeSeconds)],
    Healthcheck: { Test: ["NONE"] },
    Labels: {
      [LABEL.install]: plan.install,
      [LABEL.role]: ROLE.sandbox,
      [LABEL.id]: spec.id,
      [LABEL.spec]: JSON.stringify(spec),
      [LABEL.runtime]: plan.dockerRuntime,
      [LABEL.createdAt]: plan.createdAt.toISOString(),
    },
    HostConfig: {
      Runtime: plan.dockerRuntime,
      NetworkMode: plan.network,
      Init: true,
      AutoRemove: true,
      ReadonlyRootfs: true,
      Privileged: false,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      IpcMode: "private",
      CgroupnsMode: "private",
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: Math.round(spec.limits.cpus * NANO),
      PidsLimit: spec.limits.maxProcesses,
      OomScoreAdj: OOM_SCORE,
      ShmSize: SHARED_MEMORY_MB * MEBIBYTE,
      Tmpfs: { [WORKSPACE]: tmpfs(spec.limits.diskMb), [TEMP]: tmpfs(tempMb) },
      Ulimits: [
        { Name: "nofile", Soft: OPEN_FILES, Hard: OPEN_FILES },
        { Name: "core", Soft: 0, Hard: 0 },
      ],
      LogConfig: { Type: "none" },
      Dns: [NO_RESOLVER],
    },
    NetworkingConfig: {
      EndpointsConfig: {
        [plan.network]: { IPAMConfig: { IPv4Address: subnet.sandbox } },
      },
    },
  };
}

export function recordOf(
  spec: SandboxSpec,
  createdAt: Date,
  address: string,
): SandboxRecord {
  const expires = createdAt.getTime() + spec.lifetimeSeconds * SECOND_MS;
  return {
    ...spec,
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(expires).toISOString(),
    address,
  };
}

/** `null` for a container whose labels are not ours to read. */
export function recordFromLabels(
  labels: Labels,
  address: string,
): SandboxRecord | null {
  const createdAt = new Date(labels[LABEL.createdAt] ?? "");
  if (Number.isNaN(createdAt.getTime())) return null;
  try {
    const spec = sandboxSpecSchema.parse(JSON.parse(labels[LABEL.spec] ?? ""));
    return recordOf(spec, createdAt, address);
  } catch {
    return null;
  }
}
