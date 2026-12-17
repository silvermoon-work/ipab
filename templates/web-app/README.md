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

## Graceful Shutdown

`runWebApp` automatically wires IPAB graceful shutdown negotiation, draining
in-flight `/call` requests and closing the local HTTP server cleanly on Windows
and POSIX. Pass an optional `onShutdownRequest` callback to
`runWebApp({ frontendRoot, handlers, onShutdownRequest })` to customize shutdown
decisions or run extra cleanup before exit.
