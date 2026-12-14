# IPAB Web App Template (`web-app`)

Official project template for Layer 1 local Web Apps built with
`@ipab/web-app-sdk`.

## Render

```sh
ipab template render web-app my-web-app \
  --param webAppDependency=0.1.0-rc.0
```

Optional parameters:

- `description`: Package and bundle description (default `""`).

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
