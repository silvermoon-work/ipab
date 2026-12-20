# IPAB Web App Template (`web-app`)

Official project template for Layer 1 local Web Apps built with
`@ipab/web-app-sdk`.

## Render

```sh
ipab template render web-app my-web-app
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `webAppDependency`: `@ipab/web-app-sdk` dependency version (default defined in
  `template.yaml`, synced with `apps/cli/template-sdk-versions.json`).
- `cliDependency`: `@ipab/cli` devDependency version (default defined in
  `template.yaml`).

## Build

```sh
cd my-web-app
pnpm install
pnpm typecheck
pnpm build
```

## Managed Exec Readiness & Browser Ownership

`src/server/main.ts` passes `openBrowser: false` to `runWebApp` and uses
`onListening` to validate the canonical `http://127.0.0.1:<port>/` listener,
announce `{ port }` via the one-shot `ipab.web/v1` channel
(`globalThis.ipab.openChannel`), and close the channel handle after host
acknowledgement.

The IPAB host owns browser opening: `ipab exec <App>` returns the live session
with canonical `webUrl` and opens the browser once unless `--no-browser` is
passed; MCP/HTTP `session_exec` opens the browser only when `openBrowser: true`
is explicitly requested. If readiness announcement fails, the App aborts and
closes its local HTTP server and exits with a non-zero status.

## Graceful Shutdown

`runWebApp` automatically wires IPAB graceful shutdown negotiation, draining
in-flight `/call` requests and closing the local HTTP server cleanly on Windows
and POSIX. Pass an optional `onShutdownRequest` callback to
`runWebApp({ frontendRoot, handlers, onShutdownRequest })` to customize shutdown
decisions or run extra cleanup before exit.
