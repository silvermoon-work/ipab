import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadNote, metadata, noteMcp, renderNote } from "../src/note.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
async function fixture(overrides: Record<string, Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>();
  for (const path of [".bundle.yaml", ".bundle-type.yaml", "note.json"])
    files.set(
      path,
      await readFile(new URL(`../content/${path}`, import.meta.url)),
    );
  for (const [path, value] of Object.entries(overrides)) files.set(path, value);
  const paths: string[] = [];
  return {
    paths,
    context: {
      appCid: cid,
      readFile(root: string, path: string) {
        expect(root).toBe(cid);
        paths.push(path);
        const value = files.get(path);
        if (!value) return Promise.reject(new Error("No such file"));
        return Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(value);
              controller.close();
            },
          }),
        );
      },
    },
  };
}

describe("shared bounded note", { tags: ["unit"] }, () => {
  it("reads only exact target control files and entry, and exposes identical UI/MCP business data", async () => {
    const { context, paths } = await fixture();
    const note = await loadNote(context, cid);
    expect(paths).toEqual([".bundle.yaml", ".bundle-type.yaml", "note.json"]);
    expect(metadata(note).bundleCid).toBe(cid);
    expect(
      renderNote({
        ...note,
        note: { title: `<&"'`, text: "<script>secret</script>" },
      }),
    ).toContain("&lt;script&gt;");
    const server = noteMcp(note);
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const resources = await client.listResources();
      expect(resources.resources.map((resource) => resource.name)).toEqual([
        "metadata",
        "entry",
      ]);
      expect(
        (await client.readResource({ uri: resources.resources[0]!.uri }))
          .contents[0],
      ).toMatchObject({ text: JSON.stringify(metadata(note)) });
      expect(
        (await client.readResource({ uri: resources.resources[1]!.uri }))
          .contents[0],
      ).toMatchObject({ text: note.entryText });
      expect(
        (await client.callTool({ name: "read_entry", arguments: {} }))
          .structuredContent,
      ).toEqual(note.note);
      expect(
        (
          await client.callTool({
            name: "read_entry",
            arguments: { path: "secret" },
          })
        ).isError,
      ).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it("rejects wrong exact type, oversized or invalid entry and prior cancellation", async () => {
    const encoder = new TextEncoder();
    for (const overrides of [
      { ".bundle-type.yaml": encoder.encode("contentType: text/plain") },
      { "note.json": encoder.encode("x".repeat(1024 * 1024 + 1)) },
      { "note.json": encoder.encode('{"title": 42, "text": "invalid"}') },
      { "note.json": new Uint8Array([255]) },
    ]) {
      const { context } = await fixture(overrides);
      await expect(loadNote(context, cid)).rejects.toThrow();
    }
    const { context, paths } = await fixture();
    await expect(loadNote(context, cid, AbortSignal.abort())).rejects.toThrow();
    expect(paths).toEqual([]);
  });
});
