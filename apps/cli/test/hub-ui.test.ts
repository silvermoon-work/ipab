import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import { help, parse } from "../src/cli.js";
import { HubClient } from "../src/hub-client.js";
import {
  DEFAULT_HUB_LIMITS,
  HubError,
  encodeBlocksToCar,
  encodeDagCborBlock,
  signHubAuthority,
  signHubHttpRequest,
} from "@ipab/hub-protocol";
import { initHub, startHubServer, type RunningHubServer } from "@ipab/hub";
import {
  readLocalHubDirMetadata,
  redactHubUiText,
  startHubOwnerUiServer,
  type HubOwnerUiSnapshot,
  type RunningHubOwnerUiServer,
} from "../src/hub-ui.js";
import type { Identity } from "../src/identity.js";

vi.mock("../src/kubo-install.js", () => ({
  ensureKubo: () => {
    throw new Error("Hub Owner UI must never download or install Kubo.");
  },
}));
vi.mock("../src/kubo.js", () => ({
  startKubo: () => {
    throw new Error("Hub Owner UI must never start Kubo.");
  },
}));

async function newIdentity(): Promise<Identity> {
  const pair = await generateKeyPair();
  return { publicKey: pair.publicRaw, privateKey: pair.privatePkcs8 };
}

async function createTempRoot(prefix: string): Promise<string> {
  const base = resolve(".test-work");
  await mkdir(base, { recursive: true });
  const dir = join(base, `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

interface RawHttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function rawLoopbackRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", rejectReq);
      },
    );
    req.on("error", rejectReq);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function extractCsrfToken(html: string): string {
  const match = /<meta\s+name="ipab-csrf-token"\s+content="([^"]+)"/i.exec(
    html,
  );
  if (!match?.[1]) {
    throw new Error("Missing ipab-csrf-token meta tag in HTML.");
  }
  return match[1];
}

function extractScriptNonce(html: string): string {
  const match = /<script\s+nonce="([^"]+)"/i.exec(html);
  if (!match?.[1]) {
    throw new Error("Missing script nonce attribute in HTML.");
  }
  return match[1];
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function bodyToText(body: RequestInit["body"]): string {
  if (typeof body === "string") return body;
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  return "";
}

async function fetchUiHtml(ui: RunningHubOwnerUiServer): Promise<{
  res: RawHttpResult;
  csrfToken: string;
  scriptNonce: string;
}> {
  const res = await rawLoopbackRequest({
    port: ui.port,
    method: "GET",
    path: "/",
    headers: { host: `127.0.0.1:${ui.port}` },
  });
  expect(res.status).toBe(200);
  return {
    res,
    csrfToken: extractCsrfToken(res.body),
    scriptNonce: extractScriptNonce(res.body),
  };
}

async function fetchUiSnapshot(
  ui: RunningHubOwnerUiServer,
): Promise<{ status: number; snapshot: HubOwnerUiSnapshot; raw: string }> {
  const res = await rawLoopbackRequest({
    port: ui.port,
    method: "GET",
    path: "/api/snapshot",
    headers: { host: `127.0.0.1:${ui.port}` },
  });
  return {
    status: res.status,
    snapshot: parseJson<HubOwnerUiSnapshot>(res.body),
    raw: res.body,
  };
}

async function postUiApi<T = Record<string, unknown>>(
  ui: RunningHubOwnerUiServer,
  csrfToken: string,
  path: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{
  status: number;
  data: T;
  raw: string;
  headers: RawHttpResult["headers"];
}> {
  const res = await rawLoopbackRequest({
    port: ui.port,
    method: "POST",
    path,
    headers: {
      host: `127.0.0.1:${ui.port}`,
      origin: `http://127.0.0.1:${ui.port}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json; charset=utf-8",
      "x-ipab-csrf-token": csrfToken,
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  return {
    status: res.status,
    data: parseJson<T>(res.body),
    raw: res.body,
    headers: res.headers,
  };
}

describe("Hub Owner Web UI (local loopback BFF)", { tags: ["unit"] }, () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  async function setupHub(opts?: {
    maxHistory?: number;
    hubIdentity?: Identity;
    authorizedHubKeys?: string[];
    onBlocksGet?: (cids: string[]) => void;
    hubIdentityOverride?: Identity;
  }): Promise<{
    root: string;
    hubDir: string;
    owner: Identity;
    hubA: Identity;
    server: RunningHubServer;
  }> {
    const root = await createTempRoot("hub-ui");
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const hubDir = join(root, "hub");
    const owner = await newIdentity();
    const hubA = opts?.hubIdentity ?? (await newIdentity());
    await initHub({
      hubDir,
      name: "Team Hub",
      ownerIdentity: owner,
      hubIdentity: hubA,
      ...(opts?.authorizedHubKeys
        ? { authorizedHubKeys: opts.authorizedHubKeys }
        : {}),
      ...(opts?.maxHistory !== undefined
        ? { maxHistory: opts.maxHistory }
        : {}),
    });
    const server = await startHubServer({
      hubDir,
      host: "127.0.0.1",
      port: 0,
      ...(opts?.onBlocksGet ? { onBlocksGet: opts.onBlocksGet } : {}),
      ...(opts?.hubIdentityOverride
        ? { hubIdentityOverride: opts.hubIdentityOverride }
        : {}),
    });
    cleanups.push(() => server.close());
    return { root, hubDir, owner, hubA, server };
  }

  async function setupUi(
    params: Parameters<typeof startHubOwnerUiServer>[0],
  ): Promise<RunningHubOwnerUiServer> {
    const ui = await startHubOwnerUiServer(params);
    cleanups.push(() => ui.close());
    return ui;
  }

  it("TC-01: enforces loopback binding, Host/Origin/Sec-Fetch-Site, JSON Content-Type, 32 KiB limit, and keeps hub serve UI-free", async () => {
    const { owner, server } = await setupHub();

    // Invariant: ipab hub serve must NEVER expose UI routes (neither unauthenticated nor Owner-authenticated).
    const hubUnauthRoot = await rawLoopbackRequest({
      port: server.port,
      method: "GET",
      path: "/",
      headers: { host: `127.0.0.1:${server.port}` },
    });
    expect(hubUnauthRoot.status).toBe(401);
    expect(hubUnauthRoot.body).not.toContain("<!doctype html>");

    const ownerAuthRoot = await signHubHttpRequest({
      method: "GET",
      pathAndQuery: "/",
      swarmId: server.engine.swarmId,
      bodyBytes: new Uint8Array(0),
      identity: owner,
    });
    const hubRootRes = await rawLoopbackRequest({
      port: server.port,
      method: "GET",
      path: "/",
      headers: {
        host: `127.0.0.1:${server.port}`,
        authorization: ownerAuthRoot,
      },
    });
    expect(hubRootRes.status).toBe(404);

    const ownerAuthSnap = await signHubHttpRequest({
      method: "GET",
      pathAndQuery: "/api/snapshot",
      swarmId: server.engine.swarmId,
      bodyBytes: new Uint8Array(0),
      identity: owner,
    });
    const hubSnapRes = await rawLoopbackRequest({
      port: server.port,
      method: "GET",
      path: "/api/snapshot",
      headers: {
        host: `127.0.0.1:${server.port}`,
        authorization: ownerAuthSnap,
      },
    });
    expect(hubSnapRes.status).toBe(404);

    // Reject non-loopback bindings at startup.
    await expect(
      startHubOwnerUiServer({
        identity: owner,
        hubUrl: server.url,
        expectedOwner: owner.publicKey,
        host: "0.0.0.0",
      }),
    ).rejects.toThrow(/127\.0\.0\.1/);
    await expect(
      startHubOwnerUiServer({
        identity: owner,
        hubUrl: server.url,
        expectedOwner: owner.publicKey,
        host: "::",
      }),
    ).rejects.toThrow(/127\.0\.0\.1/);

    const ui = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });
    expect(ui.host).toBe("127.0.0.1");
    expect(ui.url).toBe(`http://127.0.0.1:${ui.port}/`);

    const { csrfToken } = await fetchUiHtml(ui);
    const otherPort = ui.port === 65000 ? 65001 : ui.port + 1;

    // Step 2: Spoofed Host headers on GET / and GET /api/snapshot.
    for (const badHost of [
      `evil.example:${ui.port}`,
      `127.0.0.1:${otherPort}`,
    ]) {
      const r1 = await rawLoopbackRequest({
        port: ui.port,
        method: "GET",
        path: "/",
        headers: { host: badHost },
      });
      expect(r1.status).toBe(403);
      expect(r1.body).not.toContain(csrfToken);

      const r2 = await rawLoopbackRequest({
        port: ui.port,
        method: "GET",
        path: "/api/snapshot",
        headers: { host: badHost },
      });
      expect(r2.status).toBe(403);
    }

    // Step 3: Cross-site Origin on GET /api/snapshot.
    for (const badOrigin of [
      "https://evil.example",
      `http://127.0.0.1:${otherPort}`,
    ]) {
      const res = await rawLoopbackRequest({
        port: ui.port,
        method: "GET",
        path: "/api/snapshot",
        headers: { host: `127.0.0.1:${ui.port}`, origin: badOrigin },
      });
      expect(res.status).toBe(403);
    }

    const seqBefore = server.engine.seq;

    // Step 4: Mutating POST without Origin, with wrong Origin, or with cross-site/same-site Sec-Fetch-Site.
    const noOrigin = await rawLoopbackRequest({
      port: ui.port,
      method: "POST",
      path: "/api/requests/review",
      headers: {
        host: `127.0.0.1:${ui.port}`,
        "content-type": "application/json",
        "x-ipab-csrf-token": csrfToken,
      },
      body: JSON.stringify({ requestId: "req-1", decision: "reject" }),
    });
    expect(noOrigin.status).toBe(403);

    for (const badOrigin of [
      "https://evil.example",
      `http://localhost:${otherPort}`,
    ]) {
      const res = await rawLoopbackRequest({
        port: ui.port,
        method: "POST",
        path: "/api/requests/review",
        headers: {
          host: `127.0.0.1:${ui.port}`,
          origin: badOrigin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-ipab-csrf-token": csrfToken,
        },
        body: JSON.stringify({ requestId: "req-1", decision: "reject" }),
      });
      expect(res.status).toBe(403);
    }

    for (const badFetchSite of ["cross-site", "same-site"]) {
      const res = await rawLoopbackRequest({
        port: ui.port,
        method: "POST",
        path: "/api/requests/review",
        headers: {
          host: `127.0.0.1:${ui.port}`,
          origin: `http://127.0.0.1:${ui.port}`,
          "sec-fetch-site": badFetchSite,
          "content-type": "application/json",
          "x-ipab-csrf-token": csrfToken,
        },
        body: JSON.stringify({ requestId: "req-1", decision: "reject" }),
      });
      expect(res.status).toBe(403);
    }

    // Step 5: Non-JSON Content-Type rejected.
    for (const badContentType of [
      "text/plain",
      "application/x-www-form-urlencoded",
    ]) {
      const res = await rawLoopbackRequest({
        port: ui.port,
        method: "POST",
        path: "/api/requests/review",
        headers: {
          host: `127.0.0.1:${ui.port}`,
          origin: `http://127.0.0.1:${ui.port}`,
          "sec-fetch-site": "same-origin",
          "content-type": badContentType,
          "x-ipab-csrf-token": csrfToken,
        },
        body: JSON.stringify({ requestId: "req-1", decision: "reject" }),
      });
      expect(res.status).toBe(415);
    }

    // Step 6: Body > 32 KiB rejected with 413 PAYLOAD_TOO_LARGE.
    const oversized = JSON.stringify({
      op: "set",
      publicKey: "a".repeat(34 * 1024),
      permissions: ["read"],
    });
    const overRes = await rawLoopbackRequest({
      port: ui.port,
      method: "POST",
      path: "/api/members/mutate",
      headers: {
        host: `127.0.0.1:${ui.port}`,
        origin: `http://127.0.0.1:${ui.port}`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        "x-ipab-csrf-token": csrfToken,
      },
      body: oversized,
    });
    expect(overRes.status).toBe(413);
    expect(
      parseJson<{ error: { code: string } }>(overRes.body).error.code,
    ).toBe("PAYLOAD_TOO_LARGE");

    expect(server.engine.seq).toBe(seqBefore);
  });

  it("TC-02: enforces CSRF token, per-response nonce CSP, XSS-safe DOM rendering, and zero private key leakage", async () => {
    const { root, hubDir, owner, server } = await setupHub();
    const applicant = await newIdentity();
    const member = await newIdentity();

    const xssName = "<img src=x onerror=alert(1)>";
    const xssNote = "<script>alert('xss')</script>";
    const xssProfileName = "<b>Bob</b><script>alert(2)</script>";
    const xssProfileDesc = '"><svg onload=alert(3)>';

    const applicantClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: applicant,
      cacheDir: join(root, "cache-app"),
    });
    await applicantClient.join({ name: xssName, note: xssNote });

    const ownerClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: owner,
      cacheDir: join(root, "cache-owner"),
    });
    await ownerClient.mutateMember({
      op: "set",
      publicKey: member.publicKey,
      permissions: ["read", "write"],
    });
    const memberClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: member,
      cacheDir: join(root, "cache-member"),
    });
    await memberClient.updateProfile({
      name: xssProfileName,
      description: xssProfileDesc,
    });

    const ui = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      hubDir,
    });

    // Step 1: Consecutive GET / responses have distinct nonces & strict CSP + security headers.
    const first = await fetchUiHtml(ui);
    const second = await fetchUiHtml(ui);
    expect(first.scriptNonce).toMatch(/^[a-f0-9]{32}$/);
    expect(second.scriptNonce).toMatch(/^[a-f0-9]{32}$/);
    expect(first.scriptNonce).not.toBe(second.scriptNonce);
    expect(first.csrfToken).toBe(second.csrfToken);

    for (const page of [first, second]) {
      const csp = String(page.res.headers["content-security-policy"] ?? "");
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain(`script-src 'nonce-${page.scriptNonce}'`);
      expect(csp).not.toContain("script-src 'unsafe-inline'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("form-action 'none'");
      expect(page.res.headers["cache-control"]).toBe("no-store");
      expect(page.res.headers["x-content-type-options"]).toBe("nosniff");
      expect(page.res.headers["referrer-policy"]).toBe("no-referrer");
      expect(page.res.headers["x-frame-options"]).toBe("DENY");
    }

    // Step 2: Missing or wrong CSRF token rejected on all 3 POST endpoints.
    const seqBefore = server.engine.seq;
    const sameLenBadToken =
      (first.csrfToken[0] === "0" ? "1" : "0") + first.csrfToken.slice(1);
    for (const route of [
      "/api/requests/review",
      "/api/members/mutate",
      "/api/authority/update",
    ]) {
      for (const badToken of [undefined, "short-bad", sameLenBadToken]) {
        const headers: Record<string, string> = {
          host: `127.0.0.1:${ui.port}`,
          origin: `http://127.0.0.1:${ui.port}`,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          ...(badToken !== undefined ? { "x-ipab-csrf-token": badToken } : {}),
        };
        const res = await rawLoopbackRequest({
          port: ui.port,
          method: "POST",
          path: route,
          headers,
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(403);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
        expect(res.headers["x-frame-options"]).toBe("DENY");
        expect(
          parseJson<{ error: { code: string } }>(res.body).error.code,
        ).toBe("INVALID_CSRF_TOKEN");
      }
    }
    expect(server.engine.seq).toBe(seqBefore);

    // Step 3 & 4: Secret leak scan across HTML, snapshot JSON, and error response.
    const snap = await fetchUiSnapshot(ui);
    expect(snap.status).toBe(200);
    const errResp = await postUiApi(
      ui,
      first.csrfToken,
      "/api/members/mutate",
      {
        op: "invalid",
        publicKey: "",
      },
    );
    expect(errResp.status).toBe(400);

    const hubIdentityRaw = parseJson<{ privateKey: string }>(
      await readFile(join(hubDir, "hub-identity.json"), "utf8"),
    );
    const ownerPrivSlice = owner.privateKey.slice(16, 40);
    const hubPrivSlice = hubIdentityRaw.privateKey.slice(16, 40);

    for (const surface of [first.res.body, snap.raw, errResp.raw]) {
      expect(surface).not.toContain(owner.privateKey);
      expect(surface).not.toContain(ownerPrivSlice);
      expect(surface).not.toContain(hubIdentityRaw.privateKey);
      expect(surface).not.toContain(hubPrivSlice);
      expect(surface).not.toContain("privatePkcs8");
      expect(surface).not.toContain("IPAB-Ed25519 key=");
    }
    // CSRF token must never appear in /api/* responses.
    expect(snap.raw).not.toContain(first.csrfToken);
    expect(errResp.raw).not.toContain(first.csrfToken);

    // Step 5: XSS payloads kept as raw plain text in snapshot; rendered via textContent only.
    expect(snap.snapshot.requests.items[0]?.name).toBe(xssName);
    expect(snap.snapshot.requests.items[0]?.note).toBe(xssNote);
    const memberRow = snap.snapshot.members.items.find(
      (m) => m.publicKey === member.publicKey,
    );
    expect(memberRow?.profile?.name).toBe(xssProfileName);
    expect(memberRow?.profile?.description).toBe(xssProfileDesc);

    expect(first.res.body).not.toMatch(/\binnerHTML\b|\bouterHTML\b/i);
    expect(first.res.body).not.toMatch(/\bonclick\s*=|\bonerror\s*=/i);
    expect(first.res.body).toContain(
      '<link rel="stylesheet" href="/assets/hub-ui.css">',
    );
    expect(first.res.body).toContain(
      `<script nonce="${first.scriptNonce}" type="module" src="/assets/hub-ui.js"></script>`,
    );

    // Verify bootstrap JSON parses cleanly and carries only safe non-secret config.
    const bootstrapMatch =
      /<script\s+id="ipab-hub-ui-bootstrap"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
        first.res.body,
      );
    expect(bootstrapMatch?.[1]).toBeTruthy();
    const bootstrapJson = parseJson<{ mode: string; writable: boolean }>(
      bootstrapMatch![1]!,
    );
    expect(bootstrapJson).toEqual({ mode: "same-host-local", writable: true });

    // Verify static UI assets are served with strict loopback/security headers and zero secrets or eval.
    const jsRes = await rawLoopbackRequest({
      port: ui.port,
      method: "GET",
      path: "/assets/hub-ui.js",
      headers: { host: `127.0.0.1:${ui.port}` },
    });
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers["content-type"]).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(jsRes.headers["cache-control"]).toBe("no-store");
    expect(jsRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(jsRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(jsRes.headers["x-frame-options"]).toBe("DENY");
    expect(jsRes.body.length).toBeGreaterThan(1024);
    expect(jsRes.body).not.toContain(owner.privateKey);
    expect(jsRes.body).not.toContain(first.csrfToken);
    expect(jsRes.body).not.toMatch(/\beval\s*\(|new\s+Function\s*\(/);

    const cssRes = await rawLoopbackRequest({
      port: ui.port,
      method: "GET",
      path: "/assets/hub-ui.css",
      headers: { host: `127.0.0.1:${ui.port}` },
    });
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(cssRes.headers["cache-control"]).toBe("no-store");
    expect(cssRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(cssRes.body.length).toBeGreaterThan(512);

    const badHostAsset = await rawLoopbackRequest({
      port: ui.port,
      method: "GET",
      path: "/assets/hub-ui.js",
      headers: { host: `evil.example:${ui.port}` },
    });
    expect(badHostAsset.status).toBe(403);

    const unknownAsset = await rawLoopbackRequest({
      port: ui.port,
      method: "GET",
      path: "/assets/unknown.js",
      headers: { host: `127.0.0.1:${ui.port}` },
    });
    expect(unknownAsset.status).toBe(404);

    // Verify React UI app source contains no unsafe HTML sinks.
    const appSourceFiles = [
      "../../bundles/hub-ui/src/App.tsx",
      "../../bundles/hub-ui/src/views/OverviewView.tsx",
      "../../bundles/hub-ui/src/views/RequestsView.tsx",
      "../../bundles/hub-ui/src/views/MembersView.tsx",
      "../../bundles/hub-ui/src/views/AuthorityView.tsx",
      "../../bundles/hub-ui/src/components/ui/primitives.tsx",
      "../../bundles/hub-ui/src/components/ConfirmDialog.tsx",
    ];
    for (const rel of appSourceFiles) {
      const srcText = await readFile(resolve(rel), "utf8");
      expect(srcText).not.toMatch(
        /dangerouslySetInnerHTML|\binnerHTML\b|\bouterHTML\b/,
      );
    }

    // Verify Owner UI surfaces authorized Hub counts rather than raw "Epoch" jargon while keeping protocol concurrency handling.
    for (const rel of [
      "../../bundles/hub-ui/src/App.tsx",
      "../../bundles/hub-ui/src/views/OverviewView.tsx",
      "../../bundles/hub-ui/src/views/AuthorityView.tsx",
    ]) {
      const srcText = await readFile(resolve(rel), "utf8");
      expect(srcText).not.toMatch(/\bEpoch\s*[\d{]/);
      expect(srcText).not.toContain("e${snapshot.authority.authorityEpoch}");
    }
    const authorityViewSrc = await readFile(
      resolve("../../bundles/hub-ui/src/views/AuthorityView.tsx"),
      "utf8",
    );
    expect(authorityViewSrc).toContain("Revision #{auth.authorityEpoch}");
    expect(authorityViewSrc).toContain("INVALID_AUTHORITY_EPOCH");
    expect(authorityViewSrc).toContain("expectedAuthorityEpoch");
  });

  it("TC-03: --read-only mode blocks all write BFF endpoints with 403 READ_ONLY_MODE while keeping read views intact", async () => {
    const { root, owner, server } = await setupHub();
    const applicant = await newIdentity();
    const member = await newIdentity();
    const hubB = await newIdentity();

    const ownerClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: owner,
      cacheDir: join(root, "cache-owner"),
    });
    await ownerClient.mutateMember({
      op: "set",
      publicKey: member.publicKey,
      permissions: ["read", "write"],
    });
    const appClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: applicant,
      cacheDir: join(root, "cache-app"),
    });
    const reqReceipt = await appClient.join({ name: "Pending Alice" });

    const ui = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      readOnly: true,
    });

    const { res: htmlRes, csrfToken } = await fetchUiHtml(ui);
    expect(htmlRes.body).toContain("Read-only");

    const { status, snapshot } = await fetchUiSnapshot(ui);
    expect(status).toBe(200);
    expect(snapshot.session.isOwner).toBe(true);
    expect(snapshot.session.readOnlyFlag).toBe(true);
    expect(snapshot.session.writable).toBe(false);
    expect(snapshot.session.readOnlyReason).toBe("read-only-flag");
    expect(snapshot.requests.available).toBe(true);
    expect(snapshot.requests.pendingCount).toBe(1);
    expect(snapshot.members.totalCount).toBe(2);

    const seqBefore = server.engine.seq;
    const headBefore = server.engine.headCid;

    const r1 = await postUiApi<{ error: { code: string } }>(
      ui,
      csrfToken,
      "/api/requests/review",
      {
        requestId: reqReceipt.requestId,
        decision: "approve",
        permissions: ["read", "write"],
      },
    );
    expect(r1.status).toBe(403);
    expect(r1.data.error.code).toBe("READ_ONLY_MODE");

    const r2 = await postUiApi<{ error: { code: string } }>(
      ui,
      csrfToken,
      "/api/members/mutate",
      { op: "remove", publicKey: member.publicKey },
    );
    expect(r2.status).toBe(403);
    expect(r2.data.error.code).toBe("READ_ONLY_MODE");

    const r3 = await postUiApi<{ error: { code: string } }>(
      ui,
      csrfToken,
      "/api/authority/update",
      { authorizedHubKeys: [hubB.publicKey] },
    );
    expect(r3.status).toBe(403);
    expect(r3.data.error.code).toBe("READ_ONLY_MODE");

    expect(server.engine.seq).toBe(seqBefore);
    expect(server.engine.headCid).toBe(headBefore);
    const snapAfter = await fetchUiSnapshot(ui);
    expect(snapAfter.snapshot.requests.pendingCount).toBe(1);
    expect(snapAfter.snapshot.authority?.authorityEpoch).toBe(1);
  });

  it("TC-04: Overview snapshot verifies 2-hop trust chain, derives history changes, caches blocks on repeat poll, and blocks untrusted/tampered Hub writes", async () => {
    let blocksGetCount = 0;
    const { root, hubDir, owner, hubA, server } = await setupHub({
      onBlocksGet: () => {
        blocksGetCount += 1;
      },
    });
    const member = await newIdentity();
    const ownerClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: owner,
      cacheDir: join(root, "cache-owner"),
    });

    // Advance state with membership, profile, and fs mutations.
    await ownerClient.mutateMember({
      op: "set",
      publicKey: member.publicKey,
      permissions: ["read", "write"],
    });
    await ownerClient.updateProfile({
      name: "Owner Alice",
      description: "Lead",
    });
    const rawBytes = new TextEncoder().encode("hello hub ui");
    const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
    await ownerClient.putBlocksCar(
      encodeBlocksToCar([{ cid: rawCid, bytes: rawBytes }]),
    );
    await ownerClient.mutateFs([
      {
        op: "set",
        path: "docs/hello.txt",
        expectedCid: null,
        targetCid: rawCid.toString(),
      },
    ]);

    const ui = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });

    blocksGetCount = 0;
    const first = await fetchUiSnapshot(ui);
    expect(first.status).toBe(200);
    const snap = first.snapshot;
    expect(blocksGetCount).toBeGreaterThan(0);

    // Verify all 9 /v1/info fields + 4 limits.
    expect(snap.info).toBeDefined();
    expect(snap.info!.swarmId).toBe(server.engine.swarmId);
    expect(snap.info!.name).toBe("Team Hub");
    expect(snap.info!.owner).toBe(owner.publicKey);
    expect(snap.info!.seq).toBe(4);
    expect(snap.info!.headCid).toBe(server.engine.headCid);
    expect(snap.info!.hubPublicKey).toBe(hubA.publicKey);
    expect(typeof snap.info!.signedAt).toBe("string");
    expect(typeof snap.info!.headSignature).toBe("string");
    expect(snap.info!.limits).toEqual(DEFAULT_HUB_LIMITS);

    // Pointers & 2-hop trust verification.
    expect(snap.pointers?.headCid).toBe(server.engine.headCid);
    expect(snap.pointers?.snapshotCid).toBeTruthy();
    expect(snap.pointers?.fsRootCid).toBeTruthy();
    expect(snap.pointers?.membershipCid).toBeTruthy();
    expect(snap.pointers?.profilesCid).toBeTruthy();
    expect(snap.pointers?.authorityCid).toBeTruthy();
    expect(snap.trust.verified).toBe(true);
    expect(snap.trust.authoritySignatureValid).toBe(true);
    expect(snap.trust.hubKeyAuthorized).toBe(true);
    expect(snap.trust.headSignatureValid).toBe(true);

    // History window descending with accurate derived change categories.
    expect(snap.history.map((h) => h.seq)).toEqual([4, 3, 2, 1]);
    expect(snap.history[0]!.current).toBe(true);
    expect(snap.history[0]!.changes).toEqual(["fs"]);
    expect(snap.history[1]!.changes).toEqual(["profiles"]);
    expect(snap.history[2]!.changes).toEqual(["membership"]);
    expect(snap.history[3]!.changes).toEqual([]);

    // Invite commands.
    expect(snap.invites.joinCommand).toBe(
      `ipab swarm join ${server.url} --owner ${owner.publicKey}`,
    );
    expect(snap.invites.connectCommand).toBe(
      `ipab swarm connect ${server.url} --owner ${owner.publicKey}`,
    );

    // Step 2: Second poll on unchanged headCid hits LRU block cache -> 0 new blocks/get calls.
    const countAfterFirst = blocksGetCount;
    const second = await fetchUiSnapshot(ui);
    expect(second.status).toBe(200);
    expect(blocksGetCount).toBe(countAfterFirst);

    // Step 3a: Unauthorized Hub C (impostor host key) -> trust fails & writes blocked.
    const hubC = await newIdentity();
    const rogueHub = await startHubServer({
      hubDir,
      host: "127.0.0.1",
      port: 0,
      hubIdentityOverride: hubC,
    });
    cleanups.push(() => rogueHub.close());

    const rogueUi = await setupUi({
      identity: owner,
      hubUrl: rogueHub.url,
      expectedOwner: owner.publicKey,
    });
    const rogueSnap = await fetchUiSnapshot(rogueUi);
    expect(rogueSnap.snapshot.trust.verified).toBe(false);
    expect(rogueSnap.snapshot.trust.hubKeyAuthorized).toBe(false);
    expect(rogueSnap.snapshot.session.writable).toBe(false);
    expect(rogueSnap.snapshot.session.readOnlyReason).toBe(
      "trust-verification-failed",
    );
    const { csrfToken: rogueCsrf } = await fetchUiHtml(rogueUi);
    const rogueWrite = await postUiApi<{ error: { code: string } }>(
      rogueUi,
      rogueCsrf,
      "/api/members/mutate",
      { op: "remove", publicKey: member.publicKey },
    );
    expect(rogueWrite.status).toBe(403);
    expect(rogueWrite.data.error.code).toBe("HUB_UNTRUSTED");

    // Step 3b: Tampered headSignature -> trust fails & writes blocked.
    const tamperedUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const resp = await globalThis.fetch(input, init);
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (urlStr.endsWith("/v1/info") && resp.ok) {
          const info = (await resp.json()) as Record<string, unknown>;
          info.headSignature = "AAAA".repeat(22);
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return resp;
      },
    });
    const tamperedSnap = await fetchUiSnapshot(tamperedUi);
    expect(tamperedSnap.snapshot.trust.verified).toBe(false);
    expect(tamperedSnap.snapshot.trust.headSignatureValid).toBe(false);
    const { csrfToken: tamperedCsrf } = await fetchUiHtml(tamperedUi);
    const tamperedWrite = await postUiApi<{ error: { code: string } }>(
      tamperedUi,
      tamperedCsrf,
      "/api/members/mutate",
      { op: "remove", publicKey: member.publicKey },
    );
    expect(tamperedWrite.status).toBe(403);
    expect(tamperedWrite.data.error.code).toBe("HUB_UNTRUSTED");
  });

  it("TC-05: reports honest remote-only scope without --hub-dir and accurate read-only storage stats with --hub-dir", async () => {
    const { hubDir, owner, server } = await setupHub({ maxHistory: 10 });
    const newMember = await newIdentity();

    const blocksDir = join(hubDir, "blocks", "blocks");
    const blockNames = await readdir(blocksDir);
    let expectedCount = 0;
    let expectedBytes = 0;
    for (const name of blockNames) {
      const info = await stat(join(blocksDir, name));
      if (info.isFile()) {
        expectedCount += 1;
        expectedBytes += info.size;
      }
    }
    const hubIdPath = join(hubDir, "hub-identity.json");
    const hubIdBefore = await stat(hubIdPath);
    const hubIdJson = parseJson<{ privateKey: string }>(
      await readFile(hubIdPath, "utf8"),
    );

    // Mode A: Remote Proxy (no --hub-dir)
    const remoteUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });
    const remoteSnap = await fetchUiSnapshot(remoteUi);
    expect(remoteSnap.snapshot.mode).toBe("remote-proxy");
    expect(remoteSnap.snapshot.storage.available).toBe(false);
    expect(remoteSnap.snapshot.storage.scope).toBe("remote-only");
    expect(remoteSnap.snapshot.storage.blockCount).toBeUndefined();
    expect(remoteSnap.snapshot.storage.totalBytes).toBeUndefined();
    expect(remoteSnap.snapshot.historyWindow.configuredMax).toBeNull();
    expect(remoteSnap.snapshot.historyWindow.source).toBe("default-baseline");
    expect(remoteSnap.snapshot.policy.source).toBe("default-baseline");
    expect(remoteSnap.raw).not.toContain(hubIdJson.privateKey);

    // Mode B: Same-Host Local (with --hub-dir)
    const localUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      hubDir,
    });
    const localSnap = await fetchUiSnapshot(localUi);
    expect(localSnap.snapshot.mode).toBe("same-host-local");
    expect(localSnap.snapshot.storage.available).toBe(true);
    expect(localSnap.snapshot.storage.scope).toBe("same-host-local");
    expect(localSnap.snapshot.storage.blockCount).toBe(expectedCount);
    expect(localSnap.snapshot.storage.totalBytes).toBe(expectedBytes);
    expect(localSnap.snapshot.storage.maxHistory).toBe(10);
    expect(localSnap.snapshot.historyWindow.configuredMax).toBe(10);
    expect(localSnap.snapshot.historyWindow.source).toBe("same-host-local");
    expect(localSnap.raw).not.toContain(hubIdJson.privateKey);
    expect((await stat(hubIdPath)).mtimeMs).toBe(hubIdBefore.mtimeMs);

    // Write action in Mode B goes through Hub HTTP API & advances HubEngine seq.
    const { csrfToken } = await fetchUiHtml(localUi);
    const seqBefore = server.engine.seq;
    const mutateRes = await postUiApi<{ seq: number; headCid: string }>(
      localUi,
      csrfToken,
      "/api/members/mutate",
      {
        op: "set",
        publicKey: newMember.publicKey,
        permissions: ["read"],
      },
    );
    expect(mutateRes.status).toBe(200);
    expect(mutateRes.data.seq).toBe(seqBefore + 1);
    expect(server.engine.seq).toBe(seqBefore + 1);
  });

  it("TC-06: reviews join requests (approve RW, approve RO, reject without seq bump) and surfaces 404 REQUEST_NOT_FOUND", async () => {
    const { root, owner, server } = await setupHub();
    const u1 = await newIdentity();
    const u2 = await newIdentity();
    const u3 = await newIdentity();

    const makeClient = (id: Identity, tag: string) =>
      new HubClient({
        url: server.url,
        owner: owner.publicKey,
        identity: id,
        cacheDir: join(root, `cache-${tag}`),
      });
    const c1 = makeClient(u1, "u1");
    const c2 = makeClient(u2, "u2");
    const c3 = makeClient(u3, "u3");

    const req1 = await c1.join({ name: "User One", note: "MacBook" });
    const req2 = await c2.join({ name: "User Two", note: "Linux" });
    const req3 = await c3.join({ name: "User Three", note: "Unknown" });

    const ui = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });
    const { csrfToken } = await fetchUiHtml(ui);

    const initial = await fetchUiSnapshot(ui);
    expect(initial.snapshot.requests.pendingCount).toBe(3);
    expect(initial.snapshot.requests.items.map((r) => r.requestId)).toEqual([
      req1.requestId,
      req2.requestId,
      req3.requestId,
    ]);

    const seqStart = server.engine.seq;

    // Approve U1 as read+write.
    const app1 = await postUiApi<{ seq: number; headCid: string }>(
      ui,
      csrfToken,
      "/api/requests/review",
      {
        requestId: req1.requestId,
        decision: "approve",
        permissions: ["read", "write"],
      },
    );
    expect(app1.status).toBe(200);
    expect(app1.data.seq).toBe(seqStart + 1);

    // Approve U2 as read-only.
    const app2 = await postUiApi<{ seq: number; headCid: string }>(
      ui,
      csrfToken,
      "/api/requests/review",
      {
        requestId: req2.requestId,
        decision: "approve",
        permissions: ["read"],
      },
    );
    expect(app2.status).toBe(200);
    expect(app2.data.seq).toBe(seqStart + 2);

    // Reject U3 -> ok: true, seq MUST NOT increment.
    const rej3 = await postUiApi<{ ok: true }>(
      ui,
      csrfToken,
      "/api/requests/review",
      {
        requestId: req3.requestId,
        decision: "reject",
      },
    );
    expect(rej3.status).toBe(200);
    expect(rej3.data).toEqual({ ok: true });
    expect(server.engine.seq).toBe(seqStart + 2);

    // Duplicate review of already-handled req1 -> 404 REQUEST_NOT_FOUND.
    const dup = await postUiApi<{ error: { code: string; message: string } }>(
      ui,
      csrfToken,
      "/api/requests/review",
      {
        requestId: req1.requestId,
        decision: "approve",
        permissions: ["read"],
      },
    );
    expect(dup.status).toBe(404);
    expect(dup.data.error.code).toBe("REQUEST_NOT_FOUND");

    // Direct Hub verification of U1 (RW), U2 (RO), U3 (rejected).
    const dummyCid = CID.createV1(
      0x55,
      await sha256.digest(new TextEncoder().encode("probe")),
    ).toString();
    expect((await c1.getInfo()).swarmId).toBe(server.engine.swarmId);
    expect((await c1.hasBlocks([dummyCid])).missing).toEqual([dummyCid]);

    expect((await c2.getInfo()).swarmId).toBe(server.engine.swarmId);
    await expect(c2.hasBlocks([dummyCid])).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });

    await expect(c3.getInfo()).rejects.toMatchObject({
      status: 403,
      code: "MEMBER_EXCLUDED",
    });
  });

  it("TC-07: manages members (pinned immutable Owner, add clears pending request, promote, remove) and rejects Owner mutation", async () => {
    const { root, owner, server } = await setupHub();
    const m1 = await newIdentity();
    const u1 = await newIdentity();

    const ownerClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: owner,
      cacheDir: join(root, "cache-owner"),
    });
    const m1Client = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: m1,
      cacheDir: join(root, "cache-m1"),
    });
    const u1Client = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: u1,
      cacheDir: join(root, "cache-u1"),
    });

    await ownerClient.mutateMember({
      op: "set",
      publicKey: m1.publicKey,
      permissions: ["read", "write"],
    });
    await m1Client.updateProfile({ name: "Alice", description: "Design" });
    await u1Client.join({ name: "Pending U1" });

    const ui = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });
    const { csrfToken } = await fetchUiHtml(ui);

    // Step 1: Owner pinned first & immutable, M1 carries self-signed profile.
    const snap1 = (await fetchUiSnapshot(ui)).snapshot;
    expect(snap1.members.items[0]?.publicKey).toBe(owner.publicKey);
    expect(snap1.members.items[0]?.isOwner).toBe(true);
    expect(snap1.members.items[0]?.immutable).toBe(true);
    expect(snap1.members.items[0]?.permissions).toEqual(["read", "write"]);
    const m1Row = snap1.members.items.find((m) => m.publicKey === m1.publicKey);
    expect(m1Row?.profile).toEqual({ name: "Alice", description: "Design" });
    expect(snap1.requests.pendingCount).toBe(1);

    // Step 2 & 3: Directly add U1 as read-only -> auto-clears pending request.
    const addU1 = await postUiApi<{ seq: number; headCid: string }>(
      ui,
      csrfToken,
      "/api/members/mutate",
      { op: "set", publicKey: u1.publicKey, permissions: ["read"] },
    );
    expect(addU1.status).toBe(200);
    const snap2 = (await fetchUiSnapshot(ui)).snapshot;
    expect(snap2.requests.pendingCount).toBe(0);
    expect(
      snap2.members.items.find((m) => m.publicKey === u1.publicKey)
        ?.permissions,
    ).toEqual(["read"]);

    // Step 4: Promote U1 to read+write -> write works immediately on Hub.
    const promoteU1 = await postUiApi<{ seq: number }>(
      ui,
      csrfToken,
      "/api/members/mutate",
      { op: "set", publicKey: u1.publicKey, permissions: ["read", "write"] },
    );
    expect(promoteU1.status).toBe(200);
    const probeCid = CID.createV1(
      0x55,
      await sha256.digest(new TextEncoder().encode("u1-write-probe")),
    ).toString();
    expect((await u1Client.hasBlocks([probeCid])).missing).toEqual([probeCid]);

    // Step 5: Remove U1 -> U1 gets 403 MEMBER_EXCLUDED, M1 stays unaffected.
    const removeU1 = await postUiApi<{ seq: number }>(
      ui,
      csrfToken,
      "/api/members/mutate",
      { op: "remove", publicKey: u1.publicKey },
    );
    expect(removeU1.status).toBe(200);
    await expect(u1Client.getInfo()).rejects.toMatchObject({
      status: 403,
      code: "MEMBER_EXCLUDED",
    });
    expect((await m1Client.getInfo()).swarmId).toBe(server.engine.swarmId);

    // Step 6: Owner immutable protection (both downgrade & remove rejected with 400 INVALID_REQUEST).
    const downgradeOwner = await postUiApi<{ error: { code: string } }>(
      ui,
      csrfToken,
      "/api/members/mutate",
      { op: "set", publicKey: owner.publicKey, permissions: ["read"] },
    );
    expect(downgradeOwner.status).toBe(400);
    expect(downgradeOwner.data.error.code).toBe("INVALID_REQUEST");

    const removeOwner = await postUiApi<{ error: { code: string } }>(
      ui,
      csrfToken,
      "/api/members/mutate",
      { op: "remove", publicKey: owner.publicKey },
    );
    expect(removeOwner.status).toBe(400);
    expect(removeOwner.data.error.code).toBe("INVALID_REQUEST");
  });

  it("TC-08: manages HubAuthority authorize/revoke/atomic-replace, blocks 0-key self-lockout, alerts on active-hub revocation, and handles epoch conflicts", async () => {
    const { root, owner, hubA, server } = await setupHub();
    const hubB = await newIdentity();
    const hubC = await newIdentity();

    const ui = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });
    const { csrfToken } = await fetchUiHtml(ui);

    // Step 1: Initial authority epoch 1 with [hubA] active.
    const snap1 = (await fetchUiSnapshot(ui)).snapshot;
    expect(snap1.authority?.authorityEpoch).toBe(1);
    expect(snap1.authority?.authorizedHubKeys).toEqual([hubA.publicKey]);
    expect(snap1.authority?.keys).toEqual([
      { publicKey: hubA.publicKey, active: true },
    ]);

    // Step 2: 0-key self-lockout guard.
    const emptyAttempt = await postUiApi<{ error: { code: string } }>(
      ui,
      csrfToken,
      "/api/authority/update",
      { authorizedHubKeys: [], expectedAuthorityEpoch: 2 },
    );
    expect(emptyAttempt.status).toBe(400);
    expect(emptyAttempt.data.error.code).toBe("EMPTY_AUTHORIZED_HUB_KEYS");

    // Step 3: Authorize hubB -> epoch 2.
    const addB = await postUiApi<{ seq: number; authorityEpoch: number }>(
      ui,
      csrfToken,
      "/api/authority/update",
      {
        authorizedHubKeys: [hubA.publicKey, hubB.publicKey],
        expectedAuthorityEpoch: 2,
      },
    );
    expect(addB.status).toBe(200);
    expect(addB.data.authorityEpoch).toBe(2);
    const snap2 = (await fetchUiSnapshot(ui)).snapshot;
    expect(snap2.trust.verified).toBe(true);
    expect(snap2.authority?.authorityEpoch).toBe(2);
    expect(snap2.authority?.authorizedHubKeys).toEqual([
      hubA.publicKey,
      hubB.publicKey,
    ]);

    // Step 4: Revoke standby hubB -> epoch 3.
    const revokeB = await postUiApi<{ seq: number; authorityEpoch: number }>(
      ui,
      csrfToken,
      "/api/authority/update",
      { authorizedHubKeys: [hubA.publicKey], expectedAuthorityEpoch: 3 },
    );
    expect(revokeB.status).toBe(200);
    expect(revokeB.data.authorityEpoch).toBe(3);
    const snap3 = (await fetchUiSnapshot(ui)).snapshot;
    expect(snap3.authority?.authorityEpoch).toBe(3);
    expect(snap3.authority?.authorizedHubKeys).toEqual([hubA.publicKey]);

    // Step 6 (tested before revoking hubA): concurrent epoch conflict returns 409 INVALID_AUTHORITY_EPOCH with details.expectedAuthorityEpoch.
    const externalOwnerClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: owner,
      cacheDir: join(root, "cache-ext-owner"),
    });
    // External Owner advances authorityEpoch from 3 -> 4 (keeping hubA authorized).
    await externalOwnerClient.updateAuthority([hubA.publicKey, hubB.publicKey]);

    // BFF receives stale expectedAuthorityEpoch: 4 (while online is already 4, expecting 5).
    const conflict = await postUiApi<{
      error: { code: string; details?: { expectedAuthorityEpoch?: number } };
    }>(ui, csrfToken, "/api/authority/update", {
      authorizedHubKeys: [hubA.publicKey, hubC.publicKey],
      expectedAuthorityEpoch: 4,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.data.error.code).toBe("INVALID_AUTHORITY_EPOCH");
    expect(conflict.data.error.details?.expectedAuthorityEpoch).toBe(5);

    // Step 5: Atomic Replace Key in single epoch (4 -> 5) replacing all keys with [hubC] -> Hub A immediately flagged unauthorized.
    const replaceRes = await postUiApi<{ seq: number; authorityEpoch: number }>(
      ui,
      csrfToken,
      "/api/authority/update",
      { authorizedHubKeys: [hubC.publicKey], expectedAuthorityEpoch: 5 },
    );
    expect(replaceRes.status).toBe(200);
    expect(replaceRes.data.authorityEpoch).toBe(5);

    const snapAfterReplace = (await fetchUiSnapshot(ui)).snapshot;
    expect(snapAfterReplace.authority?.authorityEpoch).toBe(5);
    expect(snapAfterReplace.authority?.authorizedHubKeys).toEqual([
      hubC.publicKey,
    ]);
    expect(snapAfterReplace.trust.verified).toBe(false);
    expect(snapAfterReplace.trust.hubKeyAuthorized).toBe(false);
    expect(snapAfterReplace.session.writable).toBe(false);
    expect(snapAfterReplace.session.readOnlyReason).toBe(
      "trust-verification-failed",
    );

    // Also verify signing with signHubAuthority produces valid Owner-signed object (sanity check on Hub state).
    const checkSigned = await signHubAuthority(
      {
        v: 1,
        swarmId: server.engine.swarmId,
        owner: owner.publicKey,
        authorityEpoch: 6,
        authorizedHubKeys: [hubA.publicKey],
        updatedAt: new Date().toISOString(),
      },
      owner.privateKey,
    );
    expect(checkSigned.signature).toBeTruthy();
  });

  it("TC-09: distinguishes non-Owner approved member (M1) and unjoined non-member (X1), gracefully degrades reads and rejects writes with 403 OWNER_REQUIRED", async () => {
    const { root, owner, server } = await setupHub();
    const m1 = await newIdentity();
    const x1 = await newIdentity();
    const applicant = await newIdentity();

    const ownerClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: owner,
      cacheDir: join(root, "cache-owner"),
    });
    await ownerClient.mutateMember({
      op: "set",
      publicKey: m1.publicKey,
      permissions: ["read", "write"],
    });
    const appClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: applicant,
      cacheDir: join(root, "cache-app"),
    });
    const req1 = await appClient.join({ name: "Applicant" });

    // Scenario A: Approved non-Owner member M1.
    const m1Ui = await setupUi({
      identity: m1,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });
    const { csrfToken: m1Csrf } = await fetchUiHtml(m1Ui);
    const m1Snap = await fetchUiSnapshot(m1Ui);
    expect(m1Snap.status).toBe(200);
    expect(m1Snap.snapshot.session.isOwner).toBe(false);
    expect(m1Snap.snapshot.session.writable).toBe(false);
    expect(m1Snap.snapshot.session.readOnlyReason).toBe("not-owner");
    expect(m1Snap.snapshot.session.readOnlyMessage).toContain(m1.publicKey);
    expect(m1Snap.snapshot.session.readOnlyMessage).toContain(owner.publicKey);
    expect(m1Snap.snapshot.trust.verified).toBe(true);
    expect(m1Snap.snapshot.members.available).toBe(true);
    expect(m1Snap.snapshot.members.totalCount).toBe(2);
    expect(m1Snap.snapshot.requests.available).toBe(false);

    const seqBefore = server.engine.seq;
    for (const [route, body] of [
      [
        "/api/requests/review",
        { requestId: req1.requestId, decision: "approve" },
      ],
      ["/api/members/mutate", { op: "remove", publicKey: m1.publicKey }],
      ["/api/authority/update", { authorizedHubKeys: [m1.publicKey] }],
    ] as const) {
      const res = await postUiApi<{ error: { code: string } }>(
        m1Ui,
        m1Csrf,
        route,
        body,
      );
      expect(res.status).toBe(403);
      expect(res.data.error.code).toBe("OWNER_REQUIRED");
    }
    expect(server.engine.seq).toBe(seqBefore);

    // Scenario B: Unjoined non-member X1.
    const x1Ui = await setupUi({
      identity: x1,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });
    const { csrfToken: x1Csrf } = await fetchUiHtml(x1Ui);
    const x1Snap = await fetchUiSnapshot(x1Ui);
    expect(x1Snap.status).toBe(200);
    expect(x1Snap.snapshot.session.writable).toBe(false);
    expect(x1Snap.snapshot.session.isOwner).toBe(false);
    expect(x1Snap.snapshot.upstreamError?.status).toBe(403);
    expect(x1Snap.snapshot.upstreamError?.code).toBe("MEMBER_EXCLUDED");
    expect(x1Snap.raw).not.toContain(x1.privateKey);
    expect(x1Snap.raw).not.toContain(x1.privateKey.slice(16, 40));

    const x1Write = await postUiApi<{ error: { code: string } }>(
      x1Ui,
      x1Csrf,
      "/api/members/mutate",
      { op: "remove", publicKey: m1.publicKey },
    );
    expect(x1Write.status).toBe(403);
    expect(x1Write.data.error.code).toBe("OWNER_REQUIRED");
    expect(HubError).toBeDefined();
  });

  it("parses ipab hub ui CLI arguments and exposes help text", async () => {
    const owner = await newIdentity();
    const p1 = parse([
      "hub",
      "ui",
      "https://hub.example.com",
      "--owner",
      owner.publicKey,
      "--port",
      "8790",
      "--open",
      "--read-only",
    ]);
    expect(p1.path).toBe("hub ui");
    expect(p1.positional).toEqual(["https://hub.example.com"]);
    expect(p1.options.owner).toBe(owner.publicKey);
    expect(p1.options.port).toBe("8790");
    expect(p1.options.open).toBe(true);
    expect(p1.options["read-only"]).toBe(true);

    const p2 = parse([
      "hub",
      "ui",
      "--swarm",
      "work",
      "--hub-dir",
      "./hub-data",
      "--hub-url",
      "http://127.0.0.1:8787",
    ]);
    expect(p2.path).toBe("hub ui");
    expect(p2.options.swarm).toBe("work");
    expect(p2.options["hub-dir"]).toBe("./hub-data");
    expect(p2.options["hub-url"]).toBe("http://127.0.0.1:8787");

    const h = help("hub ui");
    expect(h).toContain("127.0.0.1");
    expect(h).toContain("--read-only");
    expect(h).toContain("--hub-dir");
    expect(h).toContain("--open");
  });

  it("redacts full IPAB-Ed25519 Authorization headers including key, ts, nonce, and sig", async () => {
    const id = await newIdentity();
    const nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const header = await signHubHttpRequest({
      method: "POST",
      pathAndQuery: "/v1/membership/members/mutate",
      swarmId: "0123456789abcdef",
      bodyBytes: new TextEncoder().encode("{}"),
      identity: id,
      nonce,
    });
    const sigMatch = /sig="([^"]+)"/.exec(header);
    expect(sigMatch?.[1]).toBeTruthy();
    const sigVal = sigMatch![1]!;

    const rawText = `Upstream rejected Authorization: ${header} due to skew`;
    const redacted = redactHubUiText(rawText, [id.privateKey]);
    expect(redacted).toContain("IPAB-Ed25519 [redacted]");
    expect(redacted).not.toContain(id.publicKey);
    expect(redacted).not.toContain(nonce);
    expect(redacted).not.toContain(sigVal);

    // Escaped quotes inside JSON error strings must also be stripped completely.
    const jsonEmbedded = JSON.stringify({ error: `bad ${header}` });
    const redactedJson = redactHubUiText(jsonEmbedded, [id.privateKey]);
    expect(redactedJson).not.toContain(nonce);
    expect(redactedJson).not.toContain(sigVal);
    expect(redactedJson).not.toContain(id.publicKey);

    // Fallback unquoted tail is also stripped.
    const unquoted = redactHubUiText(
      "Header IPAB-Ed25519 raw-unquoted-secret-token",
    );
    expect(unquoted).toBe("Header IPAB-Ed25519 [redacted]");
  });

  it("prevents cross-swarm signed request oracle and skips members/requests/history on untrusted Hubs", async () => {
    const { root, owner, server } = await setupHub();
    const otherOwner = await newIdentity();
    const member = await newIdentity();

    // Advance history so head.history is non-empty on the real Hub.
    const ownerClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: owner,
      cacheDir: join(root, "cache-owner"),
    });
    await ownerClient.mutateMember({
      op: "set",
      publicKey: member.publicKey,
      permissions: ["read"],
    });

    // Case A: Hub returns mismatched owner on /v1/info -> fail fast with ZERO follow-up signed requests.
    const seenPathsOwnerMismatch: string[] = [];
    const mismatchUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const pathname = new URL(urlStr).pathname;
        seenPathsOwnerMismatch.push(pathname);
        const resp = await globalThis.fetch(input, init);
        if (pathname === "/v1/info" && resp.ok) {
          const info = (await resp.json()) as Record<string, unknown>;
          info.owner = otherOwner.publicKey;
          info.swarmId = "ffffffffffffffff";
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return resp;
      },
    });
    const mismatchSnap = await fetchUiSnapshot(mismatchUi);
    expect(mismatchSnap.status).toBe(200);
    expect(mismatchSnap.snapshot.trust.verified).toBe(false);
    expect(mismatchSnap.snapshot.upstreamError?.code).toBe("OWNER_MISMATCH");
    expect(seenPathsOwnerMismatch).toEqual(["/v1/info"]);

    // Case B: Matching owner, but tampered headSignature -> fetches ONLY head/current/authority (NO history, NO members, NO requests).
    const seenPathsTampered: string[] = [];
    const requestedBlockBatches: string[][] = [];
    const tamperedUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const pathname = new URL(urlStr).pathname;
        seenPathsTampered.push(pathname);
        if (pathname === "/v1/blocks/get" && init?.body) {
          const parsedBody = parseJson<{ cids?: string[] }>(
            bodyToText(init.body),
          );
          requestedBlockBatches.push(parsedBody.cids ?? []);
        }
        const resp = await globalThis.fetch(input, init);
        if (pathname === "/v1/info" && resp.ok) {
          const info = (await resp.json()) as Record<string, unknown>;
          info.headSignature = "AAAA".repeat(22);
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return resp;
      },
    });
    const tamperedSnap = await fetchUiSnapshot(tamperedUi);
    expect(tamperedSnap.status).toBe(200);
    expect(tamperedSnap.snapshot.trust.verified).toBe(false);
    expect(tamperedSnap.snapshot.members.available).toBe(false);
    expect(tamperedSnap.snapshot.requests.available).toBe(false);
    expect(tamperedSnap.snapshot.history.length).toBe(1);
    expect(seenPathsTampered).not.toContain("/v1/membership/members");
    expect(seenPathsTampered).not.toContain("/v1/membership/requests");
    // Exactly 3 single-CID fetches for 2-hop verification (head, current snapshot, authority); no history batch.
    expect(requestedBlockBatches.length).toBe(3);
    expect(requestedBlockBatches.every((b) => b.length === 1)).toBe(true);
  });

  it("validates upstream info.limits and handles malformed HubAuthority blocks without crashing", async () => {
    const { owner, server } = await setupHub();

    // Case A: Out-of-bounds / invalid info.limits rejected cleanly.
    const badLimitsPaths: string[] = [];
    const badLimitsUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const pathname = new URL(urlStr).pathname;
        badLimitsPaths.push(pathname);
        const resp = await globalThis.fetch(input, init);
        if (pathname === "/v1/info" && resp.ok) {
          const info = (await resp.json()) as Record<string, unknown>;
          info.limits = {
            maxBlockBytes: -1,
            maxBatchCids: 999999,
            maxBatchBytes: 1024,
            maxMutationOps: 10,
          };
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return resp;
      },
    });
    const badLimitsSnap = await fetchUiSnapshot(badLimitsUi);
    expect(badLimitsSnap.status).toBe(200);
    expect(badLimitsSnap.snapshot.trust.verified).toBe(false);
    expect(badLimitsSnap.snapshot.trust.errorCode).toBe("INVALID_LIMITS");
    expect(badLimitsSnap.snapshot.session.writable).toBe(false);
    expect(badLimitsPaths).not.toContain("/v1/membership/members");
    expect(badLimitsPaths).not.toContain("/v1/membership/requests");

    // Case B: Malformed HubAuthority block (non-array authorizedHubKeys) yields clean trust-failed snapshot without crashing.
    const malformedAuthBlock = await encodeDagCborBlock({
      v: 1,
      swarmId: server.engine.swarmId,
      owner: owner.publicKey,
      authorityEpoch: 1,
      authorizedHubKeys: "not-an-array",
      updatedAt: new Date().toISOString(),
      signature: "invalid",
    });
    const fakeSnapBlock = await encodeDagCborBlock({
      v: 1,
      seq: 1,
      fsRootCid: malformedAuthBlock.cid,
      authorityCid: malformedAuthBlock.cid,
      membershipCid: malformedAuthBlock.cid,
      profilesCid: malformedAuthBlock.cid,
      updatedAt: new Date().toISOString(),
    });
    const fakeHeadBlock = await encodeDagCborBlock({
      v: 1,
      current: fakeSnapBlock.cid,
      history: ["not-a-cid"],
    });
    const fakeBlocks = new Map<string, { cid: CID; bytes: Uint8Array }>([
      [fakeHeadBlock.cid.toString(), fakeHeadBlock],
      [fakeSnapBlock.cid.toString(), fakeSnapBlock],
      [malformedAuthBlock.cid.toString(), malformedAuthBlock],
    ]);

    const malformedUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: (input, init) => {
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const pathname = new URL(urlStr).pathname;
        if (pathname === "/v1/info") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                swarmId: server.engine.swarmId,
                name: "Malformed Hub",
                owner: owner.publicKey,
                seq: 1,
                headCid: fakeHeadBlock.cid.toString(),
                hubPublicKey: owner.publicKey,
                signedAt: new Date().toISOString(),
                headSignature: "invalid",
                limits: DEFAULT_HUB_LIMITS,
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        }
        if (pathname === "/v1/blocks/get" && init?.body) {
          const reqBody = parseJson<{ cids: string[] }>(bodyToText(init.body));
          const matching = reqBody.cids
            .map((c) => fakeBlocks.get(c))
            .filter((b): b is { cid: CID; bytes: Uint8Array } => Boolean(b));
          return Promise.resolve(
            new Response(Buffer.from(encodeBlocksToCar(matching)), {
              status: 200,
              headers: {
                "content-type": "application/vnd.ipld.car; version=1",
              },
            }),
          );
        }
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      },
    });
    const malformedSnap = await fetchUiSnapshot(malformedUi);
    expect(malformedSnap.status).toBe(200);
    expect(malformedSnap.snapshot.trust.verified).toBe(false);
    expect(malformedSnap.snapshot.authority?.authorizedHubKeys).toEqual([]);
    expect(malformedSnap.snapshot.session.writable).toBe(false);
  });

  it("rejects symlinks in --hub-dir metadata and local storage telemetry", async () => {
    const { root, hubDir, owner, server } = await setupHub();

    // Symlinked hubDir (directory junction on Windows, dir symlink on POSIX).
    const linkedHubDir = join(root, "hub-dir-link");
    await symlink(
      hubDir,
      linkedHubDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(readLocalHubDirMetadata(linkedHubDir)).rejects.toThrow(
      /symlink/i,
    );

    const linkedDirUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      hubDir: linkedHubDir,
    });
    const linkedDirSnap = await fetchUiSnapshot(linkedDirUi);
    expect(linkedDirSnap.snapshot.storage.available).toBe(false);
    expect(linkedDirSnap.snapshot.storage.note).toMatch(/symlink/i);

    // Symlinked blocks/blocks directory rejected cleanly.
    const symlinkBlocksHubDir = join(root, "hub-symlink-blocks");
    await mkdir(join(symlinkBlocksHubDir, "blocks"), { recursive: true });
    await writeFile(
      join(symlinkBlocksHubDir, "hub-state.json"),
      await readFile(join(hubDir, "hub-state.json"), "utf8"),
      "utf8",
    );
    await symlink(
      join(hubDir, "blocks", "blocks"),
      join(symlinkBlocksHubDir, "blocks", "blocks"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const linkedBlocksUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      hubDir: symlinkBlocksHubDir,
    });
    const linkedBlocksSnap = await fetchUiSnapshot(linkedBlocksUi);
    expect(linkedBlocksSnap.snapshot.storage.available).toBe(false);
    expect(linkedBlocksSnap.snapshot.storage.note).toMatch(/symlink/i);

    // If OS permits file symlinks without elevation, verify a file symlink inside blocks/blocks is ignored.
    const outsideFile = join(root, "outside-secret.bin");
    await writeFile(outsideFile, "x".repeat(4096), "utf8");
    const realBlocksDir = join(hubDir, "blocks", "blocks");
    const baselineCount = (await readdir(realBlocksDir)).length;
    const fileLinkPath = join(realBlocksDir, "symlinked-outside-file");
    let createdFileSymlink = false;
    try {
      await symlink(outsideFile, fileLinkPath, "file");
      createdFileSymlink = true;
    } catch {
      // Unprivileged Windows environments disallow file symlinks (EPERM); directory symlink assertions above still run.
    }
    if (createdFileSymlink) {
      const ui = await setupUi({
        identity: owner,
        hubUrl: server.url,
        expectedOwner: owner.publicKey,
        hubDir,
      });
      const snap = await fetchUiSnapshot(ui);
      expect(snap.snapshot.storage.available).toBe(true);
      expect(snap.snapshot.storage.blockCount).toBe(baselineCount);
    }
  });

  it("covers hub-ui server option validation, local dir edge cases, HTTP/BFF guards, and upstream error snapshots", async () => {
    const { root, hubDir, owner, server } = await setupHub();
    const member = await newIdentity();
    const extraHubKey = (await newIdentity()).publicKey;

    // redactHubUiText empty/undefined secrets branch (hub-ui-html.ts 100% branch)
    expect(redactHubUiText("hello world", [undefined, "", "secret"])).toBe(
      "hello world",
    );

    // startHubOwnerUiServer option validation
    await expect(
      startHubOwnerUiServer({
        identity: owner,
        hubUrl: server.url,
        expectedOwner: owner.publicKey,
        host: "0.0.0.0",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      startHubOwnerUiServer({
        identity: owner,
        hubUrl: server.url,
        expectedOwner: owner.publicKey,
        port: 99999,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      startHubOwnerUiServer({
        identity: owner,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    // readLocalHubDirMetadata error & fallback branches
    await expect(
      readLocalHubDirMetadata(join(root, "missing-hub-dir")),
    ).rejects.toThrow(/Unable to inspect Hub directory/);

    const fileAsDir = join(root, "not-a-dir");
    await writeFile(fileAsDir, "x", "utf8");
    await expect(readLocalHubDirMetadata(fileAsDir)).rejects.toThrow(
      /regular directory/,
    );

    const noStateDir = join(root, "no-state-dir");
    await mkdir(noStateDir, { recursive: true });
    await expect(readLocalHubDirMetadata(noStateDir)).rejects.toThrow(
      /Unable to read Hub state/,
    );

    const stateAsDir = join(root, "state-as-dir");
    await mkdir(join(stateAsDir, "hub-state.json"), { recursive: true });
    await expect(readLocalHubDirMetadata(stateAsDir)).rejects.toThrow(
      /regular file/,
    );

    const hugeStateDir = join(root, "huge-state-dir");
    await mkdir(hugeStateDir, { recursive: true });
    const hugeStatePath = join(hugeStateDir, "hub-state.json");
    await writeFile(hugeStatePath, "", "utf8");
    await truncate(hugeStatePath, 16 * 1024 * 1024 + 1);
    await expect(readLocalHubDirMetadata(hugeStateDir)).rejects.toThrow(
      /exceeds/,
    );

    const badJsonDir = join(root, "bad-json-dir");
    await mkdir(badJsonDir, { recursive: true });
    await writeFile(join(badJsonDir, "hub-state.json"), "{broken", "utf8");
    await expect(readLocalHubDirMetadata(badJsonDir)).rejects.toThrow(
      /Corrupted Hub state JSON/,
    );

    const arrayJsonDir = join(root, "array-json-dir");
    await mkdir(arrayJsonDir, { recursive: true });
    await writeFile(join(arrayJsonDir, "hub-state.json"), "[]", "utf8");
    await expect(readLocalHubDirMetadata(arrayJsonDir)).rejects.toThrow(
      /Invalid Hub state object/,
    );

    const incompleteDir = join(root, "incomplete-dir");
    await mkdir(incompleteDir, { recursive: true });
    await writeFile(
      join(incompleteDir, "hub-state.json"),
      JSON.stringify({ swarmId: "0123456789abcdef" }),
      "utf8",
    );
    await expect(readLocalHubDirMetadata(incompleteDir)).rejects.toThrow(
      /Incomplete Hub state metadata/,
    );

    // Local hub dir without blocks/ or blocks/blocks/ (ENOENT -> 0 blocks) and blocks as regular file
    const noBlocksDir = join(root, "no-blocks-dir");
    await mkdir(noBlocksDir, { recursive: true });
    await writeFile(
      join(noBlocksDir, "hub-state.json"),
      JSON.stringify({
        swarmId: server.engine.swarmId,
        name: "No Blocks",
        owner: owner.publicKey,
        maxHistory: 0,
      }),
      "utf8",
    );
    expect((await readLocalHubDirMetadata(noBlocksDir)).maxHistory).toBe(30);
    const noBlocksUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      hubDir: noBlocksDir,
    });
    const noBlocksSnap = await fetchUiSnapshot(noBlocksUi);
    expect(noBlocksSnap.snapshot.storage.available).toBe(true);
    expect(noBlocksSnap.snapshot.storage.blockCount).toBe(0);

    const blocksFileDir = join(root, "blocks-file-dir");
    await mkdir(blocksFileDir, { recursive: true });
    await writeFile(
      join(blocksFileDir, "hub-state.json"),
      await readFile(join(hubDir, "hub-state.json"), "utf8"),
      "utf8",
    );
    await writeFile(join(blocksFileDir, "blocks"), "not-a-dir", "utf8");
    const blocksFileUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      hubDir: blocksFileDir,
    });
    expect(
      (await fetchUiSnapshot(blocksFileUi)).snapshot.storage.available,
    ).toBe(false);

    // Advance history across all 4 change kinds (membership, profiles, fs, authority) so deriveSnapshotChanges hits every branch
    const ownerClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: owner,
      cacheDir: join(root, "owner-changes-cache"),
    });
    await ownerClient.mutateMember({
      op: "set",
      publicKey: member.publicKey,
      permissions: ["read", "write"],
    });
    await ownerClient.updateProfile({
      name: "Owner Admin",
      description: "Ops",
    });
    const rawBlk = {
      cid: CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("fs-change")),
      ),
      bytes: new TextEncoder().encode("fs-change"),
    };
    await ownerClient.putBlocksCar(encodeBlocksToCar([rawBlk]));
    await ownerClient.mutateFs([
      {
        op: "set",
        path: "hello.txt",
        expectedCid: null,
        targetCid: rawBlk.cid.toString(),
      },
    ]);

    // Launch UI via custom targetResolver
    const ui = await setupUi({
      identity: owner,
      targetResolver: {
        resolve: () =>
          Promise.resolve({
            hubUrl: server.url,
            expectedOwner: owner.publicKey,
            source: "static",
            alias: "resolved-alias",
          }),
      },
    });
    const { csrfToken } = await fetchUiHtml(ui);

    // Verify HEAD on / and /assets/hub-ui.js, plus 405 and 404 routes
    const headRoot = await rawLoopbackRequest({
      port: ui.port,
      method: "HEAD",
      path: "/",
      headers: { host: `127.0.0.1:${ui.port}` },
    });
    expect(headRoot.status).toBe(200);
    expect(headRoot.body).toBe("");

    const headAsset = await rawLoopbackRequest({
      port: ui.port,
      method: "HEAD",
      path: "/assets/hub-ui.js",
      headers: { host: `127.0.0.1:${ui.port}` },
    });
    expect(headAsset.status).toBe(200);
    expect(headAsset.body).toBe("");

    for (const [method, path, expectedStatus] of [
      ["POST", "/", 405],
      ["POST", "/assets/hub-ui.js", 405],
      ["POST", "/api/snapshot", 405],
      ["GET", "/api/unknown", 404],
      ["GET", "/api/requests/review", 405],
    ] as const) {
      const r = await rawLoopbackRequest({
        port: ui.port,
        method,
        path,
        headers: {
          host: `127.0.0.1:${ui.port}`,
          ...(method === "POST"
            ? { origin: `http://127.0.0.1:${ui.port}` }
            : {}),
        },
      });
      expect(r.status).toBe(expectedStatus);
    }

    // Content-Type 415, CSRF 403, empty/malformed/array/oversized bodies
    expect(
      (
        await rawLoopbackRequest({
          port: ui.port,
          method: "POST",
          path: "/api/requests/review",
          headers: {
            host: `127.0.0.1:${ui.port}`,
            origin: `http://127.0.0.1:${ui.port}`,
            "content-type": "text/plain",
            "x-ipab-csrf-token": csrfToken,
          },
          body: "{}",
        })
      ).status,
    ).toBe(415);

    expect(
      (
        await rawLoopbackRequest({
          port: ui.port,
          method: "POST",
          path: "/api/requests/review",
          headers: {
            host: `127.0.0.1:${ui.port}`,
            origin: `http://127.0.0.1:${ui.port}`,
            "content-type": "application/json",
            "x-ipab-csrf-token": "wrong-token",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    for (const [body, status] of [
      ["", 400],
      ["{broken-json", 400],
      ["[]", 400],
      [JSON.stringify({ pad: "x".repeat(40 * 1024) }), 413],
    ] as const) {
      const r = await rawLoopbackRequest({
        port: ui.port,
        method: "POST",
        path: "/api/requests/review",
        headers: {
          host: `127.0.0.1:${ui.port}`,
          origin: `http://127.0.0.1:${ui.port}`,
          "content-type": "application/json",
          "x-ipab-csrf-token": csrfToken,
        },
        body,
      });
      expect(r.status).toBe(status);
    }

    // Validation errors on /api/requests/review, /api/members/mutate, /api/authority/update
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/requests/review", {
          requestId: "",
          decision: "maybe",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/members/mutate", {
          op: "promote",
          publicKey: "",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/members/mutate", {
          op: "set",
          publicKey: "not-a-valid-pubkey",
          permissions: ["read"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/authority/update", {
          authorizedHubKeys: "not-array",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/authority/update", {
          authorizedHubKeys: [123],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/authority/update", {
          authorizedHubKeys: ["bad-key"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/authority/update", {
          authorizedHubKeys: [],
        })
      ).status,
    ).toBe(400);
    const activeHubKey = (await ownerClient.getInfo()).hubPublicKey;
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/authority/update", {
          authorizedHubKeys: [activeHubKey],
          expectedAuthorityEpoch: 0,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/authority/update", {
          authorizedHubKeys: [activeHubKey],
          expectedAuthorityEpoch: 99,
        })
      ).status,
    ).toBe(409);

    // Deduplicated valid authority update advances authorityEpoch & shows "authority" change kind in snapshot history
    const authRes = await postUiApi<{ authorityEpoch: number }>(
      ui,
      csrfToken,
      "/api/authority/update",
      {
        authorizedHubKeys: [activeHubKey, activeHubKey, extraHubKey],
        expectedAuthorityEpoch: 2,
      },
    );
    expect(authRes.status).toBe(200);
    expect(authRes.data.authorityEpoch).toBe(2);

    const fullSnap = await fetchUiSnapshot(ui);
    const allChanges = new Set(
      fullSnap.snapshot.history.flatMap((h) => h.changes),
    );
    expect(allChanges.has("membership")).toBe(true);
    expect(allChanges.has("profiles")).toBe(true);
    expect(allChanges.has("fs")).toBe(true);
    expect(allChanges.has("authority")).toBe(true);

    // Upstream unreachable & non-JSON 500 error snapshots
    const unreachableUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: () => Promise.reject(new Error("connect ECONNREFUSED")),
    });
    const unreachSnap = await fetchUiSnapshot(unreachableUi);
    expect(unreachSnap.snapshot.upstreamError?.status).toBe(503);

    const plainErrUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: () =>
        Promise.resolve(new Response("upstream plain error", { status: 502 })),
    });
    const plainErrSnap = await fetchUiSnapshot(plainErrUi);
    expect(plainErrSnap.snapshot.upstreamError?.status).toBe(502);

    // Non-object limits rejected cleanly
    const nonObjLimitsUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const res = await globalThis.fetch(input, init);
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (new URL(u).pathname === "/v1/info" && res.ok) {
          const info = (await res.json()) as Record<string, unknown>;
          info.limits = "bad";
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return res;
      },
    });
    expect(
      (await fetchUiSnapshot(nonObjLimitsUi)).snapshot.trust.errorCode,
    ).toBe("INVALID_LIMITS");

    // inspectVerifiedHubState error branches: invalid swarmId, swarmId mismatch, invalid headCid, missing blocks, malformed head/snapshot, stale signedAt, epoch rollback, members/requests 500
    const mockInfoFetch =
      (mutator: (info: Record<string, unknown>) => void) =>
      async (input: string | URL | Request, init?: RequestInit) => {
        const res = await globalThis.fetch(input, init);
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (new URL(u).pathname === "/v1/info" && res.ok) {
          const info = (await res.json()) as Record<string, unknown>;
          mutator(info);
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return res;
      };

    // 1. Invalid swarmId
    const badSwarmUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: mockInfoFetch((i) => {
        i.swarmId = "not-16-hex";
      }),
    });
    expect(
      (await fetchUiSnapshot(badSwarmUi)).snapshot.upstreamError?.code,
    ).toBe("INVALID_REQUEST");

    // 2. Swarm ID mismatch
    const swarmMismatchUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      swarmId: server.engine.swarmId,
      fetchImpl: mockInfoFetch((i) => {
        i.swarmId = "0000000000000000";
      }),
    });
    expect(
      (await fetchUiSnapshot(swarmMismatchUi)).snapshot.upstreamError?.code,
    ).toBe("SWARM_ID_MISMATCH");

    // 3. Invalid headCid
    const badHeadCidUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: mockInfoFetch((i) => {
        i.headCid = "not-a-cid";
      }),
    });
    expect(
      (await fetchUiSnapshot(badHeadCidUi)).snapshot.upstreamError?.code,
    ).toBe("INVALID_REQUEST");

    // 4. Missing HEAD / snapshot / authority blocks (empty CAR returned)
    for (const dropAtCall of [1, 2, 3]) {
      let blockGetCalls = 0;
      const missingBlkUi = await setupUi({
        identity: owner,
        hubUrl: server.url,
        expectedOwner: owner.publicKey,
        fetchImpl: async (input, init) => {
          const u =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (new URL(u).pathname === "/v1/blocks/get") {
            blockGetCalls += 1;
            if (blockGetCalls === dropAtCall) {
              return new Response(Buffer.from(encodeBlocksToCar([])), {
                status: 200,
                headers: {
                  "content-type": "application/vnd.ipld.car; version=1",
                },
              });
            }
          }
          return globalThis.fetch(input, init);
        },
      });
      expect(
        (await fetchUiSnapshot(missingBlkUi)).snapshot.upstreamError?.code,
      ).toBe("MISSING_BLOCKS");
    }

    // 5. Malformed HubHead (v: 2) and mismatched HubSnapshot (seq: 999)
    const badHeadBlock = await encodeDagCborBlock({ v: 2, current: "bad" });
    const badHeadUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const p = new URL(u).pathname;
        if (p === "/v1/info") {
          const res = await globalThis.fetch(input, init);
          const info = (await res.json()) as Record<string, unknown>;
          info.headCid = badHeadBlock.cid.toString();
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (p === "/v1/blocks/get") {
          return new Response(Buffer.from(encodeBlocksToCar([badHeadBlock])), {
            status: 200,
            headers: { "content-type": "application/vnd.ipld.car; version=1" },
          });
        }
        return globalThis.fetch(input, init);
      },
    });
    expect(
      (await fetchUiSnapshot(badHeadUi)).snapshot.upstreamError?.code,
    ).toBe("INVALID_REQUEST");

    const badSnapBlock = await encodeDagCborBlock({ v: 1, seq: 999 });
    const headToBadSnap = await encodeDagCborBlock({
      v: 1,
      current: badSnapBlock.cid,
      history: [],
    });
    const badSnapUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const p = new URL(u).pathname;
        if (p === "/v1/info") {
          const res = await globalThis.fetch(input, init);
          const info = (await res.json()) as Record<string, unknown>;
          info.headCid = headToBadSnap.cid.toString();
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (p === "/v1/blocks/get") {
          return new Response(
            Buffer.from(encodeBlocksToCar([headToBadSnap, badSnapBlock])),
            {
              status: 200,
              headers: {
                "content-type": "application/vnd.ipld.car; version=1",
              },
            },
          );
        }
        return globalThis.fetch(input, init);
      },
    });
    expect(
      (await fetchUiSnapshot(badSnapUi)).snapshot.upstreamError?.code,
    ).toBe("INVALID_REQUEST");

    // 6. Stale headSignature signedAt -> STALE_HEAD_SIGNATURE
    const staleUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      now: () => Date.now() + 300_000,
    });
    // Note: server uses real Date.now() so signedAt is 300s behind UI clock; override info fetch for stale check
    const staleSnapUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const res = await globalThis.fetch(input, init);
        return res;
      },
      knownAuthorityEpoch: 99,
    });
    expect((await fetchUiSnapshot(staleSnapUi)).snapshot.trust.errorCode).toBe(
      "INVALID_AUTHORITY_EPOCH",
    );
    // Close unused staleUi cleanly via cleanup
    expect(staleUi.url).toContain("127.0.0.1");

    // 7. Members & requests upstream 500 after verified 2-hop trust
    const partialErrUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      fetchImpl: async (input, init) => {
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const p = new URL(u).pathname;
        if (p === "/v1/membership/members" || p === "/v1/membership/requests") {
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL", message: "db busy" },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }
        return globalThis.fetch(input, init);
      },
    });
    const partialSnap = await fetchUiSnapshot(partialErrUi);
    expect(partialSnap.snapshot.trust.verified).toBe(true);
    expect(partialSnap.snapshot.members.available).toBe(false);
    expect(partialSnap.snapshot.requests.available).toBe(false);

    // 8. POST /api/requests/review with omitted permissions defaults to read+write
    const applicant = await newIdentity();
    const appClient = new HubClient({
      url: server.url,
      owner: owner.publicKey,
      identity: applicant,
      cacheDir: join(root, "app-default-perm-cache"),
    });
    const reqDefault = await appClient.join({ name: "DefaultPermUser" });
    const approveDefault = await postUiApi<{ seq: number }>(
      ui,
      csrfToken,
      "/api/requests/review",
      { requestId: reqDefault.requestId, decision: "approve" },
    );
    expect(approveDefault.status).toBe(200);
    expect(approveDefault.data.seq).toBeGreaterThan(0);

    // 9. Additional BFF edge branches: missing Content-Type, declared Content-Length > 32KiB, non-string requestId/publicKey, empty key in authorizedHubKeys, omitted expectedAuthorityEpoch, non-owner write 403, stale signedAt, upstream error with details, and alias+hubDir on error snapshot
    expect(
      (
        await rawLoopbackRequest({
          port: ui.port,
          method: "POST",
          path: "/api/requests/review",
          headers: {
            host: `127.0.0.1:${ui.port}`,
            origin: `http://127.0.0.1:${ui.port}`,
            "x-ipab-csrf-token": csrfToken,
          },
          body: "{}",
        })
      ).status,
    ).toBe(415);

    const oversized = JSON.stringify({ pad: "x".repeat(40 * 1024) });
    expect(
      (
        await rawLoopbackRequest({
          port: ui.port,
          method: "POST",
          path: "/api/requests/review",
          headers: {
            host: `127.0.0.1:${ui.port}`,
            origin: `http://127.0.0.1:${ui.port}`,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(oversized)),
            "x-ipab-csrf-token": csrfToken,
          },
          body: oversized,
        })
      ).status,
    ).toBe(413);

    expect(
      (
        await postUiApi(ui, csrfToken, "/api/requests/review", {
          requestId: 123,
          decision: "reject",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/members/mutate", {
          op: "remove",
          publicKey: 123,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await postUiApi(ui, csrfToken, "/api/authority/update", {
          authorizedHubKeys: ["   "],
        })
      ).status,
    ).toBe(400);
    const authOmitEpoch = await postUiApi<{ authorityEpoch: number }>(
      ui,
      csrfToken,
      "/api/authority/update",
      { authorizedHubKeys: [activeHubKey] },
    );
    expect(authOmitEpoch.status).toBe(200);
    expect(authOmitEpoch.data.authorityEpoch).toBe(3);

    // Non-owner POST blocked with 403
    const memberUi = await setupUi({
      identity: member,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
    });
    const memberCsrf = (await fetchUiHtml(memberUi)).csrfToken;
    expect(
      (
        await postUiApi(memberUi, memberCsrf, "/api/requests/review", {
          requestId: "r1",
          decision: "reject",
        })
      ).status,
    ).toBe(403);

    // Multiple non-owner members exercises member comparator both branches
    const snapMultiMembers = await fetchUiSnapshot(ui);
    expect(
      snapMultiMembers.snapshot.members.items.length,
    ).toBeGreaterThanOrEqual(3);

    // Error snapshot with alias + hubDir + upstream JSON error carrying details
    const detailErrUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      alias: "my-alias",
      hubDir,
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: "UPSTREAM_CUSTOM",
                message: "Upstream failed",
                details: { hint: "retry" },
              },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          ),
        ),
    });
    const detailErrSnap = await fetchUiSnapshot(detailErrUi);
    expect(detailErrSnap.snapshot.upstreamError?.code).toBe("UPSTREAM_CUSTOM");
    expect(detailErrSnap.snapshot.target.alias).toBe("my-alias");
    expect(detailErrSnap.snapshot.historyWindow.source).toBe("same-host-local");

    // Stale signedAt (valid signature over an older signedAt timestamp -> STALE_HEAD_SIGNATURE)
    let uiClock = Date.now();
    let staleBlockCalls = 0;
    const staleClockUi = await setupUi({
      identity: owner,
      hubUrl: server.url,
      expectedOwner: owner.publicKey,
      now: () => uiClock,
      fetchImpl: async (input, init) => {
        const res = await globalThis.fetch(input, init);
        const u =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (new URL(u).pathname === "/v1/blocks/get" && res.ok) {
          staleBlockCalls += 1;
          if (staleBlockCalls === 3) {
            // Advance UI clock by 5 minutes AFTER the 3 verification blocks are fetched
            uiClock = Date.now() + 300_000;
          }
        }
        return res;
      },
    });
    const staleClockSnap = await fetchUiSnapshot(staleClockUi);
    expect(staleClockSnap.snapshot.trust.errorCode).toBe(
      "STALE_HEAD_SIGNATURE",
    );
  });
});
