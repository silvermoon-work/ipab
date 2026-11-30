import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineModel,
  defineOpenApp,
  supportedTypes,
  type OpenAction,
  type OpenFilePatch,
  type OpenFormat,
} from "../src/declarations.js";
import {
  createOpenSession,
  type OpenSession,
  type OpenStorage,
  type SessionFor,
} from "../src/session.js";

const initialCid =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const modelParser = defineModel(
  z.object({ count: z.number().int().min(0), label: z.string() }).strict(),
);
type Model = ReturnType<typeof modelParser.parse>;
const initial: Model = { count: 0, label: "original" };
const inputParser = z.object({ amount: z.number().int() }).strict();
const type: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["count", "label"],
    properties: { count: { type: "integer" }, label: { type: "string" } },
    additionalProperties: false,
  },
};
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const increment = defineAction({
  kind: "write",
  model: modelParser,
  input: inputParser,
  output: modelParser,
  run({ model, input }) {
    model.count += input.amount;
    return model;
  },
});
const read = defineAction({
  kind: "read",
  model: modelParser,
  input: z.object({}).strict(),
  output: modelParser,
  run: ({ model }) => model,
});
function formatFor(definition: BundleType = type) {
  return defineFormat({
    type: definition,
    model: modelParser,
    async load(bundle, options) {
      const reader = (
        await bundle.readFile(bundle.manifest.entry, options)
      ).getReader();
      try {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Missing entry");
        return JSON.parse(new TextDecoder().decode(chunk.value)) as Model;
      } finally {
        reader.releaseLock();
      }
    },
    save(model, { bundle }) {
      return { [bundle.manifest.entry]: bytes(model) };
    },
  });
}
const jsonFormat = formatFor();
async function fixture(
  options: {
    actions?: Record<string, OpenAction>;
    format?: OpenFormat;
    readOnly?: boolean;
    signal?: AbortSignal;
    value?: unknown;
  } = {},
) {
  const selectedFormat = options.format ?? jsonFormat;
  const editor = defineEditor({
    id: "counter",
    model: modelParser,
    formats: [selectedFormat as typeof jsonFormat],
    actions: { increment, read, ...options.actions },
  });
  const app = defineOpenApp({ editors: [editor] });
  const snapshots = new Map<string, Record<string, Uint8Array>>([
    [
      initialCid,
      {
        "entry.json": bytes(options.value ?? initial),
        "asset.bin": new Uint8Array([0, 1, 255]),
      },
    ],
  ]);
  const paths: string[] = [];
  const save = vi.fn<OpenStorage["save"]>(async ({ baseCid, files }) => {
    const cid = (
      await encodeSchema({
        contentType: "application/json",
        schema: { const: snapshots.size },
      })
    ).cid.toString();
    snapshots.set(cid, { ...snapshots.get(baseCid), ...files });
    return cid;
  });
  const checkpoint = vi.fn<OpenStorage["checkpoint"]>(() => Promise.resolve());
  const submit = vi.fn<OpenStorage["submit"]>(() => Promise.resolve());
  const open = vi.fn<OpenStorage["open"]>(async (cid) => {
    const files = snapshots.get(cid);
    if (!files) throw new Error("Missing Bundle");
    return {
      cid,
      type: selectedFormat.type,
      typeCid: (await encodeSchema(selectedFormat.type)).cid.toString(),
      manifest: {
        title: "Counter",
        description: "",
        entry: "entry.json",
        type: ".bundle-type.yaml",
      },
      files: Object.keys(files),
      readFile(path) {
        paths.push(path);
        const value = files[path];
        if (!value) return Promise.reject(new Error("Missing file"));
        return Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(value));
              controller.close();
            },
          }),
        );
      },
    };
  });
  const storage: OpenStorage = { open, save, checkpoint, submit };
  const session = await createOpenSession({
    app,
    bundleCid: initialCid,
    storage,
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return {
    session: session as OpenSession<
      Model,
      typeof editor.actions & Record<string, OpenAction>
    >,
    app,
    editor,
    storage,
    open,
    save,
    checkpoint,
    submit,
    snapshots,
    paths,
  };
}

describe("Open declarations", { tags: ["unit"] }, () => {
  it("preserves typed editor interface factories while erasing heterogeneous runtime models", async () => {
    const f = await fixture();
    const server = new McpServer({ name: "counter", version: "1" });
    const web = vi.fn(
      (session: OpenSession<Model, { increment: typeof increment }>) => {
        expectTypeOf(session.model.count).toEqualTypeOf<number>();
        expect(session.model).toEqual(initial);
        return { frontendRoot: "web", handlers: {}, openBrowser: false };
      },
    );
    const mcp = vi.fn(
      (session: OpenSession<Model, { increment: typeof increment }>) => {
        expect(session.model).toEqual(initial);
        return server;
      },
    );
    const editor = defineEditor({
      id: "interfaces",
      model: modelParser,
      formats: [jsonFormat],
      actions: { increment },
      web,
      mcp,
    });
    expect(editor.web!(f.session)).toEqual({
      frontendRoot: "web",
      handlers: {},
      openBrowser: false,
    });
    expect(editor.mcp!(f.session)).toBe(server);
    expect(web).toHaveBeenCalledExactlyOnceWith(f.session);
    expect(mcp).toHaveBeenCalledExactlyOnceWith(f.session);
    await server.close();
    await f.session.close();
  });
  it("derives exact identities from MIME plus full type, distinguishing absent schema and true", async () => {
    const formats = [
      formatFor({ contentType: "text/plain" }),
      formatFor({ contentType: "text/plain", schema: true }),
      formatFor({ contentType: "text/markdown" }),
    ];
    const app = defineOpenApp({
      editors: [
        defineEditor({ id: "text", model: modelParser, formats, actions: {} }),
      ],
    });
    const types = await supportedTypes(app);
    expect(new Set(types.map((item) => item.typeCid)).size).toBe(3);
    for (let index = 0; index < formats.length; index++)
      expect(types[index]?.typeCid).toBe(
        (await encodeSchema(formats[index]!.type)).cid.toString(),
      );
  });

  it("rejects duplicate editor IDs and duplicate exact types within and across editors", async () => {
    const editor = defineEditor({
      id: "a",
      model: modelParser,
      formats: [jsonFormat],
      actions: {},
    });
    expect(() => defineOpenApp({ editors: [] })).toThrow("at least one");
    expect(() => defineOpenApp({ editors: [editor, editor] })).toThrow(
      "Duplicate editor",
    );
    expect(() =>
      defineEditor({
        id: " ",
        model: modelParser,
        formats: [jsonFormat],
        actions: {},
      }),
    ).toThrow("empty");
    expect(() =>
      defineEditor({ id: "a", model: modelParser, formats: [], actions: {} }),
    ).toThrow("at least one");
    const other = defineEditor({
      id: "b",
      model: modelParser,
      formats: [formatFor(structuredClone(type))],
      actions: {},
    });
    await expect(
      supportedTypes(defineOpenApp({ editors: [editor, other] })),
    ).rejects.toThrow("Duplicate exact type");
    const duplicate = defineEditor({
      id: "duplicate",
      model: modelParser,
      formats: [jsonFormat, jsonFormat],
      actions: {},
    });
    await expect(
      supportedTypes(defineOpenApp({ editors: [duplicate] })),
    ).rejects.toThrow("Duplicate exact type");
  });

  it("requires one identical model parser for every format and action", () => {
    const otherParser = z.object({ count: z.number(), label: z.string() });
    const other = defineFormat({
      type,
      model: otherParser,
      load: () => initial,
    });
    expect(() =>
      defineEditor({
        id: "bad",
        model: modelParser,
        formats: [other],
        actions: {},
      }),
    ).toThrow("same model parser");
    const otherAction = defineAction({
      kind: "read",
      model: otherParser,
      input: z.unknown(),
      output: z.unknown(),
      run: () => null,
    });
    expect(() =>
      defineEditor({
        id: "bad",
        model: modelParser,
        formats: [jsonFormat],
        actions: { otherAction },
      }),
    ).toThrow("same model parser");
  });

  it("keeps heterogeneous editor action argument/output types without any", () => {
    const text = defineModel(z.object({ text: z.string() }));
    const textFormat = defineFormat({
      type: { contentType: "text/plain" },
      model: text,
      load: () => ({ text: "" }),
    });
    const textAction = defineAction({
      kind: "read",
      model: text,
      input: z.string(),
      output: z.string(),
      run: ({ input }) => input,
    });
    const counter = defineEditor({
      id: "counter",
      model: modelParser,
      formats: [jsonFormat],
      actions: { increment },
    });
    const textEditor = defineEditor({
      id: "text",
      model: text,
      formats: [textFormat],
      actions: { text: textAction },
    });
    const app = defineOpenApp({ editors: [counter, textEditor] });
    expect(app.editors).toHaveLength(2);
    function check(session: SessionFor<typeof app>) {
      expectTypeOf(session.invoke("increment", { amount: 1 })).toEqualTypeOf<
        Promise<Model>
      >();
      expectTypeOf(session.invoke("text", "value")).toEqualTypeOf<
        Promise<string>
      >();
      // @ts-expect-error unknown action names are rejected at compile time
      void session.invoke("missing", {});
      // @ts-expect-error action-specific input types are retained
      void session.invoke("text", 42);
    }
    expect(check).toBeTypeOf("function");
  });
});

describe("Open session", { tags: ["mock"] }, () => {
  it("loads lazily and validates the loaded model and exact input type", async () => {
    const f = await fixture();
    expect(f.paths).toEqual(["entry.json"]);
    expect(f.session.model).toEqual(initial);
    expect(f.session.bundle.manifest.entry).toBe("entry.json");
    const exposedType = f.session.bundle.type;
    Reflect.set(exposedType, "contentType", "image/png");
    expect(f.session.bundle.type).toEqual(type);
    await expect(
      fixture({ value: { count: "wrong", label: "x" } }),
    ).rejects.toThrow();
    const bundle = await f.storage.open(initialCid, {});
    await expect(
      createOpenSession({
        app: f.app,
        bundleCid: initialCid,
        storage: {
          ...f.storage,
          open: () => Promise.resolve({ ...bundle, cid: "other" }),
        },
      }),
    ).rejects.toThrow("different input");
    await expect(
      createOpenSession({
        app: f.app,
        bundleCid: initialCid,
        storage: {
          ...f.storage,
          open: () => Promise.resolve({ ...bundle, typeCid: "wrong" }),
        },
      }),
    ).rejects.toThrow("full definition");
    const unknownType = { contentType: "image/png" };
    await expect(
      createOpenSession({
        app: f.app,
        bundleCid: initialCid,
        storage: {
          ...f.storage,
          open: async () => ({
            ...bundle,
            type: unknownType,
            typeCid: (await encodeSchema(unknownType)).cid.toString(),
          }),
        },
      }),
    ).rejects.toThrow("Unsupported exact type");
  });

  it("clones inputs, drafts, outputs, model getters and per-subscriber snapshots", async () => {
    const f = await fixture();
    const first = vi.fn((snapshot: { model: Model; revision: number }) => {
      snapshot.model.count = 999;
      throw new Error("bad observer");
    });
    const seen: number[] = [];
    const unsubscribe = f.session.subscribe(first);
    f.session.subscribe((snapshot) => seen.push(snapshot.model.count));
    const input = { amount: 1 };
    const running = f.session.invoke("increment", input);
    input.amount = 100;
    const output = await running;
    output.count = 888;
    f.session.model.count = 777;
    f.session.snapshot().model.count = 666;
    expect(f.session.model.count).toBe(1);
    expect(f.session.revision).toBe(1);
    expect(seen).toEqual([1]);
    unsubscribe();
    await f.session.invoke("increment", { amount: 1 });
    expect(first).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([1, 2]);
  });

  it("isolates read mutations and atomically rejects failed actions, invalid outputs and invalid model drafts", async () => {
    let captured: Model | undefined;
    const badRead = defineAction({
      kind: "read",
      model: modelParser,
      input: z.unknown(),
      output: modelParser,
      run: ({ model }) => {
        model.count = 123;
        return model;
      },
    });
    const failed = defineAction({
      kind: "write",
      model: modelParser,
      input: z.unknown(),
      output: modelParser,
      run: ({ model }) => {
        model.count = 4;
        throw new Error("action failed");
      },
    });
    const badOutput = defineAction({
      kind: "write",
      model: modelParser,
      input: z.unknown(),
      output: z.number().min(0),
      run: ({ model }) => {
        model.count = 5;
        return -1;
      },
    });
    const capture = defineAction({
      kind: "write",
      model: modelParser,
      input: z.unknown(),
      output: modelParser,
      run: ({ model }) => {
        captured = model;
        model.count = 6;
        return model;
      },
    });
    const badDraft = defineAction({
      kind: "write",
      model: modelParser,
      input: z.unknown(),
      output: z.boolean(),
      run({ model }) {
        model.count = -1;
        return true;
      },
    });
    const f = await fixture({
      actions: { badRead, failed, badOutput, badDraft, capture },
    });
    expect(await f.session.invoke("badRead", {})).toEqual({
      count: 123,
      label: "original",
    });
    expect(f.session.model).toEqual(initial);
    await expect(f.session.invoke("failed", {})).rejects.toThrow(
      "action failed",
    );
    await expect(f.session.invoke("badOutput", {})).rejects.toThrow();
    await expect(f.session.invoke("badDraft", {})).rejects.toThrow();
    await expect(
      f.session.invoke("increment", { amount: -1 }),
    ).rejects.toThrow();
    await expect(
      (f.session as OpenSession).invoke("increment", { amount: "bad" }),
    ).rejects.toThrow();
    await expect(
      (f.session as OpenSession).invoke("toString", {}),
    ).rejects.toThrow("Unknown action");
    expect(f.session.revision).toBe(0);
    await f.session.invoke("capture", {});
    captured!.count = 999;
    expect(f.session.model.count).toBe(6);
    await f.session.invoke("increment", { amount: 0 });
    expect(f.session.revision).toBe(1);
  });

  it("executes accepted writes in order and saves a consistent queued revision", async () => {
    const entered = deferred();
    const release = deferred();
    const slow = defineAction({
      kind: "write",
      model: modelParser,
      input: z.unknown(),
      output: modelParser,
      async run({ model }) {
        entered.resolve();
        await release.promise;
        model.count++;
        return model;
      },
    });
    const f = await fixture({ actions: { slow } });
    const first = f.session.invoke("slow", {});
    await entered.promise;
    const saved = f.session.save();
    const second = f.session.invoke("increment", { amount: 2 });
    release.resolve();
    await first;
    const result = await saved;
    expect(result.revision).toBe(1);
    expect(
      JSON.parse(
        new TextDecoder().decode(
          f.snapshots.get(result.bundleCid)?.["entry.json"],
        ),
      ) as unknown,
    ).toEqual({ count: 1, label: "original" });
    await second;
    expect(f.session.model.count).toBe(3);
    expect(f.session.revision).toBe(2);
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(f.snapshots.get(result.bundleCid)?.["asset.bin"]).toEqual(
      new Uint8Array([0, 1, 255]),
    );
  });

  it("rejects writes for explicit read-only sessions and formats without serializers", async () => {
    for (const f of [
      await fixture({ readOnly: true }),
      await fixture({
        format: defineFormat({ type, model: modelParser, load: () => initial }),
      }),
    ]) {
      expect(f.session.readOnly).toBe(true);
      await expect(
        f.session.invoke("increment", { amount: 1 }),
      ).rejects.toThrow("Read-only");
      expect(await f.session.invoke("read", {})).toEqual(initial);
      expect(await f.session.save()).toEqual({
        bundleCid: initialCid,
        revision: 0,
      });
      expect(await f.session.finish()).toEqual({
        status: "finished",
        bundleCid: initialCid,
        revision: 0,
      });
      expect(f.save).not.toHaveBeenCalled();
    }
  });

  it("returns identity for unchanged and reverted models, caches successful saves, and confirms retention", async () => {
    const f = await fixture();
    expect(await f.session.checkpoint()).toEqual({
      bundleCid: initialCid,
      revision: 0,
    });
    expect(f.checkpoint).toHaveBeenCalledWith(
      initialCid,
      expect.objectContaining({ revision: 0 }),
    );
    expect(f.save).not.toHaveBeenCalled();
    await f.session.invoke("increment", { amount: 1 });
    const saved = await f.session.save();
    expect(await f.session.save()).toEqual(saved);
    expect(f.save).toHaveBeenCalledTimes(1);
    await f.session.invoke("increment", { amount: -1 });
    expect(await f.session.save()).toEqual({
      bundleCid: initialCid,
      revision: 2,
    });
    expect(f.save).toHaveBeenCalledTimes(1);
    f.checkpoint.mockRejectedValueOnce(new Error("retention failed"));
    await expect(f.session.checkpoint()).rejects.toThrow("retention failed");
    expect(await f.session.checkpoint()).toEqual({
      bundleCid: initialCid,
      revision: 2,
    });
  });

  it("keeps working state after failed save and retries rather than caching failure", async () => {
    const f = await fixture();
    await f.session.invoke("increment", { amount: 1 });
    f.save.mockRejectedValueOnce(new Error("disk full"));
    await expect(f.session.save()).rejects.toThrow("disk full");
    expect(f.session.model.count).toBe(1);
    expect(f.session.revision).toBe(1);
    expect((await f.session.save()).bundleCid).not.toBe(initialCid);
    expect(f.save).toHaveBeenCalledTimes(2);
  });

  it("rejects migration, metadata edits and lossy serialization without losing working changes", async () => {
    const lossy = defineFormat({
      type,
      model: modelParser,
      load: async (bundle, options) =>
        modelParser.parse(await jsonFormat.load(bundle, options)),
      save(model, { bundle }) {
        return {
          [bundle.manifest.entry]: bytes({ ...model, label: "original" }),
        };
      },
    });
    const setLabel = defineAction({
      kind: "write",
      model: modelParser,
      input: z.string(),
      output: modelParser,
      run({ model, input }) {
        model.label = input;
        return model;
      },
    });
    const f = await fixture({ format: lossy, actions: { setLabel } });
    await expect(f.session.save({ format: "other" })).rejects.toThrow(
      "migration",
    );
    await f.session.invoke("setLabel", "changed");
    await expect(f.session.finish()).rejects.toThrow("cannot preserve");
    expect(f.session.status).toBe("open");
    expect(f.session.model.label).toBe("changed");
    expect(f.submit).not.toHaveBeenCalled();
    await f.session.invoke("setLabel", "original");
    expect(await f.session.finish()).toEqual({
      status: "finished",
      bundleCid: initialCid,
      revision: 2,
    });
    for (const path of [".bundle.yaml", ".bundle-type.yaml", "../escape"]) {
      const malicious = {
        ...jsonFormat,
        save: () => Promise.resolve({ [path]: bytes("bad") }),
      };
      const bad = await fixture({ format: malicious });
      await bad.session.invoke("increment", { amount: 1 });
      await expect(bad.session.save()).rejects.toThrow();
      expect(bad.save).not.toHaveBeenCalled();
    }
  });

  it("stops new writes at Finish, drains accepted actions, saves and commits exactly once", async () => {
    const entered = deferred();
    const release = deferred();
    const slow = defineAction({
      kind: "write",
      model: modelParser,
      input: z.unknown(),
      output: modelParser,
      async run({ model }) {
        entered.resolve();
        await release.promise;
        model.count++;
        return model;
      },
    });
    const f = await fixture({ actions: { slow } });
    const pending = f.session.invoke("slow", {});
    await entered.promise;
    const next = f.session.invoke("increment", { amount: 2 });
    const finishing = f.session.finish();
    expect(f.session.status).toBe("finishing");
    await expect(f.session.invoke("increment", { amount: 5 })).rejects.toThrow(
      "finishing",
    );
    expect(f.submit).not.toHaveBeenCalled();
    const same = f.session.finish();
    expect(same).toBe(finishing);
    release.resolve();
    await Promise.all([pending, next]);
    const result = await finishing;
    expect(result.status).toBe("finished");
    if (result.status !== "finished") throw new Error("Expected Finish");
    expect(result.bundleCid).toBeTypeOf("string");
    expect(result.revision).toBe(2);
    expect(await f.session.closed).toEqual(result);
    expect(await f.session.finish()).toEqual(result);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.save).toHaveBeenCalledTimes(1);
  });

  it("retries failed host submission without reserializing an already saved snapshot", async () => {
    const f = await fixture();
    await f.session.invoke("increment", { amount: 1 });
    f.submit.mockRejectedValueOnce(new Error("host failed"));
    await expect(f.session.finish()).rejects.toThrow("host failed");
    expect(f.session.status).toBe("open");
    expect(f.session.model.count).toBe(1);
    expect((await f.session.finish()).status).toBe("finished");
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(f.submit).toHaveBeenCalledTimes(2);
  });

  it("cancels accepted actions without committing their drafts and distinguishes Close", async () => {
    const entered = deferred();
    const release = deferred();
    const slow = defineAction({
      kind: "write",
      model: modelParser,
      input: z.unknown(),
      output: modelParser,
      async run({ model }) {
        entered.resolve();
        await release.promise;
        model.count = 100;
        return model;
      },
    });
    const f = await fixture({ actions: { slow } });
    const running = f.session.invoke("slow", {});
    await entered.promise;
    const queued = f.session.invoke("increment", { amount: 1 });
    const rejectedRunning = expect(running).rejects.toThrow("cancelled");
    const rejectedQueued = expect(queued).rejects.toThrow("cancelled");
    const cancelled = f.session.cancel();
    expect(f.session.cancel()).toBe(cancelled);
    await expect(f.session.finish()).rejects.toThrow("cancelled");
    release.resolve();
    await Promise.all([rejectedRunning, rejectedQueued]);
    expect(await cancelled).toEqual({ status: "cancelled" });
    expect(await f.session.closed).toEqual({ status: "cancelled" });
    expect(f.session.model).toEqual(initial);
    expect(f.submit).not.toHaveBeenCalled();
    await expect(f.session.finish()).rejects.toThrow("cancelled");
    const other = await fixture();
    expect(await other.session.close()).toEqual({ status: "closed" });
    expect(await other.session.cancel()).toEqual({ status: "closed" });
    expect(other.save).not.toHaveBeenCalled();
    expect(other.submit).not.toHaveBeenCalled();
  });

  it.each(["cancel", "close", "abort"] as const)(
    "%s during delayed host submit never reports Finish success",
    async (end) => {
      const entered = deferred();
      const release = deferred();
      const controller = new AbortController();
      const f = await fixture({ signal: controller.signal });
      f.submit.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
      });
      const finishing = f.session.finish();
      const rejected = expect(finishing).rejects.toThrow();
      await entered.promise;
      const ending =
        end === "abort"
          ? (controller.abort(new Error("external abort")), f.session.closed)
          : f.session[end]();
      release.resolve();
      await rejected;
      expect(await ending).toEqual({
        status: end === "close" ? "closed" : "cancelled",
      });
      expect(await f.session.closed).toEqual({
        status: end === "close" ? "closed" : "cancelled",
      });
    },
  );

  it("honors operation cancellation before queued work and after asynchronous callbacks", async () => {
    await expect(
      fixture({ signal: AbortSignal.abort(new Error("already aborted")) }),
    ).rejects.toThrow("already aborted");
    const f = await fixture();
    await expect(
      f.session.invoke("increment", { amount: 1 }, AbortSignal.abort()),
    ).rejects.toThrow();
    await expect(
      f.session.save({ signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(f.session.model).toEqual(initial);
    const entered = deferred();
    const release = deferred();
    const slow = defineAction({
      kind: "write",
      model: modelParser,
      input: z.unknown(),
      output: modelParser,
      async run({ model }) {
        entered.resolve();
        await release.promise;
        model.count = 4;
        return model;
      },
    });
    const next = await fixture({ actions: { slow } });
    const controller = new AbortController();
    const pending = next.session.invoke("slow", {}, controller.signal);
    const rejection = expect(pending).rejects.toThrow("operation abort");
    await entered.promise;
    controller.abort(new Error("operation abort"));
    release.resolve();
    await rejection;
    expect(next.session.model).toEqual(initial);
    await next.session.invoke("increment", { amount: 1 });
    expect(next.session.model.count).toBe(1);
  });

  it("rejects wrong derived types and non-byte patches, keeping save retryable", async () => {
    const f = await fixture();
    await f.session.invoke("increment", { amount: 1 });
    const actualOpen = f.open.getMockImplementation()!;
    f.open.mockImplementationOnce(async (cid, options) => ({
      ...(await actualOpen(cid, options)),
      typeCid: "wrong",
    }));
    await expect(f.session.save()).rejects.toThrow("original exact type");
    expect((await f.session.save()).revision).toBe(1);
    const bad = await fixture({
      format: {
        ...jsonFormat,
        save: () =>
          Promise.resolve({
            "entry.json": "wrong",
          } as unknown as OpenFilePatch),
      },
    });
    await bad.session.invoke("increment", { amount: 1 });
    await expect(bad.session.save()).rejects.toThrow("byte file patches");
  });
});
