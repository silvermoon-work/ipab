import {
  IPAB_ABI_VERSION,
  IpabAbiError,
  type IpabAppContext,
  type VfsNode,
} from "@ipab/app-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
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

function createIpabContext(
  getImpl: IpabAppContext["get"],
  appCid = "bafy-app-cid",
): IpabAppContext {
  return {
    abiVersion: IPAB_ABI_VERSION,
    appCid,
    capabilities: new Set<string>(),
    get: getImpl,
    put: () => Promise.reject(new Error("put not implemented")),
    openChannel: () => Promise.reject(new Error("openChannel not implemented")),
  };
}

async function startApp(
  options: Omit<RunWebAppOptions, "frontendRoot" | "handlers">,
) {
  const controller = new AbortController();
  let listening!: (url: string) => void;
  const ready = new Promise<string>((resolve) => {
    listening = resolve;
  });
  const finished = runWebApp({
    frontendRoot: "resources/web",
    openBrowser: false,
    handleSignals: false,
    handlers: {},
    signal: controller.signal,
    onDiagnostic: () => {},
    onListening: listening,
    ...options,
  });
  void finished.catch(() => {});
  running.push({ controller, finished });
  const url = await ready;
  return { url, controller, finished };
}

describe("runWebApp context normalization", { tags: ["unit"] }, () => {
  it("accepts a Layer 0 IpabAppContext and rejects directory nodes", async () => {
    const get = vi.fn(
      (
        target: string,
        path?: string,
        options?: { readonly signal?: AbortSignal },
      ): Promise<VfsNode> => {
        expect(target).toBe("bafy-layer0-app");
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        if (path === "resources/web/index.html") {
          return Promise.resolve({
            type: "file",
            cid: "bafy-index",
            content: bytesStream("<h1>Layer 0</h1>"),
          });
        }
        return Promise.resolve({
          type: "directory",
          cid: "bafy-dir",
          entries: [],
        });
      },
    );
    const context = createIpabContext(get, "bafy-layer0-app");
    const app = await startApp({ context });

    const htmlResponse = await fetch(new URL("frame/index.html", app.url));
    expect(htmlResponse.status).toBe(200);
    expect(await htmlResponse.text()).toBe("<h1>Layer 0</h1>");
    expect(get).toHaveBeenNthCalledWith(
      1,
      "bafy-layer0-app",
      "resources/web/index.html",
      { signal: expect.any(AbortSignal) as AbortSignal },
    );

    const dirResponse = await fetch(new URL("frame/assets/dir.js", app.url));
    expect(dirResponse.status).toBe(400);
    expect(get).toHaveBeenNthCalledWith(
      2,
      "bafy-layer0-app",
      "resources/web/assets/dir.js",
      { signal: expect.any(AbortSignal) as AbortSignal },
    );
  });

  it("falls back to globalThis.ipab via getAppContext() when context is omitted", async () => {
    const get = vi.fn(
      (
        _target: string,
        path?: string,
        options?: { readonly signal?: AbortSignal },
      ): Promise<VfsNode> => {
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return Promise.resolve({
          type: "file",
          cid: "bafy-global-file",
          content: bytesStream(`global:${path ?? ""}`),
        });
      },
    );
    (globalThis as { ipab?: IpabAppContext }).ipab = createIpabContext(
      get,
      "bafy-global-app",
    );

    const app = await startApp({});
    const response = await fetch(new URL("frame/index.html", app.url));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("global:resources/web/index.html");
    expect(get).toHaveBeenCalledWith(
      "bafy-global-app",
      "resources/web/index.html",
      { signal: expect.any(AbortSignal) as AbortSignal },
    );
  });

  it("throws IpabAbiError when context is omitted and globalThis.ipab is unavailable", async () => {
    delete (globalThis as { ipab?: unknown }).ipab;
    await expect(
      runWebApp({
        frontendRoot: "resources/web",
        openBrowser: false,
        handleSignals: false,
        handlers: {},
      }),
    ).rejects.toThrow(IpabAbiError);
  });

  it("preserves legacy WebAppContext readFile behavior", async () => {
    const readFile = vi.fn(
      (
        rootCid: string,
        path: string,
        options?: { signal?: AbortSignal },
      ): Promise<ReadableStream<Uint8Array>> => {
        expect(rootCid).toBe("legacy-app-cid");
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return Promise.resolve(bytesStream(`legacy:${path}`));
      },
    );
    const context: WebAppContext = {
      appCid: "legacy-app-cid",
      readFile,
    };

    const app = await startApp({ context });
    const response = await fetch(new URL("frame/index.html", app.url));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("legacy:resources/web/index.html");
    expect(readFile).toHaveBeenCalledWith(
      "legacy-app-cid",
      "resources/web/index.html",
      { signal: expect.any(AbortSignal) as AbortSignal },
    );
  });
});
