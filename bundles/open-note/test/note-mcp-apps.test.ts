import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { safePath } from "@ipab/bundle/data";
import { createOpenSession } from "@ipab/open-sdk";
import {
  MAX_MCP_APP_ASSET_BYTES,
  MCP_APPS_MIME_TYPE,
} from "@ipab/open-sdk/mcp-apps";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { noteApp } from "../src/app.js";
import {
  NOTE_EDITOR_ASSET_PATH,
  NOTE_EDITOR_VIEW_URI,
  applyNoteUpdate,
  noteMcp,
} from "../src/note.js";
import { cid, sessionFixture } from "./fixtures.js";

async function connectMcp(
  session: Awaited<ReturnType<typeof sessionFixture>>["session"],
  options?: Parameters<typeof noteMcp>[1],
) {
  const server = noteMcp(session, options);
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
  "update_note atomic expectedRevision conflict protection (TC-19)",
  { tags: ["unit"] },
  () => {
    it("matches baseline, rejects stale expectedRevision, allows force, and serializes concurrent writes", async () => {
      const { session } = await sessionFixture(1);
      const mcp = await connectMcp(session);
      try {
        // Advance to revision 1 with { title: "Init", text: "v1" }.
        const init = await mcp.client.callTool({
          name: "update_note",
          arguments: { title: "Init", text: "v1" },
        });
        expect(init.structuredContent).toEqual({
          status: "updated",
          model: { title: "Init", text: "v1" },
          revision: 1,
        });

        // Step 1: matching expectedRevision succeeds and increments to 2.
        const matched = await mcp.client.callTool({
          name: "update_note",
          arguments: { title: "Init", text: "v2", expectedRevision: 1 },
        });
        expect(matched.isError).not.toBe(true);
        expect(matched.structuredContent).toEqual({
          status: "updated",
          model: { title: "Init", text: "v2" },
          revision: 2,
        });
        expect(session.revision).toBe(2);

        // Step 2: stale expectedRevision without force returns structured conflict without mutating session.
        const stale = await mcp.client.callTool({
          name: "update_note",
          arguments: {
            title: "Stale",
            text: "local-draft",
            expectedRevision: 1,
          },
        });
        expect(stale.isError).not.toBe(true);
        expect(stale.structuredContent).toEqual({
          status: "conflict",
          model: { title: "Init", text: "v2" },
          revision: 2,
          expectedRevision: 1,
        });
        expect(session.revision).toBe(2);
        expect(session.model).toEqual({ title: "Init", text: "v2" });

        // Step 3: explicit force: true overrides stale expectedRevision and increments to 3.
        const forced = await mcp.client.callTool({
          name: "update_note",
          arguments: {
            title: "Forced",
            text: "local-draft",
            expectedRevision: 1,
            force: true,
          },
        });
        expect(forced.isError).not.toBe(true);
        expect(forced.structuredContent).toEqual({
          status: "updated",
          model: { title: "Forced", text: "local-draft" },
          revision: 3,
        });
        expect(session.revision).toBe(3);

        // Step 4: concurrent Promise.all with same expectedRevision: 3 -> exactly 1 updated, 1 conflict.
        const [first, second] = await Promise.all([
          mcp.client.callTool({
            name: "update_note",
            arguments: {
              title: "Concurrent A",
              text: "body-a",
              expectedRevision: 3,
            },
          }),
          mcp.client.callTool({
            name: "update_note",
            arguments: {
              title: "Concurrent B",
              text: "body-b",
              expectedRevision: 3,
            },
          }),
        ]);
        const results = [
          first.structuredContent as Record<string, unknown>,
          second.structuredContent as Record<string, unknown>,
        ];
        const updated = results.filter((r) => r["status"] === "updated");
        const conflicts = results.filter((r) => r["status"] === "conflict");
        expect(updated).toHaveLength(1);
        expect(conflicts).toHaveLength(1);
        expect(updated[0]).toMatchObject({
          status: "updated",
          revision: 4,
        });
        expect(conflicts[0]).toEqual({
          status: "conflict",
          model: updated[0]!["model"],
          revision: 4,
          expectedRevision: 3,
        });
        expect(session.revision).toBe(4);
      } finally {
        await mcp.close();
        await session.close();
      }
    });

    it("rejects applyNoteUpdate when session is read-only or closed", async () => {
      const { storage, session } = await sessionFixture(1);
      await session.close();
      await expect(
        applyNoteUpdate(session, { title: "Closed", text: "x" }),
      ).rejects.toThrow("closed");

      const readOnlySession = await createOpenSession({
        app: noteApp,
        bundleCid: cid,
        storage,
        readOnly: true,
      });
      try {
        await expect(
          applyNoteUpdate(readOnlySession, { title: "RO", text: "x" }),
        ).rejects.toThrow("Read-only");
      } finally {
        await readOnlySession.close();
      }
    });
  },
);

describe(
  "open-note MCP Apps server tools, lifecycle & fallback (TC-20)",
  { tags: ["unit"] },
  () => {
    it("declares MCP Apps view, tool visibility metadata, plain-text fallback, checkpoint and finish", async () => {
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
          "checkpoint",
          "finish",
          "cancel",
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
        expect(
          (
            byName.get("session_state")?._meta as Record<
              string,
              Record<string, unknown>
            >
          )["ui"]?.["resourceUri"],
        ).toBeUndefined();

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

        // show_note returns self-sufficient plain text + structuredContent.
        const shown = await mcp.client.callTool({
          name: "show_note",
          arguments: {},
        });
        const shownText = (
          shown.content as Array<{ type: string; text?: string }>
        )[0]?.text;
        expect(shownText).toContain("Hello, Open");
        expect(shownText).toContain("Revision: 0");
        expect(shownText).toContain("Blocks:");
        expect(shownText).toContain("[title]");
        expect(shown.structuredContent).toMatchObject({
          revision: 0,
          readOnly: false,
          status: "open",
          bundle: { cid },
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
          revision: 0,
          readOnly: false,
          status: "open",
          bundle: { cid },
        });

        // Update + checkpoint keeps session open.
        await mcp.client.callTool({
          name: "update_note",
          arguments: { title: "Updated", text: "# Heading\n\nBody" },
        });
        const cp = await mcp.client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(cp.isError).not.toBe(true);
        expect(cp.structuredContent).toMatchObject({
          bundleCid: expect.any(String) as unknown,
          revision: 1,
          status: "open",
        });

        const stateAfterCp = await mcp.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(stateAfterCp.structuredContent).toMatchObject({
          status: "open",
          revision: 1,
        });

        // Finish commits final Bundle CID containing "Updated".
        const fin = await mcp.client.callTool({
          name: "finish",
          arguments: {},
        });
        expect(fin.isError).not.toBe(true);
        expect(submitted).toHaveLength(1);
        const savedNote = JSON.parse(
          new TextDecoder().decode(snapshots.get(submitted[0]!)!["note.json"]),
        ) as { title: string; text: string };
        expect(savedNote).toEqual({
          title: "Updated",
          text: "# Heading\n\nBody",
        });
        expect(session.status).toBe("finished");
      } finally {
        await mcp.close();
        await session.close();
      }
    });

    it("cancels a second session without submitting a final result and renders fallback HTML without readAppAsset", async () => {
      const { session, submitted } = await sessionFixture(1);
      const mcp = await connectMcp(session);
      try {
        const fallback = await mcp.client.readResource({
          uri: NOTE_EDITOR_VIEW_URI,
        });
        expect((fallback.contents[0] as { text?: string }).text).toContain(
          "open-note-root",
        );

        await mcp.client.callTool({
          name: "update_note",
          arguments: { title: "", text: "" },
        });
        const untitled = await mcp.client.callTool({
          name: "show_note",
          arguments: {},
        });
        expect(
          (untitled.content as Array<{ type: string; text?: string }>)[0]?.text,
        ).toContain("# (Untitled)");
        const untitledHtml = await mcp.client.readResource({
          uri: NOTE_EDITOR_VIEW_URI,
        });
        expect((untitledHtml.contents[0] as { text?: string }).text).toContain(
          "Open Note",
        );

        await mcp.client.callTool({
          name: "update_note",
          arguments: { title: "Discarded", text: "never submitted" },
        });
        const cancelled = await mcp.client.callTool({
          name: "cancel",
          arguments: {},
        });
        expect(cancelled.isError).not.toBe(true);
        expect(session.status).toBe("cancelled");
        expect(submitted).toHaveLength(0);
      } finally {
        await mcp.close();
        await session.close();
      }
    });
  },
);

describe(
  "open-note opt-in save tool, target exposure & CAS conflict (TC-16)",
  { tags: ["unit"] },
  () => {
    it("registers opt-in save tool for writable URI targets, supports repeated saves, and returns isError:false on CAS conflict", async () => {
      const targetUri = "ipab://local/demo/note-doc";
      const { session, setRemoteCid } = await sessionFixture(1, {
        target: { uri: targetUri, writable: true, baseCid: cid },
      });
      const mcp = await connectMcp(session);
      try {
        const { tools } = await mcp.client.listTools();
        const saveTool = tools.find((tool) => tool.name === "save");
        expect(saveTool).toBeDefined();
        expect(saveTool?._meta).toEqual({
          ui: { visibility: ["model", "app"] },
        });

        // session_state and show_note expose target metadata.
        const state = await mcp.client.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(state.structuredContent).toMatchObject({
          target: { uri: targetUri, writable: true, baseCid: cid },
        });
        const shown = await mcp.client.callTool({
          name: "show_note",
          arguments: {},
        });
        expect(shown.structuredContent).toMatchObject({
          target: { uri: targetUri, writable: true, baseCid: cid },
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

        // Edit and save: returns saved, updates baseCid, keeps session open.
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
          previousCid: cid,
          revision: 1,
        });
        const savedCid1 = firstPayload["bundleCid"] as string;
        expect(savedCid1).not.toBe(cid);
        expect(session.status).toBe("open");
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
        const localCid = conflictPayload["localCid"] as string;
        expect(typeof localCid).toBe("string");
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
          previousCid: externalRemoteCid,
          revision: 2,
        });
        expect(session.target?.baseCid).toBe(
          (overwrite.structuredContent as Record<string, unknown>)["bundleCid"],
        );
      } finally {
        await mcp.close();
        await session.close();
      }
    });

    it("omits save tool for non-writable targets, bare CID sessions, and read-only sessions", async () => {
      const bare = await sessionFixture(1);
      const bareMcp = await connectMcp(bare.session);
      try {
        const { tools } = await bareMcp.client.listTools();
        expect(tools.some((tool) => tool.name === "save")).toBe(false);
      } finally {
        await bareMcp.close();
        await bare.session.close();
      }

      const nonWritable = await sessionFixture(1, {
        target: {
          uri: "ipab://remote/readonly/note",
          writable: false,
          baseCid: cid,
        },
      });
      const nonWritableMcp = await connectMcp(nonWritable.session);
      try {
        const { tools } = await nonWritableMcp.client.listTools();
        expect(tools.some((tool) => tool.name === "save")).toBe(false);
      } finally {
        await nonWritableMcp.close();
        await nonWritable.session.close();
      }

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
        expect(tools.some((tool) => tool.name === "save")).toBe(false);
      } finally {
        await readOnlyMcp.close();
        await readOnly.session.close();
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
