import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { safePath } from "@ipab/bundle/data";
import {
  createEditorMcpServer,
  MAX_MCP_APP_ASSET_BYTES,
  MCP_APPS_MIME_TYPE,
} from "@ipab/open-sdk/mcp-apps";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import {
  NOTE_EDITOR_ASSET_PATH,
  NOTE_EDITOR_VIEW_URI,
  noteEditor,
} from "../src/app.js";
import { cid, sessionFixture } from "./fixtures.js";

async function connectMcp(
  session: Awaited<ReturnType<typeof sessionFixture>>["session"],
  options?: Parameters<typeof createEditorMcpServer>[2],
) {
  const server = createEditorMcpServer(noteEditor, session, options);
  const client = new Client({ name: "open-note-mcp-test", version: "1.0.0" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  return {
    server,
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

describe(
  "open-note MCP Apps server tools, lifecycle & draft recovery",
  { tags: ["unit"] },
  () => {
    it("registers queries, operators, view resource, and built-in save/close tools", async () => {
      const { session, submitted, snapshots } = await sessionFixture(1);
      const readAppAsset = vi.fn(() =>
        Promise.resolve(
          new TextEncoder().encode(
            '<!doctype html><html><body><div id="open-note-root"></div></body></html>',
          ),
        ),
      );
      const mcp = await connectMcp(session, { readAppAsset });
      try {
        const { tools } = await mcp.client.listTools();
        expect(tools.map((t) => t.name)).toEqual([
          "show_note",
          "read_entry",
          "update_note",
          "session_state",
          "save",
          "close",
          "session_suspend",
        ]);

        const byName = new Map(tools.map((t) => [t.name, t]));
        expect(byName.get("show_note")?._meta).toEqual({
          ui: {
            resourceUri: NOTE_EDITOR_VIEW_URI,
            visibility: ["model", "app"],
          },
          "ui/resourceUri": NOTE_EDITOR_VIEW_URI,
        });
        expect(byName.get("read_entry")?._meta).toEqual({
          ui: { visibility: ["model", "app"] },
        });
        expect(byName.get("update_note")?._meta).toEqual({
          ui: { visibility: ["model", "app"] },
        });
        expect(byName.get("session_state")?._meta).toEqual({
          ui: { visibility: ["app"] },
        });
        expect(byName.get("save")?._meta).toEqual({
          ui: { visibility: ["model", "app"] },
        });
        expect(byName.get("close")?._meta).toEqual({
          ui: { visibility: ["app"] },
        });

        const { resources } = await mcp.client.listResources();
        const editorRes = resources.find((r) => r.uri === NOTE_EDITOR_VIEW_URI);
        expect(editorRes).toBeDefined();
        expect(editorRes?.mimeType).toBe(MCP_APPS_MIME_TYPE);

        const htmlRes = await mcp.client.readResource({
          uri: NOTE_EDITOR_VIEW_URI,
        });
        expect(readAppAsset).toHaveBeenCalledWith(
          NOTE_EDITOR_ASSET_PATH,
          expect.objectContaining({
            signal: expect.any(AbortSignal) as unknown,
          }),
        );
        expect(htmlRes.contents[0]).toMatchObject({
          uri: NOTE_EDITOR_VIEW_URI,
          mimeType: MCP_APPS_MIME_TYPE,
          _meta: {
            ui: {
              csp: {
                connectDomains: [],
                resourceDomains: [],
                frameDomains: [],
                baseUriDomains: [],
              },
              prefersBorder: true,
            },
          },
        });

        // show_note returns model, blocks, and summary.
        const shown = await mcp.client.callTool({
          name: "show_note",
          arguments: {},
        });
        expect(shown.structuredContent).toMatchObject({
          model: { title: expect.stringContaining("Hello, Open") as unknown },
          summary: expect.stringContaining("Blocks:") as unknown,
        });

        const readEntry = await mcp.client.callTool({
          name: "read_entry",
          arguments: {},
        });
        expect(readEntry.structuredContent).toMatchObject({
          title: expect.stringContaining("Hello, Open") as unknown,
          text: expect.any(String) as unknown,
        });

        const state = await mcp.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(state.structuredContent).toMatchObject({
          meta: {
            revision: 0,
            confirmedCid: cid,
            dirty: false,
            readOnly: false,
            status: "open",
            target: null,
            pendingDraft: null,
          },
        });

        // Update + save advances confirmedCid and clears dirty while keeping session open.
        await mcp.client.callTool({
          name: "update_note",
          arguments: { title: "Updated", text: "# Heading\n\nBody" },
        });
        const saved = await mcp.client.callTool({
          name: "save",
          arguments: {},
        });
        expect(saved.isError).toBe(false);
        expect(saved.structuredContent).toMatchObject({
          status: "saved",
          bundleCid: expect.any(String) as unknown,
          revision: 1,
          uri: null,
        });
        const savedCid = (saved.structuredContent as Record<string, unknown>)[
          "bundleCid"
        ] as string;

        const stateAfterSave = await mcp.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(stateAfterSave.structuredContent).toMatchObject({
          meta: {
            status: "open",
            revision: 1,
            confirmedCid: savedCid,
            dirty: false,
          },
        });

        // Close submits confirmedCid containing "Updated".
        const closed = await mcp.client.callTool({
          name: "close",
          arguments: {},
        });
        expect(closed.isError).not.toBe(true);
        expect(submitted).toEqual([savedCid]);
        const savedNote = JSON.parse(
          new TextDecoder().decode(snapshots.get(submitted[0]!)!["note.json"]),
        ) as { title: string; text: string };
        expect(savedNote).toEqual({
          title: "Updated",
          text: "# Heading\n\nBody",
        });
        expect(session.status).toBe("closed");
      } finally {
        await mcp.close();
        await session.abort();
      }
    });

    it("supports writable Swarm URI target CAS save and conflict recovery with isError:false", async () => {
      const targetUri = "ipab://local/demo/note-doc";
      const { session, setRemoteCid } = await sessionFixture(1, {
        target: { uri: targetUri, writable: true, baseCid: cid },
      });
      const mcp = await connectMcp(session);
      try {
        // session_state exposes target metadata.
        const state = await mcp.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(state.structuredContent).toMatchObject({
          meta: {
            target: { uri: targetUri, writable: true, baseCid: cid },
          },
        });

        // Unchanged save returns status: "unchanged" with isError: false.
        const unchanged = await mcp.client.callTool({
          name: "save",
          arguments: {},
        });
        expect(unchanged.isError).toBe(false);
        expect(unchanged.structuredContent).toEqual({
          status: "unchanged",
          uri: targetUri,
          bundleCid: cid,
          revision: 0,
        });

        // Edit and save: returns saved, updates confirmedCid & target.baseCid, keeps session open.
        await mcp.client.callTool({
          name: "update_note",
          arguments: { title: "Saved v1", text: "First saved body" },
        });
        const firstSave = await mcp.client.callTool({
          name: "save",
          arguments: {},
        });
        expect(firstSave.isError).toBe(false);
        const firstPayload = firstSave.structuredContent as Record<
          string,
          unknown
        >;
        expect(firstPayload).toMatchObject({
          status: "saved",
          uri: targetUri,
          revision: 1,
        });
        const savedCid1 = firstPayload["bundleCid"] as string;
        expect(savedCid1).not.toBe(cid);
        expect(session.status).toBe("open");
        expect(session.confirmedCid).toBe(savedCid1);
        expect(session.target?.baseCid).toBe(savedCid1);

        // Simulate external concurrent update to target URI.
        const externalRemoteCid =
          "bafyreidexternalremotecid000000000000000000000000000000000";
        setRemoteCid(externalRemoteCid);

        await mcp.client.callTool({
          name: "update_note",
          arguments: { title: "Saved v2", text: "Conflicting local edit" },
        });
        const conflict = await mcp.client.callTool({
          name: "save",
          arguments: {},
        });
        expect(conflict.isError).toBe(false);
        const conflictPayload = conflict.structuredContent as Record<
          string,
          unknown
        >;
        expect(conflictPayload).toMatchObject({
          status: "conflict",
          uri: targetUri,
          baseCid: savedCid1,
          remoteCid: externalRemoteCid,
          revision: 2,
        });
        // Conflict must not advance confirmedCid.
        expect(session.confirmedCid).toBe(savedCid1);
        expect(session.dirty).toBe(true);
        expect(session.status).toBe("open");

        // Resolve conflict by explicitly overwriting with expectCid: remoteCid.
        const overwrite = await mcp.client.callTool({
          name: "save",
          arguments: { expectCid: externalRemoteCid },
        });
        expect(overwrite.isError).toBe(false);
        expect(overwrite.structuredContent).toMatchObject({
          status: "saved",
          uri: targetUri,
          revision: 2,
        });
        const savedCid2 = (
          overwrite.structuredContent as Record<string, unknown>
        )["bundleCid"] as string;
        expect(session.confirmedCid).toBe(savedCid2);
        expect(session.target?.baseCid).toBe(savedCid2);
        expect(session.dirty).toBe(false);
      } finally {
        await mcp.close();
        await session.abort();
      }
    });

    it("omits write operators and save tool for read-only sessions", async () => {
      const readOnly = await sessionFixture(1, {
        readOnly: true,
        target: {
          uri: "ipab://local/demo/note-doc",
          writable: true,
          baseCid: cid,
        },
      });
      const readOnlyMcp = await connectMcp(readOnly.session);
      try {
        const { tools } = await readOnlyMcp.client.listTools();
        const names = tools.map((tool) => tool.name);
        expect(names).not.toContain("update_note");
        expect(names).not.toContain("save");
        expect(names).toContain("show_note");
        expect(names).toContain("read_entry");
        expect(names).toContain("session_state");
        expect(names).toContain("close");
      } finally {
        await readOnlyMcp.close();
        await readOnly.session.abort();
      }
    });

    it("exposes restore_draft and discard_draft when pendingDraft is present", async () => {
      const { session } = await sessionFixture(1, {
        pendingDraft: {
          note: { title: "Recovered Draft", text: "Unsaved body" },
        },
      });
      const mcp = await connectMcp(session);
      try {
        const { tools } = await mcp.client.listTools();
        const names = tools.map((tool) => tool.name);
        expect(names).toContain("restore_draft");
        expect(names).toContain("discard_draft");

        const restored = await mcp.client.callTool({
          name: "restore_draft",
          arguments: {},
        });
        expect(restored.isError).not.toBe(true);
        expect(restored.structuredContent).toMatchObject({
          model: { title: "Recovered Draft", text: "Unsaved body" },
          meta: {
            confirmedCid: cid,
            dirty: true,
            pendingDraft: null,
          },
        });
      } finally {
        await mcp.close();
        await session.abort();
      }
    });
  },
);

describe(
  "open-note prebuild inline HTML & ipab.yaml validation (TC-22)",
  { tags: ["release-e2e"] },
  () => {
    it("includes only mcp resources in ipab.yaml and produces safe offline inline editor.html", async () => {
      const yamlText = await readFile(
        fileURLToPath(new URL("../ipab.yaml", import.meta.url)),
        "utf8",
      );
      expect(yamlText).not.toMatch(/-\s+web/);
      expect(yamlText).toMatch(/-\s+mcp/);

      const preparedDir = fileURLToPath(
        new URL("../dist/prepared-app", import.meta.url),
      );
      for (const rel of [
        "resources/app.cjs",
        "resources/supported-schemas.car",
        "resources/mcp/editor.html",
      ]) {
        expect(() => safePath(rel)).not.toThrow();
        const info = await stat(`${preparedDir}/${rel}`);
        expect(info.isFile()).toBe(true);
      }

      const htmlBytes = await readFile(
        `${preparedDir}/resources/mcp/editor.html`,
      );
      expect(htmlBytes.byteLength).toBeGreaterThan(0);
      expect(htmlBytes.byteLength).toBeLessThan(MAX_MCP_APP_ASSET_BYTES);

      const html = new TextDecoder("utf-8", { fatal: true }).decode(htmlBytes);
      expect(html).not.toMatch(/<script\s+[^>]*src=/i);
      expect(html).not.toMatch(
        /<link\s+[^>]*rel=["']stylesheet["'][^>]*href=/i,
      );
      const scriptMatches = html.match(/<\/script>/gi) ?? [];
      expect(scriptMatches).toHaveLength(1);
    });
  },
);
