# boxhatch client

The TypeScript client for [boxhatch](https://github.com/anbturki/boxhatch), a self-hosted server that runs code in isolated machines on your own Docker host. It has no dependencies.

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
