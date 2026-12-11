import { describe, expect, it, vi } from "vitest";
import {
  swarmRootType,
  swarmStateType,
} from "@ipab/bundle/swarm-state/contract";
import { startHarness } from "./daemon-mcp-harness.js";
import { fixture, importFiles } from "./helpers.js";
import { object } from "../src/errors.js";
import { builtinContent } from "../src/builtins.js";
import { ExplorerHost } from "../src/explorer-host.js";
import { accountIdentity } from "../src/identity.js";
import { State } from "../src/state.js";

vi.mock("../src/kubo-install.js", () => ({
  ensureKubo() {
    throw new Error("Explorer must not install Kubo");
  },
}));
vi.mock("../src/kubo.js", () => ({
  startKubo() {
    throw new Error("Explorer must not start Kubo");
  },
}));

describe("real packaged Explorer session", { tags: ["release-e2e"] }, () => {
  it("opens the built-in App through the Daemon MCP container, shares Web/text state, detaches and closes explicitly", async () => {
    const harness = await startHarness();
    try {
      const state = await importFiles(harness.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Offline Swarm",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(swarmRootType),
        "entry.json": JSON.stringify({
          v: 7,
          configUrl:
            "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
          templatePath: "ipab/template",
          registryPath: "ipab/registry",
          skillPath: "ipab/skills",
        }),
        "README.md": "Offline Explorer session fixture",
      });
      for (const mode of ["session_exec", "session_open"]) {
        const client = await harness.connectClient({
          capabilities: {
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: ["text/html;profile=mcp-app"],
              },
            },
          },
        });
        const opened = await client.callTool({
          name: mode,
          arguments:
            mode === "session_exec"
              ? {
                  app: "builtin:app.swarm-explorer",
                  argv: [state],
                  openBrowser: false,
                }
              : { target: state, openBrowser: false },
        });
        expect(opened.isError, JSON.stringify(opened)).toBeFalsy();
        const body = object(opened.structuredContent, "Opened session");
        const sessionId = body.sessionId;
        if (typeof sessionId !== "string")
          throw new Error("Missing session ID");
        const called = await client.callTool({
          name: "session_call",
          arguments: { sessionId, tool: "show_explorer", arguments: {} },
        });
        expect(called.isError, JSON.stringify(called)).toBeFalsy();
        expect(JSON.stringify(called)).toContain(state);
        const inspected = await harness.client.sessions.inspect(sessionId);
        expect(inspected.session.appCid).toBe(
          (await builtinContent()).pins[0]!.cid,
        );
        expect(inspected.session.webUrl).toBeNull();
        const hostPath = harness.registry.getSessionBrowserHostPath(sessionId);
        if (!hostPath) throw new Error("Missing Daemon browser host");
        const hostUrl = new URL(hostPath, harness.mcpEndpoint.url);
        const hostResponse = await fetch(hostUrl);
        expect(hostResponse.status).toBe(200);
        const framePath = /<iframe[^>]+src="([^"]+)"/.exec(
          await hostResponse.text(),
        )?.[1];
        if (!framePath) throw new Error("Missing browser-host App View");
        const response = await fetch(
          new URL(framePath.replaceAll("&amp;", "&"), hostUrl),
        );
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('id="explorer"');
        expect(html).toContain("explorer_action");
        expect(html).not.toContain('src="https://');
        expect(html).not.toContain(harness.mcpEndpoint.token);
        const view = await client.callTool({
          name: "session_view",
          arguments: { sessionId },
        });
        expect(view.isError, JSON.stringify(view)).toBeFalsy();
        const shell = await client.readResource({
          uri: "ui://ipab/session-host",
        });
        expect(JSON.stringify(shell)).toContain("text/html;profile=mcp-app");
        const native = await client.callTool({
          name: "session_ui_fetch",
          arguments: { sessionId, viewUri: "ui://ipab-swarm-explorer/viewer" },
        });
        expect(native.isError, JSON.stringify(native)).toBeFalsy();
        const document = object(
          native.structuredContent,
          "Native Explorer view",
        );
        expect(document.mimeType).toBe("text/html;profile=mcp-app");
        expect(document.html).toContain('id="explorer"');
        expect(document.html).toContain("explorer_action");
        expect(document.html).not.toContain('src="https://');
        await harness.terminate(client);
        expect(
          (await harness.client.sessions.inspect(sessionId)).session.status,
        ).toBe("detached");
        const attached = await harness.connectClient();
        const stillReadable = await attached.callTool({
          name: "session_call",
          arguments: {
            sessionId,
            tool: "explorer_action",
            arguments: { method: "list", input: "" },
          },
        });
        expect(
          stillReadable.isError,
          JSON.stringify(stillReadable),
        ).toBeFalsy();
        expect(JSON.stringify(stillReadable)).toContain("README.md");
        expect(
          (await harness.client.sessions.inspect(sessionId)).session.status,
        ).toBe("active");
        const closed = await attached.callTool({
          name: "session_close",
          arguments: { sessionId, save: false },
        });
        expect(closed.isError, JSON.stringify(closed)).toBeFalsy();
        expect((await harness.client.sessions.list()).sessions).toHaveLength(0);
      }
    } finally {
      await harness.close();
    }
  }, 45_000);
});

describe(
  "ExplorerHost validation and local read paths",
  { tags: ["unit"] },
  () => {
    it(
      "enforces request validation, local-only guards, availability reporting, file reads, and v6/v7 association",
      { timeout: 15_000 },
      async () => {
        const f = await fixture();
        try {
          const state = new State(f.stateDir);
          try {
            const isolatedEnv: NodeJS.ProcessEnv = {
              ...process.env,
              HOME: f.root,
              USERPROFILE: f.root,
            };
            const builtins = await builtinContent();
            const host = new ExplorerHost(
              state,
              f.store,
              builtins,
              isolatedEnv,
            );
            const signal = new AbortController().signal;

            // Unsupported operation & unknown fields
            await expect(
              host.handle({ operation: "unknown" }, signal),
            ).rejects.toThrow("Unsupported Explorer read operation");
            await expect(
              host.handle({ operation: "sources", extra: 1 }, signal),
            ).rejects.toThrow("Unknown Explorer read field");
            await expect(
              host.handle({ operation: "sources", allowNetwork: true }, signal),
            ).rejects.toThrow("Source discovery is local-only");
            await expect(
              host.handle(
                { operation: "association", allowNetwork: true },
                signal,
              ),
            ).rejects.toThrow("Default App selection is local-only");

            // Check requires explicit allowNetwork: true and valid source
            await expect(
              host.handle({ operation: "check" }, signal),
            ).rejects.toThrow("HEAD checks require explicit");
            await expect(
              host.handle(
                {
                  operation: "check",
                  allowNetwork: true,
                  source: {
                    url: "https://hub.example.invalid",
                    owner: "bad-owner",
                  },
                },
                signal,
              ),
            ).rejects.toThrow("Hub source requires a valid URL");

            // Exact CID & network authorization checks
            await expect(
              host.handle({ operation: "block", cid: "not-a-cid" }, signal),
            ).rejects.toThrow();
            const plainCid = await importFiles(f.store, {
              ".bundle.yaml": JSON.stringify({
                title: "Plain Note",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
              ".bundle-type.yaml": JSON.stringify({
                contentType: "application/json",
                schema: {
                  type: "object",
                  properties: { body: { type: "string" } },
                  required: ["body"],
                },
              }),
              "entry.json": JSON.stringify({ body: "hello" }),
              "note.txt": "hello world",
            });
            await expect(
              host.handle(
                { operation: "block", cid: plainCid, allowNetwork: false },
                signal,
              ),
            ).rejects.toThrow("Invalid Explorer network authorization");
            await expect(
              host.handle(
                { operation: "status", cid: plainCid, allowNetwork: true },
                signal,
              ),
            ).rejects.toThrow("Availability queries are local-only");
            await expect(
              host.handle(
                {
                  operation: "block",
                  cid: plainCid,
                  source: { url: "https://hub.example.invalid", owner: "bad" },
                },
                signal,
              ),
            ).rejects.toThrow(
              "Local-only reads do not accept a network source",
            );

            // File read & missing path error
            await expect(
              host.handle({ operation: "file", cid: plainCid }, signal),
            ).rejects.toThrow("Explorer file path is required");
            const fileBytes = (await host.handle(
              { operation: "file", cid: plainCid, path: "note.txt" },
              signal,
            )) as Uint8Array;
            expect(new TextDecoder().decode(fileBytes)).toBe("hello world");

            // Status on complete & missing CIDs
            const completeStatus = (await host.handle(
              { operation: "status", cid: plainCid },
              signal,
            )) as { availability: string };
            expect(completeStatus.availability).toBe("complete");
            const missingCid =
              "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
            const missingStatus = (await host.handle(
              { operation: "status", cid: missingCid },
              signal,
            )) as { availability: string };
            expect(missingStatus.availability).toBe("missing");

            // Association: non-swarm returns null; v7 default fallback; v6 custom override
            expect(
              await host.handle(
                { operation: "association", cid: plainCid },
                signal,
              ),
            ).toBeNull();

            const v7State = await importFiles(f.store, {
              ".bundle.yaml": JSON.stringify({
                title: "V7 Swarm",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
              ".bundle-type.yaml": JSON.stringify(swarmRootType),
              "entry.json": JSON.stringify({
                v: 7,
                configUrl:
                  "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
                templatePath: "ipab/template",
                registryPath: "ipab/registry",
                skillPath: "ipab/skills",
              }),
            });
            const v7Assoc = (await host.handle(
              { operation: "association", cid: v7State },
              signal,
            )) as { custom: boolean; appCid: string };
            expect(v7Assoc.custom).toBe(false);
            expect(v7Assoc.appCid).toBeTruthy();

            const v6State = await importFiles(f.store, {
              ".bundle.yaml": JSON.stringify({
                title: "V6 Swarm",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
              ".bundle-type.yaml": JSON.stringify(swarmStateType),
              "entry.json": JSON.stringify({
                v: 6,
                configUrl:
                  "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
                templatePath: "ipab/template",
                registryPath: "ipab/registry",
                skillPath: "ipab/skills",
                names: {},
              }),
            });
            const v6Assoc = (await host.handle(
              { operation: "association", cid: v6State },
              signal,
            )) as { custom: boolean };
            expect(v6Assoc.custom).toBe(false);

            // Inspect operation on plain bundle
            const inspected = (await host.handle(
              { operation: "inspect", cid: plainCid },
              signal,
            )) as { cid: string; title: string };
            expect(inspected.cid).toBe(plainCid);
            expect(inspected.title).toBe("Plain Note");

            // Invalid allowNetwork value, status with allowNetwork, and local-only source guard
            await expect(
              host.handle(
                { operation: "inspect", cid: plainCid, allowNetwork: false },
                signal,
              ),
            ).rejects.toThrow("Invalid Explorer network authorization");
            await expect(
              host.handle(
                { operation: "status", cid: plainCid, allowNetwork: true },
                signal,
              ),
            ).rejects.toThrow("Availability queries are local-only");
            await expect(
              host.handle(
                {
                  operation: "inspect",
                  cid: plainCid,
                  source: {
                    url: "https://hub.example",
                    owner: "A".repeat(43),
                  },
                },
                signal,
              ),
            ).rejects.toThrow(
              "Local-only reads do not accept a network source",
            );

            // Unobserved valid Hub source rejected before check
            const validOwner = (await accountIdentity(isolatedEnv, true))
              .publicKey;
            await expect(
              host.handle(
                {
                  operation: "block",
                  cid: plainCid,
                  allowNetwork: true,
                  source: {
                    url: "https://hub.example.invalid",
                    owner: validOwner,
                    swarmId: "0123456789abcdef",
                  },
                },
                signal,
              ),
            ).rejects.toThrow("Verify the selected Hub source before fetching");

            // Concurrent check rejection while first check is in flight
            let releaseFetch!: () => void;
            const slowHost = new ExplorerHost(
              state,
              f.store,
              builtins,
              isolatedEnv,
              () =>
                new Promise<Response>((_resolve, reject) => {
                  releaseFetch = () => {
                    reject(new Error("aborted"));
                  };
                }),
            );
            const firstCheck = slowHost.handle(
              {
                operation: "check",
                allowNetwork: true,
                source: {
                  url: "https://hub.example.invalid",
                  owner: validOwner,
                },
              },
              signal,
            );
            await new Promise((r) => setTimeout(r, 15));
            await expect(
              slowHost.handle(
                {
                  operation: "check",
                  allowNetwork: true,
                  source: {
                    url: "https://hub.example.invalid",
                    owner: validOwner,
                  },
                },
                signal,
              ),
            ).rejects.toThrow("already in progress");
            releaseFetch();
            await expect(firstCheck).rejects.toThrow();

            // v6 state with custom registry entry
            const v6CustomState = await importFiles(f.store, {
              ".bundle.yaml": JSON.stringify({
                title: "V6 Custom Swarm",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
              ".bundle-type.yaml": JSON.stringify(swarmStateType),
              "entry.json": JSON.stringify({
                v: 6,
                configUrl:
                  "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
                templatePath: "ipab/template",
                registryPath: "ipab/registry",
                skillPath: "ipab/skills",
                names: {
                  [`ipab/registry/${((await host.handle({ operation: "association", cid: v6State }, signal)) as { inputSchema: string }).inputSchema}`]:
                    plainCid,
                },
              }),
            });
            const v6CustomAssoc = (await host.handle(
              { operation: "association", cid: v6CustomState },
              signal,
            )) as { custom: boolean; appCid: string };
            expect(v6CustomAssoc.custom).toBe(true);
            expect(v6CustomAssoc.appCid).toBe(plainCid);

            // sources operation returns empty list cleanly
            expect(await host.handle({ operation: "sources" }, signal)).toEqual(
              [],
            );

            // status includes recorded content pins and holds, and reads builtin block
            state.saveContentPin({
              reference: plainCid,
              owner: "pin:plain",
              cid: plainCid,
              targetCid: plainCid,
              swarm: null,
              name: null,
              status: "ready",
              freshness: "current",
              error: null,
            });
            state.saveHold({
              owner: "hold:exec",
              backend: f.store.configuration,
              roots: [plainCid],
              pid: process.pid,
              session: null,
              recordId: null,
            });
            state.saveHold({
              owner: "hold:hist",
              backend: f.store.configuration,
              roots: [plainCid],
              pid: null,
              session: null,
              recordId: "run-1",
            });
            const pinnedStatus = (await host.handle(
              { operation: "status", cid: plainCid },
              signal,
            )) as {
              pins: { owner: string }[];
              holds: { lifecycle: string }[];
            };
            expect(pinnedStatus.pins.some((p) => p.owner === "pin:plain")).toBe(
              true,
            );
            expect(pinnedStatus.holds.map((h) => h.lifecycle).sort()).toEqual([
              "execution",
              "history-record",
            ]);
            const builtinCid = builtins.pins[0]!.cid;
            const builtinBlock = (await host.handle(
              { operation: "block", cid: builtinCid },
              signal,
            )) as Uint8Array;
            expect(builtinBlock.byteLength).toBeGreaterThan(0);
          } finally {
            state.close();
          }
        } finally {
          await f.cleanup();
        }
      },
    );
  },
);
