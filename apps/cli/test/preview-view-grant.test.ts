import { request as httpRequest } from "node:http";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "@ipab/bundle";
import { CID } from "multiformats/cid";
import { UI_SESSION_COOKIE_NAME } from "../src/daemon-browser-host.js";
import { appSchema } from "../src/space.js";
import { startHarness } from "./daemon-mcp-harness.js";
import { importFiles } from "./helpers.js";

const VALID_PNG_A = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);
const VALID_PNG_B = new Uint8Array([...VALID_PNG_A, 0x00]);
const SAFE_STATIC_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80">` +
  `<style>.accent { fill: #0a7; }</style>` +
  `<rect class="accent" width="120" height="80" rx="8"/>` +
  `</svg>`;

const CONTENT_SCHEMA = {
  contentType: "text/plain",
};

interface RawHttpResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

function sendRawHttp(options: {
  readonly port: number;
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function parseDirectives(csp: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of csp.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const space = trimmed.indexOf(" ");
    if (space < 0) {
      map.set(trimmed, "");
    } else {
      map.set(trimmed.slice(0, space), trimmed.slice(space + 1));
    }
  }
  return map;
}

function makeMcpHtmlAppSource(options: {
  readonly serverName: string;
  readonly viewUri: string;
  readonly assetEntry: string;
  readonly html: string;
  readonly withConsoleTools?: boolean | undefined;
}): string {
  const toolsJson = JSON.stringify([
    {
      name: "open_static",
      description: "Open ipab.static assets channel",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "close_static",
      description: "Close ipab.static channel",
      inputSchema: { type: "object", properties: {} },
    },
    ...(options.withConsoleTools
      ? [
          {
            name: "console_fs_ls",
            description: "List Swarm files via systemConsole",
            inputSchema: {
              type: "object",
              properties: { path: { type: "string" } },
            },
          },
          {
            name: "open_embed_child",
            description: "Open an embedded child session",
            inputSchema: {
              type: "object",
              properties: {
                sessionId: { type: "string" },
              },
              required: ["sessionId"],
            },
          },
        ]
      : []),
  ]);

  return `
    let staticChannel = null;

    async function main() {
      globalThis.ipab.onShutdownRequest(() => ({
        accepted: true,
        finalize: () => {
          setTimeout(() => process.exit(0), 10);
        },
      }));
      const ch = await globalThis.ipab.openChannel("ipab.mcp");
      ch.onMessage(async (msg) => {
        if (!msg || typeof msg !== "object" || msg.id === undefined) return;
        try {
          if (msg.method === "initialize") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {}, resources: {} },
                serverInfo: { name: ${JSON.stringify(options.serverName)}, version: "1.0.0" },
              },
            });
          } else if (msg.method === "tools/list") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { tools: ${toolsJson} },
            });
          } else if (msg.method === "resources/list") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                resources: [
                  {
                    uri: ${JSON.stringify(options.viewUri)},
                    name: ${JSON.stringify(options.serverName)},
                    mimeType: "text/html;profile=mcp-app",
                    _meta: { ipab: { assetEntry: ${JSON.stringify(options.assetEntry)} } },
                  },
                ],
              },
            });
          } else if (msg.method === "resources/read") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                contents: [
                  {
                    uri: ${JSON.stringify(options.viewUri)},
                    mimeType: "text/html;profile=mcp-app",
                    text: ${JSON.stringify(options.html)},
                  },
                ],
              },
            });
          } else if (msg.method === "tools/call") {
            const name = msg.params?.name;
            const args = msg.params?.arguments || {};
            if (name === "open_static") {
              if (!staticChannel) {
                staticChannel = await globalThis.ipab.openChannel("ipab.static", {
                  metadata: { modes: ["assets"] },
                });
              }
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
              });
            } else if (name === "close_static") {
              if (staticChannel) {
                await staticChannel.close("done");
                staticChannel = null;
              }
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] },
              });
            } else if (name === "console_fs_ls") {
              const swarmsRes = await globalThis.ipab.systemConsole.query({
                kind: "swarms",
              });
              const localSwarm = (swarmsRes.items || []).find(
                (s) => s.alias === "local" || s.kind === "local",
              );
              const data = await globalThis.ipab.systemConsole.query({
                kind: "fsLs",
                identityKey: localSwarm ? localSwarm.identityKey : "local://",
                path: typeof args.path === "string" ? args.path : "docs",
              });
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify(data) }] },
              });
            } else if (name === "open_embed_child") {
              const opened = await globalThis.ipab.systemConsole.embedOpen({
                kind: "session",
                sessionId: args.sessionId,
              });
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify(opened) }] },
              });
            } else {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: "Unknown tool: " + String(name) },
              });
            }
          }
        } catch (err) {
          await ch.send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          });
        }
      });
    }
    main().catch(() => process.exit(1));
  `;
}

async function importMcpHtmlApp(
  store: Parameters<typeof importFiles>[0],
  options: {
    readonly name: string;
    readonly viewUri: string;
    readonly assetEntry: string;
    readonly html: string;
    readonly withConsoleTools?: boolean;
    readonly singleton?: boolean;
  },
): Promise<string> {
  const source = makeMcpHtmlAppSource({
    serverName: options.name,
    viewUri: options.viewUri,
    assetEntry: options.assetEntry,
    html: options.html,
    withConsoleTools: options.withConsoleTools,
  });
  return importFiles(store, {
    ".bundle.yaml": canonicalJson({
      title: options.name,
      entry: "app.json",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": canonicalJson(appSchema),
    "app.json": JSON.stringify({
      name: options.name,
      version: "1.0.0",
      description: options.name,
      entry: "resources/app.cjs",
    }),
    "resources/app.cjs": source,
    [`resources/mcp/${options.assetEntry}`]: options.html,
    ...(options.singleton !== undefined
      ? {
          "resources/ipab-session.v1.json": `{"version":1,"singleton":${String(options.singleton)}}\n`,
        }
      : {}),
  });
}

describe(
  "Idea 01: On-demand preview viewGrant & img-src CSP tightening (release-e2e)",
  { tags: ["release-e2e"] },
  () => {
    it("enforces on-demand preview CSP across ordinary App, unprivileged vs trusted Console, both loopback hosts, A->B->A revocation, child non-inheritance, static coexistence, SVG/PNG ETag/304, and 403 scope cleanup", async () => {
      const harness = await startHarness();
      try {
        const schemaJson = JSON.stringify(CONTENT_SCHEMA);

        // Bundle A: PNG thumbnail + Safe Static SVG snapshot + PNG snapshot
        const cidA = await importFiles(harness.store, {
          ".bundle.yaml": JSON.stringify({
            title: "Bundle A",
            description: "Thumbnail + SVG/PNG snapshots",
            entry: "note.txt",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          }),
          ".bundle-type.yaml": schemaJson,
          ".bundle-preview.yaml": JSON.stringify({
            title: "Bundle A",
            layout: "compact",
            thumbnail: { path: "thumb.png", alt: "Thumb A" },
            snapshots: [
              { id: "snap-svg", path: "snap.svg", title: "SVG Snap" },
              { id: "snap-png", path: "snap.png", title: "PNG Snap" },
            ],
          }),
          "note.txt": "bundle-a",
          "thumb.png": VALID_PNG_A,
          "snap.svg": SAFE_STATIC_SVG,
          "snap.png": VALID_PNG_B,
        });

        // Bundle B: snapshots-only (no thumbnail)
        const cidB = await importFiles(harness.store, {
          ".bundle.yaml": JSON.stringify({
            title: "Bundle B",
            description: "Snapshots only",
            entry: "note.txt",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          }),
          ".bundle-type.yaml": schemaJson,
          ".bundle-preview.yaml": JSON.stringify({
            title: "Bundle B",
            layout: "compact",
            snapshots: [{ id: "snap-b", path: "snap-b.svg", title: "Snap B" }],
          }),
          "note.txt": "bundle-b",
          "snap-b.svg": SAFE_STATIC_SVG,
        });

        // Bundle C: valid Content Bundle with thumbnail, never listed/queried (zero scopes)
        const cidC = await importFiles(harness.store, {
          ".bundle.yaml": JSON.stringify({
            title: "Bundle C",
            description: "Unauthorized preview",
            entry: "note.txt",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          }),
          ".bundle-type.yaml": schemaJson,
          ".bundle-preview.yaml": JSON.stringify({
            title: "Bundle C",
            layout: "compact",
            thumbnail: { path: "thumb-c.png", alt: "Thumb C" },
          }),
          "note.txt": "bundle-c",
          "thumb-c.png": VALID_PNG_A,
        });

        const canonicalCidA = CID.parse(cidA).toV1().toString();
        const canonicalCidB = CID.parse(cidB).toV1().toString();
        const canonicalCidC = CID.parse(cidC).toV1().toString();

        await harness.client.swarms.fsSet({
          swarm: "local",
          path: "docs/bundle-a",
          cid: cidA,
        });
        await harness.client.swarms.fsSet({
          swarm: "local",
          path: "docs/bundle-b",
          cid: cidB,
        });

        const ordinaryAppCid = await importMcpHtmlApp(harness.store, {
          name: "Ordinary App",
          viewUri: "ui://ordinary/main",
          assetEntry: "index.html",
          html: "<!doctype html><div id='ordinary'>ordinary</div>",
        });

        const consoleAppCid = await importMcpHtmlApp(harness.store, {
          name: "Fixture Console",
          viewUri: "ui://ipab/system-console",
          assetEntry: "console.html",
          html: "<!doctype html><div id='console'>console</div>",
          withConsoleTools: true,
          singleton: true,
        });

        await harness.client.swarms.fsSet({
          swarm: "local",
          path: "ipab/apps/console",
          cid: consoleAppCid,
        });

        await harness.service.sessionRegistry.init();
        const port = harness.mcpEndpoint.port;
        harness.service.setDaemonPort(port);
        const host127 = `127.0.0.1:${String(port)}`;
        const hostLocalhost = `localhost:${String(port)}`;

        // 1. Ordinary App: bare, embed viewGrant, and ipab.static viewGrant all have ZERO /ui/preview/
        const ordinaryExec = await harness.service.sessionRegistry.execSession({
          app: ordinaryAppCid,
          openBrowser: false,
        });
        const ordinarySessionId = ordinaryExec.session.sessionId;
        const ordinaryFramePath =
          harness.service.sessionRegistry.resolveViewFramePath(
            ordinarySessionId,
            "ui://ordinary/main",
          )!;
        expect(ordinaryFramePath).toContain("?viewGrant=");
        const ordinaryBarePath = ordinaryFramePath.split("?")[0]!;

        for (const [hostHeader, path, expectedCache] of [
          [host127, ordinaryBarePath, "private, max-age=31536000, immutable"],
          [
            hostLocalhost,
            ordinaryBarePath,
            "private, max-age=31536000, immutable",
          ],
          [host127, ordinaryFramePath, "private, no-cache"],
          [hostLocalhost, ordinaryFramePath, "private, no-cache"],
        ] as const) {
          const res = await sendRawHttp({
            port,
            path,
            headers: { host: hostHeader },
          });
          expect(res.status, `${hostHeader} ${path}`).toBe(200);
          expect(res.headers["cache-control"]).toBe(expectedCache);
          expect(String(res.headers["content-security-policy"])).not.toContain(
            "/ui/preview/",
          );
        }

        // Open ipab.static on Ordinary App -> still ZERO /ui/preview/, Cache-Control upgrades to private, no-store
        await harness.service.sessionRegistry.callTool(
          ordinarySessionId,
          "open_static",
          {},
        );
        const ordinaryStaticPath =
          harness.service.sessionRegistry.resolveViewFramePath(
            ordinarySessionId,
            "ui://ordinary/main",
          )!;
        expect(ordinaryStaticPath).toContain("?viewGrant=");
        expect(ordinaryStaticPath).not.toBe(ordinaryFramePath);
        const ordStaticRes = await sendRawHttp({
          port,
          path: ordinaryStaticPath,
          headers: { host: host127 },
        });
        expect(ordStaticRes.status).toBe(200);
        expect(ordStaticRes.headers["cache-control"]).toBe("private, no-store");
        expect(
          String(ordStaticRes.headers["content-security-policy"]),
        ).toContain("/ui/s/");
        expect(
          String(ordStaticRes.headers["content-security-policy"]),
        ).not.toContain("/ui/preview/");
        await harness.service.sessionRegistry.callTool(
          ordinarySessionId,
          "close_static",
          {},
        );
        await harness.client.sessions.close(ordinarySessionId, { save: false });

        // 2. Same-name ipab/apps/console launched while console.cid is unset -> unprivileged; setting console.cid later does NOT elevate this run
        const unprivConsole = await harness.service.sessionRegistry.execSession(
          {
            app: "console",
            openBrowser: false,
          },
        );
        const unprivSessionId = unprivConsole.session.sessionId;
        const unprivFrameBefore =
          harness.service.sessionRegistry.resolveViewFramePath(
            unprivSessionId,
            "ui://ipab/system-console",
          )!;
        const unprivResBefore = await sendRawHttp({
          port,
          path: unprivFrameBefore,
          headers: { host: host127 },
        });
        expect(unprivResBefore.status).toBe(200);
        expect(
          String(unprivResBefore.headers["content-security-policy"]),
        ).not.toContain("/ui/preview/");

        // Configure console.cid via real HTTP API while unprivileged run is alive -> still NO preview elevation!
        await harness.client.host.setConfig("console.cid", consoleAppCid);
        const unprivFrameAfter =
          harness.service.sessionRegistry.resolveViewFramePath(
            unprivSessionId,
            "ui://ipab/system-console",
          )!;
        const unprivResAfter = await sendRawHttp({
          port,
          path: unprivFrameAfter,
          headers: { host: host127 },
        });
        expect(unprivResAfter.status).toBe(200);
        expect(
          String(unprivResAfter.headers["content-security-policy"]),
        ).not.toContain("/ui/preview/");
        await harness.client.sessions.close(unprivSessionId, { save: false });

        // 3. Trusted Console launch: browser shell already passes ?viewGrant BEFORE first file query
        const trustedConsole =
          await harness.service.sessionRegistry.execSession({
            app: "console",
            openBrowser: false,
          });
        const consoleSessionId = trustedConsole.session.sessionId;
        const consoleFramePath =
          harness.service.sessionRegistry.resolveViewFramePath(
            consoleSessionId,
            "ui://ipab/system-console",
          )!;
        expect(consoleFramePath).toContain("?viewGrant=");
        const consoleAssetCid = /\/ui\/r\/([^/]+)\/console\.html/.exec(
          consoleFramePath,
        )![1]!;

        // Verify browser shell HTML embeds the exact framePath (with ?viewGrant=) before any file query
        const uiToken =
          harness.service.sessionRegistry.getSessionUiToken(consoleSessionId)!;
        expect(uiToken).toBeTruthy();
        const shellRes = await sendRawHttp({
          port,
          path: `/ui/sessions/${consoleSessionId}?token=${uiToken}`,
          headers: { host: host127 },
        });
        expect(shellRes.status).toBe(200);
        const shellHtml = shellRes.body.toString("utf8");
        expect(shellHtml).toContain(`src="${consoleFramePath}"`);
        const setCookie = shellRes.headers["set-cookie"];
        expect(
          Array.isArray(setCookie) ? setCookie.join(";") : setCookie,
        ).toContain(`${UI_SESSION_COOKIE_NAME}=`);

        // Fetch trusted Console HTML on 127.0.0.1 and localhost
        const console127Res = await sendRawHttp({
          port,
          path: consoleFramePath,
          headers: { host: host127 },
        });
        expect(console127Res.status).toBe(200);
        expect(console127Res.headers["cache-control"]).toBe(
          "private, no-cache",
        );
        const csp127 = parseDirectives(
          String(console127Res.headers["content-security-policy"]),
        );
        expect(csp127.get("img-src")).toBe(
          `data: blob: http://${host127}/ui/r/${consoleAssetCid}/ http://${host127}/ui/preview/thumbnail/ http://${host127}/ui/preview/snapshot/`,
        );
        for (const [dir, val] of csp127) {
          if (dir !== "img-src") {
            expect(val, `127.0.0.1 ${dir}`).not.toContain("/ui/preview/");
          }
        }

        const consoleLocalhostRes = await sendRawHttp({
          port,
          path: consoleFramePath,
          headers: { host: hostLocalhost },
        });
        expect(consoleLocalhostRes.status).toBe(200);
        expect(consoleLocalhostRes.headers["cache-control"]).toBe(
          "private, no-cache",
        );
        const cspLocalhost = parseDirectives(
          String(consoleLocalhostRes.headers["content-security-policy"]),
        );
        expect(cspLocalhost.get("img-src")).toBe(
          `data: blob: http://${hostLocalhost}/ui/r/${consoleAssetCid}/ http://${hostLocalhost}/ui/preview/thumbnail/ http://${host127}/ui/preview/thumbnail/ http://${hostLocalhost}/ui/preview/snapshot/ http://${host127}/ui/preview/snapshot/`,
        );

        // 4. Console queries Swarm files -> registers Bundle A & B preview CIDs; verify real HTTP image responses
        const lsToolRes = await harness.service.sessionRegistry.callTool(
          consoleSessionId,
          "console_fs_ls",
          { path: "docs" },
        );
        const lsText = (
          lsToolRes.result as { content?: Array<{ text?: string }> }
        ).content?.[0]?.text;
        expect(lsText).toBeTruthy();
        const lsData = JSON.parse(lsText!) as {
          entries: Array<{
            name: string;
            cardPreview?: {
              thumbnail?: { url?: string } | null;
              snapshots?: Array<{ id: string; url?: string }>;
            } | null;
          }>;
        };
        const entryA = lsData.entries.find((e) => e.name === "bundle-a")!;
        const entryB = lsData.entries.find((e) => e.name === "bundle-b")!;
        expect(entryA.cardPreview?.thumbnail?.url).toBe(
          `http://${host127}/ui/preview/thumbnail/${canonicalCidA}`,
        );
        expect(entryA.cardPreview?.snapshots?.map((s) => s.url)).toEqual([
          `http://${host127}/ui/preview/snapshot/${canonicalCidA}/snap-svg`,
          `http://${host127}/ui/preview/snapshot/${canonicalCidA}/snap-png`,
        ]);
        expect(entryB.cardPreview?.thumbnail).toBeNull();
        expect(entryB.cardPreview?.snapshots?.map((s) => s.url)).toEqual([
          `http://${host127}/ui/preview/snapshot/${canonicalCidB}/snap-b`,
        ]);

        // Thumbnail GET / HEAD / 304
        const thumbRes = await sendRawHttp({
          port,
          path: `/ui/preview/thumbnail/${canonicalCidA}`,
          headers: { host: host127 },
        });
        expect(thumbRes.status).toBe(200);
        expect(thumbRes.headers["content-type"]).toBe("image/png");
        expect(thumbRes.headers.etag).toBe(`"${canonicalCidA}"`);
        expect(thumbRes.headers["cache-control"]).toBe(
          "private, max-age=31536000, immutable",
        );
        expect(thumbRes.headers["content-security-policy"]).toBe(
          "default-src 'none'; sandbox",
        );
        expect(Buffer.compare(thumbRes.body, Buffer.from(VALID_PNG_A))).toBe(0);

        const thumbHead = await sendRawHttp({
          port,
          method: "HEAD",
          path: `/ui/preview/thumbnail/${canonicalCidA}`,
          headers: { host: host127 },
        });
        expect(thumbHead.status).toBe(200);
        expect(thumbHead.body.length).toBe(0);

        const thumb304 = await sendRawHttp({
          port,
          path: `/ui/preview/thumbnail/${canonicalCidA}`,
          headers: { host: host127, "if-none-match": `"${canonicalCidA}"` },
        });
        expect(thumb304.status).toBe(304);
        expect(thumb304.body.length).toBe(0);

        // Multi-snapshot: Safe Static SVG (inline style allowed) + PNG + cross-snapshot ETag non-match + 304 + 404 + 400
        const svgSnap = await sendRawHttp({
          port,
          path: `/ui/preview/snapshot/${canonicalCidA}/snap-svg`,
          headers: { host: host127 },
        });
        expect(svgSnap.status).toBe(200);
        expect(svgSnap.headers["content-type"]).toBe(
          "image/svg+xml; charset=utf-8",
        );
        expect(svgSnap.headers["content-security-policy"]).toBe(
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        expect(svgSnap.headers.etag).toBe(`"${canonicalCidA}:snap-svg"`);
        expect(svgSnap.body.toString("utf8")).toContain("<style>");

        const pngSnapWrongEtag = await sendRawHttp({
          port,
          path: `/ui/preview/snapshot/${canonicalCidA}/snap-png`,
          headers: {
            host: host127,
            "if-none-match": `"${canonicalCidA}:snap-svg"`,
          },
        });
        expect(pngSnapWrongEtag.status).toBe(200);
        expect(pngSnapWrongEtag.headers["content-type"]).toBe("image/png");
        expect(pngSnapWrongEtag.headers.etag).toBe(
          `"${canonicalCidA}:snap-png"`,
        );
        expect(
          Buffer.compare(pngSnapWrongEtag.body, Buffer.from(VALID_PNG_B)),
        ).toBe(0);

        const pngSnap304 = await sendRawHttp({
          port,
          path: `/ui/preview/snapshot/${canonicalCidA}/snap-png`,
          headers: {
            host: host127,
            "if-none-match": `"${canonicalCidA}:snap-png"`,
          },
        });
        expect(pngSnap304.status).toBe(304);
        expect(pngSnap304.body.length).toBe(0);

        const missingSnap = await sendRawHttp({
          port,
          path: `/ui/preview/snapshot/${canonicalCidA}/no-such-snap`,
          headers: { host: host127 },
        });
        expect(missingSnap.status).toBe(404);

        const badCidSnap = await sendRawHttp({
          port,
          path: "/ui/preview/snapshot/not-a-valid-cid/snap-svg",
          headers: { host: host127 },
        });
        expect(badCidSnap.status).toBe(400);

        // Unauthorized Bundle C -> 403 even with matching If-None-Match
        const unauthC = await sendRawHttp({
          port,
          path: `/ui/preview/thumbnail/${canonicalCidC}`,
          headers: { host: host127, "if-none-match": `"${canonicalCidC}"` },
        });
        expect(unauthC.status).toBe(403);

        // 5. Coexistence with ipab.static on trusted Console -> private, no-store + both /ui/preview/ and /ui/s/
        await harness.service.sessionRegistry.callTool(
          consoleSessionId,
          "open_static",
          {},
        );
        const oldBeforeStatic = await sendRawHttp({
          port,
          path: consoleFramePath,
          headers: { host: host127 },
        });
        expect(oldBeforeStatic.status).toBe(404);
        const consoleStaticPath =
          harness.service.sessionRegistry.resolveViewFramePath(
            consoleSessionId,
            "ui://ipab/system-console",
          )!;
        const consoleStaticRes = await sendRawHttp({
          port,
          path: consoleStaticPath,
          headers: { host: host127 },
        });
        expect(consoleStaticRes.status).toBe(200);
        expect(consoleStaticRes.headers["cache-control"]).toBe(
          "private, no-store",
        );
        const consoleStaticImg = parseDirectives(
          String(consoleStaticRes.headers["content-security-policy"]),
        ).get("img-src")!;
        expect(consoleStaticImg).toContain("/ui/preview/thumbnail/");
        expect(consoleStaticImg).toContain("/ui/preview/snapshot/");
        expect(consoleStaticImg).toContain("/ui/s/");
        await harness.service.sessionRegistry.callTool(
          consoleSessionId,
          "close_static",
          {},
        );

        // 6. Embedded child App opened from Console does NOT inherit preview CSP
        const childExec = await harness.service.sessionRegistry.execSession({
          app: ordinaryAppCid,
          openBrowser: false,
        });
        const childSessionId = childExec.session.sessionId;
        const childToolRes = await harness.service.sessionRegistry.callTool(
          consoleSessionId,
          "open_embed_child",
          { sessionId: childSessionId },
        );
        const childOpened = JSON.parse(
          (childToolRes.result as { content?: Array<{ text?: string }> })
            .content?.[0]?.text ?? "{}",
        ) as { embedId: string; frameUrl?: string };
        expect(childOpened.embedId).toBeTruthy();
        const childFramePath =
          harness.service.sessionRegistry.resolveViewFramePath(
            childSessionId,
            "ui://ordinary/main",
            childOpened.embedId,
          )!;
        const childRes = await sendRawHttp({
          port,
          path: childFramePath,
          headers: { host: host127 },
        });
        expect(childRes.status).toBe(200);
        expect(
          String(childRes.headers["content-security-policy"]),
        ).not.toContain("/ui/preview/");
        await harness.client.sessions.close(childSessionId, { save: false });

        // 7. console.cid A -> B -> A via real HTTP config API: old preview key MUST NOT resurrect!
        const keyBeforeSwitchPath =
          harness.service.sessionRegistry.resolveViewFramePath(
            consoleSessionId,
            "ui://ipab/system-console",
          )!;
        await harness.client.host.setConfig("console.cid", ordinaryAppCid);
        await harness.client.host.setConfig("console.cid", consoleAppCid);

        const resurrectedCheck = await sendRawHttp({
          port,
          path: keyBeforeSwitchPath,
          headers: { host: host127 },
        });
        expect(resurrectedCheck.status).toBe(404);
        expect(resurrectedCheck.headers["cache-control"]).toBe("no-store");
        expect(
          String(resurrectedCheck.headers["content-security-policy"]),
        ).toContain("frame-src 'none'");

        // Re-resolving issues a fresh key that succeeds
        const freshAfterSwitchPath =
          harness.service.sessionRegistry.resolveViewFramePath(
            consoleSessionId,
            "ui://ipab/system-console",
          )!;
        expect(freshAfterSwitchPath).not.toBe(keyBeforeSwitchPath);
        const freshRes = await sendRawHttp({
          port,
          path: freshAfterSwitchPath,
          headers: { host: host127 },
        });
        expect(freshRes.status).toBe(200);
        expect(String(freshRes.headers["content-security-policy"])).toContain(
          "/ui/preview/thumbnail/",
        );

        // DELETE /v1/host/config/console.cid also revokes preview keys without resurrecting on restore
        await harness.client.host.resetConfig("console.cid");
        await harness.client.host.setConfig("console.cid", consoleAppCid);
        const afterResetCheck = await sendRawHttp({
          port,
          path: freshAfterSwitchPath,
          headers: { host: host127 },
        });
        expect(afterResetCheck.status).toBe(404);
        expect(afterResetCheck.headers["cache-control"]).toBe("no-store");

        const freshAfterResetPath =
          harness.service.sessionRegistry.resolveViewFramePath(
            consoleSessionId,
            "ui://ipab/system-console",
          )!;
        expect(freshAfterResetPath).not.toBe(freshAfterSwitchPath);

        // 8. Close Console -> old viewGrant 404, Bundle A (0 scopes) 403 even with If-None-Match, Bundle B (extra scope) 200 until extra scope revoked
        harness.service.previewThumbnailRegistry.authorize(
          "extra-scope",
          canonicalCidB,
        );
        await harness.client.sessions.close(consoleSessionId, { save: false });

        const postCloseGrant = await sendRawHttp({
          port,
          path: freshAfterResetPath,
          headers: { host: host127 },
        });
        expect(postCloseGrant.status).toBe(404);

        const postCloseA = await sendRawHttp({
          port,
          path: `/ui/preview/thumbnail/${canonicalCidA}`,
          headers: { host: host127, "if-none-match": `"${canonicalCidA}"` },
        });
        expect(postCloseA.status).toBe(403);

        const postCloseBHeld = await sendRawHttp({
          port,
          path: `/ui/preview/snapshot/${canonicalCidB}/snap-b`,
          headers: { host: host127 },
        });
        expect(postCloseBHeld.status).toBe(200);

        harness.service.previewThumbnailRegistry.revokeScope("extra-scope");
        const postCloseBRevoked = await sendRawHttp({
          port,
          path: `/ui/preview/snapshot/${canonicalCidB}/snap-b`,
          headers: { host: host127 },
        });
        expect(postCloseBRevoked.status).toBe(403);
      } finally {
        await harness.close();
      }
    }, 60_000);
  },
);
