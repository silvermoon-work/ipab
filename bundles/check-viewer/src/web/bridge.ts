import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import type { BundleViewer } from "@ipab/bundle-viewer/browser";
import {
  CheckRunnerContext,
  type CheckRunnerBridge,
} from "../shared/runner-context.js";
import type { CheckRunResponse } from "../shared/types.js";

const IDENTIFIER_PREFIX = "ipab-viewer-";

interface PortConnection {
  request(
    method: string,
    input: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  close(): void;
}

function connectHostPort(
  options: { signal?: AbortSignal } = {},
): Promise<PortConnection> {
  return new Promise((resolve, reject) => {
    let connected = false;
    const fail = () => {
      window.removeEventListener("message", receive);
      options.signal?.removeEventListener("abort", fail);
      clearTimeout(timer);
      reject(new DOMException("Connection cancelled", "AbortError"));
    };
    const receive = (event: MessageEvent<unknown>) => {
      if (event.source !== window.parent || connected) return;
      if (event.data !== "ipab:port" || event.ports.length !== 1) return;
      connected = true;
      window.removeEventListener("message", receive);
      options.signal?.removeEventListener("abort", fail);
      clearTimeout(timer);
      resolve(createPortConnection(event.ports[0]!));
    };
    const timer = setTimeout(fail, 10_000);
    window.addEventListener("message", receive);
    options.signal?.addEventListener("abort", fail, { once: true });
    if (options.signal?.aborted) {
      fail();
      return;
    }
    window.parent.postMessage("ipab:connect", "*");
  });
}

function createPortConnection(port: MessagePort): PortConnection {
  let sequence = 0;
  let closed = false;
  const pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      cleanup: () => void;
    }
  >();

  const close = () => {
    if (closed) return;
    closed = true;
    port.postMessage({ type: "close" });
    port.close();
    for (const call of pending.values()) {
      call.cleanup();
      call.reject(new Error("Connection closed"));
    }
    pending.clear();
  };

  port.onmessage = (event: MessageEvent<unknown>) => {
    try {
      const raw = event.data;
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("Invalid bridge frame");
      const message = raw as Record<string, unknown>;
      if (message.type === "event") return;
      if (message.type === "closed") {
        close();
        return;
      }
      const id = typeof message.id === "string" ? message.id : "";
      const call = pending.get(id);
      if (!call) return;
      if (message.type !== "result" && message.type !== "error")
        throw new Error("Invalid response");
      pending.delete(id);
      call.cleanup();
      if (message.type === "error") {
        const failure =
          message.error && typeof message.error === "object"
            ? (message.error as { message?: unknown })
            : undefined;
        call.reject(
          new Error(
            typeof failure?.message === "string"
              ? failure.message
              : "Request failed",
          ),
        );
      } else {
        call.resolve(message.value);
      }
    } catch {
      close();
    }
  };
  port.onmessageerror = close;
  port.start();

  return {
    request(method, input, options = {}) {
      if (closed) return Promise.reject(new Error("Connection closed"));
      if (pending.size >= 32)
        return Promise.reject(new Error("Too many pending requests"));
      return new Promise((resolve, reject) => {
        const id = `r${String(++sequence)}`;
        const abort = () => {
          pending.delete(id);
          options.signal?.removeEventListener("abort", abort);
          port.postMessage({ type: "cancel", id });
          reject(new DOMException("Request cancelled", "AbortError"));
        };
        if (options.signal?.aborted) {
          reject(new DOMException("Request cancelled", "AbortError"));
          return;
        }
        pending.set(id, {
          resolve,
          reject,
          cleanup: () => options.signal?.removeEventListener("abort", abort),
        });
        options.signal?.addEventListener("abort", abort, { once: true });
        try {
          port.postMessage({ type: "call", id, method, input });
        } catch {
          pending.delete(id);
          options.signal?.removeEventListener("abort", abort);
          reject(new Error("TransportError"));
        }
      });
    },
    close,
  };
}

function parseRevision(value: unknown): {
  revision: string;
  error: string;
  chunks: number;
} {
  if (
    !value ||
    typeof value !== "object" ||
    !("revision" in value) ||
    typeof value.revision !== "string" ||
    !("error" in value) ||
    typeof value.error !== "string" ||
    !("chunks" in value) ||
    typeof value.chunks !== "number" ||
    !Number.isInteger(value.chunks) ||
    value.chunks < 0 ||
    value.chunks > 132
  )
    throw new Error("Invalid viewer revision");
  return {
    revision: value.revision,
    error: value.error,
    chunks: value.chunks,
  };
}

function liveView(
  viewer: BundleViewer,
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

export async function hydrateCheckApp(
  viewer: BundleViewer,
  options: { signal?: AbortSignal } = {},
): Promise<{ close(this: void): void }> {
  const container = document.getElementById("ipab-viewer");
  const state = document.getElementById("ipab-viewer-state");
  if (!container || !state) throw new Error("Missing SSR viewer or state");
  const source = state.textContent;
  if (new TextEncoder().encode(source).byteLength > 6 * 1024 * 1024)
    throw new Error("Viewer state exceeds its encoded byte limit");
  const data: unknown = JSON.parse(source);
  const liveElement = document.getElementById("ipab-viewer-live");
  const initial: unknown = liveElement
    ? JSON.parse(liveElement.textContent)
    : null;
  const live = liveElement
    ? parseRevision({ ...(initial as object), chunks: 0 })
    : undefined;

  const connection = await connectHostPort(options);
  if (options.signal?.aborted) {
    connection.close();
    options.signal.throwIfAborted();
  }

  const bridge: CheckRunnerBridge = {
    invoke: async (input, callOptions) => {
      const reply = await connection.request(
        "runCheck",
        { input },
        callOptions,
      );
      if (
        !reply ||
        typeof reply !== "object" ||
        !("ok" in reply) ||
        typeof reply.ok !== "boolean"
      )
        throw new Error("Invalid runCheck response from host");
      return reply as CheckRunResponse;
    },
  };

  const renderTree = (viewData: unknown, viewError: string) =>
    createElement(
      CheckRunnerContext.Provider,
      { value: bridge },
      live
        ? liveView(viewer, { data: viewData, error: viewError })
        : createElement(viewer, { data: viewData }),
    );

  let root: ReturnType<typeof hydrateRoot>;
  try {
    root = hydrateRoot(
      container,
      renderTree(live?.error ? undefined : data, live?.error ?? ""),
      {
        identifierPrefix: IDENTIFIER_PREFIX,
        onRecoverableError(error) {
          console.error("Check App hydration failed", error);
        },
      },
    );
  } catch (error) {
    connection.close();
    throw error;
  }

  let closed = false;
  const polling = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastData = live?.error ? undefined : data;
  let seen = live?.revision;

  async function update() {
    try {
      const next = parseRevision(
        await connection.request(
          "viewerRevision",
          {},
          { signal: polling.signal },
        ),
      );
      if (next.revision !== seen) {
        if (next.error) {
          root.render(renderTree(lastData, next.error));
        } else {
          let serialized = "";
          for (let index = 0; index < next.chunks; index++) {
            const chunk = await connection.request(
              "viewerChunk",
              { revision: next.revision, index },
              { signal: polling.signal },
            );
            if (typeof chunk !== "string" || chunk.length > 8000)
              throw new Error("Invalid viewer data chunk");
            serialized += chunk;
          }
          lastData = JSON.parse(serialized) as unknown;
          root.render(renderTree(lastData, ""));
        }
        seen = next.revision;
      }
    } catch (error) {
      if (!closed) {
        console.error("Folder preview update failed", error);
        root.render(
          renderTree(lastData, "Folder preview update failed. Retrying..."),
        );
        seen = undefined;
      }
    } finally {
      if (!closed)
        timer = setTimeout(() => {
          void update();
        }, 1000);
    }
  }

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    polling.abort();
    window.removeEventListener("pagehide", close);
    options.signal?.removeEventListener("abort", close);
    try {
      root.unmount();
    } finally {
      connection.close();
    }
  };
  window.addEventListener("pagehide", close, { once: true });
  options.signal?.addEventListener("abort", close, { once: true });
  if (live)
    timer = setTimeout(() => {
      void update();
    }, 1000);
  return { close };
}
