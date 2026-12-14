import { cid, fixture } from "./fixtures.js";
import { describe, expect, it, vi } from "vitest";
import {
  noteEditor,
  noteV1,
  noteV2,
  readBounded,
  readEntryQuery,
  showNoteQuery,
  supportedTypes,
  updateNoteOperator,
} from "../src/app.js";

describe("dual exact Note codecs", { tags: ["unit"] }, () => {
  it("preserves the original exact v1 type and adds exactly one distinct v2 type", async () => {
    const types = await supportedTypes(noteEditor);
    expect(types).toHaveLength(2);
    expect(types[0]!.typeCid).toBe(
      "bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi",
    );
    expect(types[1]!.typeCid).not.toBe(types[0]!.typeCid);
    for (const version of [1, 2])
      expect((await fixture(version)).bundle.typeCid).toBe(
        types[version - 1]!.typeCid,
      );
  });
  it.each([1, 2])(
    "loads v%s into the same model and saves only its entry in the original format",
    async (version) => {
      const { bundle, paths, files } = await fixture(version);
      const codec = version === 1 ? noteV1 : noteV2;
      const loaded = await codec.load(bundle, {});
      expect(loaded).toMatchObject({
        title: expect.stringContaining("Hello, Open") as unknown,
        text: expect.any(String) as unknown,
      });
      expect(paths).toEqual(["note.json"]);
      const updated = { title: "Changed", text: "Body" };
      const patch = await codec.save!(updated, { bundle });
      expect(Object.keys(patch)).toEqual(["note.json"]);
      expect(JSON.parse(new TextDecoder().decode(patch["note.json"]))).toEqual(
        version === 1
          ? updated
          : { version: 2, title: "Changed", body: { text: "Body" } },
      );
      expect(files["companion.txt"]).toBeDefined();
    },
  );
  it.each([1, 2])(
    "rejects malformed, oversized, invalid UTF-8 and wrong-version v%s entries",
    async (version) => {
      const encoder = new TextEncoder();
      for (const entry of [
        encoder.encode("x".repeat(1024 * 1024 + 1)),
        encoder.encode('{"title":42,"text":"invalid"}'),
        encoder.encode('{"title":"a","text":"b","extra":1}'),
        encoder.encode(
          version === 1
            ? '{"version":2,"title":"a","body":{"text":"b"}}'
            : '{"title":"a","text":"b"}',
        ),
        new Uint8Array([255]),
      ]) {
        const { bundle } = await fixture(version, { "note.json": entry });
        await expect(
          (version === 1 ? noteV1 : noteV2).load(bundle, {}),
        ).rejects.toThrow();
      }
    },
  );
  it("rejects prior cancellation before opening entry or saving and cancels a blocked read", async () => {
    const { bundle, paths } = await fixture();
    for (const codec of [noteV1, noteV2]) {
      await expect(
        codec.load(bundle, { signal: AbortSignal.abort() }),
      ).rejects.toThrow();
      expect(() =>
        codec.save!(
          { title: "a", text: "b" },
          { bundle, signal: AbortSignal.abort() },
        ),
      ).toThrow();
    }
    expect(paths).toEqual([]);
    const cancel = vi.fn();
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const pending = readBounded(stream, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });
  it("accepts the inclusive entry limit and refuses saves that could not be loaded", async () => {
    const { bundle } = await fixture();
    const entry = new TextEncoder().encode("{}" + " ".repeat(1024 * 1024 - 2));
    expect(
      await readBounded(
        new ReadableStream({
          start(controller) {
            controller.enqueue(entry);
            controller.close();
          },
        }),
      ),
    ).toEqual({});
    expect(() =>
      noteV1.save!({ title: "", text: "x".repeat(1024 * 1024) }, { bundle }),
    ).toThrow("exceeds");
  });
  it("exposes pure queries and operators with strict input validation", async () => {
    const initial = { title: "Before", text: "One" };
    const queryContext = { sessionId: null, revision: 0 };
    expect(await readEntryQuery.execute(initial, {}, queryContext)).toEqual({
      content: [],
      structuredContent: initial,
    });
    const shown = await showNoteQuery.execute(initial, {}, queryContext);
    expect(shown.structuredContent).toMatchObject({
      model: initial,
      summary: expect.stringContaining("# Before") as unknown,
    });
    expect(shown.structuredContent?.["blocks"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: expect.any(String) as unknown }),
      ]),
    );

    const next = { title: "After", text: "Two" };
    const updated = await updateNoteOperator.apply(initial, next, {});
    expect(updated).toEqual({ model: next });
    expect(initial).toEqual({ title: "Before", text: "One" });

    expect(() =>
      updateNoteOperator.input.parse({ ...next, path: "secret" }),
    ).toThrow();
    expect(() => readEntryQuery.input.parse({ cid })).toThrow();
  });
});
