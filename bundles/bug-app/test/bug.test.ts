import { describe, expect, it } from "vitest";
import { bugApp, bugFormat, supportedTypes } from "../src/app.js";
import {
  ENTRY_LIMIT,
  MEDIA_LIMIT,
  bugModel,
  decodeBase64,
  parseBug,
  referencedMedia,
} from "../src/model.js";
import { example, fixture, sessionFixture } from "./fixtures.js";

describe("portable Bug contract", { tags: ["unit"] }, () => {
  it("uses one exact type and round-trips edits and attachments without losing unrelated files", async () => {
    const { session, patches, snapshots, submitted } = await sessionFixture();
    expect(await supportedTypes(bugApp)).toHaveLength(1);
    expect((await supportedTypes(bugApp))[0]!.typeCid).toBe(
      session.bundle.typeCid,
    );
    const previous = session.model.bug;
    const edited = { ...previous, title: "Changed", priority: "P0" as const };
    await session.invoke("update_bug", { previous, bug: edited });
    const input = {
      previous: edited,
      section: edited.reproSteps.length + 1,
      media: {
        contentType: "video/webm" as const,
        alt: "Reproduction recording",
      },
      data: Buffer.from("video bytes").toString("base64"),
    };
    await session.invoke("attach_media", input);
    const snapshot = await session.checkpoint();
    expect(snapshot.revision).toBe(2);
    const path = session.model.bug.actual.media[0]!.path;
    expect(path).toMatch(/^media\/[a-f0-9]{64}\.webm$/);
    expect(
      Buffer.from(snapshots.get(snapshot.bundleCid)![path]!).toString(),
    ).toBe("video bytes");
    expect(snapshots.get(snapshot.bundleCid)!["companion.txt"]).toEqual(
      (await fixture()).files["companion.txt"],
    );
    expect(Object.keys(patches[0]!)).toEqual(["bug.json", path]);
    expect(await session.checkpoint()).toEqual(snapshot);
    await session.finish();
    expect(submitted).toEqual([snapshot.bundleCid]);
  });
  it("preserves original media links, replaces changed bytes and rejects missing or empty files", async () => {
    const bug = await example();
    const media = {
      path: "media/screenshot.png",
      contentType: "image/png" as const,
      alt: "Screenshot",
    };
    bug.actual.media.push(media);
    const encoded = new TextEncoder().encode(JSON.stringify(bug));
    const source = await fixture({
      "bug.json": encoded,
      [media.path]: new Uint8Array([1, 2, 3]),
    });
    const model = bugModel.parse(await bugFormat.load(source.bundle, {}));
    expect(source.paths).toEqual(["bug.json", media.path]);
    model.bug.title = "New title";
    expect(
      Object.keys(await bugFormat.save!(model, { bundle: source.bundle })),
    ).toEqual(["bug.json"]);
    model.media[media.path] = "BA==";
    const patch = await bugFormat.save!(model, { bundle: source.bundle });
    expect([...patch[media.path]!]).toEqual([4]);
    await expect(
      bugFormat.load((await fixture({ "bug.json": encoded })).bundle, {}),
    ).rejects.toThrow("Missing file");
    await expect(
      bugFormat.load(
        (await fixture({ "bug.json": encoded, [media.path]: new Uint8Array() }))
          .bundle,
        {},
      ),
    ).rejects.toThrow("Empty media");
  });
  it("rejects malformed entries, unsafe paths, unknown fields and incomplete reports", async () => {
    const bug = await example();
    for (const value of [
      { ...bug, title: "  " },
      { ...bug, version: 2 },
      { ...bug, priority: "urgent" },
      { ...bug, severity: "P0" },
      { ...bug, reproSteps: [] },
      { ...bug, extension: true },
      { ...bug, product: { name: "" } },
      {
        ...bug,
        actual: {
          text: "Actual",
          media: [{ path: "../secret", contentType: "image/png", alt: "x" }],
        },
      },
      {
        ...bug,
        actual: {
          text: "Actual",
          media: [
            {
              path: "https://example.com/x.png",
              contentType: "image/png",
              alt: "x",
            },
          ],
        },
      },
      {
        ...bug,
        actual: {
          text: "Actual",
          media: [
            { path: "media/x.svg", contentType: "image/svg+xml", alt: "x" },
          ],
        },
      },
    ])
      expect(() => parseBug(value)).toThrow();
    const { bundle } = await fixture();
    for (const bytes of [
      new Uint8Array([255]),
      new TextEncoder().encode("{"),
      new Uint8Array(ENTRY_LIMIT + 1),
    ]) {
      await expect(
        bugFormat.load((await fixture({ "bug.json": bytes })).bundle, {}),
      ).rejects.toThrow();
    }
    await expect(
      bugFormat.load(bundle, { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    await expect(
      bugFormat.save!(
        { bug, media: {} },
        { bundle, signal: AbortSignal.abort() },
      ),
    ).rejects.toThrow();
    expect(() =>
      parseBug({
        ...bug,
        reproSteps: Array.from({ length: 10 }, () => ({
          text: "x".repeat(3000),
          media: [],
        })),
      }),
    ).toThrow("24 KiB");
  });
  it("enforces complete and consistent media, canonical encoding and the aggregate size limit", async () => {
    const bug = await example();
    const first = {
      path: "media/x.png",
      contentType: "image/png" as const,
      alt: "x",
    };
    bug.actual.media.push(first);
    bug.expected.media.push({ ...first, contentType: "video/mp4" });
    expect(() => referencedMedia(bug)).toThrow("Conflicting");
    bug.expected.media = [{ ...first }];
    expect(referencedMedia(bug)).toHaveLength(1);
    expect(() => bugModel.parse({ bug, media: {} })).toThrow("match");
    expect(() =>
      bugModel.parse({ bug, media: { "media/other": "eA==" } }),
    ).toThrow("Missing media");
    expect(() => bugModel.parse({ bug, media: { [first.path]: "" } })).toThrow(
      "Empty media",
    );
    expect(() => decodeBase64("eA")).toThrow("Invalid media base64");
    expect(() => decodeBase64("!")).toThrow();
    const data = Buffer.alloc(MEDIA_LIMIT, 1).toString("base64");
    expect(bugModel.parse({ bug, media: { [first.path]: data } }).bug).toEqual(
      bug,
    );
    expect(() =>
      bugModel.parse({
        bug,
        media: {
          [first.path]: Buffer.alloc(MEDIA_LIMIT + 1).toString("base64"),
        },
      }),
    ).toThrow("32 MiB");
  });
  it("rejects stale drafts, arbitrary new references and failed attachment transactions", async () => {
    const { session } = await sessionFixture();
    const previous = session.model.bug;
    await session.invoke("update_bug", {
      previous,
      bug: { ...previous, title: "Other tab" },
    });
    await expect(
      session.invoke("update_bug", { previous, bug: previous }),
    ).rejects.toThrow("another tab");
    const current = session.model.bug;
    await expect(
      session.invoke("update_bug", {
        previous: current,
        bug: {
          ...current,
          actual: {
            text: "x",
            media: [
              { path: "media/unread.png", contentType: "image/png", alt: "x" },
            ],
          },
        },
      }),
    ).rejects.toThrow("attachment upload");
    for (const [section, data] of [
      [25, "eA=="],
      [0, ""],
    ] as const) {
      await expect(
        session.invoke("attach_media", {
          previous: current,
          section,
          data,
          media: { contentType: "image/png", alt: "x" },
        }),
      ).rejects.toThrow();
    }
    expect(session.revision).toBe(1);
    expect(session.model.media).toEqual({});
    await session.cancel();
  });
});
