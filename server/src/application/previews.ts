import { createHmac, timingSafeEqual } from "node:crypto";
import type { Preview } from "boxhatch";
import { SECOND_MS } from "../constants.ts";
import { PREVIEW_QUERY } from "../product.ts";
import type { SandboxRecord } from "./sandbox-runtime.ts";

const TOKEN = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/;
const HOST = /^(\d{1,5})-(s[0-9a-f]{24})$/;
const MAX_PORT = 65_535;

export interface PreviewTarget {
  readonly id: string;
  readonly port: number;
}

/** Names previews and signs their tokens. A token opens one port of one sandbox until its time is up. */
export class Previews {
  readonly #secret: string;
  readonly #base: URL;

  constructor(secret: string, publicUrl: string) {
    this.#secret = secret;
    this.#base = new URL(publicUrl);
  }

  get isSecure(): boolean {
    return this.#base.protocol === "https:";
  }

  create(sandbox: SandboxRecord, port: number, seconds: number): Preview {
    const wanted = Date.now() + seconds * SECOND_MS;
    const ends = Math.min(wanted, Date.parse(sandbox.expiresAt));
    const expires = Math.floor(ends / SECOND_MS);
    const target = { id: sandbox.id, port };
    const token = `${expires}.${this.#sign(target, expires)}`;
    const url = new URL(this.#base);
    url.hostname = `${port}-${sandbox.id}.${this.#base.hostname}`;
    url.pathname = "/";
    const address = url.href;
    url.searchParams.set(PREVIEW_QUERY, token);
    return {
      url: url.href,
      address,
      token,
      expiresAt: new Date(expires * SECOND_MS).toISOString(),
    };
  }

  /** What a request's `Host` names, or `null` when it is no preview of this server. */
  targetOf(host: string | undefined): PreviewTarget | null {
    const name = (host ?? "").toLowerCase().replace(/:\d+$/, "");
    const suffix = `.${this.#base.hostname}`;
    if (!name.endsWith(suffix)) return null;
    const [, port, id] = HOST.exec(name.slice(0, -suffix.length)) ?? [];
    if (id === undefined) return null;
    const number = Number(port);
    return number >= 1 && number <= MAX_PORT ? { id, port: number } : null;
  }

  /** The seconds a token has left, or `null` for one that opens nothing here. */
  secondsLeft(target: PreviewTarget, token: string | undefined): number | null {
    const [, expires, signature] = TOKEN.exec(token ?? "") ?? [];
    if (expires === undefined || signature === undefined) return null;
    const expected = Buffer.from(this.#sign(target, Number(expires)));
    if (!timingSafeEqual(expected, Buffer.from(signature))) return null;
    const left = Number(expires) - Math.floor(Date.now() / SECOND_MS);
    return left > 0 ? left : null;
  }

  #sign({ id, port }: PreviewTarget, expires: number): string {
    return createHmac("sha256", this.#secret)
      .update(`preview:${id}:${port}:${expires}`)
      .digest("base64url");
  }
}
