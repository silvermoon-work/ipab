// @vitest-environment jsdom
import { act, createElement, useContext } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CheckRunnerContext,
  type CheckRunnerBridge,
} from "../src/shared/runner-context.js";
import { hydrateCheckApp } from "../src/web/bridge.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface FakePortPair {
  readonly hostPort: {
    sent: unknown[];
    sendToClient(data: unknown): void;
    triggerMessageError(): void;
  };
  readonly clientPort: MessagePort;
  readonly postMessageMock: ReturnType<typeof vi.fn<(data: unknown) => void>>;
}

function createFakePortPair(): FakePortPair {
  const sent: unknown[] = [];
  let clientOnMessage: ((event: MessageEvent<unknown>) => void) | null = null;
  let clientOnMessageError: ((event: MessageEvent<unknown>) => void) | null =
    null;

  const postMessageMock = vi.fn<(data: unknown) => void>((data: unknown) => {
    sent.push(data);
  });

  const clientPort = {
    get onmessage() {
      return clientOnMessage;
    },
    set onmessage(fn: ((event: MessageEvent<unknown>) => void) | null) {
      clientOnMessage = fn;
    },
    get onmessageerror() {
      return clientOnMessageError;
    },
    set onmessageerror(fn: ((event: MessageEvent<unknown>) => void) | null) {
      clientOnMessageError = fn;
    },
    start: vi.fn(),
    close: vi.fn(),
    postMessage: postMessageMock,
  } as unknown as MessagePort;

  return {
    hostPort: {
      sent,
      sendToClient(data: unknown) {
        clientOnMessage?.({ data } as MessageEvent<unknown>);
      },
      triggerMessageError() {
        clientOnMessageError?.({} as MessageEvent<unknown>);
      },
    },
    clientPort,
    postMessageMock,
  };
}

function setupHostHandshake(
  handler?: (
    msg: Record<string, unknown>,
    hostPort: FakePortPair["hostPort"],
  ) => void,
) {
  const pair = createFakePortPair();
  if (handler) {
    pair.postMessageMock.mockImplementation((data: unknown) => {
      pair.hostPort.sent.push(data);
      if (data && typeof data === "object") {
        handler(data as Record<string, unknown>, pair.hostPort);
      }
    });
  }
  const postSpy = vi
    .spyOn(window.parent, "postMessage")
    .mockImplementation((data: unknown) => {
      if (data === "ipab:connect") {
        queueMicrotask(() => {
          // Noise messages that must be ignored before the real port arrives
          window.dispatchEvent(
            new MessageEvent("message", {
              data: "ipab:port",
              source: null,
              ports: [pair.clientPort],
            }),
          );
          window.dispatchEvent(
            new MessageEvent("message", {
              data: "ipab:other",
              source: window.parent,
              ports: [],
            }),
          );
          const ev = new MessageEvent("message", {
            data: "ipab:port",
            source: window.parent,
            ports: [pair.clientPort],
          });
          window.dispatchEvent(ev);
        });
      }
    });
  return { pair, postSpy };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("check-viewer web bridge", { tags: ["mock"] }, () => {
  it("rejects when SSR container or state is missing, or when aborted before connecting", async () => {
    await expect(
      hydrateCheckApp(({ data }) => createElement("div", null, String(data))),
    ).rejects.toThrow(/Missing SSR viewer or state/);

    document.body.innerHTML =
      '<script id="ipab-viewer-state" type="application/json">{"name":"x"}</script><div id="ipab-viewer"></div>';
    const abort = new AbortController();
    abort.abort();
    await expect(
      hydrateCheckApp(({ data }) => createElement("div", null, String(data)), {
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Oversized state > 6 MiB
    const huge = "x".repeat(6 * 1024 * 1024 + 10);
    document.body.innerHTML = `<script id="ipab-viewer-state" type="application/json">"${huge}"</script><div id="ipab-viewer"></div>`;
    await expect(
      hydrateCheckApp(({ data }) => createElement("div", null, String(data))),
    ).rejects.toThrow(/byte limit/);
  });

  it("hydrates static viewer and handles runCheck results, errors, cancellation, and close", async () => {
    let capturedBridge: CheckRunnerBridge | undefined;
    function TestViewer({ data }: { data: unknown }) {
      capturedBridge = useContext(CheckRunnerContext);
      return createElement("main", null, JSON.stringify(data));
    }

    const initialData = { name: "Static" };
    const ssr = renderToString(
      createElement(TestViewer, { data: initialData }),
      { identifierPrefix: "ipab-viewer-" },
    );
    document.body.innerHTML = `<script id="ipab-viewer-state" type="application/json">${JSON.stringify(initialData)}</script><div id="ipab-viewer">${ssr}</div>`;

    const { pair } = setupHostHandshake((msg, host) => {
      if (msg.type === "call" && msg.method === "runCheck") {
        const input = (msg.input as { input?: unknown } | undefined)?.input;
        if (input === "ok") {
          host.sendToClient({
            type: "result",
            id: msg.id,
            value: { ok: true, pass: true, checkpoint: "cp1" },
          });
        } else if (input === "err-msg") {
          host.sendToClient({
            type: "error",
            id: msg.id,
            error: { message: "boom" },
          });
        } else if (input === "err-no-msg") {
          host.sendToClient({ type: "error", id: msg.id, error: {} });
        } else if (input === "bad-shape") {
          host.sendToClient({ type: "result", id: msg.id, value: { nope: 1 } });
        } else if (input === "bogus") {
          host.sendToClient({ type: "bogus", id: msg.id });
        }
        // "hang" leaves pending for abort test
      }
    });

    const handle = await hydrateCheckApp(TestViewer);
    await vi.waitFor(() => {
      expect(capturedBridge?.invoke).toBeTypeOf("function");
    });

    // Ignored event frame & unknown id
    pair.hostPort.sendToClient({ type: "event" });
    pair.hostPort.sendToClient({ type: "result", id: "unknown", value: 1 });

    // Valid runCheck
    expect(await capturedBridge!.invoke!("ok")).toEqual({
      ok: true,
      pass: true,
      checkpoint: "cp1",
    });

    // Error with and without message
    await expect(capturedBridge!.invoke!("err-msg")).rejects.toThrow("boom");
    await expect(capturedBridge!.invoke!("err-no-msg")).rejects.toThrow(
      "Request failed",
    );

    // Invalid response shape
    await expect(capturedBridge!.invoke!("bad-shape")).rejects.toThrow(
      /Invalid runCheck response/,
    );

    // Transport error when postMessage throws synchronously
    pair.postMessageMock.mockImplementationOnce(() => {
      throw new Error("port dead");
    });
    await expect(capturedBridge!.invoke!("ok")).rejects.toThrow(
      "TransportError",
    );

    // Already-aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      capturedBridge!.invoke!("ok", { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Mid-flight cancel
    const midAbort = new AbortController();
    const pendingCall = capturedBridge!.invoke!("hang", {
      signal: midAbort.signal,
    });
    midAbort.abort();
    await expect(pendingCall).rejects.toMatchObject({ name: "AbortError" });
    expect(
      pair.hostPort.sent.some(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { type?: string }).type === "cancel",
      ),
    ).toBe(true);

    // Bogus response frame type closes connection & rejects pending call
    await expect(capturedBridge!.invoke!("bogus")).rejects.toThrow(
      /Connection closed/,
    );

    // Subsequent call after close fails immediately
    await expect(capturedBridge!.invoke!("ok")).rejects.toThrow(
      /Connection closed/,
    );

    handle.close();
    // Second close is a no-op
    handle.close();
  });

  it("hydrates live folder viewer, polls revisions and chunks, and recovers from errors", async () => {
    vi.useFakeTimers();

    function LiveViewer({ data }: { data: unknown }) {
      return createElement("main", null, data ? JSON.stringify(data) : "none");
    }

    const initialData = { name: "V1" };
    const ssr = renderToString(
      createElement(
        "div",
        { style: { height: "100%" } },
        createElement("p", { role: "alert", hidden: true }, ""),
        createElement(
          "div",
          { hidden: false, style: { height: "100%" } },
          createElement(LiveViewer, { data: initialData }),
        ),
      ),
      { identifierPrefix: "ipab-viewer-" },
    );
    document.body.innerHTML =
      `<script id="ipab-viewer-state" type="application/json">${JSON.stringify(initialData)}</script>` +
      `<script id="ipab-viewer-live" type="application/json">${JSON.stringify({ revision: "rev1", error: "" })}</script>` +
      `<div id="ipab-viewer">${ssr}</div>`;

    let pollCount = 0;
    const v2Json = JSON.stringify({ name: "V2" });
    const { pair } = setupHostHandshake((msg, host) => {
      if (msg.type === "call" && msg.method === "viewerRevision") {
        pollCount++;
        if (pollCount === 1) {
          host.sendToClient({
            type: "result",
            id: msg.id,
            value: { revision: "rev2", error: "", chunks: 1 },
          });
        } else if (pollCount === 2) {
          host.sendToClient({
            type: "result",
            id: msg.id,
            value: { revision: "rev3", error: "Folder broken", chunks: 0 },
          });
        } else {
          host.sendToClient({
            type: "result",
            id: msg.id,
            value: { bad: true },
          });
        }
      } else if (msg.type === "call" && msg.method === "viewerChunk") {
        host.sendToClient({
          type: "result",
          id: msg.id,
          value: v2Json,
        });
      }
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handle = await hydrateCheckApp(LiveViewer);

    // First poll: rev2 with chunk
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.getElementById("ipab-viewer")!.textContent).toContain("V2");

    // Second poll: rev3 with error
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.querySelector('[role="alert"]')!.textContent).toBe(
      "Folder broken",
    );

    // Third poll: invalid revision triggers catch & retry message
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "Folder preview update failed",
    );
    expect(errSpy).toHaveBeenCalled();

    // Invalid bridge frame closes connection
    pair.hostPort.sendToClient("not-an-object");
    act(() => {
      handle.close();
    });
  });

  it("covers initial live error, same-revision no-op, bad chunk, and closed frame", async () => {
    vi.useFakeTimers();
    function LiveViewer({ data }: { data: unknown }) {
      return createElement("main", null, data ? "loaded" : "none");
    }

    // Initial live error renders alert, and mismatched SSR triggers onRecoverableError
    document.body.innerHTML =
      `<script id="ipab-viewer-state" type="application/json">null</script>` +
      `<script id="ipab-viewer-live" type="application/json">${JSON.stringify({ revision: "rev0", error: "Initial broken" })}</script>` +
      `<div id="ipab-viewer"><span>mismatch</span></div>`;

    let pollStep = 0;
    const { pair } = setupHostHandshake((msg, host) => {
      if (msg.type === "call" && msg.method === "viewerRevision") {
        pollStep++;
        if (pollStep === 1) {
          // Same revision -> no-op
          host.sendToClient({
            type: "result",
            id: msg.id,
            value: { revision: "rev0", error: "Initial broken", chunks: 0 },
          });
        } else {
          host.sendToClient({
            type: "result",
            id: msg.id,
            value: { revision: "rev-bad-chunk", error: "", chunks: 1 },
          });
        }
      } else if (msg.type === "call" && msg.method === "viewerChunk") {
        // Non-string chunk -> triggers invalid chunk error
        host.sendToClient({ type: "result", id: msg.id, value: 12345 });
      }
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handle = await hydrateCheckApp(LiveViewer);

    // Poll 1: same revision -> unchanged
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    // Poll 2: bad chunk -> caught & logged
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(errSpy).toHaveBeenCalled();

    // Host sends "closed" frame
    pair.hostPort.sendToClient({ type: "closed" });

    act(() => {
      handle.close();
    });
  });
});
