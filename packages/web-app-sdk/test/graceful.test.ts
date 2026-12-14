import {
  IPAB_ABI_VERSION,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  type IpabAppContext,
  type IpabShutdownNegotiationExtension,
  type ShutdownRequest,
  type ShutdownRequestHandler,
} from "@ipab/app-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defineWebAppMethod,
  runWebApp,
  type RunWebAppOptions,
  type WebAppContext,
} from "../src/index.js";

const running: { controller: AbortController; finished: Promise<void> }[] = [];
const originalIpabDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "ipab",
);

afterEach(async () => {
  for (const run of running.splice(0)) {
    run.controller.abort();
    await run.finished.catch(() => {});
  }
  if (originalIpabDescriptor) {
    Object.defineProperty(globalThis, "ipab", originalIpabDescriptor);
  } else {
    delete (globalThis as { ipab?: unknown }).ipab;
  }
  vi.restoreAllMocks();
});

function bytesStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function createShutdownContext() {
  let registeredHandler: ShutdownRequestHandler | undefined;
  const unsubscribe = vi.fn();
  const onShutdownRequest = vi.fn((handler: ShutdownRequestHandler) => {
    registeredHandler = handler;
    return unsubscribe;
  });
  const context: IpabAppContext & IpabShutdownNegotiationExtension = {
    abiVersion: IPAB_ABI_VERSION,
    appCid: "bafy-web-app",
    capabilities: new Set([IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY]),
    get(_target, path) {
      if (path === "web/index.html") {
        return Promise.resolve({
          type: "file",
          cid: "bafy-index",
          content: bytesStream("<h1>TC-13</h1>"),
        });
      }
      return Promise.reject(new Error(`Missing asset: ${path ?? ""}`));
    },
    put: () => Promise.reject(new Error("put not implemented")),
    openChannel: () => Promise.reject(new Error("openChannel not implemented")),
    onShutdownRequest,
  };
  return {
    context,
    onShutdownRequest,
    unsubscribe,
    getHandler: (): ShutdownRequestHandler => {
      if (!registeredHandler) {
        throw new Error("Expected shutdown handler to be registered");
      }
      return registeredHandler;
    },
  };
}

function createShutdownRequest(
  signal: AbortSignal,
  requestId = "req-tc13",
): ShutdownRequest {
  return {
    requestId,
    reason: "user_close",
    graceMs: 5000,
    requestedAt: new Date().toISOString(),
    signal,
  };
}

async function createBridgeClient(url: string) {
  const html = await (await fetch(url)).text();
  const secret = /X-IPAB-Web":"([a-f0-9]+)"/.exec(html)![1]!;
  const headers = {
    Origin: new URL(url).origin,
    "Content-Type": "application/json",
    "X-IPAB-Web": secret,
  };
  const sessionBody = (await (
    await fetch(`${url}session`, { method: "POST", headers, body: "{}" })
  ).json()) as { session: string };
  return {
    session: sessionBody.session,
    call(id: string, method: string, input: string | null = null) {
      return fetch(`${url}call`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          session: sessionBody.session,
          id,
          method,
          input,
        }),
      });
    },
  };
}

async function startNegotiatedWebApp(
  overrides: Partial<RunWebAppOptions> = {},
) {
  const force = new AbortController();
  let listening!: (url: string) => void;
  const ready = new Promise<string>((resolve) => {
    listening = resolve;
  });
  const finished = runWebApp({
    frontendRoot: "web",
    openBrowser: false,
    handleSignals: false,
    closeOnLastDisconnect: false,
    signal: force.signal,
    onListening: listening,
    onDiagnostic: () => {},
    handlers: {},
    ...overrides,
  });
  void finished.catch(() => {});
  running.push({ controller: force, finished });
  const url = await ready;
  return { url, force, finished };
}

const parseString = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("Expected string");
  return value;
};

describe("explicit graceful lifecycle", { tags: ["release-e2e"] }, () => {
  it("delivers an accepted terminal method reply before releasing its caller", async () => {
    const graceful = new AbortController();
    const force = new AbortController();
    let listening!: (url: string) => void;
    const ready = new Promise<string>((resolve) => {
      listening = resolve;
    });
    const task = runWebApp({
      context: {
        appCid: "app",
        readFile: () => Promise.reject(new Error("No files")),
      },
      frontendRoot: "web",
      openBrowser: false,
      closeOnLastDisconnect: false,
      signal: force.signal,
      gracefulSignal: graceful.signal,
      onListening: listening,
      onDiagnostic: () => {},
      handlers: {
        finish: defineWebAppMethod({
          request: { parse: () => null },
          response: {
            parse: (value: unknown) => {
              if (typeof value !== "string") throw new Error("Expected string");
              return value;
            },
          },
          handle: () => {
            graceful.abort();
            return "saved";
          },
        }),
      },
    });
    try {
      const url = await ready;
      const html = await (await fetch(url)).text();
      const secret = /X-IPAB-Web":"([a-f0-9]+)"/.exec(html)![1]!;
      const headers = {
        Origin: new URL(url).origin,
        "Content-Type": "application/json",
        "X-IPAB-Web": secret,
      };
      const session = (await (
        await fetch(`${url}session`, { method: "POST", headers, body: "{}" })
      ).json()) as { session: string };
      expect(typeof session.session).toBe("string");
      const reply = await fetch(`${url}call`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...session,
          id: "finish",
          method: "finish",
          input: null,
        }),
      });
      expect(await reply.json()).toMatchObject({
        type: "result",
        value: "saved",
      });
      await task;
      await expect(fetch(url)).rejects.toThrow();
    } finally {
      force.abort();
      await task.catch(() => {});
    }
  });
  it("honors a pre-aborted graceful signal without treating it as cancellation", async () => {
    await runWebApp({
      context: {
        appCid: "app",
        readFile: () => Promise.reject(new Error("No files")),
      },
      frontendRoot: "web",
      handlers: {},
      openBrowser: false,
      gracefulSignal: AbortSignal.abort(),
      onDiagnostic: () => {},
    });
  });
});

describe("shutdown negotiation (TC-13)", { tags: ["unit"] }, () => {
  it("drains in-flight /call responses in Phase B finalize and unregisters handler on exit", async () => {
    const { context, onShutdownRequest, unsubscribe, getHandler } =
      createShutdownContext();
    let markStarted!: () => void;
    const callStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseCall!: (value: string) => void;
    const pendingCall = new Promise<string>((resolve) => {
      releaseCall = resolve;
    });

    const app = await startNegotiatedWebApp({
      context,
      handlers: {
        slow: defineWebAppMethod({
          request: { parse: () => null },
          response: { parse: parseString },
          handle: () => {
            markStarted();
            return pendingCall;
          },
        }),
      },
    });

    expect(onShutdownRequest).toHaveBeenCalledTimes(1);
    const client = await createBridgeClient(app.url);
    const inFlightResponsePromise = client.call("inflight", "slow", null);
    await callStarted;

    const shutdownAbort = new AbortController();
    const decision = await getHandler()(
      createShutdownRequest(shutdownAbort.signal, "req-drain"),
    );
    expect(decision).toMatchObject({
      accepted: true,
      code: "CLEAN_CLOSE",
    });
    expect(
      decision && decision.accepted && typeof decision.finalize === "function",
    ).toBe(true);

    // Phase A must not close or drain the HTTP server yet.
    const stillAlive = await fetch(new URL("frame/index.html", app.url));
    expect(stillAlive.status).toBe(200);
    expect(await stillAlive.text()).toBe("<h1>TC-13</h1>");
    expect(unsubscribe).not.toHaveBeenCalled();

    let finishedResolved = false;
    void app.finished.then(() => {
      finishedResolved = true;
    });

    const finalizePromise = Promise.resolve(
      decision && decision.accepted ? decision.finalize?.() : undefined,
    );

    // New requests are rejected while draining, while in-flight /call stays open.
    const rejectedDuringDrain = await fetch(app.url);
    expect(rejectedDuringDrain.status).toBe(403);
    expect(finishedResolved).toBe(false);

    // Release in-flight /call and verify it completes with HTTP 200 before shutdown finishes.
    releaseCall("drained-ok");
    const inFlightResponse = await inFlightResponsePromise;
    expect(inFlightResponse.status).toBe(200);
    expect(await inFlightResponse.json()).toEqual({
      type: "result",
      id: "inflight",
      value: "drained-ok",
    });

    await finalizePromise;
    await app.finished;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await expect(fetch(app.url)).rejects.toThrow();
  });

  it("skips drain in finalize when request.signal is aborted before or during custom finalize", async () => {
    const { context, unsubscribe, getHandler } = createShutdownContext();
    let abortDuringCustomFinalize = false;
    const abortDuring = new AbortController();
    const customFinalizeSpy = vi.fn(() => {
      if (abortDuringCustomFinalize) {
        abortDuring.abort();
      }
    });

    const app = await startNegotiatedWebApp({
      context,
      onShutdownRequest: () => ({
        accepted: true,
        reason: "ready to flush",
        code: "CUSTOM_READY",
        finalize: customFinalizeSpy,
      }),
      handlers: {
        ping: defineWebAppMethod({
          request: { parse: parseString },
          response: { parse: parseString },
          handle: (input) => `pong:${input}`,
        }),
      },
    });

    const client = await createBridgeClient(app.url);

    // Abort before finalize runs.
    const abortBefore = new AbortController();
    const decisionBefore = await getHandler()(
      createShutdownRequest(abortBefore.signal, "req-abort-before"),
    );
    expect(decisionBefore).toMatchObject({
      accepted: true,
      reason: "ready to flush",
      code: "CUSTOM_READY",
    });
    abortBefore.abort();
    await (decisionBefore && decisionBefore.accepted
      ? decisionBefore.finalize?.()
      : undefined);
    expect(customFinalizeSpy).not.toHaveBeenCalled();
    expect(unsubscribe).not.toHaveBeenCalled();

    const healthyAfterBefore = await client.call("p1", "ping", "one");
    expect(healthyAfterBefore.status).toBe(200);
    expect(await healthyAfterBefore.json()).toEqual({
      type: "result",
      id: "p1",
      value: "pong:one",
    });

    // Abort during custom finalize before drain runs.
    abortDuringCustomFinalize = true;
    const decisionDuring = await getHandler()(
      createShutdownRequest(abortDuring.signal, "req-abort-during"),
    );
    await (decisionDuring && decisionDuring.accepted
      ? decisionDuring.finalize?.()
      : undefined);
    expect(customFinalizeSpy).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    const healthyAfterDuring = await client.call("p2", "ping", "two");
    expect(healthyAfterDuring.status).toBe(200);
    expect(await healthyAfterDuring.json()).toEqual({
      type: "result",
      id: "p2",
      value: "pong:two",
    });

    // Unregisters handler when stopped via AbortSignal.
    app.force.abort();
    await expect(app.finished).rejects.toMatchObject({ name: "AbortError" });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("propagates custom onShutdownRequest veto without draining and runs custom finalize on accept", async () => {
    const { context, unsubscribe, getHandler } = createShutdownContext();
    let allowShutdown = false;
    const order: string[] = [];

    const app = await startNegotiatedWebApp({
      context,
      onShutdownRequest: (request) => {
        expect(request.reason).toBe("user_close");
        if (!allowShutdown) {
          return {
            accepted: false,
            code: "UPLOAD_IN_PROGRESS",
            reason: "uploading file",
          };
        }
        return {
          accepted: true,
          reason: "upload finished",
          finalize: () => {
            order.push("custom-finalize");
          },
        };
      },
      handlers: {
        status: defineWebAppMethod({
          request: { parse: () => null },
          response: { parse: parseString },
          handle: () => "ok",
        }),
      },
    });

    const client = await createBridgeClient(app.url);
    const vetoDecision = await getHandler()(
      createShutdownRequest(new AbortController().signal, "req-veto"),
    );
    expect(vetoDecision).toEqual({
      accepted: false,
      code: "UPLOAD_IN_PROGRESS",
      reason: "uploading file",
    });
    expect(unsubscribe).not.toHaveBeenCalled();

    // Server remains active after veto.
    const statusResponse = await client.call("s1", "status", null);
    expect(statusResponse.status).toBe(200);
    expect(await statusResponse.json()).toEqual({
      type: "result",
      id: "s1",
      value: "ok",
    });

    // Accept on retry with default CLEAN_CLOSE code and custom finalize.
    allowShutdown = true;
    const acceptDecision = await getHandler()(
      createShutdownRequest(new AbortController().signal, "req-accept"),
    );
    expect(acceptDecision).toMatchObject({
      accepted: true,
      reason: "upload finished",
      code: "CLEAN_CLOSE",
    });
    await (acceptDecision && acceptDecision.accepted
      ? acceptDecision.finalize?.()
      : undefined);
    await app.finished;
    expect(order).toEqual(["custom-finalize"]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("treats void custom onShutdownRequest return as accepted and supports globalThis.ipab fallback", async () => {
    const { context, unsubscribe, getHandler } = createShutdownContext();
    (globalThis as { ipab?: IpabAppContext }).ipab = context;

    const app = await startNegotiatedWebApp({
      onShutdownRequest: () => undefined,
    });

    const decision = await getHandler()(
      createShutdownRequest(new AbortController().signal, "req-void"),
    );
    expect(decision).toMatchObject({
      accepted: true,
      code: "CLEAN_CLOSE",
    });
    await (decision && decision.accepted ? decision.finalize?.() : undefined);
    await app.finished;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("safely skips shutdown registration for legacy WebAppContext and contexts without capability", async () => {
    const graceful = new AbortController();
    const legacyContext: WebAppContext = {
      appCid: "legacy-app",
      readFile: (_cid, path) => {
        if (path === "web/index.html") {
          return Promise.resolve(bytesStream("<h1>Legacy</h1>"));
        }
        return Promise.reject(new Error("Missing"));
      },
    };

    const legacyApp = await startNegotiatedWebApp({
      context: legacyContext,
      gracefulSignal: graceful.signal,
      handlers: {
        ping: defineWebAppMethod({
          request: { parse: () => null },
          response: { parse: parseString },
          handle: () => "legacy-ok",
        }),
      },
    });

    const asset = await fetch(new URL("frame/index.html", legacyApp.url));
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("<h1>Legacy</h1>");

    const client = await createBridgeClient(legacyApp.url);
    const reply = await client.call("c1", "ping", null);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({
      type: "result",
      id: "c1",
      value: "legacy-ok",
    });

    graceful.abort();
    await legacyApp.finished;
    await expect(fetch(legacyApp.url)).rejects.toThrow();

    // IpabAppContext without shutdown-negotiation capability also skips cleanly.
    const gracefulNoCap = new AbortController();
    const noCapContext: IpabAppContext = {
      abiVersion: IPAB_ABI_VERSION,
      appCid: "bafy-no-cap",
      capabilities: new Set(),
      get: () => Promise.reject(new Error("No files")),
      put: () => Promise.reject(new Error("put not implemented")),
      openChannel: () =>
        Promise.reject(new Error("openChannel not implemented")),
    };
    const noCapApp = await startNegotiatedWebApp({
      context: noCapContext,
      gracefulSignal: gracefulNoCap.signal,
    });
    gracefulNoCap.abort();
    await noCapApp.finished;
  });
});
