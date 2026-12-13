import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { VfsNode } from "@ipab/app-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmbeddedViewRegistry,
  createEmbeddedViewTool,
  DEFAULT_EMBEDDED_VIEW_TOOL_NAME,
  DEFAULT_MAX_EMBEDDED_VIEW_BYTES,
  EMBEDDED_VIEW_CHILD_CSP,
  EMBEDDED_VIEW_PROTOCOL,
  injectEmbeddedViewCsp,
  MAX_EMBEDDED_VIEW_BYTES_CAP,
  normalizeEmbeddedViewEntry,
  validateEmbeddedViewCid,
  wrapEmbeddedViewModule,
} from "../src/index.js";
import {
  connectEmbeddedView,
  createEmbeddedViewHost,
  detectEmbeddedViewSupport,
  EMBEDDED_VIEW_PROTOCOL as VIEW_EMBEDDED_VIEW_PROTOCOL,
  type EmbeddedViewChildDocumentLike,
  type EmbeddedViewChildErrorEventLike,
  type EmbeddedViewChildRejectionEventLike,
  type EmbeddedViewChildWindowLike,
  type EmbeddedViewContainerLike,
  type EmbeddedViewDocumentLike,
  type EmbeddedViewHostState,
  type EmbeddedViewIframeContentWindowLike,
  type EmbeddedViewIframeLike,
  type EmbeddedViewResizeObserverLike,
  type EmbeddedViewWindowLike,
  type McpAppMessageEventLike,
  type McpAppToolCallResult,
} from "../src/view.js";

const VALID_CID = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const SECOND_CID =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

function fileNode(content: string | Uint8Array): VfsNode {
  const bytes =
    typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return {
    type: "file",
    cid: VALID_CID,
    content: ReadableStream.from([bytes]),
  };
}

interface MockIframeRecord {
  readonly iframe: EmbeddedViewIframeLike;
  readonly attributes: Record<string, string>;
  readonly posted: Array<{ message: unknown; origin: string }>;
  removed: boolean;
}

function createHostTestEnv(options?: { readonly withCrypto?: boolean }) {
  const messageListeners = new Set<(event: McpAppMessageEventLike) => void>();
  const iframes: MockIframeRecord[] = [];
  const appended: EmbeddedViewIframeLike[] = [];
  let uuidSeq = 0;

  const win: EmbeddedViewWindowLike = {
    addEventListener(_type, listener) {
      messageListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      messageListeners.delete(listener);
    },
    ...(options?.withCrypto === false
      ? {}
      : {
          crypto: {
            randomUUID: () => `uuid-${String(++uuidSeq)}`,
          },
        }),
  };

  const doc: EmbeddedViewDocumentLike = {
    createElement() {
      const attributes: Record<string, string> = {};
      const posted: Array<{ message: unknown; origin: string }> = [];
      const contentWindow: EmbeddedViewIframeContentWindowLike = {
        postMessage(message, origin) {
          posted.push({ message, origin });
        },
      };
      const record: MockIframeRecord = {
        attributes,
        posted,
        removed: false,
        iframe: {
          contentWindow,
          style: { width: "", height: "", border: "", display: "" },
          srcdoc: "",
          setAttribute(name, value) {
            attributes[name] = value;
          },
          remove() {
            record.removed = true;
          },
        },
      };
      iframes.push(record);
      return record.iframe;
    },
  };

  const container: EmbeddedViewContainerLike = {
    appendChild(child) {
      appended.push(child);
      return child;
    },
  };

  function dispatchMessage(source: unknown, data: unknown): void {
    for (const listener of [...messageListeners]) {
      listener({ source, data });
    }
  }

  return {
    win,
    doc,
    container,
    iframes,
    appended,
    dispatchMessage,
    get listenerCount() {
      return messageListeners.size;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("embedded-view server primitives", { tags: ["unit"] }, () => {
  it("exports matching protocol constants across server and browser entries", () => {
    expect(EMBEDDED_VIEW_PROTOCOL).toBe("ipab.embedded-view/v1");
    expect(VIEW_EMBEDDED_VIEW_PROTOCOL).toBe(EMBEDDED_VIEW_PROTOCOL);
    expect(DEFAULT_EMBEDDED_VIEW_TOOL_NAME).toBe("ipab_embedded_view_load");
    expect(DEFAULT_MAX_EMBEDDED_VIEW_BYTES).toBe(512 * 1024);
    expect(MAX_EMBEDDED_VIEW_BYTES_CAP).toBe(768 * 1024);
  });

  it("validates CIDs and entry paths strictly", () => {
    expect(validateEmbeddedViewCid(VALID_CID)).toBe(VALID_CID);
    expect(() => validateEmbeddedViewCid("")).toThrow(/non-empty/);
    expect(() => validateEmbeddedViewCid("a".repeat(257))).toThrow(/1 to 256/);
    for (const bad of [
      "bafy bad",
      "bafy/path",
      "bafy\\path",
      "bafy%20cid",
      "bafy.cid",
      "bafy\u0000cid",
    ]) {
      expect(() => validateEmbeddedViewCid(bad)).toThrow(
        /Invalid embedded view CID/,
      );
    }

    expect(normalizeEmbeddedViewEntry("./sub/viewer.mjs")).toBe(
      "sub/viewer.mjs",
    );
    expect(normalizeEmbeddedViewEntry("a//b/index.html")).toBe(
      "a/b/index.html",
    );
    for (const badEntry of [
      "%2e%2e/secret.txt",
      "dir%2ffile.html",
      "file%00.html",
      "../secret.txt",
      "a\\b.html",
      "/abs.html",
      "bad\u0000name.html",
    ]) {
      expect(() => normalizeEmbeddedViewEntry(badEntry)).toThrow();
    }
    expect(() => normalizeEmbeddedViewEntry(123 as unknown as string)).toThrow(
      /non-empty string/,
    );
  });

  it("manages registry allow, disallow, clear, list, and revoke semantics", () => {
    const regFromArray = createEmbeddedViewRegistry([
      { cid: VALID_CID, entry: "./viewer.mjs" },
    ]);
    expect(regFromArray.has(VALID_CID, "viewer.mjs")).toBe(true);
    expect(regFromArray.get(VALID_CID, "viewer.mjs")).toEqual({
      cid: VALID_CID,
      entry: "viewer.mjs",
      mode: "module",
    });

    const reg = createEmbeddedViewRegistry({
      initialEntries: [
        { cid: VALID_CID, entry: "index.html" },
        { cid: VALID_CID, entry: "custom.txt", mode: "module" },
      ],
    });
    expect(reg.revoked).toBe(false);
    expect(reg.list()).toHaveLength(2);
    expect(reg.get(VALID_CID, "index.html")?.mode).toBe("html");
    expect(reg.get(VALID_CID, "custom.txt")?.mode).toBe("module");

    // Invalid queries never throw
    expect(reg.has("bad/cid", "index.html")).toBe(false);
    expect(reg.get(VALID_CID, "../escape")).toBeUndefined();
    expect(reg.disallow("bad/cid", "index.html")).toBe(false);

    expect(reg.disallow(VALID_CID, "index.html")).toBe(true);
    expect(reg.has(VALID_CID, "index.html")).toBe(false);

    reg.clear();
    expect(reg.list()).toHaveLength(0);
    reg.allow({ cid: SECOND_CID, entry: "app.js" });
    expect(reg.has(SECOND_CID, "app.js")).toBe(true);

    reg.revoke();
    expect(reg.revoked).toBe(true);
    expect(reg.has(SECOND_CID, "app.js")).toBe(false);
    expect(reg.get(SECOND_CID, "app.js")).toBeUndefined();
    expect(reg.list()).toEqual([]);
    expect(reg.disallow(SECOND_CID, "app.js")).toBe(false);
    expect(() => reg.allow({ cid: VALID_CID, entry: "index.html" })).toThrow(
      /revoked/,
    );
  });

  it("injects strict CSP meta tag into HTML documents in all structural cases", () => {
    const expectedMeta = `<meta http-equiv="Content-Security-Policy" content="${EMBEDDED_VIEW_CHILD_CSP}">`;

    expect(
      injectEmbeddedViewCsp("<html><head><title>Hi</title></head></html>"),
    ).toBe(`<html><head>${expectedMeta}<title>Hi</title></head></html>`);

    expect(
      injectEmbeddedViewCsp(
        '<!-- <head>fake</head> --><html><HEAD lang="en"><style></style></HEAD></html>',
      ),
    ).toBe(
      `<!-- <head>fake</head> --><html><HEAD lang="en">${expectedMeta}<style></style></HEAD></html>`,
    );

    expect(
      injectEmbeddedViewCsp("<!doctype html><html><body>hi</body></html>"),
    ).toBe(
      `<!doctype html><html><head>${expectedMeta}</head><body>hi</body></html>`,
    );

    expect(injectEmbeddedViewCsp("<!DOCTYPE html><div>hi</div>")).toBe(
      `<!DOCTYPE html>${expectedMeta}<div>hi</div>`,
    );

    expect(injectEmbeddedViewCsp("<div>fragment</div>")).toBe(
      `${expectedMeta}\n<div>fragment</div>`,
    );

    // Non-prolog tags containing fake <head> text must NOT bypass CSP injection
    expect(
      injectEmbeddedViewCsp(
        '<script>/* <head> */ fetch("https://example.com")</script>',
      ),
    ).toBe(
      `${expectedMeta}\n<script>/* <head> */ fetch("https://example.com")</script>`,
    );

    expect(injectEmbeddedViewCsp('<img alt="<head>">')).toBe(
      `${expectedMeta}\n<img alt="<head>">`,
    );

    expect(
      injectEmbeddedViewCsp(
        '<!doctype html><!-- comment --><html lang="en"><!-- c2 --><head><title>x</title></head>',
      ),
    ).toBe(
      `<!doctype html><!-- comment --><html lang="en"><!-- c2 --><head>${expectedMeta}<title>x</title></head>`,
    );
  });

  it("wraps standalone ESM modules with CSP, bootstrap, and script-tag escaping", () => {
    const wrapped = wrapEmbeddedViewModule(
      'const x = "</script><!--test--></SCRIPT>";\nipabEmbeddedView.connect(({ container, payload }) => { container.textContent = String(payload); });',
    );
    expect(wrapped).toContain(EMBEDDED_VIEW_CHILD_CSP);
    expect(wrapped).toContain('<div id="app"></div>');
    expect(wrapped).toContain("window.ipabEmbeddedView=Object.freeze");
    expect(wrapped).toContain('<script type="module">');
    expect(wrapped).toContain("<\\/script><\\!--test--><\\/script>");
    expect(wrapped).not.toContain("</script><!--test--></SCRIPT>");
  });
});

describe("createEmbeddedViewTool", { tags: ["unit"] }, () => {
  it("validates tool options", () => {
    const registry = createEmbeddedViewRegistry();
    const context = { get: vi.fn() };
    expect(() =>
      createEmbeddedViewTool({ context, registry, maxBytes: 0 }),
    ).toThrow(/maxBytes/);
    expect(() =>
      createEmbeddedViewTool({
        context,
        registry,
        maxBytes: MAX_EMBEDDED_VIEW_BYTES_CAP + 1,
      }),
    ).toThrow(/maxBytes/);
    expect(() =>
      createEmbeddedViewTool({ context, registry, maxBytes: 1.5 }),
    ).toThrow(/maxBytes/);
    expect(() =>
      createEmbeddedViewTool({ context, registry, toolName: "   " }),
    ).toThrow(/toolName/);
  });

  it("loads authorized HTML and module views and enforces security/budget rules", async () => {
    const registry = createEmbeddedViewRegistry({
      initialEntries: [
        { cid: VALID_CID, entry: "index.html" },
        { cid: VALID_CID, entry: "viewer.mjs" },
        { cid: VALID_CID, entry: "dir" },
        { cid: VALID_CID, entry: "bad-utf8.html" },
        { cid: VALID_CID, entry: "big.html" },
        { cid: VALID_CID, entry: "near-cap.mjs" },
        { cid: VALID_CID, entry: "boom.html" },
      ],
    });

    const context = {
      get: vi.fn(async (_cid: string, path?: string): Promise<VfsNode> => {
        await Promise.resolve();
        if (path === "index.html") {
          return fileNode("<html><head></head><body>Hello</body></html>");
        }
        if (path === "viewer.mjs") {
          return fileNode("console.log('ok');");
        }
        if (path === "dir") {
          return { type: "directory", cid: VALID_CID, entries: [] };
        }
        if (path === "bad-utf8.html") {
          return fileNode(new Uint8Array([0xff, 0xfe, 0xfd]));
        }
        if (path === "big.html") {
          return fileNode("a".repeat(2048));
        }
        if (path === "near-cap.mjs") {
          return fileNode("x".repeat(MAX_EMBEDDED_VIEW_BYTES_CAP - 10));
        }
        throw new Error("Store read failure");
      }),
    };

    const tool = createEmbeddedViewTool({
      context,
      registry,
      maxBytes: 1024,
    });
    expect(tool.name).toBe(DEFAULT_EMBEDDED_VIEW_TOOL_NAME);
    expect(tool.visibility).toEqual(["app"]);
    expect(tool.annotations).toEqual({ readOnlyHint: true });

    // Authorized HTML
    const htmlRes = await tool.handler(
      { cid: VALID_CID, entry: "./index.html" },
      {},
    );
    expect(htmlRes.isError).toBeUndefined();
    expect(htmlRes.structuredContent?.["protocol"]).toBe(
      EMBEDDED_VIEW_PROTOCOL,
    );
    expect(htmlRes.structuredContent?.["html"]).toContain(
      EMBEDDED_VIEW_CHILD_CSP,
    );
    expect((htmlRes.content[0] as { text: string }).text).not.toContain(
      "<body>Hello</body>",
    );

    // Authorized module
    const modRes = await tool.handler(
      { cid: VALID_CID, entry: "viewer.mjs" },
      {},
    );
    expect(modRes.isError).toBeUndefined();
    expect(modRes.structuredContent?.["html"]).toContain(
      '<script type="module">',
    );

    // Unauthorized CID / entry
    const unauth = await tool.handler(
      { cid: SECOND_CID, entry: "index.html" },
      {},
    );
    expect(unauth.isError).toBe(true);
    expect((unauth.content[0] as { text: string }).text).toContain(
      "not authorized",
    );

    // Invalid schema (extra key)
    const badSchema = await tool.handler(
      { cid: VALID_CID, entry: "index.html", extra: true },
      {},
    );
    expect(badSchema.isError).toBe(true);

    // Percent-encoded traversal
    const encoded = await tool.handler(
      { cid: VALID_CID, entry: "%2e%2e/secret.txt" },
      {},
    );
    expect(encoded.isError).toBe(true);
    expect((encoded.content[0] as { text: string }).text).toContain(
      "percent-encoding",
    );

    // Non-file node
    const dirRes = await tool.handler({ cid: VALID_CID, entry: "dir" }, {});
    expect(dirRes.isError).toBe(true);
    expect((dirRes.content[0] as { text: string }).text).toContain(
      "expected a file",
    );

    // Raw budget exceeded
    const bigRes = await tool.handler(
      { cid: VALID_CID, entry: "big.html" },
      {},
    );
    expect(bigRes.isError).toBe(true);

    // Wrapped HTML exceeds MAX_EMBEDDED_VIEW_BYTES_CAP
    const capTool = createEmbeddedViewTool({
      context,
      registry,
      maxBytes: MAX_EMBEDDED_VIEW_BYTES_CAP,
    });
    const capRes = await capTool.handler(
      { cid: VALID_CID, entry: "near-cap.mjs" },
      {},
    );
    expect(capRes.isError).toBe(true);
    expect((capRes.content[0] as { text: string }).text).toContain(
      "maximum wrapped size",
    );

    // Invalid UTF-8
    const utf8Res = await tool.handler(
      { cid: VALID_CID, entry: "bad-utf8.html" },
      {},
    );
    expect(utf8Res.isError).toBe(true);
    expect((utf8Res.content[0] as { text: string }).text).toContain(
      "not valid UTF-8",
    );

    // Store error
    const boomRes = await tool.handler(
      { cid: VALID_CID, entry: "boom.html" },
      {},
    );
    expect(boomRes.isError).toBe(true);
    expect((boomRes.content[0] as { text: string }).text).toContain(
      "Store read failure",
    );

    // Pre-aborted signal
    const ac = new AbortController();
    ac.abort(new Error("user cancelled"));
    const abortedRes = await tool.handler(
      { cid: VALID_CID, entry: "index.html" },
      { signal: ac.signal },
    );
    expect(abortedRes.isError).toBe(true);
    expect((abortedRes.content[0] as { text: string }).text).toContain(
      "user cancelled",
    );

    // Revoked registry
    registry.revoke();
    const revokedRes = await tool.handler(
      { cid: VALID_CID, entry: "index.html" },
      {},
    );
    expect(revokedRes.isError).toBe(true);
    expect((revokedRes.content[0] as { text: string }).text).toContain(
      "revoked",
    );
  });

  it("rejects mid-flight revocation or disallow while reading stream", async () => {
    const encoder = new TextEncoder();

    // Case 1: registry.revoke() called while readBoundedStream is in flight
    const revokeRegistry = createEmbeddedViewRegistry({
      initialEntries: [{ cid: VALID_CID, entry: "slow.html" }],
    });
    const revokeTool = createEmbeddedViewTool({
      registry: revokeRegistry,
      context: {
        get: vi.fn(async () => {
          await Promise.resolve();
          return {
            type: "file" as const,
            cid: VALID_CID,
            content: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode("<html><body>secret</body></html>"),
                );
                revokeRegistry.revoke();
                controller.close();
              },
            }),
          };
        }),
      },
    });
    const revokedInFlight = await revokeTool.handler(
      { cid: VALID_CID, entry: "slow.html" },
      {},
    );
    expect(revokedInFlight.isError).toBe(true);
    expect(revokedInFlight.structuredContent).toBeUndefined();
    expect((revokedInFlight.content[0] as { text: string }).text).toContain(
      "revoked",
    );

    // Case 2: registry.disallow() called while readBoundedStream is in flight
    const disallowRegistry = createEmbeddedViewRegistry({
      initialEntries: [{ cid: VALID_CID, entry: "slow.html" }],
    });
    const disallowTool = createEmbeddedViewTool({
      registry: disallowRegistry,
      context: {
        get: vi.fn(async () => {
          await Promise.resolve();
          return {
            type: "file" as const,
            cid: VALID_CID,
            content: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode("<html><body>secret</body></html>"),
                );
                disallowRegistry.disallow(VALID_CID, "slow.html");
                controller.close();
              },
            }),
          };
        }),
      },
    });
    const disallowedInFlight = await disallowTool.handler(
      { cid: VALID_CID, entry: "slow.html" },
      {},
    );
    expect(disallowedInFlight.isError).toBe(true);
    expect(disallowedInFlight.structuredContent).toBeUndefined();
    expect((disallowedInFlight.content[0] as { text: string }).text).toContain(
      "no longer authorized",
    );

    // Case 3: registry.revoke() called while context.get() is in flight
    const getRevokeRegistry = createEmbeddedViewRegistry({
      initialEntries: [{ cid: VALID_CID, entry: "slow-get.html" }],
    });
    let cancelled = false;
    const getRevokeTool = createEmbeddedViewTool({
      registry: getRevokeRegistry,
      context: {
        get: vi.fn(async () => {
          await Promise.resolve();
          getRevokeRegistry.revoke();
          return {
            type: "file" as const,
            cid: VALID_CID,
            content: new ReadableStream<Uint8Array>({
              cancel() {
                cancelled = true;
              },
            }),
          };
        }),
      },
    });
    const revokedDuringGet = await getRevokeTool.handler(
      { cid: VALID_CID, entry: "slow-get.html" },
      {},
    );
    expect(revokedDuringGet.isError).toBe(true);
    expect(revokedDuringGet.structuredContent).toBeUndefined();
    expect(cancelled).toBe(true);
  });
});

describe(
  "embedded-view browser host and child client",
  { tags: ["unit"] },
  () => {
    it("keeps embedded-view-host.ts free of Node.js and zod imports", async () => {
      const hostSource = await readFile(
        resolve(import.meta.dirname, "../src/embedded-view-host.ts"),
        "utf8",
      );
      expect(hostSource).not.toMatch(/from\s+["']node:/);
      expect(hostSource).not.toMatch(/from\s+["']zod["']/);
    });

    it("detects host capability states accurately", () => {
      expect(detectEmbeddedViewSupport(undefined).status).toBe("unknown");
      expect(detectEmbeddedViewSupport({}).status).toBe("unknown");
      expect(
        detectEmbeddedViewSupport({ embeddedViews: { other: true } }).status,
      ).toBe("unknown");
      expect(detectEmbeddedViewSupport({ embeddedViews: false }).status).toBe(
        "unsupported",
      );
      expect(
        detectEmbeddedViewSupport({ embeddedViews: { srcdoc: false } }).status,
      ).toBe("unsupported");
      expect(
        detectEmbeddedViewSupport({ embeddedViews: { srcdoc: true } }),
      ).toEqual({ status: "supported" });
      expect(
        detectEmbeddedViewSupport({
          embeddedViews: { srcdoc: true, nestedLevel: 2 },
        }),
      ).toEqual({ status: "supported", nestedLevel: 2 });
    });

    it("throws when browser window/document are missing", () => {
      expect(() =>
        createEmbeddedViewHost({
          client: { callTool: vi.fn() },
          container: { appendChild: vi.fn() },
        }),
      ).toThrow(/window and document/);
      expect(() =>
        connectEmbeddedView({
          onRender: vi.fn(),
        }),
      ).toThrow(/browser window/);
    });

    it("handles lazy load, cache hit, LRU eviction, hot-update, spoofing, resize, and errors", async () => {
      const env = createHostTestEnv();
      const states: EmbeddedViewHostState[] = [];
      const resizes: number[] = [];
      const errors: Array<{ message: string; code?: string }> = [];

      const callTool = vi.fn(
        async (_name: string, args?: Record<string, unknown>) => {
          await Promise.resolve();
          const cid = typeof args?.["cid"] === "string" ? args["cid"] : "";
          const entry =
            typeof args?.["entry"] === "string" ? args["entry"] : "";
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              protocol: EMBEDDED_VIEW_PROTOCOL,
              cid,
              entry,
              html: `<html><body>${cid}/${entry}</body></html>`,
              byteLength: 32,
            },
          } satisfies McpAppToolCallResult;
        },
      );

      const host = createEmbeddedViewHost({
        client: {
          callTool,
          hostCapabilities: { embeddedViews: { srcdoc: true } },
        },
        container: env.container,
        maxCacheEntries: 2,
        onStateChange: (s) => states.push(s),
        onResize: (h) => resizes.push(h),
        onError: (message, detail) =>
          errors.push({
            message,
            ...(detail?.code ? { code: detail.code } : {}),
          }),
        window: env.win,
        document: env.doc,
      });

      expect(host.state.status).toBe("idle");
      expect(host.capability.status).toBe("supported");
      expect(callTool).not.toHaveBeenCalled();

      await host.mount({
        cid: VALID_CID,
        entry: "index.html",
        payload: { n: 1 },
      });
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(env.iframes).toHaveLength(1);
      const first = env.iframes[0]!;
      expect(first.attributes["sandbox"]).toBe("allow-scripts");
      expect(first.attributes["referrerpolicy"]).toBe("no-referrer");
      expect(host.state.status).toBe("mounting");

      // Update while mounting updates pendingPayload
      await host.mount({
        cid: VALID_CID,
        entry: "./index.html",
        payload: { n: 2 },
      });
      expect(callTool).toHaveBeenCalledTimes(1);

      // Spoofed source and spoofed instanceId must be ignored
      env.dispatchMessage(
        {},
        { protocol: EMBEDDED_VIEW_PROTOCOL, type: "ready" },
      );
      env.dispatchMessage(first.iframe.contentWindow, {
        protocol: "other",
        type: "ready",
      });
      env.dispatchMessage(first.iframe.contentWindow, {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "ready",
        instanceId: "wrong-id",
      });
      expect(host.state.status).toBe("mounting");

      // Legitimate ready delivers latest pending payload { n: 2 }
      env.dispatchMessage(first.iframe.contentWindow, {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "ready",
      });
      expect(host.state.status).toBe("ready");
      expect(first.posted).toHaveLength(1);
      expect(first.posted[0]?.message).toEqual({
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "render",
        instanceId: "uuid-1",
        payload: { n: 2 },
      });

      // Hot-update via mount() and update() does not rebuild iframe
      await host.mount({
        cid: VALID_CID,
        entry: "index.html",
        payload: { n: 3 },
      });
      host.update({ n: 4 });
      expect(env.iframes).toHaveLength(1);
      expect(first.posted).toHaveLength(3);
      expect(
        (first.posted[2]?.message as { payload: unknown }).payload,
      ).toEqual({ n: 4 });

      // Resize validation and clamping
      env.dispatchMessage(first.iframe.contentWindow, {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "resize",
        instanceId: "uuid-1",
        height: -5,
      });
      env.dispatchMessage(first.iframe.contentWindow, {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "resize",
        instanceId: "uuid-1",
        height: 999999,
      });
      env.dispatchMessage(first.iframe.contentWindow, {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "resize",
        instanceId: "uuid-1",
        height: 420,
      });
      expect(resizes).toEqual([10_000, 420]);
      expect(first.iframe.style.height).toBe("420px");

      // Child error transitions to local error state
      env.dispatchMessage(first.iframe.contentWindow, {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "error",
        instanceId: "uuid-1",
        message: "View crashed",
        code: "RENDER_ERROR",
      });
      expect(host.state.status).toBe("error");
      expect(errors).toEqual([
        { message: "View crashed", code: "RENDER_ERROR" },
      ]);

      // Unmount + remount hits cache
      host.unmount();
      expect(first.removed).toBe(true);
      expect(host.state.status).toBe("idle");

      await host.mount({
        cid: VALID_CID,
        entry: "index.html",
        payload: { n: 5 },
      });
      expect(callTool).toHaveBeenCalledTimes(1);
      expect(host.state.cacheHit).toBe(true);

      // LRU eviction (maxCacheEntries = 2)
      await host.mount({ cid: SECOND_CID, entry: "a.html" });
      await host.mount({ cid: SECOND_CID, entry: "b.html" });
      expect(callTool).toHaveBeenCalledTimes(3);
      // VALID_CID/index.html was evicted
      await host.mount({ cid: VALID_CID, entry: "index.html" });
      expect(callTool).toHaveBeenCalledTimes(4);

      host.invalidate(VALID_CID, "index.html");
      host.clearCache();
      host.dispose();
      expect(env.listenerCount).toBe(0);
      await expect(
        host.mount({ cid: VALID_CID, entry: "index.html" }),
      ).rejects.toThrow(/disposed/);
    });

    it("guards against rapid switch races, never caches errors, and handles timeout and unsupported hosts", async () => {
      vi.useFakeTimers();

      // 1. Unsupported host
      const unsupportedEnv = createHostTestEnv({ withCrypto: false });
      const unsupportedCallTool = vi.fn();
      const unsupportedErrors: string[] = [];
      const unsupportedHost = createEmbeddedViewHost({
        client: {
          callTool: unsupportedCallTool,
          hostCapabilities: { embeddedViews: { srcdoc: false } },
        },
        container: unsupportedEnv.container,
        onError: (msg) => unsupportedErrors.push(msg),
        window: unsupportedEnv.win,
        document: unsupportedEnv.doc,
      });
      await unsupportedHost.mount({ cid: VALID_CID, entry: "index.html" });
      expect(unsupportedCallTool).not.toHaveBeenCalled();
      expect(unsupportedHost.state.status).toBe("unsupported");
      expect(unsupportedErrors[0]).toContain("explicitly disables");
      unsupportedHost.dispose();

      // 2. Rapid switch race protection + error non-caching + timeout diagnostics
      const env = createHostTestEnv({ withCrypto: false });
      let resolveFirst!: (val: McpAppToolCallResult) => void;
      let resolveSecond!: (val: McpAppToolCallResult) => void;
      let callCount = 0;

      const callTool = vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<McpAppToolCallResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        if (callCount === 2) {
          return new Promise<McpAppToolCallResult>((resolve) => {
            resolveSecond = resolve;
          });
        }
        if (callCount === 3) {
          return Promise.resolve({
            isError: true,
            content: [{ type: "text", text: "Denied by server" }],
          } satisfies McpAppToolCallResult);
        }
        if (callCount === 4) {
          return Promise.resolve({
            content: [],
            structuredContent: { protocol: "wrong" },
          } satisfies McpAppToolCallResult);
        }
        return Promise.reject(new Error("RPC transport failed"));
      });

      const errorMessages: string[] = [];
      const host = createEmbeddedViewHost({
        client: {
          callTool,
          hostCapabilities: { embeddedViews: { srcdoc: true, nestedLevel: 2 } },
        },
        container: env.container,
        timeoutMs: 250,
        onError: (msg) => errorMessages.push(msg),
        window: env.win,
        document: env.doc,
      });

      const p1 = host.mount({ cid: VALID_CID, entry: "first.html" });
      const p2 = host.mount({ cid: VALID_CID, entry: "second.html" });

      resolveSecond({
        content: [],
        structuredContent: {
          protocol: EMBEDDED_VIEW_PROTOCOL,
          cid: VALID_CID,
          entry: "second.html",
          html: "<html>second</html>",
          byteLength: 19,
        },
      });
      await p2;

      // Stale first response resolves later and must be ignored
      resolveFirst({
        content: [],
        structuredContent: {
          protocol: EMBEDDED_VIEW_PROTOCOL,
          cid: VALID_CID,
          entry: "first.html",
          html: "<html>first</html>",
          byteLength: 18,
        },
      });
      await p1;

      expect(env.iframes).toHaveLength(1);
      expect(env.iframes[0]?.iframe.srcdoc).toBe("<html>second</html>");

      // Handshake timeout triggers diagnostic error
      vi.advanceTimersByTime(300);
      expect(host.state.status).toBe("error");
      expect(host.state.error).toContain("level 2");
      expect(env.iframes[0]?.removed).toBe(true);

      // Error responses are never cached
      await host.mount({ cid: SECOND_CID, entry: "err.html" });
      expect(host.state.error).toBe("Denied by server");

      await host.mount({ cid: SECOND_CID, entry: "err.html" });
      expect(host.state.error).toContain("invalid response");

      await host.mount({ cid: SECOND_CID, entry: "err.html" });
      expect(host.state.error).toBe("RPC transport failed");
      expect(callTool).toHaveBeenCalledTimes(5);
      expect(errorMessages.length).toBeGreaterThanOrEqual(4);

      host.dispose();
    });

    it("ignores messages with source: null when iframe.contentWindow is null", async () => {
      const env = createHostTestEnv();
      const nullContentWindowDoc: EmbeddedViewDocumentLike = {
        createElement() {
          const iframe: EmbeddedViewIframeLike = {
            contentWindow: null,
            style: { width: "", height: "", border: "", display: "" },
            srcdoc: "",
            setAttribute() {},
            remove() {},
          };
          return iframe;
        },
      };

      const onError = vi.fn();
      const host = createEmbeddedViewHost({
        client: {
          callTool: vi.fn(async () => {
            await Promise.resolve();
            return {
              content: [{ type: "text", text: "ok" }],
              structuredContent: {
                protocol: EMBEDDED_VIEW_PROTOCOL,
                cid: VALID_CID,
                entry: "index.html",
                html: "<html><body>hi</body></html>",
                byteLength: 28,
              },
            } satisfies McpAppToolCallResult;
          }),
          hostCapabilities: { embeddedViews: { srcdoc: true } },
        },
        container: env.container,
        onError,
        window: env.win,
        document: nullContentWindowDoc,
      });

      await host.mount({ cid: VALID_CID, entry: "index.html" });
      expect(host.state.status).toBe("mounting");

      // Both ready and error messages with source: null must be ignored
      env.dispatchMessage(null, {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "ready",
      });
      expect(host.state.status).toBe("mounting");

      env.dispatchMessage(null, {
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "error",
        message: "spoofed null-source error",
      });
      expect(host.state.status).toBe("mounting");
      expect(onError).not.toHaveBeenCalled();

      host.dispose();
    });

    it("connects child embedded view with handshake, render, resize, error forwarding, and dispose", async () => {
      const posted: Array<{ message: unknown; origin: string }> = [];
      const messageListeners = new Set<(e: McpAppMessageEventLike) => void>();
      const errorListeners = new Set<
        (e: EmbeddedViewChildErrorEventLike) => void
      >();
      const rejectionListeners = new Set<
        (e: EmbeddedViewChildRejectionEventLike) => void
      >();
      let resizeCb: (() => void) | undefined;
      let observerDisconnected = false;

      const parent = {
        postMessage(message: unknown, origin: string) {
          posted.push({ message, origin });
        },
      };

      class MockResizeObserver implements EmbeddedViewResizeObserverLike {
        constructor(cb: () => void) {
          resizeCb = cb;
        }
        observe(): void {}
        disconnect(): void {
          observerDisconnected = true;
        }
      }

      const childWin: EmbeddedViewChildWindowLike = {
        parent,
        ResizeObserver: MockResizeObserver,
        addEventListener(type: string, listener: unknown) {
          if (type === "message") {
            messageListeners.add(
              listener as (e: McpAppMessageEventLike) => void,
            );
          } else if (type === "error") {
            errorListeners.add(
              listener as (e: EmbeddedViewChildErrorEventLike) => void,
            );
          } else if (type === "unhandledrejection") {
            rejectionListeners.add(
              listener as (e: EmbeddedViewChildRejectionEventLike) => void,
            );
          }
        },
        removeEventListener(type: string, listener: unknown) {
          if (type === "message") {
            messageListeners.delete(
              listener as (e: McpAppMessageEventLike) => void,
            );
          } else if (type === "error") {
            errorListeners.delete(
              listener as (e: EmbeddedViewChildErrorEventLike) => void,
            );
          } else if (type === "unhandledrejection") {
            rejectionListeners.delete(
              listener as (e: EmbeddedViewChildRejectionEventLike) => void,
            );
          }
        },
      };

      const childDoc: EmbeddedViewChildDocumentLike = {
        documentElement: { scrollHeight: 300 },
        body: { scrollHeight: 280 },
      };

      const received: unknown[] = [];
      const caught: unknown[] = [];
      let shouldThrow = false;

      const client = connectEmbeddedView({
        window: childWin,
        document: childDoc,
        onRender: (payload) => {
          if (shouldThrow) {
            throw new Error("sync boom");
          }
          received.push(payload);
        },
        onError: (err) => caught.push(err),
      });

      expect(posted[0]?.message).toEqual({
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "ready",
      });

      // Ignore foreign source
      for (const l of messageListeners) {
        l({
          source: {},
          data: {
            protocol: EMBEDDED_VIEW_PROTOCOL,
            type: "render",
            instanceId: "inst-1",
            payload: "bad",
          },
        });
      }
      expect(received).toEqual([]);

      // Deliver render from parent
      for (const l of messageListeners) {
        l({
          source: parent,
          data: {
            protocol: EMBEDDED_VIEW_PROTOCOL,
            type: "render",
            instanceId: "inst-1",
            payload: { hello: "world" },
          },
        });
      }
      await Promise.resolve();
      expect(received).toEqual([{ hello: "world" }]);
      expect(posted[1]?.message).toEqual({
        protocol: EMBEDDED_VIEW_PROTOCOL,
        type: "resize",
        height: 300,
        instanceId: "inst-1",
      });

      // ResizeObserver callback + invalid height ignored
      resizeCb?.();
      client.reportHeight(0);
      client.reportHeight(Number.NaN);
      expect(posted).toHaveLength(3);

      // Sync render error + window error + unhandled rejection
      shouldThrow = true;
      for (const l of messageListeners) {
        l({
          source: parent,
          data: {
            protocol: EMBEDDED_VIEW_PROTOCOL,
            type: "render",
            instanceId: "inst-1",
            payload: {},
          },
        });
      }
      for (const l of errorListeners) {
        l({ message: "global fail" });
      }
      for (const l of rejectionListeners) {
        l({ reason: new Error("async fail") });
      }
      expect(caught).toHaveLength(3);
      expect(
        posted.some(
          (p) =>
            (p.message as { type?: string; message?: string }).type ===
              "error" &&
            (p.message as { message?: string }).message === "sync boom",
        ),
      ).toBe(true);

      client.dispose();
      client.dispose();
      expect(observerDisconnected).toBe(true);
      expect(messageListeners.size).toBe(0);
      expect(errorListeners.size).toBe(0);
      expect(rejectionListeners.size).toBe(0);
    });

    it("covers timeout diagnostics across capability modes, loading dedup, and async child errors", async () => {
      vi.useFakeTimers();

      // Timeout on unknown host capability + loading-state dedup + update while idle/loading
      const unknownEnv = createHostTestEnv();
      let resolveLoad!: (res: McpAppToolCallResult) => void;
      const unknownCallTool = vi.fn(
        () =>
          new Promise<McpAppToolCallResult>((resolve) => {
            resolveLoad = resolve;
          }),
      );
      const unknownHost = createEmbeddedViewHost({
        client: { callTool: unknownCallTool },
        container: unknownEnv.container,
        timeoutMs: 100,
        window: unknownEnv.win,
        document: unknownEnv.doc,
      });

      // No-op update & message while idle
      unknownHost.update({ ignored: true });
      unknownEnv.dispatchMessage(
        {},
        { protocol: EMBEDDED_VIEW_PROTOCOL, type: "ready" },
      );

      const firstMount = unknownHost.mount({
        cid: VALID_CID,
        entry: "view.html",
        payload: { v: 1 },
      });
      // Same (cid, entry) while loading deduplicates RPC and updates pendingPayload
      await unknownHost.mount({
        cid: VALID_CID,
        entry: "view.html",
        payload: { v: 2 },
      });
      unknownHost.update({ v: 3 });
      expect(unknownCallTool).toHaveBeenCalledTimes(1);

      resolveLoad({
        content: [],
        structuredContent: {
          protocol: EMBEDDED_VIEW_PROTOCOL,
          cid: VALID_CID,
          entry: "view.html",
          html: "<html>ok</html>",
          byteLength: 17,
        },
      });
      await firstMount;
      vi.advanceTimersByTime(150);
      expect(unknownHost.state.status).toBe("error");
      expect(unknownHost.state.error).toContain("did not advertise");
      unknownHost.dispose();
      unknownHost.dispose();

      // Timeout on supported non-nested host + fallback error messages
      const supportedEnv = createHostTestEnv();
      let step = 0;
      const supportedCallTool = vi.fn(() => {
        step += 1;
        if (step === 1) {
          return Promise.resolve({
            content: [],
            structuredContent: {
              protocol: EMBEDDED_VIEW_PROTOCOL,
              cid: VALID_CID,
              entry: "plain.html",
              html: "<html>plain</html>",
              byteLength: 18,
            },
          } satisfies McpAppToolCallResult);
        }
        if (step === 2) {
          return Promise.resolve({
            isError: true,
            content: [],
          } satisfies McpAppToolCallResult);
        }
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Intentional non-Error rejection coverage.
        return Promise.reject("raw-failure");
      });

      const supportedHost = createEmbeddedViewHost({
        client: {
          callTool: supportedCallTool,
          hostCapabilities: { embeddedViews: { srcdoc: true } },
        },
        container: supportedEnv.container,
        timeoutMs: 100,
        window: supportedEnv.win,
        document: supportedEnv.doc,
      });

      await supportedHost.mount({ cid: VALID_CID, entry: "plain.html" });
      vi.advanceTimersByTime(150);
      expect(supportedHost.state.status).toBe("error");
      expect(supportedHost.state.error).toContain("timed out after 100ms");

      // Child error with missing message uses default fallback
      await supportedHost.mount({ cid: VALID_CID, entry: "plain.html" });
      supportedEnv.dispatchMessage(
        supportedEnv.iframes[1]?.iframe.contentWindow,
        {
          protocol: EMBEDDED_VIEW_PROTOCOL,
          type: "error",
          message: "   ",
        },
      );
      expect(supportedHost.state.error).toBe(
        "Embedded view reported an error.",
      );

      // isError with empty content uses default fallback
      await supportedHost.mount({ cid: SECOND_CID, entry: "empty-err.html" });
      expect(supportedHost.state.error).toBe("Failed to load embedded view.");

      // Non-Error rejection uses default fallback
      await supportedHost.mount({ cid: SECOND_CID, entry: "raw-err.html" });
      expect(supportedHost.state.error).toBe("Failed to load embedded view.");
      supportedHost.dispose();

      // Async child render rejection + autoResize: false + string/object error formatting
      const childPosted: Array<{ message: unknown; origin: string }> = [];
      const childListeners = new Set<(e: McpAppMessageEventLike) => void>();
      const childWin: EmbeddedViewChildWindowLike = {
        parent: {
          postMessage(message, origin) {
            childPosted.push({ message, origin });
          },
        },
        addEventListener(type: string, listener: unknown) {
          if (type === "message") {
            childListeners.add(listener as (e: McpAppMessageEventLike) => void);
          }
        },
        removeEventListener(type: string, listener: unknown) {
          if (type === "message") {
            childListeners.delete(
              listener as (e: McpAppMessageEventLike) => void,
            );
          }
        },
      };

      const asyncClient = connectEmbeddedView({
        window: childWin,
        autoResize: false,
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Intentional non-Error rejection coverage.
        onRender: () => Promise.reject("async string error"),
      });
      for (const l of childListeners) {
        l({
          source: childWin.parent,
          data: {
            protocol: EMBEDDED_VIEW_PROTOCOL,
            type: "render",
            instanceId: "inst-async",
            payload: null,
          },
        });
      }
      await Promise.resolve();
      await Promise.resolve();
      asyncClient.reportError("manual error");
      expect(
        childPosted.some(
          (p) =>
            (p.message as { message?: string }).message ===
            "async string error",
        ),
      ).toBe(true);
      expect(
        childPosted.some(
          (p) => (p.message as { message?: string }).message === "manual error",
        ),
      ).toBe(true);
      asyncClient.dispose();
    });
  },
);
