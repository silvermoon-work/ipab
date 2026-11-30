import { cid, fixture } from "./fixtures.js";
import { describe, expect, it, vi } from "vitest";
import {
  noteApp,
  noteV1,
  noteV2,
  readBounded,
  readEntry,
  supportedTypes,
  updateNote,
} from "../src/app.js";

describe("dual exact Note formats", { tags: ["unit"] }, () => {
  it("preserves the original exact v1 type and adds exactly one distinct v2 type", async () => {
    const types = await supportedTypes(noteApp);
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
      const format = version === 1 ? noteV1 : noteV2;
      const loaded = await format.load(bundle, {});
      expect(loaded).toMatchObject({
        title: expect.stringContaining("Hello, Open") as unknown,
        text: expect.any(String) as unknown,
      });
      expect(paths).toEqual(["note.json"]);
      const updated = { title: "Changed", text: "Body" };
      const patch = await format.save!(updated, { bundle });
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
    for (const format of [noteV1, noteV2]) {
      await expect(
        format.load(bundle, { signal: AbortSignal.abort() }),
      ).rejects.toThrow();
      await expect(
        format.save!(
          { title: "a", text: "b" },
          { bundle, signal: AbortSignal.abort() },
        ),
      ).rejects.toThrow();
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
    await expect(
      noteV1.save!({ title: "", text: "x".repeat(1024 * 1024) }, { bundle }),
    ).rejects.toThrow("exceeds");
  });
  it("uses the same model validators and typed read/write Actions", async () => {
    const draft = { title: "Before", text: "One" };
    expect(readEntry.kind).toBe("read");
    expect(updateNote.kind).toBe("write");
    expect(await readEntry.execute(draft, {})).toEqual(draft);
    const next = { title: "After", text: "Two" };
    expect(await updateNote.execute(draft, next)).toEqual(next);
    expect(draft).toEqual(next);
    expect(() => updateNote.input.parse({ ...next, path: "secret" })).toThrow();
    expect(() => readEntry.input.parse({ cid })).toThrow();
  });
});
