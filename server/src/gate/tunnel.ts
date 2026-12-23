import { connect, type Socket } from "node:net";
import { HTTP_STATUS, SECOND_MS } from "../constants.ts";

const CONNECT_TIMEOUT_MS = 10 * SECOND_MS;
const IDLE_TIMEOUT_MS = 600 * SECOND_MS;

const REASONS: Readonly<Record<number, string>> = {
  [HTTP_STATUS.forbidden]: "Forbidden",
  [HTTP_STATUS.notFound]: "Not Found",
  [HTTP_STATUS.tooMany]: "Too Many Requests",
  [HTTP_STATUS.badGateway]: "Bad Gateway",
};

export function refuseTunnel(client: Socket, status: number): void {
  client.write(
    `HTTP/1.1 ${status} ${REASONS[status] ?? "Refused"}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`,
  );
  client.destroySoon();
}

export function dial(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    const late = () => socket.destroy(new Error("No answer in time"));
    socket.setTimeout(CONNECT_TIMEOUT_MS, late);
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.off("timeout", late);
      socket.setTimeout(0);
      resolve(socket);
    });
  });
}

/** Answers a CONNECT and passes bytes both ways until either side ends. */
export function joinTunnel(client: Socket, upstream: Socket, head: Buffer) {
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length > 0) upstream.write(head);
  client.pipe(upstream);
  upstream.pipe(client);
  for (const [one, other] of [
    [client, upstream],
    [upstream, client],
  ] as const) {
    one.setTimeout(IDLE_TIMEOUT_MS, () => one.destroy());
    one.on("error", () => other.destroy());
    one.on("close", () => other.destroy());
  }
}
