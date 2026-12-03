import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { bytesStream, type CheckAppHostContext } from "../src/server/source.js";
import { runCheckWebApp } from "../src/server/web-host.js";

const testWorkRoot = fileURLToPath(new URL("../.test-work", import.meta.url));
const createdDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(testWorkRoot, { recursive: true });
  const dir = await mkdtemp(join(testWorkRoot, prefix));
  createdDirs.push(dir);
  return dir;
}

const VALID_BUNDLE_YAML = [
  "title: Demo Check",
  "description: Demo check for web host tests.",
  "entry: check.yaml",
  "type: .bundle-type.yaml",
  "",
].join("\n");
const VALID_CHECK_YAML = [
  "name: Demo Check",
  "description: Demo check for web host tests.",
  "implementation:",
  "  entry: impl.mjs",
  "parameter:",
  "  schema:",
  "    type: object",
  "    required: [value]",
  "    properties:",
  "      value:",
  "        type: string",
  "checkpoints:",
  "  - id: verify",
  "    title: Verify Value",
  "    description: Verify value equals ok.",
  "    instructions: Pass value=ok.",
  "    handler: verifyValue",
  "    output:",
  "      description: Echoed value.",
  "    rules:",
  "      - code: bad-value",
  "        description: Value must be ok.",
  "",
].join("\n");

const VALID_IMPL_MJS = `
export async function verifyValue(input, context) {
  if (input.value === "throw") throw new Error("handler boom");
  if (input.value === "throw-string") throw "string boom";
  if (input.value === "slow") {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 10000);
      context.signal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      }, { once: true });
    });
  }
  if (input.value !== "ok") {
    return { pass: false, problems: [{ code: "bad-value", context: { got: input.value } }] };
  }
  return { pass: true, output: { value: input.value } };
}
`;

async function buildBundleTypeJson(): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(new URL("../schemas/check.json", import.meta.url), "utf8");
}

async function createCheckFolder(): Promise<string> {
  const dir = await makeTempDir("web-host-check-");
  await writeFile(join(dir, ".bundle-type.yaml"), await buildBundleTypeJson());
  await writeFile(join(dir, ".bundle.yaml"), VALID_BUNDLE_YAML);
  await writeFile(join(dir, "check.yaml"), VALID_CHECK_YAML);
  await writeFile(join(dir, "impl.mjs"), VALID_IMPL_MJS);
  return dir;
}

const HTML_TEMPLATE =
  '<!doctype html><html><body><!--ipab:state--><div id="ipab-viewer"><!--ipab:viewer--></div></body></html>';

function createMockContext(
  extraFiles: ReadonlyMap<string, Uint8Array> = new Map(),
): CheckAppHostContext {
  const appFiles = new Map<string, Uint8Array>([
    ["resources/web/index.html", Buffer.from(HTML_TEMPLATE, "utf8")],
    ["resources/web/app.js", Buffer.from("console.log('ok');", "utf8")],
  ]);
  return {
    appCid: "bafyappcid00000000000000000000000000000000000000000000000",
    readFile(rootCid, path) {
      const store = rootCid === this.appCid ? appFiles : extraFiles;
      const bytes = store.get(path);
      if (!bytes)
        return Promise.reject(new Error(`Missing file: ${rootCid}/${path}`));
      return Promise.resolve(bytesStream(bytes));
    },
  };
}

function DummyViewer({ data }: { data: unknown }) {
  return createElement(
    "main",
    null,
    typeof data === "object" && data && "name" in data
      ? String(data.name)
      : "empty",
  );
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe("check-viewer web-host", { tags: ["mock"], timeout: 30_000 }, () => {
  it("validates source, folder, contentCid, and frontendRoot options", async () => {
    const context = createMockContext();
    await expect(
      runCheckWebApp({
        context,
        source: "abc",
        folder: "/tmp",
        viewer: DummyViewer,
        frontendRoot: "resources/web",
      }),
    ).rejects.toThrow(/cannot be combined/);

    await expect(
      runCheckWebApp({
        context,
        viewer: DummyViewer,
        frontendRoot: "resources/web",
      }),
    ).rejects.toThrow(/Provide exactly one/);

    await expect(
      runCheckWebApp({
        context,
        folder: await createCheckFolder(),
        viewer: DummyViewer,
        frontendRoot: "../escape",
      }),
    ).rejects.toThrow(/Invalid asset path/);
  });

  it("serves host page, SSR frame, assets, session RPCs, and folder error recovery", async () => {
    const folder = await createCheckFolder();
    const context = createMockContext();
    const abort = new AbortController();
    const diagnostics: string[] = [];

    let listeningUrl = "";
    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => {
      resolveReady = r;
    });

    const running = runCheckWebApp({
      context,
      source: folder,
      viewer: DummyViewer,
      frontendRoot: "resources/web",
      openBrowser: false,
      onDiagnostic: (msg) => diagnostics.push(msg),
      onListening: (url) => {
        listeningUrl = url;
        resolveReady();
      },
      signal: abort.signal,
    });

    await ready;
    expect(listeningUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const origin = listeningUrl.replace(/\/$/, "");

    // GET /
    const rootRes = await fetch(`${origin}/`);
    expect(rootRes.status).toBe(200);
    const rootHtml = await rootRes.text();
    const nonceMatch = /nonce="([a-f0-9]+)"/.exec(rootHtml);
    expect(nonceMatch).not.toBeNull();
    const secret = nonceMatch![1]!;

    // Wrong origin on GET / -> 403
    const badOriginRoot = await fetch(`${origin}/`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(badOriginRoot.status).toBe(403);

    // Wrong Host header -> 403
    const port = Number(new URL(origin).port);
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/",
          headers: { Host: "evil.example" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(badHostStatus).toBe(403);

    // GET /frame/index.html
    const frameRes = await fetch(`${origin}/frame/index.html`);
    expect(frameRes.status).toBe(200);
    const frameHtml = await frameRes.text();
    expect(frameHtml).toContain("Demo Check");
    expect(frameHtml).toContain('id="ipab-viewer-state"');
    expect(frameHtml).toContain('id="ipab-viewer-live"');

    // Wrong origin on GET /frame/ -> 403
    const badOriginFrame = await fetch(`${origin}/frame/index.html`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(badOriginFrame.status).toBe(403);

    // GET /frame/app.js
    const assetRes = await fetch(`${origin}/frame/app.js`);
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toContain("console.log('ok')");

    // Unsupported extension -> 415
    const badExt = await fetch(`${origin}/frame/file.unknown`);
    expect(badExt.status).toBe(415);

    // Dotfile path -> 400 (safeAssetPath rejects)
    const badPath = await fetch(`${origin}/frame/.hidden.js`);
    expect(badPath.status).toBe(400);

    // POST without required headers -> 403
    const unauthPost = await fetch(`${origin}/session`, {
      method: "POST",
      body: "{}",
    });
    expect(unauthPost.status).toBe(403);

    const post = (path: string, body: unknown) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Origin: origin,
          "X-IPAB-Web": secret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    // Non-object JSON body -> 400
    expect((await post("/session", [1, 2])).status).toBe(400);

    // Create session
    const sessRes = await post("/session", {});
    expect(sessRes.status).toBe(200);
    const { session } = (await sessRes.json()) as { session: string };
    expect(session).toBeTruthy();

    // Missing or unknown session -> 400
    expect((await post("/call", {})).status).toBe(400);
    expect((await post("/call", { session: "nope" })).status).toBe(400);

    // Unknown route -> 404
    expect((await post("/unknown", { session })).status).toBe(404);

    // viewerRevision
    const revRes = await post("/call", {
      session,
      id: "r1",
      method: "viewerRevision",
      input: {},
    });
    const revBody = (await revRes.json()) as {
      type: string;
      value: { revision: string; error: string; chunks: number };
    };
    expect(revBody.type).toBe("result");
    expect(revBody.value.error).toBe("");
    expect(revBody.value.chunks).toBeGreaterThanOrEqual(1);

    // viewerChunk valid & invalid
    const chunkRes = await post("/call", {
      session,
      id: "r2",
      method: "viewerChunk",
      input: { revision: revBody.value.revision, index: 0 },
    });
    const chunkBody = (await chunkRes.json()) as {
      type: string;
      value: string;
    };
    expect(chunkBody.type).toBe("result");
    expect(chunkBody.value).toContain("Demo Check");

    const badChunkRes = await post("/call", {
      session,
      id: "r3",
      method: "viewerChunk",
      input: { revision: "wrong", index: 0 },
    });
    const badChunkBody = (await badChunkRes.json()) as {
      type: string;
      error: { code: string };
    };
    expect(badChunkBody.type).toBe("error");
    expect(badChunkBody.error.code).toBe("MethodFailed");

    // viewerChunk with non-object input and out-of-range index
    expect(
      await (
        await post("/call", {
          session,
          id: "r3b",
          method: "viewerChunk",
          input: "bad",
        })
      ).json(),
    ).toMatchObject({ type: "error", error: { code: "MethodFailed" } });
    expect(
      await (
        await post("/call", {
          session,
          id: "r3c",
          method: "viewerChunk",
          input: { revision: revBody.value.revision, index: 99 },
        })
      ).json(),
    ).toMatchObject({ type: "error", error: { code: "MethodFailed" } });

    // runCheck pass, fail, and handler throw
    const passRes = await post("/call", {
      session,
      id: "r4",
      method: "runCheck",
      input: { input: { value: "ok" } },
    });
    expect(await passRes.json()).toMatchObject({
      type: "result",
      id: "r4",
      value: { ok: true, pass: true, checkpoint: "verify" },
    });

    const failRes = await post("/call", {
      session,
      id: "r5",
      method: "runCheck",
      input: { input: { value: "nope" } },
    });
    expect(await failRes.json()).toMatchObject({
      type: "result",
      id: "r5",
      value: { ok: true, pass: false, checkpoint: "verify" },
    });

    const errRes = await post("/call", {
      session,
      id: "r6",
      method: "runCheck",
      input: { input: { value: "throw" } },
    });
    const errBody = (await errRes.json()) as {
      type: string;
      id: string;
      value: { ok: boolean; error: string };
    };
    expect(errBody.type).toBe("result");
    expect(errBody.id).toBe("r6");
    expect(errBody.value.ok).toBe(false);
    expect(errBody.value.error).toContain("handler boom");

    const errStrRes = await post("/call", {
      session,
      id: "r6b",
      method: "runCheck",
      input: { input: { value: "throw-string" } },
    });
    expect(await errStrRes.json()).toMatchObject({
      type: "result",
      id: "r6b",
      value: { ok: false, error: "string boom" },
    });

    // Unknown method & missing id/method -> UnavailableMethod
    const unknownMethod = await post("/call", {
      session,
      id: "r7",
      method: "noSuchMethod",
      input: {},
    });
    expect(await unknownMethod.json()).toMatchObject({
      type: "error",
      error: { code: "UnavailableMethod" },
    });

    const missingId = await post("/call", {
      session,
      id: "",
      method: "runCheck",
    });
    expect(await missingId.json()).toMatchObject({
      type: "error",
      error: { code: "UnavailableMethod" },
    });
    const missingMethod = await post("/call", {
      session,
      id: "r-nomethod",
      method: "",
    });
    expect(await missingMethod.json()).toMatchObject({
      type: "error",
      error: { code: "UnavailableMethod" },
    });

    // /cancel on an in-flight slow runCheck returns Cancelled; duplicate in-flight id returns UnavailableMethod
    const slowCall = post("/call", {
      session,
      id: "r-slow",
      method: "runCheck",
      input: { input: { value: "slow" } },
    });
    await new Promise((r) => setTimeout(r, 50));
    const dupIdRes = await post("/call", {
      session,
      id: "r-slow",
      method: "runCheck",
      input: { input: { value: "ok" } },
    });
    expect(await dupIdRes.json()).toMatchObject({
      type: "error",
      id: "r-slow",
      error: { code: "UnavailableMethod" },
    });
    const cancelRes = await post("/cancel", { session, id: "r-slow" });
    expect(cancelRes.status).toBe(200);
    expect(await slowCall.then((r) => r.json())).toMatchObject({
      type: "error",
      id: "r-slow",
      error: { code: "Cancelled" },
    });

    // Non-object input to runCheck
    const rawInputRes = await post("/call", {
      session,
      id: "r-raw",
      method: "runCheck",
      input: "not-an-object",
    });
    expect(await rawInputRes.json()).toMatchObject({
      type: "result",
      id: "r-raw",
      value: { ok: false },
    });

    // /poll + concurrent /poll (400) + /disconnect resolves poll
    const pollPromise = post("/poll", { session });
    await new Promise((r) => setTimeout(r, 50));
    const dupPoll = await post("/poll", { session });
    expect(dupPoll.status).toBe(400);

    const discRes = await post("/disconnect", { session });
    expect(discRes.status).toBe(200);
    const pollRes = await pollPromise;
    expect(pollRes.status).toBe(200);
    expect(await pollRes.json()).toEqual({ events: [] });

    // Corrupt folder and wait > 1s so concurrent refresh() re-reads and surfaces Folder preview invalid
    await writeFile(join(folder, "check.yaml"), "invalid: [unclosed\n");
    await new Promise((r) => setTimeout(r, 1100));
    const [errFrame, errFrame2] = await Promise.all([
      fetch(`${origin}/frame/index.html`),
      fetch(`${origin}/frame/index.html`),
    ]);
    expect(errFrame.status).toBe(200);
    expect(errFrame2.status).toBe(200);
    const errFrameHtml = await errFrame.text();
    expect(errFrameHtml).toContain("Folder preview invalid");
    expect(diagnostics.length).toBeGreaterThanOrEqual(1);

    abort.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops automatically after all sessions disconnect and rejects broken HTML markers", async () => {
    const folder = await createCheckFolder();
    const brokenContext: CheckAppHostContext = {
      appCid: "bafyappcid00000000000000000000000000000000000000000000000",
      readFile() {
        return Promise.resolve(
          bytesStream(Buffer.from("<html>no markers</html>", "utf8")),
        );
      },
    };
    let listeningUrl = "";
    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => {
      resolveReady = r;
    });

    const running = runCheckWebApp({
      context: brokenContext,
      folder,
      viewer: DummyViewer,
      frontendRoot: "resources/web",
      openBrowser: false,
      onListening: (url) => {
        listeningUrl = url;
        resolveReady();
      },
    });
    await ready;
    const origin = listeningUrl.replace(/\/$/, "");

    // Missing markers -> 400
    expect((await fetch(`${origin}/frame/index.html`)).status).toBe(400);

    // Connect a session then disconnect -> server resolves cleanly after 3s reconnect timeout
    const rootHtml = await (await fetch(`${origin}/`)).text();
    const secret = /nonce="([a-f0-9]+)"/.exec(rootHtml)![1]!;
    const post = (path: string, body: unknown) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Origin: origin,
          "X-IPAB-Web": secret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const { session } = (await (await post("/session", {})).json()) as {
      session: string;
    };
    expect((await post("/disconnect", { session })).status).toBe(200);
    await expect(running).resolves.toBeUndefined();
  });

  it("serves CID mode without live polling and rejects folder-only methods", async () => {
    const cidFiles = new Map<string, Uint8Array>([
      [".bundle-type.yaml", Buffer.from(await buildBundleTypeJson(), "utf8")],
      [".bundle.yaml", Buffer.from(VALID_BUNDLE_YAML, "utf8")],
      ["check.yaml", Buffer.from(VALID_CHECK_YAML, "utf8")],
      ["impl.mjs", Buffer.from(VALID_IMPL_MJS, "utf8")],
    ]);
    const context = createMockContext(cidFiles);
    const abort = new AbortController();
    let listeningUrl = "";
    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => {
      resolveReady = r;
    });

    const running = runCheckWebApp({
      context,
      contentCid: "bafycontentcid000000000000000000000000000000000000000000",
      viewer: DummyViewer,
      frontendRoot: "resources/web",
      openBrowser: false,
      onListening: (url) => {
        listeningUrl = url;
        resolveReady();
      },
      signal: abort.signal,
    });

    await ready;
    const origin = listeningUrl.replace(/\/$/, "");
    const rootHtml = await (await fetch(`${origin}/`)).text();
    const secret = /nonce="([a-f0-9]+)"/.exec(rootHtml)![1]!;

    const frameHtml = await (await fetch(`${origin}/frame/index.html`)).text();
    expect(frameHtml).toContain("Demo Check");
    expect(frameHtml).not.toContain('id="ipab-viewer-live"');

    const post = (path: string, body: unknown) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Origin: origin,
          "X-IPAB-Web": secret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    const { session } = (await (await post("/session", {})).json()) as {
      session: string;
    };

    // viewerRevision is unavailable in CID mode
    const revRes = await post("/call", {
      session,
      id: "c1",
      method: "viewerRevision",
      input: {},
    });
    expect(await revRes.json()).toMatchObject({
      type: "error",
      error: { code: "UnavailableMethod" },
    });

    // runCheck works in CID mode
    const runRes = await post("/call", {
      session,
      id: "c2",
      method: "runCheck",
      input: { input: { value: "ok" } },
    });
    expect(await runRes.json()).toMatchObject({
      type: "result",
      value: { ok: true, pass: true },
    });

    // CID mode fails immediately if bundle is invalid
    await expect(
      runCheckWebApp({
        context: createMockContext(new Map()),
        contentCid: "bafy-missing-bundle",
        viewer: DummyViewer,
        frontendRoot: "resources/web",
        openBrowser: false,
      }),
    ).rejects.toThrow();

    abort.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
  });
});
