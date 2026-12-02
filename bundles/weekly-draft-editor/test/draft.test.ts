import { describe, expect, it } from "vitest";
import { encodeSchema } from "@ipab/bundle/data";
import { createOpenSession } from "@ipab/open-sdk";
import type { OpenStorage } from "@ipab/open-sdk";
import {
  draftApp,
  readDraft,
  prepareContribution,
  updateDraft,
} from "../src/app.js";
import { draftFormat, checkAttachments } from "../src/format.js";
import {
  contribution,
  draftSchema,
  hashDraft,
  validateSubmission,
} from "../src/model.js";
import type { Draft } from "../src/model.js";
import { renderEditor } from "../src/page.js";
import { draftMcp, draftWeb } from "../src/interfaces.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { vi } from "vitest";

const blank: Draft = {
  kind: "weekly-contribution",
  version: 1,
  title: "",
  body: "",
};
const filled: Draft = {
  ...blank,
  title: "A useful change",
  body: "What happened.\n\nWhy it matters.",
};
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
async function fixture(value: Draft = blank) {
  const typeCid = (await encodeSchema(draftFormat.type)).cid.toString();
  const original = (
    await encodeSchema({
      contentType: "application/json",
      schema: { const: "original" },
    })
  ).cid.toString();
  const states = new Map<string, Record<string, Uint8Array>>([
    [
      original,
      { "draft.json": bytes(value), "companion.txt": new Uint8Array([17, 18]) },
    ],
  ]);
  let submitted: string | undefined;
  const storage: OpenStorage = {
    open(cid) {
      const files = states.get(cid);
      if (!files) throw new Error("Missing snapshot");
      return Promise.resolve({
        cid,
        typeCid,
        type: draftFormat.type,
        manifest: {
          title: "Weekly Contribution Draft",
          description: "",
          entry: "draft.json",
          type: ".bundle-type.yaml",
        },
        files: Object.keys(files),
        readFile(path) {
          const value = files[path];
          if (!value) return Promise.reject(new Error("Missing file"));
          return Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(value);
                controller.close();
              },
            }),
          );
        },
      });
    },
    async save({ baseCid, files }) {
      const cid = (
        await encodeSchema({
          contentType: "application/json",
          schema: { const: states.size },
        })
      ).cid.toString();
      states.set(cid, { ...states.get(baseCid), ...files });
      return cid;
    },
    checkpoint: () => Promise.resolve(),
    submit(cid) {
      submitted = cid;
      return Promise.resolve();
    },
  };
  const session = await createOpenSession({
    app: draftApp,
    bundleCid: original,
    storage,
  });
  return { session, storage, states, original, submitted: () => submitted };
}
describe("Weekly contribution draft", { tags: ["unit"] }, () => {
  it("allows incomplete checkpoints but blocks incomplete handoff", async () => {
    const work = await fixture();
    expect(await work.session.checkpoint()).toMatchObject({
      bundleCid: work.original,
    });
    expect(validateSubmission(blank).errors).toHaveLength(2);
    await expect(
      work.session.invoke("prepare_contribution", {}),
    ).rejects.toThrow("title");
    await work.session.cancel();
    expect(work.submitted()).toBeUndefined();
  });
  it("preserves authors omission, explicit clearing and order in exported fields", () => {
    expect(contribution(filled).fields).not.toHaveProperty("authors");
    expect(contribution({ ...filled, authors: [] }).fields.authors).toEqual([]);
    expect(
      contribution({ ...filled, authors: ["Second", "First"] }).fields.authors,
    ).toEqual(["Second", "First"]);
    expect(() => draftSchema.parse({ ...filled, authors: [" "] })).toThrow();
    expect(() =>
      draftSchema.parse({ ...filled, authors: Array<string>(21).fill("a") }),
    ).toThrow();
  });
  it("checks Unicode boundaries, safe links, unknown fields and attachment references", () => {
    expect(
      draftSchema.parse({ ...filled, title: "😀".repeat(2000) }).title,
    ).toHaveLength(4000);
    expect(() =>
      draftSchema.parse({ ...filled, title: "😀".repeat(2001) }),
    ).toThrow();
    expect(
      draftSchema.parse({ ...filled, body: "x".repeat(200000) }).body.length,
    ).toBe(200000);
    expect(() =>
      draftSchema.parse({ ...filled, body: "x".repeat(200001) }),
    ).toThrow();
    expect(() =>
      draftSchema.parse({ ...filled, externalLink: "javascript:alert(1)" }),
    ).toThrow();
    expect(() =>
      draftSchema.parse({ ...filled, token: "not allowed" }),
    ).toThrow();
    const file = {
      id: "image",
      path: "assets/image.png",
      mediaType: "image/png",
    };
    expect(() =>
      draftSchema.parse({ ...filled, attachments: [file, file] }),
    ).toThrow("Duplicate");
    expect(() =>
      draftSchema.parse({
        ...filled,
        attachments: [{ ...file, path: "assets/../secret" }],
      }),
    ).toThrow();
  });
  it("rejects stale queued writes and roundtrips the final Bundle without losing companion files", async () => {
    const work = await fixture();
    const before = readDraft.output.parse(
      await work.session.invoke("read_draft", {}),
    );
    await work.session.invoke("update_draft", {
      expectedModelHash: before.hash,
      draft: filled,
    });
    await expect(
      work.session.invoke("update_draft", {
        expectedModelHash: before.hash,
        draft: { ...filled, title: "Stale" },
      }),
    ).rejects.toThrow("conflict");
    const snapshot = await work.session.checkpoint();
    expect(snapshot.bundleCid).not.toBe(work.original);
    expect(work.states.get(snapshot.bundleCid)?.["companion.txt"]).toEqual(
      new Uint8Array([17, 18]),
    );
    const reopened = await createOpenSession({
      app: draftApp,
      storage: work.storage,
      bundleCid: snapshot.bundleCid,
    });
    expect(reopened.model).toEqual(filled);
    expect(await reopened.invoke("prepare_contribution", {})).toMatchObject({
      fields: { title: filled.title },
    });
    await reopened.cancel();
    await work.session.finish();
    expect(work.submitted()).toBe(snapshot.bundleCid);
  });
  it("prevents changing attachment references and preserves the previous model on error", async () => {
    await expect(
      updateDraft.execute(filled, {
        expectedModelHash: hashDraft(filled),
        draft: { ...filled, attachments: [] },
      }),
    ).rejects.toThrow("read-only");
    expect(
      prepareContribution.output.parse(contribution(filled)).fields,
    ).toEqual(contribution(filled).fields);
  });
  it("rejects missing and signature-mismatched attachment bytes", async () => {
    const work = await fixture();
    const bundle = await work.storage.open(work.original, {});
    const draft: Draft = {
      ...filled,
      attachments: [
        { id: "bad", path: "assets/bad.png", mediaType: "image/png" },
      ],
    };
    await expect(checkAttachments(bundle, draft)).rejects.toThrow(
      "Missing attachment",
    );
    const forged = {
      ...bundle,
      files: ["assets/bad.png"],
      readFile: () =>
        Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.close();
            },
          }),
        ),
    };
    await expect(checkAttachments(forged, draft)).rejects.toThrow("signature");
    await work.session.cancel();
  });
  it.each([
    ["image/png", [137, 80, 78, 71, 13, 10, 26, 10]],
    ["image/jpeg", [255, 216, 255, 0]],
    ["image/webp", [...new TextEncoder().encode("RIFF0000WEBP")]],
    ["video/mp4", [0, 0, 0, 20, ...new TextEncoder().encode("ftypisom")]],
  ] as const)(
    "accepts %s signatures and rejects truncated files",
    async (mediaType, values) => {
      const work = await fixture();
      const original = await work.storage.open(work.original, {});
      const path = "assets/media";
      const value: Draft = {
        ...filled,
        attachments: [{ id: "media", path, mediaType }],
      };
      const bundle = (data: Uint8Array) => ({
        ...original,
        files: [path],
        readFile: () =>
          Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(data);
                controller.close();
              },
            }),
          ),
      });
      await expect(
        checkAttachments(
          bundle(new Uint8Array(values)),
          value,
          new AbortController().signal,
        ),
      ).resolves.toBeUndefined();
      await expect(
        checkAttachments(bundle(new Uint8Array(values.slice(0, 1))), value),
      ).rejects.toThrow("signature");
      await work.session.close();
    },
  );
  it("enforces encoded entry byte budgets and cancellation, independently of character limits", async () => {
    const work = await fixture();
    const bundle = await work.storage.open(work.original, {});
    await expect(
      draftFormat.load(bundle, { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    const large: Draft = { ...filled, body: "\u0000".repeat(200000) };
    expect(draftSchema.parse(large).body.length).toBe(200000);
    await expect(draftFormat.save!(large, { bundle })).rejects.toThrow("1 MiB");
    expect(() =>
      draftSchema.parse({ ...filled, externalLink: "not a URL" }),
    ).toThrow("HTTP");
    await work.session.close();
  });
  it("renders a non-publishing editor with escaped input metadata", () => {
    const html = renderEditor("<script>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#60;script&#62;");
    expect(html).toContain("Nothing here submits to Weekly");
    expect(html).toContain('src="draft.js"');
  });
  it("uses the same Web and MCP actions for reading, editing, handoff and completion", async () => {
    const work = await fixture(filled);
    const server = draftMcp(work.session);
    const client = new Client({ name: "weekly-test", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    const call = () => ({
      signal: new AbortController().signal,
      emit: vi.fn(),
    });
    try {
      await server.connect(right);
      await client.connect(left);
      const tools = (await client.listTools()).tools;
      expect(tools.map((tool) => tool.name)).toContain("prepare_contribution");
      const resource = (await client.listResources()).resources[0]!;
      expect(
        (await client.readResource({ uri: resource.uri })).contents[0],
      ).toMatchObject({
        text: JSON.stringify({ draft: filled, hash: hashDraft(filled) }),
      });
      const web = draftWeb(work.session);
      expect(await web.renderFrontend()).toContain("Weekly Draft Studio");
      await web.handlers.update_draft.invoke(
        JSON.stringify({
          expectedModelHash: hashDraft(filled),
          draft: { ...filled, title: "Human edit" },
        }),
        call(),
      );
      const response = await client.callTool({
        name: "read_draft",
        arguments: {},
      });
      expect(JSON.stringify(response)).toContain("Human edit");
      expect(
        (
          await client.callTool({
            name: "update_draft",
            arguments: { expectedModelHash: hashDraft(filled), draft: filled },
          })
        ).isError,
      ).toBe(true);
      expect(
        (await client.callTool({ name: "validate_submission", arguments: {} }))
          .isError,
      ).not.toBe(true);
      expect(
        (await client.callTool({ name: "prepare_contribution", arguments: {} }))
          .isError,
      ).not.toBe(true);
      expect(
        (await client.callTool({ name: "checkpoint", arguments: {} })).isError,
      ).not.toBe(true);
      await web.handlers.read_draft.invoke("{}", call());
      await web.handlers.validate_submission.invoke("{}", call());
      await web.handlers.prepare_contribution.invoke("{}", call());
      await web.handlers.checkpoint.invoke("{}", call());
      expect(
        (await client.callTool({ name: "finish", arguments: {} })).isError,
      ).not.toBe(true);
      expect(work.submitted()).toBeDefined();
    } finally {
      await client.close();
      await server.close();
      await work.session.close();
    }
    const other = await fixture();
    await draftWeb(other.session).handlers.cancel.invoke("{}", call());
    expect(other.submitted()).toBeUndefined();
    const finishing = await fixture(filled);
    await draftWeb(finishing.session).handlers.finish.invoke("{}", call());
    expect(finishing.submitted()).toBeDefined();
    const cancelled = await fixture();
    const cancellationServer = draftMcp(cancelled.session);
    const cancellationClient = new Client({ name: "cancel", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await cancellationServer.connect(b);
      await cancellationClient.connect(a);
      expect(
        (await cancellationClient.callTool({ name: "cancel", arguments: {} }))
          .isError,
      ).not.toBe(true);
    } finally {
      await cancellationClient.close();
      await cancellationServer.close();
      await cancelled.session.close();
    }
  });
});
