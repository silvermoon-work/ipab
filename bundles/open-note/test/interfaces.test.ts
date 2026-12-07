import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createOpenSession } from "@ipab/open-sdk";
import { noteApp } from "../src/app.js";
import { metadata, noteMcp, noteWeb, renderNote } from "../src/note.js";
import { cid, sessionFixture } from "./fixtures.js";

const call = () => ({ signal: new AbortController().signal, emit: vi.fn() });
describe("shared Note Web and MCP interfaces", { tags: ["mock"] }, () => {
  it.each([1, 2])(
    "uses one validated v%s session for both interfaces and preserves original format",
    async (version) => {
      const { session, saves, submitted, snapshots } =
        await sessionFixture(version);
      const server = noteMcp(session);
      const client = new Client({ name: "test", version: "1" });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const web = noteWeb(session);
        expect(web.openBrowser).toBe(false);
        const before = await web.handlers.read_entry.invoke(null, call());
        expect(before).toMatchObject({ revision: 0 });
        const resources = (await client.listResources()).resources;
        expect(resources.map((resource) => resource.name)).toEqual([
          "editor",
          "metadata",
          "entry",
        ]);
        expect(
          (await client.readResource({ uri: resources[1]!.uri })).contents[0],
        ).toMatchObject({ text: JSON.stringify(metadata(session)) });
        expect(
          (
            await client.callTool({
              name: "read_entry",
              arguments: { path: "secret" },
            })
          ).isError,
        ).toBe(true);
        expect(
          (
            await client.callTool({
              name: "update_note",
              arguments: { title: 2, text: "bad" },
            })
          ).isError,
        ).toBe(true);
        expect(
          (
            await client.callTool({
              name: "update_note",
              arguments: { title: "X", text: "Y", cid },
            })
          ).isError,
        ).toBe(true);
        const first = { title: `<&"'`, text: "<script>secret</script>" };
        await web.handlers.update_note.invoke(first, call());
        expect(
          (await client.callTool({ name: "read_entry", arguments: {} }))
            .structuredContent,
        ).toEqual(first);
        expect(renderNote(session)).toContain(
          "&lt;script&gt;secret&lt;/script&gt;",
        );
        expect(await web.renderFrontend()).toContain("&lt;&amp;&quot;&#39;");
        const next = { title: "Agent edit", text: "Shared model" };
        expect(
          (await client.callTool({ name: "update_note", arguments: next }))
            .structuredContent,
        ).toEqual({ status: "updated", model: next, revision: 2 });
        expect(await web.handlers.read_entry.invoke(null, call())).toEqual({
          model: next,
          revision: 2,
        });
        expect(
          (await client.readResource({ uri: resources[2]!.uri })).contents[0],
        ).toMatchObject({ text: JSON.stringify(next) });
        const checkpoint = await client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(checkpoint.isError).not.toBe(true);
        expect(saves).toHaveLength(1);
        expect(Object.keys(saves[0]!)).toEqual(["note.json"]);
        const decoded = JSON.parse(
          new TextDecoder().decode(saves[0]!["note.json"]),
        ) as unknown;
        expect(decoded).toEqual(
          version === 1
            ? next
            : { version: 2, title: next.title, body: { text: next.text } },
        );
        await web.handlers.checkpoint.invoke(null, call());
        const finished = await client.callTool({
          name: "finish",
          arguments: {},
        });
        expect(finished.isError).not.toBe(true);
        expect(submitted).toHaveLength(1);
        expect(snapshots.get(submitted[0]!)!["companion.txt"]).toEqual(
          snapshots.get(cid)!["companion.txt"],
        );
      } finally {
        await client.close();
        await server.close();
        await session.close();
      }
    },
  );
  it("forwards cancellation to Actions/save and exposes explicit Web finish/cancel and MCP cancel", async () => {
    const { session } = await sessionFixture();
    const web = noteWeb(session);
    const aborted = { ...call(), signal: AbortSignal.abort() };
    await expect(
      web.handlers.update_note.invoke(
        { title: "ignored", text: "ignored" },
        aborted,
      ),
    ).rejects.toThrow();
    await expect(
      web.handlers.checkpoint.invoke(null, aborted),
    ).rejects.toThrow();
    await expect(web.handlers.finish.invoke(null, aborted)).rejects.toThrow();
    await web.handlers.finish.invoke(null, call());
    const cancelled = await sessionFixture();
    await noteWeb(cancelled.session).handlers.cancel.invoke(null, call());
    expect(cancelled.submitted).toHaveLength(0);
    const third = await sessionFixture();
    const server = noteMcp(third.session);
    const client = new Client({ name: "cancel", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(right);
      await client.connect(left);
      expect(
        (await client.callTool({ name: "cancel", arguments: {} })).isError,
      ).not.toBe(true);
      expect(third.submitted).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
      await third.session.close();
    }
  });
  it("refuses an undeclared exact type before entry loading", async () => {
    const { storage, session } = await sessionFixture();
    await session.close();
    const open = storage.open.bind(storage);
    const wrong = {
      ...storage,
      open: async (...args: Parameters<typeof open>) => ({
        ...(await open(...args)),
        typeCid: cid,
      }),
    };
    await expect(
      createOpenSession({ app: noteApp, bundleCid: cid, storage: wrong }),
    ).rejects.toThrow();
  });
});
