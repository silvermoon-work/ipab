# @ipab/web-app-sdk

`0.1.0-rc.6` is a release candidate, not yet published. It adds the optional
`disconnectGraceMs` option to `RunWebAppOptions` for configuring the grace
period before closing after the last session disconnects. Node >=22.20.0 is
unchanged.

`0.1.0-rc.5` is published on the `rc` channel. It adds a mobile viewport and
permits local blob images/media in the author frame. Node >=22.20.0 is
unchanged.

`0.1.0-rc.4` is published and requires Node >=22.20.0 and adds graceful draining
of accepted replies for editable Open App completion. Explicit service ownership
remains available to the private Open SDK.

A small local browser bridge for **trusted Node IPAB Apps**. This is not a Node
sandbox and does not make an untrusted application safe. The browser author page
runs in an opaque `sandbox="allow-scripts allow-forms"` iframe; the framework
host never imports author modules. Only explicitly named backend methods are
exposed. `allow-forms` enables JavaScript-managed `submit` events and
`preventDefault()`; the iframe CSP retains `form-action 'none'` to prohibit
network form navigation.

An optional `renderFrontend({ signal }): Promise<string>` hook replaces only
`/frame/index.html` with dynamically rendered HTML (maximum 8 MiB, `no-store`).
It retains the opaque iframe and asset CSP; static assets remain immutable.
Failures produce HTTP 500 and a backend diagnostic. The default static path is
unchanged. [React Bundle viewers](../bundle-viewer) use this hook for content
SSR and hydration, rather than rendering only the host shell.

```ts
import { defineWebAppMethod, runWebApp } from "@ipab/web-app-sdk";

const text = {
  parse(value: unknown): string {
    if (typeof value !== "string") throw new Error("Expected text");
    return value;
  },
};

await runWebApp({
  context, // { appCid, readFile(rootCid, path, {signal}?) }
  frontendRoot: "resources/web",
  handlers: {
    greet: defineWebAppMethod({
      request: text,
      response: text,
      handle(input, { signal, emit }) {
        signal.throwIfAborted();
        emit("greeting", { name: input });
        return `Hello, ${input}!`;
      },
    }),
  },
});
```

The author browser entry is bundled locally with Vite using `base: "./"`:

```ts
import { connectWebApp } from "@ipab/web-app-sdk/browser";

const app = await connectWebApp();
const unsubscribe = app.onEvent(({ name, data }) => console.log(name, data));
const controller = new AbortController();
const greeting = await app.request("greet", "Ada", {
  signal: controller.signal,
});
// controller.abort() cancels only this call.
unsubscribe();
app.close();
```

Both runtime parsers are mandatory and run before/after the handler. The
`defineWebAppMethod` helper keeps handler input/output typed; responses and
events must be finite plain JSON. By default, transport permits at most 64 KiB,
4096 JSON nodes, 16 nesting levels, 32 outstanding calls/session and 32 live
sessions. Individual methods may opt into larger responses via
`maxResponseBytes` (up to 8 MiB) and `maxResponseNodes` (up to 65,536) while
keeping requests bounded to 64 KiB. Oversized method payloads return fixed
`RequestTooLarge` or `ResponseTooLarge` errors without exposing backend
exception text. Events are bounded to 64 queued messages and 64 KiB total. There
is no generic filesystem or CID proxy: Apps that serve dynamic images, media, or
downloads opt into `readResource` (exposed at `GET /resources/<path>` with
`Content-Security-Policy: default-src 'none'; sandbox` and streaming
backpressure), and browser frontends may request host-mediated attachment
downloads via `connection.download("/resources/...")`.

The author frame permits same-origin and `blob:` image and audio/video playback
so Apps can stream Bundle media via `readResource` or explicit handlers. It does
not permit remote media URLs, arbitrary fetches, workers or nested frames. The
host uses a device-width viewport so responsive layouts inside the opaque frame
receive the actual mobile width rather than a scaled desktop viewport.

`runWebApp` binds `127.0.0.1` at a random port and returns `Promise<void>`. Its
`onDiagnostic(message)` callback (default `console.error`) reports a URL
**waiting for frontend connection**, not a claim that the frontend rendered. By
default, the ready server launches that URL in the system browser using `open`
on macOS, `rundll32.exe` on Windows, or `xdg-open` on Linux. Set
`openBrowser: false` to disable launching programmatically. The framework also
recognises the reserved App argument `--no-open`: `ipab exec APP --no-open` (no
extra `--` is needed). This argument takes precedence over `openBrowser`,
including in existing Apps rebuilt with this framework. Launch failures report a
diagnostic with the URL and leave the server available for manual access; a
successful launcher exit does not prove the page rendered. An optional `signal`,
SIGINT or SIGTERM aborts active calls, closes HTTP connections and rejects with
`AbortError`; cleanup errors reject explicitly. The App owns its context and
must close it separately. Handlers must cooperate with the per-call abort
signal: uncooperative arbitrary Node work cannot be forcibly stopped.

Each host tab has an independent random session. The process stays alive before
the first handshake; after the last disconnect it allows three seconds for a
reconnecting tab, then closes. Polling renews a 30-second lease to clean up tabs
that disappear without a disconnect. Individual calls time out after 30 seconds.
Host pagehide and `app.close()` disconnect. A reloaded author iframe should
reload the host page too; a host grants only one port.

Optional service-owner hooks leave all defaults above unchanged:
`onListening(url)` runs after the listener is available (not after hydration);
`closeOnLastDisconnect: false` keeps the server alive after the last tab/lease;
`handleSignals: false` lets an enclosing owner manage process signals instead.
That owner must provide cancellation and await cleanup. The
[optional Open SDK](../open-sdk) uses these hooks so a browser tab cannot end an
independently useful MCP interface.

Only safe relative paths below the configured bundle frontend root are read.
`/frame/index.html` and relative `./assets/*` work without rewriting Vite
output. HTML, JavaScript, CSS, JSON, common raster images, icons and WOFF fonts
have explicit MIME types; other types are refused. CSP blocks remote resources,
arbitrary network calls, nested frames and workers; no CDN or remote fallback
exists. Static assets are immutable with `Access-Control-Allow-Origin: null` for
opaque module imports. The host API requires its exact Host and Origin plus a
non-simple secret custom header; it provides no API CORS/preflight permission.
The author talks only over a transferred MessagePort, not directly to HTTP.

Development: `pnpm --filter @ipab/web-app-sdk build`, `typecheck`, `test`, and
`test-coverage` use the shared runner/configuration. Tests cover actual HTTP,
browser port behavior and serialized framework code via Node VM. End-to-end
browser validation should open the reported host URL, wait for the author
handshake, call a handler, observe an event and cancellation, verify
opaque-frame module loading, then close the browser tab and await the server
lifecycle.
