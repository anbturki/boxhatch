# boxhatch

The setup command and the TypeScript client for [boxhatch](https://github.com/anbturki/boxhatch), a self-hosted server that runs code in isolated machines on your own Docker host. It has no dependencies.

Install the server with Docker. It asks for what it needs, and ends with the address and where the key is:

```sh
npx boxhatch@next setup
```

`npx boxhatch@next start`, `npx boxhatch@next stop` and `npx boxhatch@next uninstall` take the folder it made. Then, in your program's folder:

```sh
npm install boxhatch@next
```

```ts
import { createSandboxClient } from "boxhatch";

const sandboxes = createSandboxClient({
  url: "http://127.0.0.1:3891",
  apiKey: "...", // reaches every sandbox: keep it on a server
});

const { id } = await sandboxes.create({ image: "node", memoryMb: 512 });
const { stdout, exitCode } = await sandboxes.run(id, {
  command: ["node", "-e", "console.log(6 * 7)"],
});

const { commandId } = await sandboxes.start(id, { command: ["node", "app.js"] });
const { url } = await sandboxes.preview(id, { port: 3000 });

await sandboxes.kill(id, commandId);
await sandboxes.remove(id);
```

`run` keeps the output in memory and fails past 10 million characters; use `stream` for more, or set `maxOutput`. A refusal is a `SandboxApiError` with a stable `code`, such as `sandbox_not_found`.

Alpha: anything may change between versions.
