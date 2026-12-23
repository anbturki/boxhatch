# HTTP API

The API listens on port 3891. Every path under `/v1` needs `Authorization: Bearer <key>`. Bodies are JSON unless said otherwise.

| Call | Does |
|---|---|
| `GET /v1/info` | Says how sandboxes are isolated, the images and the limits |
| `POST /v1/sandboxes` | Makes a sandbox: 201 |
| `GET /v1/sandboxes` | Lists all of them: `{"data": [...]}` |
| `GET /v1/sandboxes/{id}` | Reads one |
| `DELETE /v1/sandboxes/{id}` | Stops and removes one, its files too: 204 |
| `POST /v1/sandboxes/{id}/commands` | Runs a command |
| `DELETE /v1/sandboxes/{id}/commands/{commandId}` | Ends a command and the processes it started: 204 |
| `PUT /v1/sandboxes/{id}/files?path=` | Writes a file from the raw body and makes the folders on the way: 204 |
| `GET /v1/sandboxes/{id}/files?path=` | Reads a file as raw bytes |
| `DELETE /v1/sandboxes/{id}/files?path=` | Deletes a file, or a folder with all it holds: 204 |
| `GET /v1/sandboxes/{id}/directory?path=` | Lists a folder, up to 1000 entries |
| `POST /v1/sandboxes/{id}/previews` | Signs a preview of one port: 201 |

`GET /healthz` and `GET /readyz` need no key.

## Make a sandbox

Every field is optional. The defaults and maximums are [settings](configuration.md#what-a-sandbox-gets).

```json
{
  "image": "node",
  "cpus": 1,
  "memoryMb": 1024,
  "diskMb": 512,
  "maxProcesses": 256,
  "lifetimeSeconds": 3600,
  "idleSeconds": 600,
  "allowedHosts": ["registry.npmjs.org", "*.example.com", "example.com:8443"]
}
```

- `idleSeconds` counts from the last call, preview request or streamed command. A command in the background does not keep a sandbox alive.
- `allowedHosts` takes names, not addresses, up to 50. `*.example.com` covers every name below `example.com` and not `example.com` itself. Without a port, 80 and 443 are open.
- A name that leads to a private, loopback, link-local or metadata address is refused all the same.

The answer holds the same fields, with `id`, `createdAt` and `expiresAt`.

## Run a command

```json
{
  "command": ["sh", "-c", "npm ci && npm test"],
  "cwd": "/workspace",
  "env": { "CI": "1" },
  "timeoutSeconds": 120
}
```

`command` is a program and its arguments. There is no shell unless you name one.

The answer is one JSON object a line (`application/x-ndjson`), sent as things happen:

```json
{"type":"started","commandId":"17"}
{"type":"stdout","text":"added 12 packages\n"}
{"type":"stderr","text":"npm warn ...\n"}
{"type":"exit","exitCode":0,"reason":"exited"}
```

| `reason` | Means |
|---|---|
| `exited` | The command ended by itself, or was ended with `DELETE` |
| `timed_out` | Its time was up. Output you had not read by then may be missing |
| `sandbox_ended` | The sandbox went away, or the server lost touch with the command, which may then still run. `exitCode` is `null` |

An answer that stops with no `exit` line was cut off. Closing the connection ends the command. A command that cannot be ended within five seconds takes the sandbox with it. The answer also ends when a process that detached itself still holds the output.

With `"background": true` the answer comes at once, with status 202, and the command runs on. It takes no `timeoutSeconds`.

```json
{ "commandId": "23", "logPath": "/tmp/commands/23.log" }
```

## Files

Paths are absolute, in `/workspace` or `/tmp`, with no `.` or `..` in them. A `PUT` needs a `Content-Length`, and appears in its place only when it is complete.

A folder's listing:

```json
{ "entries": [{ "name": "app.js", "kind": "file" }], "truncated": false }
```

`kind` is `file`, `directory`, `symlink` or `other`.

## Previews

```json
{ "port": 3000, "expiresInSeconds": 600 }
```

```json
{
  "url": "http://3000-s0123456789abcdef01234567.localhost:3892/?preview_token=...",
  "address": "http://3000-s0123456789abcdef01234567.localhost:3892/",
  "token": "...",
  "expiresAt": "2026-01-01T00:10:00.000Z"
}
```

- `url` opens the preview in a browser: the token moves to a cookie and leaves the address. Anyone who has the `url` can open it until it expires.
- A program sends the token in the header `x-preview-token` to `address`.
- A token opens one port of one sandbox, and can only end by its time or with the sandbox.
- What listens inside must accept connections from the network: listen on `0.0.0.0`, not on `127.0.0.1`.
- WebSockets work. The app sees `Host: localhost:<port>`, and the public name in `x-forwarded-host`. The server takes the token out of what the app receives.
- A `Set-Cookie` for a wider domain is dropped, and so is `Clear-Site-Data`. A script in the page can still set a cookie for the whole domain, so give previews a domain of their own.
- A page of one preview cannot use another's cookie: requests from other pages are refused, save for opening the preview.

## Refusals

A refusal is a problem document ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)). Act on `code`; the wording of `detail` may change.

```json
{ "type": "about:blank", "title": "limit_exceeded", "status": 400, "code": "limit_exceeded", "detail": "memoryMb may be 2048 at most" }
```

| `code` | Status |
|---|---|
| `invalid_request`, `path_not_allowed`, `limit_exceeded`, `image_not_allowed` | 400 |
| `unauthorized`, `preview_token_invalid` | 401 |
| `not_found`, `sandbox_not_found`, `command_not_found`, `file_not_found` | 404 |
| `not_a_file`, `write_failed` | 409 |
| `length_required` | 411 |
| `body_too_large` | 413 |
| `too_many_sandboxes`, `too_many_commands` | 429 |
| `preview_unreachable` | 502 |
| `image_unavailable`, `unavailable` | 503 |
| `disk_full` | 507 |

Every answer of the API carries an `x-request-id`, which the server's log repeats when a call fails.
