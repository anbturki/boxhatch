# boxhatch

A self-hosted server that starts isolated Linux machines on your own Docker host, for running code you did not write.

- **Commands** with their output streamed as it comes, or left running in the background
- **Files**: write, read, list and delete
- **Previews**: a web address for whatever listens inside, each with its own access token
- **Limits** on CPU, memory, disk, processes, lifetime and idle time
- **No way out** unless you allow a host by name; private and metadata addresses never answer
- **Isolation by [gVisor](https://gvisor.dev)**, which keeps the code away from the host's kernel

**Status: alpha.** Anything may change between versions.

**Not proven yet:**

- **Previews in browsers other than Chromium.** Pages, forms, WebSockets and the refusal of a neighbour's requests were tried by hand in Chromium, on `localhost` only. Firefox, Safari, and previews over HTTPS on a real domain were not tried.
- **[The firewall rule](#running-it) beyond Ubuntu 24.04.** It was tested there with this server, not beside other firewall tools such as ufw or firewalld.

## Quickstart

You need Docker Engine 28 or later with Compose, and Node.js 22 or later for the command.

```bash
npx boxhatch@next setup
```

It asks for a folder, a port and the address previews get names below, and Enter takes the default of each. If your Docker has gVisor it uses that. If not, it says so and takes plain containers, which are enough for a try and not for code you distrust. Then it downloads the image, starts the server, waits until it is healthy, and shows the address and where the key is.

It writes nothing until the last answer, and never into a folder that has files. The keys it makes are in `.env` in that folder, which only you can read and git ignores. With `--yes` it asks nothing and takes the defaults. `npx boxhatch@next setup --help` lists a flag for each answer, which can also be in a file.

Load the key into your terminal.

```bash
. ./boxhatch/.env && API=$SANDBOX_URL/v1/sandboxes && AUTH="authorization: Bearer $SANDBOX_API_KEY"
```

Make a sandbox. The first one waits while its image is pulled.

```bash
ID=$(curl -s $API -H "$AUTH" -H 'content-type: application/json' -d '{"image":"node"}' | sed -E 's/.*"id":"([^"]+)".*/\1/') && echo "$ID"
```

Run a command. Each line arrives when it is printed.

```bash
curl -sN $API/$ID/commands -H "$AUTH" -H 'content-type: application/json' -d '{"command":["sh","-c","for n in 1 2 3; do echo $n; sleep 1; done"]}'
```

Write a small web server into it, and start that in the background.

```bash
curl -s -X PUT "$API/$ID/files?path=/workspace/app.js" -H "$AUTH" --data-binary 'require("http").createServer((q, r) => r.end("Hello from inside\n")).listen(3000)'
```

```bash
curl -s $API/$ID/commands -H "$AUTH" -H 'content-type: application/json' -d '{"command":["node","app.js"],"background":true}'
```

Ask for a preview of port 3000. Open the `url` in the answer in Chrome.

```bash
curl -s $API/$ID/previews -H "$AUTH" -H 'content-type: application/json' -d '{"port":3000}'
```

The same address without its token is refused with 401.

```bash
curl -s http://3000-$ID.localhost:3892/
```

This stops the server and keeps the folder with its keys. It deletes every sandbox and its files, so it asks first when there are any; `--yes` does not. `npx boxhatch@next start boxhatch` starts the server again, and takes a change in `.env`.

```bash
npx boxhatch@next stop boxhatch
```

This removes everything it made. It asks first; `--yes` does not.

```bash
npx boxhatch@next uninstall boxhatch
```

## Client

Install the client with `npm install boxhatch@next`. It has no dependencies.

```ts
import { createSandboxClient } from "boxhatch";

const sandboxes = createSandboxClient({
  url: "http://127.0.0.1:3891",
  apiKey: "...", // reaches every sandbox: keep it on a server
});

const { id } = await sandboxes.create({
  image: "python",
  memoryMb: 512,
  allowedHosts: ["pypi.org", "files.pythonhosted.org"],
});

await sandboxes.writeFile(id, "/workspace/main.py", "print(6 * 7)");

for await (const event of sandboxes.stream(id, { command: ["python", "main.py"] })) {
  if (event.type === "stdout") process.stdout.write(event.text);
}

await sandboxes.remove(id);
```

## What keeps the code in

The server says at start, and at `GET /v1/info`, which of the two it runs with. It never falls back from the first to the second by itself.

| `SANDBOX_ISOLATION` | What the code talks to | Use it for |
|---|---|---|
| `gvisor` (default) | A second kernel, written in Go, that runs as an unprivileged program. Few calls reach the host's own kernel | Code you do not trust |
| `container` | The host's kernel itself, behind namespaces, no capabilities and Docker's seccomp filter. A kernel bug is a way out, and all sandboxes share the kernel's limits for one user | Your own code, or a try |

gVisor is not a virtual machine, and no shared computer hides every side channel. If the code may be written to attack you, give this server a host of its own.

In both cases a sandbox:

- runs as an unprivileged user with no capabilities, on a read-only system, and cannot gain rights
- has a private network with nothing on it but the gate, and no route to the host or to another sandbox. See [the firewall rule](#running-it) for what Linux still lets through
- reaches the internet only through the gate, and only the hosts and ports you listed when you made it
- never holds the API key, the signing secret or the Docker socket

### The parts

| Part | Does | Holds |
|---|---|---|
| `server` | the API and the previews | your keys; no Docker socket |
| `driver` | makes and removes sandboxes | the Docker socket, and no network |
| `gate` | the only neighbour a sandbox has: its way out, and the way in to a preview | nothing |

The Docker socket is the same as root on the host. Only `driver` has it. It takes a short list of requests from `server` over a Unix socket and applies the maximum limits itself.

## Good to know

- Files live in memory, count towards `memoryMb`, and are gone with the sandbox. There are no snapshots.
- The host's own public address counts as the internet. If you allow names somebody else controls, list it in `SANDBOX_DENIED_ADDRESSES`.
- An allowed host is checked by the name the program asks for. A large shared network may serve other sites behind a name you allowed.
- Only programs that honour `HTTP_PROXY` and `HTTPS_PROXY` get out. The server sets both. UDP and DNS do not leave. An allowed host and port takes any TCP that asks the proxy for it.
- A command that ends, or is ended, takes its process group with it. A process that detached itself stays until the sandbox goes.
- A command in the background does not count as use: a sandbox nobody calls or previews goes after `idleSeconds`.
- A sandbox made under another `SANDBOX_ISOLATION` is removed at the next start.
- Sandboxes outlive a restart of the server. Each removes itself at the end of its lifetime, even when the server is down.
- Under gVisor, `maxProcesses` counts gVisor's own threads too, so leave it room.

## Running it

- The setup runs the published image, for amd64 and arm64. `SANDBOX_SERVER_IMAGE` in `.env` names its version. Without that line, `compose.yaml` in this repository builds the server from source.
- Close the one gap Docker leaves on some Linux hosts. If `sysctl net.ipv4.conf.all.rp_filter` says 0, the host may accept UDP packets that a sandbox sends to it, under either isolation, and a service on the host can get them. Answers do not normally come back, and no TCP connection opens. With 1 or 2, as Ubuntu sets it, the kernel drops the packets. This rule drops them whatever the setting; keep it across restarts:

  ```sh
  sudo iptables -I INPUT -i sbx+ -j DROP
  ```

- [Install gVisor](https://gvisor.dev/docs/user_guide/install/) on the host for code you do not trust.
- Every setting is in [docs/configuration.md](docs/configuration.md), every call in [docs/http.md](docs/http.md).
- Put a reverse proxy with TLS in front of the API and of the previews. Previews need a wildcard name on a registered domain of their own, such as `*.example-previews.com`, never below your app's domain: a page in a preview can set cookies for the whole domain it is on.
- One key reaches every sandbox. Decide in your own app which user may use which sandbox.
- One server runs on one Docker host.

## When to use something else

| Look at | When you want |
|---|---|
| [OpenSandbox](https://github.com/opensandbox-group/OpenSandbox) | Kubernetes, many hosts, clients in several languages, or a browser and a desktop inside |
| [E2B](https://github.com/e2b-dev/runtime) | a Firecracker virtual machine per sandbox, pause, resume and snapshots, as a service or on your own Linux host with KVM |
| [microsandbox](https://github.com/superradcompany/microsandbox) | small virtual machines started from your own program, with no server |
| A hosted service, such as E2B, [Daytona](https://www.daytona.io) or [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) | nobody on your side to run and patch a host |

All of them are older and more widely used than this one. This server fits when you have one Docker host and want a small thing you can read: three processes, no database, no cluster.

## Development

You need [Bun](https://bun.com), Node.js 24 and Docker.

```bash
bun install
```

```bash
bun run lint && bun run typecheck
```

Run the server from this folder, built from the source. The script writes the keys to `.env`:

```bash
sh scripts/setup.sh
```

```bash
docker compose up -d --build --wait
```

Remove it again. The first line takes away the sandboxes, which Compose does not know about.

```bash
docker compose exec driver node server/src/driver/main.ts remove-all
```

```bash
docker compose down -v
```

This starts its own containers on ports 3896 and 3897, runs the end-to-end tests and removes them:

```bash
bun run test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE).
