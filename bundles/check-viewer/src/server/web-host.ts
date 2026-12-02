import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createElement, type ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { canonicalJson } from "@ipab/bundle/data";
import { executeCheckFromSource } from "./runner.js";
import {
  loadCheckBundle,
  readStreamBytes,
  resolveCheckSource,
  type CheckAppHostContext,
  type CheckBundleSource,
} from "./source.js";
import type { CheckRunResponse } from "../shared/types.js";

const VIEWER_MARKER = "<!--ipab:viewer-->";
const STATE_MARKER = "<!--ipab:state-->";
const IDENTIFIER_PREFIX = "ipab-viewer-";
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const CALL_TIMEOUT_MS = 120_000;

const mimeTypes: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
};

function safeAssetPath(path: string): string {
  if (
    !path ||
    path
      .split("/")
      .some((part) => !/^[a-zA-Z0-9_@.-]+$/.test(part) || part.startsWith("."))
  )
    throw new Error("Invalid asset path");
  return path;
}

function escapeState(source: string): string {
  return source
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

function hostPage(secret: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>IPAB Check App</title></head>
<body><iframe title="Web App" sandbox="allow-scripts allow-forms" src="/frame/index.html" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>
<script nonce="${secret}">
const frame = document.querySelector("iframe");
let port, session, stopped = false;
async function post(path, data) {
  const response = await fetch(path, {method:"POST",headers:{"Content-Type":"application/json","X-IPAB-Web":"${secret}"},body:JSON.stringify(data),keepalive:path==="/disconnect"});
  if(!response.ok) throw Error("Bridge unavailable");
  return response.json();
}
function disconnect() {
  if(stopped) return;
  stopped=true;
  if(port) { port.postMessage({type:"closed"}); port.close(); }
  if(session) void post("/disconnect",{session}).catch(()=>{});
}
window.addEventListener("pagehide",disconnect);
window.addEventListener("message", async event => {
  if(event.source!==frame.contentWindow || event.origin!=="null" || event.data!=="ipab:connect" || port || stopped) return;
  const channel=new MessageChannel();
  port=channel.port1;
  try {
    session=(await post("/session",{})).session;
    if(stopped) { void post("/disconnect",{session}).catch(()=>{}); return; }
    port.onmessage=async ({data}) => {
      try {
        if(data && data.type==="close") { disconnect(); return; }
        const result=await post(data && data.type==="cancel"?"/cancel":"/call",{...data,session});
        if(result.type) port.postMessage(result);
      } catch { disconnect(); }
    };
    port.start();
    frame.contentWindow.postMessage("ipab:port","*",[channel.port2]);
    while(!stopped) {
      const result=await post("/poll",{session});
      for(const event of result.events) port.postMessage(event);
    }
  } catch { disconnect(); }
});
</script></body></html>`;
}

function openBrowser(url: string, diagnostic: (message: string) => void): void {
  const [command, args] =
    process.platform === "win32"
      ? (["rundll32.exe", ["url.dll,FileProtocolHandler", url]] as const)
      : process.platform === "darwin"
        ? (["open", [url]] as const)
        : (["xdg-open", [url]] as const);
  const child = spawn(command, args, { stdio: "ignore", shell: false });
  child.once("error", (error) => {
    diagnostic(
      `Could not open browser: ${error.message}. Open ${url} manually.`,
    );
  });
  child.once("exit", (code, signal) => {
    if (signal || (code !== null && code !== 0))
      diagnostic(
        `Could not open browser (${signal ?? String(code)}). Open ${url} manually.`,
      );
  });
  child.unref();
}

function liveViewElement(
  viewer: ComponentType<{ data: unknown }>,
  state: { data: unknown; error: string },
) {
  return createElement(
    "div",
    { style: { height: "100%" } },
    createElement("p", { role: "alert", hidden: !state.error }, state.error),
    createElement(
      "div",
      { hidden: Boolean(state.error), style: { height: "100%" } },
      state.data === undefined
        ? null
        : createElement(viewer, { data: state.data }),
    ),
  );
}

interface Session {
  calls: Map<string, AbortController>;
  events: unknown[];
  poll?: ServerResponse;
  timer: ReturnType<typeof setTimeout>;
}

export interface RunCheckWebAppOptions {
  readonly context: CheckAppHostContext;
  readonly folder?: string;
  readonly contentCid?: string;
  readonly source?: string;
  readonly viewer: ComponentType<{ data: unknown }>;
  readonly frontendRoot: string;
  readonly openBrowser?: boolean;
  readonly onDiagnostic?: (message: string) => void;
  readonly onListening?: (url: string) => void;
  readonly signal?: AbortSignal;
}

export async function runCheckWebApp(
  options: RunCheckWebAppOptions,
): Promise<void> {
  let resolvedSource: CheckBundleSource;
  if (options.source !== undefined) {
    if (options.folder !== undefined || options.contentCid !== undefined)
      throw new Error(
        "Check source cannot be combined with folder or contentCid",
      );
    resolvedSource = await resolveCheckSource(options.source);
  } else if (options.folder !== undefined && options.contentCid === undefined) {
    resolvedSource = { kind: "folder", folder: options.folder };
  } else if (options.contentCid !== undefined && options.folder === undefined) {
    resolvedSource = { kind: "cid", contentCid: options.contentCid };
  } else {
    throw new Error("Provide exactly one Content Bundle CID or local folder");
  }

  const root = safeAssetPath(options.frontendRoot);
  const diagnostic = options.onDiagnostic ?? console.error;
  const lifetime = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, lifetime.signal])
    : lifetime.signal;
  const isFolder = resolvedSource.kind === "folder";

  let current: {
    prepared: unknown;
    serialized: string;
    error: string;
    revision: string;
  } = { prepared: undefined, serialized: "", error: "", revision: "" };
  let initialized = false;
  let nextRead = 0;
  let reading: Promise<void> | undefined;

  async function refresh(): Promise<void> {
    if (reading) return reading;
    if (initialized && !isFolder) return;
    if (initialized && Date.now() < nextRead) return;
    reading = (async () => {
      try {
        const loaded = await loadCheckBundle(
          resolvedSource,
          options.context,
          signal,
        );
        const stateBytes = canonicalJson(loaded.spec);
        if (stateBytes.byteLength > 1024 * 1024)
          throw new Error("Viewer state exceeds 1 MiB");
        const serialized = new TextDecoder().decode(stateBytes);
        const revision = createHash("sha256").update(serialized).digest("hex");
        current = {
          prepared: loaded.spec,
          serialized,
          error: "",
          revision,
        };
        initialized = true;
      } catch (error) {
        if (!isFolder || signal.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const cause =
          error instanceof Error && error.cause instanceof Error
            ? `: ${error.cause.message}`
            : "";
        const failure = `Folder preview invalid: ${message}${cause}`.slice(
          0,
          1024,
        );
        const revision = createHash("sha256").update(failure).digest("hex");
        if (revision !== current.revision) diagnostic(failure);
        current = {
          prepared: undefined,
          serialized: "",
          error: failure,
          revision,
        };
        initialized = true;
      } finally {
        nextRead = Date.now() + 1000;
      }
    })();
    try {
      await reading;
    } finally {
      reading = undefined;
    }
  }

  await refresh();

  const secret = randomBytes(24).toString("hex");
  const sessions = new Map<string, Session>();
  const assets = new Set<AbortController>();
  let origin = "";
  let host = "";
  let closing = false;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let resolveClosed!: () => void;
  let rejectClosed!: (error: Error) => void;
  const closed = new Promise<void>((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });

  const reply = (response: ServerResponse, value: unknown, status = 200) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(value));
  };

  const drop = (id: string) => {
    const session = sessions.get(id);
    if (!session) return;
    clearTimeout(session.timer);
    for (const controller of session.calls.values()) controller.abort();
    if (session.poll) reply(session.poll, { events: [] });
    sessions.delete(id);
    if (!closing && sessions.size === 0)
      reconnect = setTimeout(() => {
        stop();
      }, 3000);
  };

  const touch = (id: string, session: Session) => {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      drop(id);
    }, 30_000);
  };

  function stop(error?: Error) {
    if (closing) return;
    closing = true;
    clearTimeout(reconnect);
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
    options.signal?.removeEventListener("abort", interrupted);
    for (const id of sessions.keys()) drop(id);
    for (const controller of assets) controller.abort();
    server.close((failure) => {
      if (failure) rejectClosed(failure);
      else if (error) rejectClosed(error);
      else resolveClosed();
    });
    server.closeAllConnections();
  }

  function interrupted() {
    stop(new DOMException("Web App cancelled", "AbortError"));
  }

  async function handleMethod(
    method: string,
    input: unknown,
    callSignal: AbortSignal,
  ): Promise<unknown> {
    if (isFolder && method === "viewerRevision") {
      await refresh();
      return {
        revision: current.revision,
        error: current.error,
        chunks: Math.ceil(current.serialized.length / 8000),
      };
    }
    if (isFolder && method === "viewerChunk") {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        !("revision" in input) ||
        input.revision !== current.revision ||
        !("index" in input) ||
        typeof input.index !== "number" ||
        !Number.isSafeInteger(input.index) ||
        input.index < 0 ||
        input.index >= Math.ceil(current.serialized.length / 8000)
      )
        throw new Error("Viewer revision changed; retry");
      return current.serialized.slice(
        input.index * 8000,
        (input.index + 1) * 8000,
      );
    }
    if (method === "runCheck") {
      const payload =
        input && typeof input === "object" && !Array.isArray(input)
          ? (input as { input?: unknown }).input
          : undefined;
      try {
        const { outcome } = await executeCheckFromSource(
          resolvedSource,
          payload,
          { context: options.context, signal: callSignal },
        );
        const response: CheckRunResponse = { ok: true, ...outcome };
        return response;
      } catch (error) {
        if (callSignal.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const response: CheckRunResponse = { ok: false, error: message };
        return response;
      }
    }
    throw new Error(`UnavailableMethod: ${method}`);
  }

  const server = createServer((request, response) => {
    void serve(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else
        reply(
          response,
          { error: { code: "BadRequest", message: "BadRequest" } },
          400,
        );
    });
  });

  async function serve(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    if (request.headers.host !== host || closing) {
      reply(response, {}, 403);
      return;
    }
    const urlPath = request.url;
    if (request.method === "GET" && urlPath === "/") {
      if (request.headers.origin && request.headers.origin !== origin) {
        reply(response, {}, 403);
        return;
      }
      response.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'nonce-${secret}'; style-src 'unsafe-inline'; frame-src ${origin}; connect-src ${origin}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      );
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(hostPage(secret));
      return;
    }
    if (request.method === "GET" && urlPath?.startsWith("/frame/")) {
      if (request.headers.origin && request.headers.origin !== "null") {
        reply(response, {}, 403);
        return;
      }
      const relative = safeAssetPath(decodeURIComponent(urlPath.slice(7)));
      const type = mimeTypes[relative.split(".").at(-1) ?? ""];
      if (!type) {
        reply(response, {}, 415);
        return;
      }
      const controller = new AbortController();
      assets.add(controller);
      response.once("close", () => {
        controller.abort();
      });
      response.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; script-src ${origin}; style-src ${origin} 'unsafe-inline'; img-src ${origin} data: blob:; media-src blob:; font-src ${origin}; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${origin}`,
      );
      try {
        if (relative === "index.html") {
          await refresh();
          const selected = current;
          const page = new TextDecoder("utf-8", { fatal: true }).decode(
            await readStreamBytes(
              await options.context.readFile(
                options.context.appCid,
                `${root}/index.html`,
                { signal: controller.signal },
              ),
              controller.signal,
            ),
          );
          if (
            page.split(VIEWER_MARKER).length !== 2 ||
            page.split(STATE_MARKER).length !== 2
          )
            throw new Error(
              "Frontend requires exactly one viewer and state marker",
            );
          const html = renderToString(
            isFolder
              ? liveViewElement(options.viewer, {
                  data: selected.prepared,
                  error: selected.error,
                })
              : createElement(options.viewer, { data: selected.prepared }),
            { identifierPrefix: IDENTIFIER_PREFIX },
          );
          controller.signal.throwIfAborted();
          const rendered = page
            .replace(
              STATE_MARKER,
              () =>
                `<script id="ipab-viewer-state" type="application/json">${escapeState(selected.serialized || "null")}</script>` +
                (isFolder
                  ? `<script id="ipab-viewer-live" type="application/json">${escapeState(JSON.stringify({ revision: selected.revision, error: selected.error }))}</script>`
                  : ""),
            )
            .replace(VIEWER_MARKER, () => html);
          response.setHeader("Cache-Control", "no-store");
          response.setHeader("Content-Type", type);
          response.setHeader("Access-Control-Allow-Origin", "null");
          response.end(rendered);
          return;
        }
        const stream = await options.context.readFile(
          options.context.appCid,
          `${root}/${relative}`,
          { signal: controller.signal },
        );
        const reader = stream.getReader();
        response.setHeader("Content-Type", type);
        response.setHeader(
          "Cache-Control",
          "public, max-age=31536000, immutable",
        );
        response.setHeader("Access-Control-Allow-Origin", "null");
        try {
          while (!controller.signal.aborted) {
            const next = await reader.read();
            if (next.done) break;
            if (!response.write(next.value))
              await new Promise<void>((resolve) => {
                const finish = () => {
                  response.removeListener("drain", finish);
                  controller.signal.removeEventListener("abort", finish);
                  resolve();
                };
                response.once("drain", finish);
                controller.signal.addEventListener("abort", finish, {
                  once: true,
                });
              });
          }
        } finally {
          reader.releaseLock();
        }
        response.end();
      } finally {
        assets.delete(controller);
      }
      return;
    }

    if (
      request.method !== "POST" ||
      request.headers.origin !== origin ||
      request.headers["x-ipab-web"] !== secret ||
      request.headers["content-type"] !== "application/json"
    ) {
      reply(response, {}, 403);
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      const buffer = chunk as Buffer;
      bytes += buffer.length;
      if (bytes > MAX_REQUEST_BYTES) throw new Error("Request too large");
      chunks.push(buffer);
    }
    const rawBody: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody))
      throw new Error("Expected JSON object");
    const body = rawBody as Record<string, unknown>;

    if (urlPath === "/session") {
      if (sessions.size >= 32) throw new Error("Session limit exceeded");
      clearTimeout(reconnect);
      const id = randomBytes(24).toString("hex");
      const session: Session = {
        calls: new Map(),
        events: [],
        timer: setTimeout(() => {
          drop(id);
        }, 30_000),
      };
      sessions.set(id, session);
      reply(response, { session: id });
      return;
    }

    if (typeof body.session !== "string") throw new Error("Invalid session");
    const sessionId = body.session;
    const session = sessions.get(sessionId);
    if (!session) throw new Error("Unknown session");
    touch(sessionId, session);

    if (urlPath === "/disconnect") {
      drop(sessionId);
      reply(response, {});
    } else if (urlPath === "/poll") {
      if (session.poll) throw new Error("Already polling");
      if (session.events.length)
        reply(response, { events: session.events.splice(0) });
      else {
        session.poll = response;
        const timer = setTimeout(() => {
          delete session.poll;
          reply(response, { events: [] });
        }, 10_000);
        response.once("close", () => {
          clearTimeout(timer);
          delete session.poll;
        });
      }
    } else if (urlPath === "/cancel") {
      if (typeof body.id === "string") session.calls.get(body.id)?.abort();
      reply(response, {});
    } else if (urlPath === "/call") {
      const id = typeof body.id === "string" ? body.id : "";
      const method = typeof body.method === "string" ? body.method : "";
      if (!id || !method || session.calls.has(id) || session.calls.size >= 32) {
        reply(response, {
          type: "error",
          id,
          error: { code: "UnavailableMethod", message: "UnavailableMethod" },
        });
        return;
      }
      const controller = new AbortController();
      session.calls.set(id, controller);
      const timeout = setTimeout(() => {
        controller.abort();
      }, CALL_TIMEOUT_MS);
      try {
        const value = await handleMethod(method, body.input, controller.signal);
        reply(response, { type: "result", id, value });
      } catch (error) {
        const code = controller.signal.aborted
          ? "Cancelled"
          : error instanceof Error &&
              error.message.startsWith("UnavailableMethod")
            ? "UnavailableMethod"
            : "MethodFailed";
        reply(response, {
          type: "error",
          id,
          error: { code, message: code },
        });
      } finally {
        clearTimeout(timeout);
        controller.abort();
        session.calls.delete(id);
      }
    } else {
      reply(response, {}, 404);
    }
  }

  server.requestTimeout = CALL_TIMEOUT_MS + 10_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing server address");
  host = `127.0.0.1:${String(address.port)}`;
  origin = `http://${host}`;
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  options.signal?.addEventListener("abort", interrupted, { once: true });
  if (options.signal?.aborted) {
    interrupted();
  } else {
    diagnostic(`Web App URL: ${origin}/ (waiting for frontend connection)`);
    if (server.listening) options.onListening?.(`${origin}/`);
    if (
      options.openBrowser !== false &&
      !process.argv.slice(2).includes("--no-open") &&
      server.listening
    )
      openBrowser(`${origin}/`, diagnostic);
  }
  try {
    await closed;
  } finally {
    lifetime.abort();
  }
}
