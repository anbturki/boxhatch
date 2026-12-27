# Configuration

Everything is an environment variable, read once at start. A wrong value stops the part that reads it, with its name. With `compose.yaml`, put them in `.env`, in the folder that `npx boxhatch@next setup` made, and run `npx boxhatch@next start` with that folder.

## Required

| Variable | What it is |
|---|---|
| `SANDBOX_API_KEYS` | `name=key` entries, separated by commas. A key is at least 32 characters. Names appear in logs, keys never do. `compose.yaml` fills it from `SANDBOX_API_KEY` |
| `SANDBOX_SIGNING_SECRET` | Signs preview tokens, at least 32 characters. A new value ends every preview link |

To rotate a key, set `SANDBOX_API_KEYS` to both, such as `old=...,new=...`, move your callers, then remove the old. When it is set, `SANDBOX_API_KEY` is not read.

## Isolation

Read by `driver`.

| Variable | Default | What it is |
|---|---|---|
| `SANDBOX_ISOLATION` | `gvisor` | `gvisor` or `container`. See [what each gives](../README.md#what-keeps-the-code-in). With `gvisor`, the driver does not start when Docker lacks the runtime |
| `SANDBOX_GVISOR_RUNTIME` | `runsc` | The name gVisor has in Docker's settings |
| `SANDBOX_NETWORK_POOL` | `10.213.0.0/16` | A private range, /16 to /24, of which each sandbox takes eight addresses. Change it when your own network uses this one |
| `SANDBOX_DENIED_ADDRESSES` | none | Public ranges no sandbox may reach, separated by commas, such as this host's own `203.0.113.7/32`. Read by `gate`. Private ranges are always refused |
| `SANDBOX_SERVER_IMAGE` | `boxhatch:local`, built from this folder | The image all three parts run. Read by `compose.yaml`; see [Running it](../README.md#running-it) |
| `SANDBOX_INSTALL` | `default` | Tells apart two copies of this server on one Docker host. Lowercase letters, digits and hyphens |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | The host's Docker socket, mounted into `driver` |

## Images

| Variable | Default | What it is |
|---|---|---|
| `SANDBOX_IMAGES` | `node` (24) and `python` (3.14) | `name=image` entries, separated by commas. Callers choose by name, and get the first one when they choose none |

An image needs a shell and the usual small tools (`sleep`, `cat`, `head`, `mkdir`, `mv`, `rm`), as nearly every one has. Write its tag or, better, its digest. An image that declares a `VOLUME` is refused, since Docker sets no size limit on one. Pull a private image on the host yourself: the server holds no registry password.

## What a sandbox gets

A caller's number wins over the default, and may not go over the maximum. Both `server` and `driver` read the maximums; `compose.yaml` gives them the same ones.

| | Default | Maximum |
|---|---|---|
| CPUs | `SANDBOX_DEFAULT_CPUS` 1 | `SANDBOX_MAX_CPUS` 2 |
| Memory in MiB, files included | `SANDBOX_DEFAULT_MEMORY_MB` 1024 | `SANDBOX_MAX_MEMORY_MB` 2048 |
| Size of `/workspace` in MiB. `/tmp` gets a quarter as much on top | `SANDBOX_DEFAULT_DISK_MB` 512 | `SANDBOX_MAX_DISK_MB` 1024 |
| Processes and threads | `SANDBOX_DEFAULT_PROCESSES` 256 | `SANDBOX_MAX_PROCESSES` 512 |
| Seconds until it is removed | `SANDBOX_DEFAULT_LIFETIME_SECONDS` 3600 | `SANDBOX_MAX_LIFETIME_SECONDS` 86400 |
| Seconds with no use until it is removed | `SANDBOX_DEFAULT_IDLE_SECONDS` 600 | none |
| Seconds a command may run | `SANDBOX_DEFAULT_COMMAND_SECONDS` 300 | the sandbox's lifetime |

| Variable | Default | What it is |
|---|---|---|
| `SANDBOX_MAX_SANDBOXES` | 10 | How many run at once. Size the host for this many times the largest memory. Above 16, raise `UV_THREADPOOL_SIZE` of `gate`, in `compose.yaml`, to eight times this number, so that slow names in one sandbox hold back no other |
| `SANDBOX_MAX_COMMANDS` | 16 | How many calls one sandbox serves at once |
| `SANDBOX_MAX_FILE_MB` | 32 | The largest file a call writes |

## Previews

| Variable | Default | What it is |
|---|---|---|
| `SANDBOX_PREVIEW_URL` | `http://localhost:3892` | Where browsers reach the preview port. A preview's address puts `<port>-<sandbox id>.` in front of the host, so that name needs a wildcard DNS record and certificate. Use `https` on any name but `localhost`: only then does a browser tell the server which page a request comes from |
| `SANDBOX_PREVIEW_TTL_SECONDS` | 3600 | How long a preview token works when the caller does not say |

## Ports and logs

| Variable | Default | What it is |
|---|---|---|
| `SANDBOX_PORT`, `SANDBOX_PREVIEW_PORT` | 3891, 3892 | The host's ports in `compose.yaml`, on `127.0.0.1` |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent`. Logs are JSON lines. They name the sandbox and the key's name, never a command, a file or a token |

## Health

`GET /healthz` answers when `server` is up. `GET /readyz` answers 200 when `driver` and `gate` answered in the last 20 seconds.
