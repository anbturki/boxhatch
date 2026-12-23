import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type ErrorCode, SandboxApiError } from "boxhatch";
import {
  API_URL,
  client,
  openPreview,
  previewRequest,
  SMALL,
  withSandbox,
} from "./stack.ts";

const refusedAs = (code: ErrorCode) => (error: unknown) =>
  error instanceof SandboxApiError && error.code === code;

/** Prints `open` when a TCP connection opens and `shut` when it does not. */
const probe = (host: string, port: number) => [
  "node",
  "-e",
  `const s=require("net").connect({host:"${host}",port:${port}});
   const end=(t)=>{console.log(t);process.exit()};
   s.on("connect",()=>end("open")).on("error",()=>end("shut"));setTimeout(()=>end("shut"),1500)`,
];

const fetchStatus = (url: string) => [
  "node",
  "-e",
  `fetch("${url}").then((r)=>console.log(r.status),()=>console.log("refused"))`,
];

const APP = `
const http = require("http");
const server = http.createServer((request, response) => {
  response.setHeader("set-cookie", ["mine=1", "wide=1; Domain=localhost"]);
  response.end(JSON.stringify(request.headers));
});
server.on("upgrade", (request, socket) => {
  if (request.url === "/no") return socket.end("HTTP/1.1 200 OK\\r\\ncontent-length: 2\\r\\n\\r\\nno");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nupgrade: echo\\r\\nconnection: Upgrade\\r\\n\\r\\n");
  socket.pipe(socket);
});
server.listen(3000);
`;

describe("the sandbox server", { concurrency: 3 }, () => {
  test("streams a command's output while it runs", () =>
    withSandbox({}, async ({ id }) => {
      const command = ["sh", "-c", "echo one; sleep 2; echo two >&2; exit 3"];
      const seen: string[] = [];
      let firstAt = 0;
      for await (const event of client.stream(id, { command })) {
        if (event.type === "started") continue;
        if (event.type === "exit") {
          assert.ok(Date.now() - firstAt > 1_000, "output came at the end");
          assert.deepEqual([event.exitCode, event.reason], [3, "exited"]);
          continue;
        }
        if (firstAt === 0) firstAt = Date.now();
        seen.push(`${event.type}:${event.text}`);
      }
      assert.deepEqual(seen, ["stdout:one\n", "stderr:two\n"]);
    }));

  test("ends a command when its time is up, with all it started", () =>
    withSandbox({}, async ({ id }) => {
      const command = ["sh", "-c", "sleep 98 & sleep 99"];
      const ran = await client.run(id, { command, timeoutSeconds: 1 });
      assert.equal(ran.reason, "timed_out");
      const left = await client.run(id, {
        command: ["sh", "-c", "cat /proc/[0-9]*/cmdline | tr '\\0' ' '"],
      });
      assert.doesNotMatch(left.stdout, /sleep 9[89]/);
    }));

  test("leaves no command behind that fights its own end", () =>
    withSandbox({}, async ({ id }) => {
      const command = ["sh", "-c", "while :; do kill -9 -1; done"];
      const ran = await client.run(id, { command, timeoutSeconds: 1 });
      assert.equal(ran.reason, "timed_out");
      const isThere = await client.get(id).then(
        () => true,
        () => false,
      );
      if (!isThere) return;
      const left = await client.run(id, {
        command: ["sh", "-c", "cat /proc/[0-9]*/cmdline | tr '\\0' ' '"],
      });
      assert.doesNotMatch(left.stdout, /kill -9/);
    }));

  test("keeps the sandbox when a caller leaves or a stray process holds the output", () =>
    withSandbox({}, async ({ id }) => {
      const chatty = ["sh", "-c", "while :; do echo chatty; done"];
      for await (const event of client.stream(id, { command: chatty })) {
        if (event.type === "stdout") break;
      }
      await assert.rejects(
        client.run(id, { command: chatty }, { maxOutput: 1_000 }),
        RangeError,
      );
      const much = ["sh", "-c", "head -c 20000000 /dev/zero | tr '\\0' x"];
      const slowly = client.stream(id, { command: much, timeoutSeconds: 1 });
      for await (const event of slowly) {
        if (event.type === "started") await sleep(8_000);
      }
      const stray = await client.run(id, {
        command: ["sh", "-c", "setsid sleep 97 & exec sleep 96"],
        timeoutSeconds: 1,
      });
      assert.equal(stray.reason, "timed_out");
      const left = await client.run(id, {
        command: ["sh", "-c", "cat /proc/[0-9]*/cmdline | tr '\\0' ' '"],
      });
      assert.match(left.stdout, /sleep 97/);
      assert.doesNotMatch(left.stdout, /sleep 96|do echo/);
    }));

  test("writes, reads, lists and deletes files", () =>
    withSandbox({}, async ({ id }) => {
      const bytes = crypto.getRandomValues(new Uint8Array(60_000));
      await client.writeFile(id, "/workspace/a b/data.bin", bytes);
      const back = await client.readFile(id, "/workspace/a b/data.bin");
      assert.deepEqual(back, bytes);
      const listed = await client.listDirectory(id, "/workspace");
      assert.deepEqual(listed, {
        entries: [{ name: "a b", kind: "directory" }],
        truncated: false,
      });
      await client.deleteFile(id, "/workspace/a b");
      await assert.rejects(
        client.readFile(id, "/workspace/a b/data.bin"),
        refusedAs("file_not_found"),
      );
      await assert.rejects(
        client.readFile(id, "/workspace/../etc/passwd"),
        refusedAs("path_not_allowed"),
      );
    }));

  test("shows a preview to a token holder alone, and hides the token from the app", () =>
    withSandbox({}, async ({ id }) => {
      await client.writeFile(id, "/workspace/app.js", APP);
      const app = await client.start(id, { command: ["node", "app.js"] });
      const { url, address, token } = await client.preview(id, { port: 3000 });
      const other = await client.preview(id, { port: 3001 });
      const auth = { "x-preview-token": token };
      let ready = await openPreview(address, auth);
      for (let tries = 0; ready.status === 502 && tries < 40; tries += 1) {
        await sleep(250);
        ready = await openPreview(address, auth);
      }
      assert.equal(ready.status, 200);
      assert.doesNotMatch(ready.body, /x-preview-token/);
      assert.deepEqual(ready.headers["set-cookie"], ["mine=1"]);

      assert.equal((await openPreview(address)).status, 401);
      const wrongPort = { "x-preview-token": other.token };
      assert.equal((await openPreview(address, wrongPort)).status, 401);

      const first = await openPreview(url);
      assert.deepEqual([first.status, first.headers.location], [303, "/"]);
      const cookie =
        (first.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
      const second = await openPreview(address, { cookie: `x=1; ${cookie}` });
      assert.equal(second.status, 200);
      assert.equal(JSON.parse(second.body).cookie, "x=1");

      const { origin } = new URL(address);
      const asked = async (headers: Record<string, string>) =>
        (await openPreview(address, { cookie, ...headers })).status;
      const neighbour = origin.replace("3000-", "3001-");
      assert.equal(await asked({ origin }), 200);
      assert.equal(await asked({ origin: neighbour }), 401);
      assert.equal(await asked({ "sec-fetch-site": "same-site" }), 401);
      const fromNeighbour = { cookie, origin: neighbour };
      assert.equal(await upgradeStatus(address, fromNeighbour), 401);

      assert.equal(await echoed(address, auth), "ping");
      assert.equal(await upgradeStatus(`${address}no`, auth), 502);
      assert.equal(await upgradeStatus(address, {}), 401);

      await client.kill(id, app.commandId);
      assert.equal((await openPreview(address, auth)).status, 502);
    }));

  test("keeps sandboxes from each other, the host and metadata", () =>
    withSandbox({}, ({ id }) =>
      withSandbox(
        { allowedHosts: ["example.com", "169.254.169.254.nip.io"] },
        async (other) => {
          const listen = [
            "node",
            "-e",
            "require('net').createServer().listen(4000)",
          ];
          await client.start(other.id, { command: listen });
          const own = await client.run(other.id, {
            command: ["hostname", "-I"],
          });
          const address = own.stdout.trim();
          assert.match(address, /^10\.213\./);
          await sleep(1_000);
          const run = async (from: string, command: string[]) =>
            (await client.run(from, { command })).stdout.trim();

          assert.equal(await run(other.id, probe("127.0.0.1", 4000)), "open");
          for (const [host, port] of [
            [address, 4000],
            ["169.254.169.254", 80],
            ["1.1.1.1", 443],
            ["172.17.0.1", 22],
          ] as const) {
            assert.equal(await run(id, probe(host, port)), "shut", host);
          }
          const lookup = `require("dns").lookup("example.com",(e)=>console.log(e?.code))`;
          assert.match(
            await run(id, ["node", "-e", lookup]),
            /EAI_AGAIN|ENOTFOUND/,
          );
          assert.equal(
            await run(id, fetchStatus("https://example.com")),
            "refused",
          );

          const tried = (url: string) => run(other.id, fetchStatus(url));
          assert.equal(await tried("https://example.com"), "200");
          assert.equal(await tried("https://example.org"), "refused");
          assert.notEqual(
            await tried("http://169.254.169.254.nip.io/latest/meta-data/"),
            "200",
          );
          assert.notEqual(await tried("http://169.254.169.254/"), "200");
        },
      ),
    ));

  test("runs as a plain user on a read-only system", () =>
    withSandbox({}, async ({ id }) => {
      const ran = await client.run(id, {
        command: [
          "sh",
          "-c",
          "id -u; touch /var/tmp/x 2>&1; grep CapEff /proc/self/status; ls /var/run/docker.sock 2>&1",
        ],
      });
      const keeper = await client.run(id, {
        command: [
          "sh",
          "-c",
          "for p in /proc/[0-9]*; do grep -qx sleep $p/comm && kill -STOP $(basename $p); done 2>&1",
        ],
      });
      assert.match(keeper.stdout + keeper.stderr, /not permitted/i);
      assert.match(ran.stdout, /^1000\n/);
      assert.match(ran.stdout, /Read-only file system/);
      assert.match(ran.stdout, /CapEff:\t0{16}/);
      assert.match(ran.stdout, /docker\.sock.*No such file/);
    }));

  test("holds a fork bomb and a full disk, and its neighbour goes on", () =>
    withSandbox({}, (neighbour) =>
      withSandbox({}, async ({ id }) => {
        const fill = ["dd", "if=/dev/zero", "of=/workspace/fill", "bs=1M"];
        const filled = await client.run(id, { command: fill });
        assert.match(filled.stderr, /No space left/);
        await assert.rejects(
          client.writeFile(id, "/workspace/more", "x".repeat(10_000)),
          refusedAs("disk_full"),
        );
        await client.deleteFile(id, "/workspace/fill");

        const bomb = ["sh", "-c", "bomb() { bomb | bomb & }; bomb; sleep 20"];
        const bombing = client
          .run(id, { command: bomb, timeoutSeconds: 4 })
          .catch(() => null);
        await sleep(2_000);
        const startedAt = Date.now();
        const calm = await client.run(neighbour.id, {
          command: ["echo", "ok"],
        });
        assert.equal(calm.stdout, "ok\n");
        assert.ok(Date.now() - startedAt < 5_000, "the neighbour was slow");
        await bombing;
        await client.remove(id).catch(refusedAs("sandbox_not_found"));
        await assert.rejects(client.get(id), refusedAs("sandbox_not_found"));
      }),
    ));

  test("removes a sandbox that is idle or too old, not one at work", async () => {
    const idle = await client.create({ ...SMALL, idleSeconds: 5 });
    const old = await client.create({ ...SMALL, lifetimeSeconds: 10 });
    const busy = await client.create({ ...SMALL, idleSeconds: 5 });
    const working = client.run(busy.id, { command: ["sleep", "9"] });
    const ending = client.run(old.id, { command: ["sleep", "60"] });
    await sleep(8_000);
    await assert.rejects(client.get(idle.id), refusedAs("sandbox_not_found"));
    assert.equal((await client.get(busy.id)).id, busy.id);
    assert.equal((await working).exitCode, 0);
    assert.notEqual((await ending).exitCode, 0);
    await assert.rejects(client.get(old.id), refusedAs("sandbox_not_found"));
    await client.remove(busy.id);
  });

  test("refuses a caller without a key, and more than it may give", async () => {
    assert.equal((await fetch(`${API_URL}/v1/sandboxes`)).status, 401);
    await assert.rejects(
      client.create({ memoryMb: 1_000_000 }),
      refusedAs("limit_exceeded"),
    );
    await assert.rejects(
      client.create({ image: "alpine:latest" }),
      refusedAs("image_not_allowed"),
    );
    await assert.rejects(
      client.create({ allowedHosts: ["10.0.0.1"] }),
      refusedAs("invalid_request"),
    );
  });
});

function upgrade(address: string, headers: Record<string, string>) {
  return previewRequest(address, {
    ...headers,
    connection: "Upgrade",
    upgrade: "echo",
  });
}

function echoed(address: string, headers: Record<string, string>) {
  return new Promise<string>((resolve, reject) => {
    upgrade(address, headers)
      .on("upgrade", (_response, socket) => {
        socket.write("ping");
        socket.once("data", (bytes) => {
          resolve(bytes.toString());
          socket.destroy();
        });
      })
      .on("error", reject)
      .end();
  });
}

function upgradeStatus(address: string, headers: Record<string, string>) {
  return new Promise<number | undefined>((resolve, reject) => {
    upgrade(address, headers)
      .on("response", (response) => {
        response.resume();
        resolve(response.statusCode);
      })
      .on("error", reject)
      .end();
  });
}
