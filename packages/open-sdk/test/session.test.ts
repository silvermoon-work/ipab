import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import { IpabAbiError } from "@ipab/app-sdk";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  defineEditor,
  supportedTypes,
  type BundleCodec,
  type EditorDefinition,
  type OpenFilePatch,
  type OpenQueryContext,
  type ViewerQuery,
  type EditorOperator,
  type OperatorApplyResult,
  type CallToolResult,
} from "../src/declarations.js";
import { imageInput, imageResult, pixel } from "./tool-fixtures.js";
import {
  createOpenSession,
  type OpenPendingDraft,
  type OpenSessionShutdownResult,
  type OpenShutdownNegotiationOutcome,
  type OpenStorage,
  type OpenSession,
  type OpenSessionApplyResult,
} from "../src/session.js";

const initialCid =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const draftCidFixture =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";

const modelSchema = z
  .object({ count: z.number().int().min(0), label: z.string() })
  .strict();
type CounterModel = z.infer<typeof modelSchema>;

const initialModel: CounterModel = { count: 0, label: "original" };

const counterType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["count", "label"],
    properties: { count: { type: "integer" }, label: { type: "string" } },
    additionalProperties: false,
  },
};

const toBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeCodec(
  options: {
    readonly type?: BundleType;
    readonly writable?: boolean;
    readonly save?: BundleCodec<CounterModel>["save"];
  } = {},
): BundleCodec<CounterModel> {
  const codecType = options.type ?? counterType;
  const base: BundleCodec<CounterModel> = {
    type: codecType,
    async load(bundle, ctx) {
      const reader = (
        await bundle.readFile(bundle.manifest.entry, ctx)
      ).getReader();
      try {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Missing entry");
        return JSON.parse(
          new TextDecoder().decode(chunk.value),
        ) as CounterModel;
      } finally {
        reader.releaseLock();
      }
    },
    ...(options.writable !== false
      ? {
          save:
            options.save ??
            ((model, { bundle }) => ({
              [bundle.manifest.entry]: toBytes(model),
            })),
        }
      : {}),
  };
  return base;
}

async function createFixture(
  options: {
    readonly editor?: EditorDefinition<CounterModel>;
    readonly readOnly?: boolean;
    readonly signal?: AbortSignal;
    readonly value?: unknown;
    readonly pendingDraft?: OpenPendingDraft | null;
    readonly draftValue?: CounterModel;
    readonly withDraftHost?: boolean;
    readonly sessionId?: string;
  } = {},
) {
  const typeCid = (await encodeSchema(counterType)).cid.toString();
  const editor =
    options.editor ??
    defineEditor({
      name: "counter-editor",
      version: "1.0.0",
      model: modelSchema,
      codecs: [makeCodec()],
      queries: {
        summary: {
          description: "Read counter summary",
          input: z.object({}).strict(),
          execute: (model) => ({
            content: [
              { type: "text", text: `${model.label}:${String(model.count)}` },
            ],
          }),
        },
      },
      operators: {
        increment: {
          description: "Increment counter",
          input: z.object({ amount: z.number().int() }).strict(),
          apply: (prev, input) => ({
            model: { ...prev, count: prev.count + input.amount },
          }),
        },
        rename: {
          description: "Rename label",
          input: z.object({ label: z.string() }).strict(),
          apply: (prev, input) => ({
            model: { ...prev, label: input.label },
          }),
        },
        bad_output: {
          description: "Return invalid model",
          input: z.object({}).strict(),
          apply: () => ({ model: { count: -5, label: "bad" } }),
        },
      },
    });

  const bundles = new Map<string, Uint8Array>([
    [initialCid, toBytes(options.value ?? initialModel)],
  ]);
  if (options.pendingDraft) {
    bundles.set(
      options.pendingDraft.draftCid,
      toBytes(options.draftValue ?? { count: 42, label: "from-draft" }),
    );
  }
  let derivedSeq = 0;

  const save = vi.fn(
    ({
      files,
    }: {
      readonly baseCid: string;
      readonly files: OpenFilePatch;
    }) => {
      const nextCid = `bafy-derived-${String(++derivedSeq)}`;
      bundles.set(nextCid, files["entry.json"]!);
      return Promise.resolve(nextCid);
    },
  );
  const submit = vi.fn<OpenStorage["submit"]>(async () => {});
  const saveOpenDraft = vi.fn<NonNullable<OpenStorage["saveOpenDraft"]>>(() =>
    Promise.resolve({
      status: "saved" as const,
      draftPath: "ipab://local/.ipab/drafts/cids/test",
    }),
  );
  const clearOpenDraft = vi.fn(async () => {});

  const storage: OpenStorage = {
    open(bundleCid) {
      const data = bundles.get(bundleCid);
      if (!data) {
        return Promise.reject(new Error(`Missing bundle: ${bundleCid}`));
      }
      return Promise.resolve({
        cid: bundleCid,
        typeCid,
        type: counterType,
        manifest: {
          title: "Counter",
          description: "",
          entry: "entry.json",
          type: "type.json",
        },
        files: [".bundle.yaml", "type.json", "entry.json"],
        readFile(path) {
          if (path !== "entry.json") {
            return Promise.reject(new Error(`Missing file: ${path}`));
          }
          return Promise.resolve(ReadableStream.from([data]));
        },
      });
    },
    save,
    submit,
    ...(options.pendingDraft !== undefined
      ? { getOpenDraft: () => Promise.resolve(options.pendingDraft ?? null) }
      : {}),
    ...(options.withDraftHost ? { saveOpenDraft, clearOpenDraft } : {}),
  };

  const session = await createOpenSession({
    editor,
    bundleCid: initialCid,
    storage,
    ...(options.sessionId !== undefined
      ? { sessionId: options.sessionId }
      : {}),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  return {
    editor,
    storage,
    session,
    save,
    submit,
    saveOpenDraft,
    clearOpenDraft,
    bundles,
  };
}

describe("multimodal IO contracts", { tags: ["unit"] }, () => {
  it("TC-01: exposes exact native Query and Operator contracts", () => {
    expectTypeOf<
      ReturnType<ViewerQuery<CounterModel>["execute"]>
    >().toEqualTypeOf<CallToolResult | Promise<CallToolResult>>();
    expectTypeOf<
      Parameters<ViewerQuery<CounterModel, { image: string }>["execute"]>
    >().toEqualTypeOf<
      [Readonly<CounterModel>, { image: string }, OpenQueryContext]
    >();
    expectTypeOf<
      ReturnType<EditorOperator<CounterModel>["apply"]>
    >().toEqualTypeOf<
      | OperatorApplyResult<CounterModel>
      | Promise<OperatorApplyResult<CounterModel>>
    >();
    expectTypeOf<
      ReturnType<OpenSession<CounterModel>["query"]>
    >().toEqualTypeOf<Promise<CallToolResult>>();
    expectTypeOf<
      ReturnType<OpenSession<CounterModel>["apply"]>
    >().toEqualTypeOf<Promise<OpenSessionApplyResult<CounterModel>>>();
    // @ts-expect-error Query has no legacy business Output generic.
    expectTypeOf<ViewerQuery<CounterModel, never, string>>();
    const invalidQuery: ViewerQuery<CounterModel> = {
      description: "legacy",
      input: z.object({}),
      // @ts-expect-error An arbitrary business object is not a native result.
      execute: () => ({ title: "legacy" }),
    };
    const invalidOperator: EditorOperator<CounterModel> = {
      description: "legacy",
      input: z.object({}),
      // @ts-expect-error A bare model is not an Operator envelope.
      apply: () => initialModel,
    };
    expect(invalidQuery).toBeDefined();
    expect(invalidOperator).toBeDefined();
  });

  describe("authoritative query context", { tags: ["unit"] }, () => {
    it("binds host identity and revision to the queued model across async queries, saves and writes", async () => {
      const base = await createFixture();
      const entered = deferred();
      const release = deferred();
      const contexts: OpenQueryContext[] = [];
      const editor = defineEditor({
        ...base.editor,
        queries: {
          snapshot: {
            description: "Capture revision and model together",
            input: z.object({ wait: z.boolean() }),
            async execute(model, input, ctx) {
              contexts.push(ctx);
              if (input.wait) {
                entered.resolve();
                await release.promise;
              }
              return {
                content: [],
                structuredContent: {
                  sessionId: ctx.sessionId,
                  revision: ctx.revision,
                  count: model.count,
                },
              };
            },
          },
        },
      });
      const { session, save } = await createFixture({
        editor,
        sessionId: "s42",
      });
      await session.apply("increment", { amount: 1 });
      const snapshot = session.query("snapshot", { wait: true });
      await entered.promise;
      const saving = session.save();
      const writing = session.apply("increment", { amount: 1 });
      const next = session.query("snapshot", { wait: false });
      expect(save).not.toHaveBeenCalled();
      expect(session.revision).toBe(1);
      release.resolve();
      expect((await snapshot).structuredContent).toEqual({
        sessionId: "s42",
        revision: 1,
        count: 1,
      });
      expect(await saving).toMatchObject({ status: "saved", revision: 1 });
      await writing;
      expect((await next).structuredContent).toEqual({
        sessionId: "s42",
        revision: 2,
        count: 2,
      });
      expect(contexts.map((ctx) => ctx.revision)).toEqual([1, 2]);
      expect(Object.isFrozen(contexts[0])).toBe(true);
      expect(contexts[0]?.revision).toBe(1);
      await Promise.all([session.abort(), base.session.abort()]);
    });

    it("does not execute queued cancelled queries or return in-flight cancelled snapshots", async () => {
      const base = await createFixture();
      const entered = deferred();
      const release = deferred();
      const contexts: OpenQueryContext[] = [];
      const editor = defineEditor({
        ...base.editor,
        queries: {
          snapshot: {
            description: "Cancellable snapshot",
            input: z.object({}),
            async execute(model, _input, ctx) {
              contexts.push(ctx);
              if (contexts.length === 1) {
                entered.resolve();
                await release.promise;
              }
              return {
                content: [],
                structuredContent: {
                  count: model.count,
                  revision: ctx.revision,
                },
              };
            },
          },
        },
      });
      const { session } = await createFixture({ editor });
      const controller = new AbortController();
      const active = session.query("snapshot", {}, controller.signal);
      const rejected = expect(active).rejects.toThrow("cancel snapshot");
      await entered.promise;
      const queued = session.query("snapshot", {}, controller.signal);
      const queuedRejected = expect(queued).rejects.toThrow("cancel snapshot");
      const writing = session.apply("increment", { amount: 1 });
      controller.abort(new Error("cancel snapshot"));
      release.resolve();
      await Promise.all([rejected, queuedRejected, writing]);
      expect(contexts).toHaveLength(1);
      expect(contexts[0]?.sessionId).toBeNull();
      expect(contexts[0]?.signal?.aborted).toBe(true);
      expect((await session.query("snapshot", {})).structuredContent).toEqual({
        count: 1,
        revision: 1,
      });
      expect(contexts[1]?.signal?.aborted).toBe(false);
      await Promise.all([session.abort(), base.session.abort()]);
    });
  });

  it("TC-02/03/10: preserves PNG and full native results, isolates values, and keeps save explicit", async () => {
    const raw = imageResult();
    const editor = defineEditor({
      name: "image-editor",
      version: "1",
      model: modelSchema,
      codecs: [makeCodec()],
      queries: {
        inspect: {
          description: "Inspect",
          input: imageInput,
          execute: (_model, input) => Promise.resolve(imageResult(input.image)),
        },
      },
      operators: {
        annotate: {
          description: "Annotate",
          input: imageInput,
          apply: (prev, input) => ({
            model: { ...prev, label: input.title },
            result: raw,
          }),
        },
      },
    });
    const { session, save } = await createFixture({
      editor,
      value: { ...initialModel, label: "private-state-sentinel" },
    });
    const args = { image: structuredClone(pixel), title: "red" };
    const queried = await session.query("inspect", args);
    expect(queried).toEqual(raw);
    expect(Buffer.from(pixel.data, "base64")).toHaveLength(69);
    const pending = session.apply("annotate", args);
    args.title = "mutated";
    const outcome = await pending;
    expect(outcome.state.model.label).toBe("red");
    expect(outcome.result).toEqual(raw);
    raw.content.length = 0;
    expect(outcome.result.content.map((block) => block.type)).toEqual([
      "text",
      "image",
      "text",
      "resource_link",
    ]);
    expect(JSON.stringify(outcome.result)).not.toContain(
      "private-state-sentinel",
    );
    expect(save).not.toHaveBeenCalled();
    await session.save();
    expect(save).toHaveBeenCalledOnce();
    await session.close();
  });

  it.each([
    ["missing content", {}],
    ["non-array content", { content: "text" }],
    [
      "invalid block",
      {
        content: [
          {
            type: "image",
            data: "data:image/png;base64,abc",
            mimeType: "image/png",
          },
        ],
      },
    ],
    ["NaN", { content: [], structuredContent: { value: NaN } }],
    ["Infinity", { content: [], _meta: { value: Infinity } }],
    ["undefined", { content: [], _meta: { value: undefined } }],
    ["function", { content: [], _meta: { value: () => 1 } }],
    ["symbol", { content: [], _meta: { value: Symbol("value") } }],
    ["symbol key", { content: [], [Symbol("key")]: 1 }],
    ["bigint", { content: [], _meta: { value: 1n } }],
    ["sparse array", { content: [], _meta: { value: new Array<unknown>(1) } }],
    ["Date", { content: [], _meta: { value: new Date(0) } }],
    ["Map", { content: [], _meta: { value: new Map() } }],
    ["typed array", { content: [], _meta: { value: new Uint8Array(1) } }],
    ["reserved call", { content: [], _meta: { "io.ipab/session-call": {} } }],
    [
      "reserved view",
      { content: [], _meta: { "io.ipab/session-view": { version: 1 } } },
    ],
  ])(
    "TC-04: rejects %s before mutation in Query and Operator",
    async (_label, invalid) => {
      // Deliberately simulate a handler receiving an unchecked native result.
      const output = invalid as CallToolResult;
      const editor = defineEditor({
        name: "invalid-result",
        version: "1",
        model: modelSchema,
        codecs: [makeCodec()],
        queries: {
          invalid: {
            description: "Invalid",
            input: z.object({}),
            execute: () => output,
          },
        },
        operators: {
          invalid_write: {
            description: "Invalid",
            input: z.object({}),
            apply: () => ({
              model: { count: 1, label: "candidate" },
              result: output,
            }),
          },
        },
      });
      const { session } = await createFixture({ editor });
      const publish = vi.fn();
      session.subscribe(publish);
      await expect(session.query("invalid", {})).rejects.toThrow();
      await expect(session.apply("invalid_write", {})).rejects.toThrow();
      expect(session.model).toEqual(initialModel);
      expect(session.revision).toBe(0);
      expect(publish).not.toHaveBeenCalled();
      await session.abort();
    },
  );

  it("TC-04: never invokes accessors/toJSON, rejects cycles and bare models, preserves native errors", async () => {
    const accessor = vi.fn(() => pixel.data);
    const toJSON = vi.fn(() => ({}));
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    let output: unknown = { content: [], _meta: cyclic };
    let queryOutput: unknown = imageResult();
    const editor = defineEditor({
      name: "untrusted",
      version: "1",
      model: modelSchema,
      codecs: [makeCodec()],
      queries: {
        read: {
          description: "Read",
          input: z.object({}),
          execute: () => queryOutput as CallToolResult,
        },
      },
      operators: {
        change: {
          description: "Change",
          input: z.object({}),
          apply: () => output as OperatorApplyResult<CounterModel>,
        },
      },
    });
    const { session } = await createFixture({ editor });
    for (const args of [
      cyclic,
      {
        get image() {
          return accessor();
        },
      },
      { toJSON },
    ]) {
      await expect(session.query("read", args)).rejects.toThrow();
      await expect(session.apply("change", args)).rejects.toThrow();
    }
    for (const result of [
      { content: [], _meta: cyclic },
      {
        content: [],
        _meta: {
          get value() {
            return accessor();
          },
        },
      },
      { content: [], _meta: { toJSON } },
    ]) {
      queryOutput = result;
      await expect(session.query("read", {})).rejects.toThrow();
      output = { model: { count: 1, label: "candidate" }, result };
      await expect(session.apply("change", {})).rejects.toThrow();
    }
    output = { count: 1, label: "bare" };
    await expect(session.apply("change", {})).rejects.toThrow(
      "{ model, result? }",
    );
    expect(accessor).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    const errorResult = { ...imageResult(), isError: true };
    queryOutput = errorResult;
    expect(await session.query("read", {})).toEqual(errorResult);
    output = { model: { count: 1, label: "candidate" }, result: errorResult };
    expect(await session.apply("change", {})).toEqual({
      state: session.state(),
      result: errorResult,
    });
    expect(session.revision).toBe(0);
    output = { model: { count: -1, label: "bad" }, result: errorResult };
    await expect(session.apply("change", {})).rejects.toThrow();
    output = { model: { count: 1, label: "valid" } };
    expect((await session.apply("change", {})).result).toEqual({ content: [] });
    expect(session.revision).toBe(1);
    await session.abort();
  });

  it.each(["arguments", "result", "metadata"] as const)(
    "TC-05: enforces exact UTF-8 768 KiB budget for %s",
    async (location) => {
      const bytes = (value: unknown) =>
        Buffer.byteLength(JSON.stringify(value), "utf8");
      const base =
        location === "arguments"
          ? {
              images: [pixel, pixel],
              text: "多字节",
              _meta: { label: "输入" },
              pad: "",
            }
          : {
              ...imageResult(),
              ...(location === "metadata"
                ? { _meta: { pad: "", label: "多字节" } }
                : { pad: "", label: "多字节" }),
            };
      const target =
        location === "metadata" && "_meta" in base ? base._meta : base;
      if (!target) throw new Error("Missing test metadata");
      const padded = {
        ...base,
        ...(location === "metadata"
          ? { _meta: { ...target, pad: "x".repeat(786_432 - bytes(base)) } }
          : { pad: "x".repeat(786_432 - bytes(base)) }),
      };
      expect(bytes(padded)).toBe(786_432);
      let value: unknown = location === "arguments" ? { content: [] } : padded;
      const handler = vi.fn(() => value as CallToolResult);
      const editor = defineEditor({
        name: "budget",
        version: "1",
        model: modelSchema,
        codecs: [makeCodec()],
        queries: {
          inspect: {
            description: "Inspect",
            input: z.looseObject({}),
            execute: handler,
          },
        },
        operators: {
          change: {
            description: "Change",
            input: z.looseObject({}),
            apply: () => ({
              model: { count: 1, label: "candidate" },
              result: handler(),
            }),
          },
        },
      });
      const { session } = await createFixture({ editor });
      const args = location === "arguments" ? padded : {};
      await session.query("inspect", args);
      if (location === "arguments") {
        await session.query("inspect", {
          items: Array<string>(23_000).fill("x".repeat(31)),
        });
      }
      const over =
        location === "metadata"
          ? {
              ...padded,
              _meta: {
                ...padded._meta,
                pad: `${"pad" in padded._meta! ? String(padded._meta.pad) : ""}x`,
              },
            }
          : { ...padded, pad: `${"pad" in padded ? String(padded.pad) : ""}x` };
      expect(bytes(over)).toBe(786_433);
      if (location !== "arguments") value = over;
      const count = handler.mock.calls.length;
      await expect(
        session.query("inspect", location === "arguments" ? over : {}),
      ).rejects.toThrow("768 KiB");
      await expect(
        session.apply("change", location === "arguments" ? over : {}),
      ).rejects.toThrow("768 KiB");
      if (location === "arguments")
        expect(handler).toHaveBeenCalledTimes(count);
      expect(session.revision).toBe(0);
      if (location !== "arguments") value = padded;
      await session.apply("change", args);
      expect(session.revision).toBe(1);
      await session.abort();
    },
  );

  it.each(["queued", "handler", "lifetime"] as const)(
    "TC-04/10: cancellation during %s never commits and accepted work drains before close",
    async (when) => {
      const gate = deferred();
      const started = deferred();
      const signal = new AbortController();
      let calls = 0;
      const editor = defineEditor({
        name: "cancel",
        version: "1",
        model: modelSchema,
        codecs: [makeCodec()],
        operators: {
          change: {
            description: "Change",
            input: z.object({}),
            apply: async (prev) => {
              calls++;
              started.resolve();
              await gate.promise;
              return {
                model: { ...prev, count: prev.count + 1 },
                result: imageResult(),
              };
            },
          },
        },
      });
      const { session } = await createFixture({
        editor,
        ...(when === "lifetime" ? { signal: signal.signal } : {}),
      });
      const first = session.apply(
        "change",
        {},
        when === "handler" ? signal.signal : undefined,
      );
      await started.promise;
      const second = session.apply(
        "change",
        {},
        when === "queued" ? signal.signal : undefined,
      );
      const results = Promise.allSettled([first, second]);
      signal.abort();
      const close = when === "lifetime" ? session.closed : session.close();
      await expect(session.apply("change", {})).rejects.toThrow();
      gate.resolve();
      const settled = await results;
      await close;
      if (when === "lifetime") {
        expect(settled.every((item) => item.status === "rejected")).toBe(true);
        expect(session.revision).toBe(0);
      } else {
        expect(
          settled.filter((item) => item.status === "rejected"),
        ).toHaveLength(1);
        expect(session.revision).toBe(1);
      }
      expect(calls).toBe(when === "handler" ? 2 : 1);
    },
  );
});

describe("defineEditor and supportedTypes", { tags: ["unit"] }, () => {
  it("validates declarations and derives unique exact Schema CIDs", async () => {
    const codecA = makeCodec({ type: counterType });
    const codecB = makeCodec({ type: { contentType: "text/plain" } });
    const editor = defineEditor({
      name: "multi-codec",
      version: "1.0.0",
      model: modelSchema,
      codecs: [codecA, codecB],
      views: [
        {
          name: "main",
          resourceUri: "ui://multi/main",
          entry: "resources/mcp/main.html",
        },
      ],
      queries: {
        show: {
          description: "Show",
          input: z.object({}).strict(),
          viewUri: "ui://multi/main",
          execute: (m) => ({ content: [], structuredContent: { ...m } }),
        },
      },
    });

    const types = await supportedTypes(editor);
    expect(types).toHaveLength(2);
    expect(types[0]!.typeCid).not.toBe(types[1]!.typeCid);

    // Duplicate exact type across codecs is rejected
    const dupEditor = defineEditor({
      name: "dup",
      version: "1.0.0",
      model: modelSchema,
      codecs: [codecA, makeCodec({ type: counterType })],
    });
    await expect(supportedTypes(dupEditor)).rejects.toThrow(
      "Duplicate exact type",
    );

    // Validation errors
    expect(() =>
      defineEditor({
        name: " ",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
      }),
    ).toThrow("Editor name must not be empty");

    expect(() =>
      defineEditor({
        name: "x",
        version: "",
        model: modelSchema,
        codecs: [codecA],
      }),
    ).toThrow("Editor version must not be empty");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        queries: {
          save: {
            description: "reserved",
            input: z.object({}),
            execute: (m) => ({ content: [], structuredContent: { ...m } }),
          },
        },
      }),
    ).toThrow("reserved");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        queries: {
          dup_tool: {
            description: "q",
            input: z.object({}),
            execute: (m) => ({ content: [], structuredContent: { ...m } }),
          },
        },
        operators: {
          dup_tool: {
            description: "op",
            input: z.object({}),
            apply: (m) => ({ model: m }),
          },
        },
      }),
    ).toThrow("collides");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        queries: {
          q: {
            description: "q",
            input: z.object({}),
            viewUri: "ui://missing/view",
            execute: (m) => ({ content: [], structuredContent: { ...m } }),
          },
        },
      }),
    ).toThrow("undeclared viewUri");

    // View & operator validation edge cases
    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        views: [{ name: " ", resourceUri: "ui://a/b", entry: "a.html" }],
      }),
    ).toThrow("view name");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        views: [{ name: "v", resourceUri: "ui://a/b", entry: " " }],
      }),
    ).toThrow("entry");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        views: [
          {
            name: "v",
            resourceUri: "https://bad" as `ui://${string}`,
            entry: "a.html",
          },
        ],
      }),
    ).toThrow('must start with "ui://"');

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        views: [{ name: "v", resourceUri: "ui://bad uri", entry: "a.html" }],
      }),
    ).toThrow("whitespace");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        views: [{ name: "v", resourceUri: "ui:///slash", entry: "a.html" }],
      }),
    ).toThrow("host/path");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        views: [
          { name: "v1", resourceUri: "ui://a/1", entry: "a.html" },
          { name: "v1", resourceUri: "ui://a/2", entry: "b.html" },
        ],
      }),
    ).toThrow("Duplicate editor view name");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        views: [
          { name: "v1", resourceUri: "ui://a/1", entry: "a.html" },
          { name: "v2", resourceUri: "ui://a/1", entry: "b.html" },
        ],
      }),
    ).toThrow("Duplicate editor view resourceUri");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        queries: {
          " ": {
            description: "q",
            input: z.object({}),
            execute: (m) => ({ content: [], structuredContent: { ...m } }),
          },
        },
      }),
    ).toThrow("query name");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        operators: {
          " ": {
            description: "o",
            input: z.object({}),
            apply: (m) => ({ model: m }),
          },
        },
      }),
    ).toThrow("operator name");

    expect(() =>
      defineEditor({
        name: "x",
        version: "1.0.0",
        model: modelSchema,
        codecs: [codecA],
        operators: {
          close: {
            description: "o",
            input: z.object({}),
            apply: (m) => ({ model: m }),
          },
        },
      }),
    ).toThrow("reserved");
  });
});

describe(
  "OpenSession state machine (TC-01, TC-04, TC-05)",
  { tags: ["unit"] },
  () => {
    it("runs queries on isolated copies, linearizes concurrent operators, and rolls back invalid outputs", async () => {
      const gate = deferred();
      const order: string[] = [];
      const editor = defineEditor({
        name: "serial-test",
        version: "1.0.0",
        model: modelSchema,
        codecs: [makeCodec()],
        queries: {
          peek: {
            description: "Peek",
            input: z.object({}).strict(),
            execute: (model) => {
              (model as CounterModel).count = 999;
              return { content: [], structuredContent: { seen: model.count } };
            },
          },
        },
        operators: {
          slow_add: {
            description: "Slow add",
            input: z.object({ amount: z.number().int() }).strict(),
            apply: async (prev, input) => {
              order.push(`start:${String(input.amount)}`);
              await gate.promise;
              order.push(`end:${String(input.amount)}`);
              return { model: { ...prev, count: prev.count + input.amount } };
            },
          },
          fast_add: {
            description: "Fast add",
            input: z.object({ amount: z.number().int() }).strict(),
            apply: (prev, input) => {
              order.push(`fast:${String(input.amount)}`);
              return { model: { ...prev, count: prev.count + input.amount } };
            },
          },
          invalid: {
            description: "Invalid",
            input: z.object({}).strict(),
            apply: () => ({ model: { count: -1, label: "bad" } }),
          },
        },
      });

      const { session, save } = await createFixture({ editor });
      expect(session.state().meta).toEqual({
        revision: 0,
        confirmedCid: initialCid,
        dirty: false,
        readOnly: false,
        status: "open",
        target: null,
        pendingDraft: null,
      });

      // Query does not mutate model or revision
      const peeked = await session.query("peek", {});
      expect(peeked).toEqual({ content: [], structuredContent: { seen: 999 } });
      expect(session.model.count).toBe(0);
      expect(session.revision).toBe(0);
      expect(session.dirty).toBe(false);

      // Concurrent operators execute serially
      const p1 = session.apply("slow_add", { amount: 2 });
      const p2 = session.apply("fast_add", { amount: 3 });
      gate.resolve();
      const [s1, s2] = await Promise.all([p1, p2]);
      expect(order).toEqual(["start:2", "end:2", "fast:3"]);
      expect(s1.state.meta.revision).toBe(1);
      expect(s2.state.meta.revision).toBe(2);
      expect(s2.state.model.count).toBe(5);
      expect(s2.state.meta.dirty).toBe(true);
      expect(save).not.toHaveBeenCalled();

      // Invalid operator output is rejected and leaves state intact
      await expect(session.apply("invalid", {})).rejects.toThrow();
      expect(session.model.count).toBe(5);
      expect(session.revision).toBe(2);
    });

    it("enforces read-only codec restrictions", async () => {
      const roEditor = defineEditor({
        name: "ro-editor",
        version: "1.0.0",
        model: modelSchema,
        codecs: [makeCodec({ writable: false })],
        queries: {
          summary: {
            description: "Summary",
            input: z.object({}).strict(),
            execute: (m) => ({ content: [{ type: "text", text: m.label }] }),
          },
        },
        operators: {
          increment: {
            description: "Inc",
            input: z.object({ amount: z.number().int() }).strict(),
            apply: (prev, input) => ({
              model: { ...prev, count: prev.count + input.amount },
            }),
          },
        },
      });

      const { session } = await createFixture({ editor: roEditor });
      expect(session.readOnly).toBe(true);
      expect(await session.query("summary", {})).toEqual({
        content: [{ type: "text", text: "original" }],
      });
      await expect(session.apply("increment", { amount: 1 })).rejects.toThrow(
        "Read-only",
      );
      await expect(session.save()).rejects.toThrow("Read-only");
    });

    it("TC-05: close() submits confirmedCid without implicitly serializing dirty edits", async () => {
      // Sub-case A: never saved, no edits
      const fixA = await createFixture();
      const outcomeA = await fixA.session.close();
      expect(outcomeA).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 0,
      });
      expect(fixA.submit).toHaveBeenCalledTimes(1);
      expect(fixA.submit.mock.calls[0]?.[0]).toBe(initialCid);
      expect(fixA.save).not.toHaveBeenCalled();

      // Sub-case B: never saved, dirty edits -> submits inputCid without calling codec.save/deriveBundle
      const fixB = await createFixture();
      await fixB.session.apply("increment", { amount: 1 });
      await fixB.session.apply("increment", { amount: 2 });
      expect(fixB.session.dirty).toBe(true);
      const outcomeB = await fixB.session.close();
      expect(outcomeB).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 2,
      });
      expect(fixB.save).not.toHaveBeenCalled();
      expect(fixB.submit).toHaveBeenCalledTimes(1);
      expect(fixB.submit.mock.calls[0]?.[0]).toBe(initialCid);

      // Sub-case C: multiple saves then dirty edit -> submits last confirmedCid
      const fixC = await createFixture();
      await fixC.session.apply("increment", { amount: 1 });
      const cp1 = await fixC.session.save();
      expect(cp1.status).toBe("saved");
      await fixC.session.apply("increment", { amount: 1 });
      const cp2 = await fixC.session.save();
      expect(cp2.status).toBe("saved");
      if (cp2.status !== "saved") throw new Error("expected saved");
      await fixC.session.apply("increment", { amount: 1 });
      expect(fixC.session.dirty).toBe(true);
      const outcomeC = await fixC.session.close();
      expect(outcomeC).toEqual({
        status: "closed",
        bundleCid: cp2.bundleCid,
        revision: 3,
      });
      expect(fixC.submit).toHaveBeenCalledTimes(1);
      expect(fixC.submit.mock.calls[0]?.[0]).toBe(cp2.bundleCid);
    });

    it("supports internal suspendAndClose (dirty draft export), restoreDraft, and discardDraft", async () => {
      // 1. suspendAndClose on dirty session exports draft and still submits confirmedCid
      const fix1 = await createFixture({ withDraftHost: true });
      await fix1.session.apply("increment", { amount: 5 });
      const outcome = await fix1.session.suspendAndClose();
      expect(outcome).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 1,
      });
      expect(fix1.saveOpenDraft).toHaveBeenCalledTimes(1);
      expect(fix1.saveOpenDraft.mock.calls[0]?.[0]).toMatchObject({
        baseCid: initialCid,
        draftCid: "bafy-derived-1",
        revision: 1,
      });
      expect(fix1.submit).toHaveBeenCalledTimes(1);
      expect(fix1.submit.mock.calls[0]?.[0]).toBe(initialCid);

      // 2. suspendAndClose on clean session does NOT export draft
      const fix2 = await createFixture({ withDraftHost: true });
      await fix2.session.suspendAndClose();
      expect(fix2.saveOpenDraft).not.toHaveBeenCalled();
      expect(fix2.submit).toHaveBeenCalledTimes(1);
      expect(fix2.submit.mock.calls[0]?.[0]).toBe(initialCid);

      // 3. restoreDraft loads pendingDraft via codec.load, keeps confirmedCid === inputCid, sets dirty === true
      const pendingDraft: OpenPendingDraft = {
        baseCid: initialCid,
        draftCid: draftCidFixture,
        remoteCid: initialCid,
        updatedAt: "2026-12-13T00:00:00.000Z",
      };
      const fix3 = await createFixture({
        pendingDraft,
        draftValue: { count: 99, label: "restored" },
        withDraftHost: true,
      });
      expect(fix3.session.pendingDraft).toEqual(pendingDraft);
      const restored = await fix3.session.restoreDraft();
      expect(restored.model).toEqual({ count: 99, label: "restored" });
      expect(restored.meta.revision).toBe(1);
      expect(restored.meta.confirmedCid).toBe(initialCid);
      expect(restored.meta.dirty).toBe(true);
      expect(restored.meta.pendingDraft).toBeNull();

      // 4. discardDraft clears pendingDraft and invokes clearOpenDraft
      const fix4 = await createFixture({
        pendingDraft,
        withDraftHost: true,
      });
      const afterDiscard = await fix4.session.discardDraft();
      expect(afterDiscard.meta.pendingDraft).toBeNull();
      expect(afterDiscard.meta.dirty).toBe(false);
      expect(fix4.clearOpenDraft).toHaveBeenCalledTimes(1);

      // 5. close() (non-suspend) clears local draft before submitting confirmedCid,
      //    while suspendAndClose() preserves/saves draft without calling clearOpenDraft()
      const fix5 = await createFixture({
        pendingDraft,
        withDraftHost: true,
      });
      expect(fix5.session.pendingDraft).toEqual(pendingDraft);
      const closeOutcome = await fix5.session.close();
      expect(closeOutcome).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 0,
      });
      expect(fix5.clearOpenDraft).toHaveBeenCalledTimes(1);
      expect(fix5.saveOpenDraft).not.toHaveBeenCalled();
      expect(fix5.session.pendingDraft).toBeNull();
      expect(fix5.submit).toHaveBeenCalledTimes(1);
      expect(fix5.submit.mock.calls[0]?.[0]).toBe(initialCid);

      // Best-effort clearOpenDraft failure during close() must not block normal close
      const fix6 = await createFixture({
        pendingDraft,
        withDraftHost: true,
      });
      fix6.clearOpenDraft.mockRejectedValueOnce(new Error("disk busy"));
      const closeAfterFailure = await fix6.session.close();
      expect(closeAfterFailure).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 0,
      });
      expect(fix6.clearOpenDraft).toHaveBeenCalledTimes(1);
      expect(fix6.submit).toHaveBeenCalledTimes(1);

      // suspendAndClose() must NOT invoke clearOpenDraft()
      expect(fix1.clearOpenDraft).not.toHaveBeenCalled();
      expect(fix2.clearOpenDraft).not.toHaveBeenCalled();
    });

    it("rejects codec save attempts that overwrite manifest/type or fail roundtrip", async () => {
      const badPatchEditor = defineEditor({
        name: "bad-patch",
        version: "1.0.0",
        model: modelSchema,
        codecs: [
          makeCodec({
            save: () => ({
              ".bundle.yaml": new TextEncoder().encode("hijack"),
            }),
          }),
        ],
        operators: {
          inc: {
            description: "Inc",
            input: z.object({}).strict(),
            apply: (prev) => ({ model: { ...prev, count: prev.count + 1 } }),
          },
        },
      });
      const fix1 = await createFixture({ editor: badPatchEditor });
      await fix1.session.apply("inc", {});
      await expect(fix1.session.save()).rejects.toThrow("Bundle metadata");

      const lossyEditor = defineEditor({
        name: "lossy",
        version: "1.0.0",
        model: modelSchema,
        codecs: [
          makeCodec({
            save: (_model, { bundle }) => ({
              [bundle.manifest.entry]: toBytes({ count: 0, label: "lost" }),
            }),
          }),
        ],
        operators: {
          inc: {
            description: "Inc",
            input: z.object({}).strict(),
            apply: (prev) => ({ model: { ...prev, count: prev.count + 1 } }),
          },
        },
      });
      const fix2 = await createFixture({ editor: lossyEditor });
      await fix2.session.apply("inc", {});
      await expect(fix2.session.save()).rejects.toThrow("cannot preserve");
    });

    it("handles session edge cases: unknown query/operator, subscriber isolation, idempotent close/abort, and startup validation", async () => {
      const fix = await createFixture();
      const badListener = vi.fn(() => {
        throw new Error("listener-err");
      });
      const goodListener = vi.fn();
      const unsubBad = fix.session.subscribe(badListener);
      fix.session.subscribe(goodListener);

      await fix.session.apply("increment", { amount: 1 });
      expect(badListener).toHaveBeenCalledTimes(1);
      expect(goodListener).toHaveBeenCalledTimes(1);
      unsubBad();

      // No-op operator (same model) does not increment revision
      await fix.session.apply("increment", { amount: 0 });
      expect(fix.session.revision).toBe(1);

      await expect(fix.session.query("nope", {})).rejects.toThrow(
        "Unknown query",
      );
      await expect(fix.session.apply("nope", {})).rejects.toThrow(
        "Unknown operator",
      );
      await expect(fix.session.restoreDraft()).rejects.toThrow(
        "No pending draft",
      );

      // Idempotent close
      const [c1, c2] = await Promise.all([
        fix.session.close(),
        fix.session.close(),
      ]);
      expect(c1).toEqual(c2);
      expect(await fix.session.close()).toEqual(c1);
      await expect(fix.session.query("summary", {})).rejects.toThrow("closed");

      // Abort and idempotent abort
      const fixAbort = await createFixture();
      const a1 = await fixAbort.session.abort();
      expect(a1).toEqual({ status: "aborted" });
      expect(await fixAbort.session.abort()).toEqual({ status: "aborted" });
      await expect(fixAbort.session.close()).rejects.toThrow("aborted");

      // Submit error is retryable (returns to open)
      const fixRetry = await createFixture();
      fixRetry.submit.mockRejectedValueOnce(new Error("transient-submit"));
      await expect(fixRetry.session.close()).rejects.toThrow(
        "transient-submit",
      );
      expect(fixRetry.session.status).toBe("open");
      expect((await fixRetry.session.close()).status).toBe("closed");

      // Startup validation errors
      const bundle = await fix.storage.open(initialCid, {});
      await expect(
        createOpenSession({
          editor: fix.editor,
          bundleCid: initialCid,
          storage: {
            ...fix.storage,
            open: () => Promise.resolve({ ...bundle, cid: "other" }),
          },
        }),
      ).rejects.toThrow("different input");
      await expect(
        createOpenSession({
          editor: fix.editor,
          bundleCid: initialCid,
          storage: {
            ...fix.storage,
            open: () => Promise.resolve({ ...bundle, typeCid: "wrong" }),
          },
        }),
      ).rejects.toThrow("full definition");
      const unknownType = { contentType: "image/png" };
      await expect(
        createOpenSession({
          editor: fix.editor,
          bundleCid: initialCid,
          storage: {
            ...fix.storage,
            open: async () => ({
              ...bundle,
              type: unknownType,
              typeCid: (await encodeSchema(unknownType)).cid.toString(),
            }),
          },
        }),
      ).rejects.toThrow("Unsupported exact type");
    });
  },
);

describe(
  "OpenSession.negotiateShutdown (TC-07, TC-08, TC-09, TC-10, TC-11)",
  { tags: ["unit"] },
  () => {
    it("TC-07: cleanly closes read-only viewer, clean editor, and preserves unresolved pendingDraft", async () => {
      expectTypeOf<OpenShutdownNegotiationOutcome>().toEqualTypeOf<OpenSessionShutdownResult>();

      // 1. Read-only Viewer
      const viewerFix = await createFixture({
        readOnly: true,
        withDraftHost: true,
      });
      const viewerRes = await viewerFix.session.negotiateShutdown();
      expect(viewerRes).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 0,
        draftSuspended: false,
      });
      expect(viewerFix.submit).toHaveBeenCalledTimes(1);
      expect(viewerFix.submit.mock.calls[0]?.[0]).toBe(initialCid);
      expect(viewerFix.saveOpenDraft).not.toHaveBeenCalled();
      expect(viewerFix.clearOpenDraft).not.toHaveBeenCalled();

      // 2. Clean Editor after confirmed save()
      const cleanFix = await createFixture({ withDraftHost: true });
      await cleanFix.session.apply("increment", { amount: 3 });
      const saved = await cleanFix.session.save();
      expect(saved.status).toBe("saved");
      if (saved.status !== "saved") throw new Error("expected saved");
      expect(cleanFix.session.dirty).toBe(false);
      cleanFix.save.mockClear();

      const cleanRes = await cleanFix.session.negotiateShutdown();
      expect(cleanRes).toEqual({
        status: "closed",
        bundleCid: saved.bundleCid,
        revision: 1,
        draftSuspended: false,
      });
      expect(cleanFix.submit).toHaveBeenCalledTimes(1);
      expect(cleanFix.submit.mock.calls[0]?.[0]).toBe(saved.bundleCid);
      expect(cleanFix.save).not.toHaveBeenCalled();
      expect(cleanFix.saveOpenDraft).not.toHaveBeenCalled();
      expect(cleanFix.clearOpenDraft).not.toHaveBeenCalled();

      // Idempotent call after already closed
      expect(await cleanFix.session.negotiateShutdown()).toEqual(cleanRes);

      // 3. Clean Editor with unresolved pendingDraft -> clearOpenDraft strictly 0 calls
      const pendingDraft: OpenPendingDraft = {
        baseCid: initialCid,
        draftCid: draftCidFixture,
        remoteCid: initialCid,
        updatedAt: "2026-12-14T15:00:00.000Z",
      };
      const pendingFix = await createFixture({
        pendingDraft,
        withDraftHost: true,
      });
      expect(pendingFix.session.dirty).toBe(false);
      expect(pendingFix.session.pendingDraft).toEqual(pendingDraft);

      const pendingRes = await pendingFix.session.negotiateShutdown();
      expect(pendingRes).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 0,
        draftSuspended: false,
      });
      expect(pendingFix.submit).toHaveBeenCalledTimes(1);
      expect(pendingFix.submit.mock.calls[0]?.[0]).toBe(initialCid);
      expect(pendingFix.clearOpenDraft).toHaveBeenCalledTimes(0);
      expect(pendingFix.saveOpenDraft).toHaveBeenCalledTimes(0);
    });

    it("TC-08: hot-exits dirty editor via saveOpenDraft and submits confirmedCid without touching target", async () => {
      const typeCid = (await encodeSchema(counterType)).cid.toString();
      const saveOpenTarget = vi.fn();
      const saveOpenDraft = vi.fn<NonNullable<OpenStorage["saveOpenDraft"]>>(
        () =>
          Promise.resolve({
            status: "saved" as const,
            draftPath: "ipab://local/.ipab/drafts/cids/hot-exit",
          }),
      );
      const clearOpenDraft = vi.fn(async () => {});
      const submit = vi.fn<OpenStorage["submit"]>(async () => {});
      const bundles = new Map<string, Uint8Array>([
        [initialCid, toBytes(initialModel)],
      ]);

      const storage: OpenStorage = {
        open(bundleCid) {
          const data = bundles.get(bundleCid);
          if (!data) return Promise.reject(new Error(`Missing ${bundleCid}`));
          return Promise.resolve({
            cid: bundleCid,
            typeCid,
            type: counterType,
            manifest: {
              title: "Counter",
              description: "",
              entry: "entry.json",
              type: "type.json",
            },
            files: [".bundle.yaml", "type.json", "entry.json"],
            readFile: () => Promise.resolve(ReadableStream.from([data])),
          });
        },
        save({ files }) {
          bundles.set(draftCidFixture, files["entry.json"]!);
          return Promise.resolve(draftCidFixture);
        },
        submit,
        getOpenTarget: () =>
          Promise.resolve({
            uri: "ipab://local/counters/c.json",
            writable: true,
            baseCid: initialCid,
          }),
        saveOpenTarget,
        saveOpenDraft,
        clearOpenDraft,
      };

      const editor = defineEditor({
        name: "hot-exit-editor",
        version: "1.0.0",
        model: modelSchema,
        codecs: [makeCodec()],
        operators: {
          increment: {
            description: "Inc",
            input: z.object({ amount: z.number().int() }).strict(),
            apply: (prev, input) => ({
              model: { ...prev, count: prev.count + input.amount },
            }),
          },
        },
      });

      const session = await createOpenSession({
        editor,
        bundleCid: initialCid,
        storage,
      });

      await session.apply("increment", { amount: 7 });
      expect(session.dirty).toBe(true);

      const res = await session.negotiateShutdown();
      expect(res).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 1,
        draftSuspended: true,
      });
      expect(saveOpenDraft).toHaveBeenCalledTimes(1);
      expect(saveOpenDraft.mock.calls[0]?.[0]).toMatchObject({
        baseCid: initialCid,
        draftCid: draftCidFixture,
        revision: 1,
      });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[0]).toBe(initialCid);
      expect(submit.mock.calls[0]?.[0]).not.toBe(draftCidFixture);
      expect(saveOpenTarget).toHaveBeenCalledTimes(0);
      expect(clearOpenDraft).toHaveBeenCalledTimes(0);
      expect(await session.negotiateShutdown()).toEqual(res);
    });

    it("TC-09: safely rejects and rolls back when draft persistence is missing or fails", async () => {
      // Scenario 1: storage.saveOpenDraft is undefined
      const fixNoDraft = await createFixture({ withDraftHost: false });
      await fixNoDraft.session.apply("increment", { amount: 2 });
      const resNoDraft = await fixNoDraft.session.negotiateShutdown();
      expect(resNoDraft).toEqual({
        status: "rejected",
        code: "UNSAVED_CHANGES",
        reason:
          "存在未保存修改且当前运行环境不支持本机草稿暂存；请回到应用内显式保存或放弃修改后再关闭。",
      });
      expect(fixNoDraft.submit).toHaveBeenCalledTimes(0);
      expect(fixNoDraft.session.status).toBe("open");
      expect(fixNoDraft.session.dirty).toBe(true);
      expect(fixNoDraft.session.model.count).toBe(2);
      await fixNoDraft.session.apply("increment", { amount: 1 });
      expect(fixNoDraft.session.model.count).toBe(3);

      // Scenario 2: codec.save becomes undefined
      const mutableCodec: BundleCodec<CounterModel> = {
        ...makeCodec(),
      };
      const mutableEditor: EditorDefinition<CounterModel> = {
        name: "mutable-codec-editor",
        version: "1.0.0",
        model: modelSchema,
        codecs: [mutableCodec],
        operators: {
          increment: {
            description: "Inc",
            input: z.object({ amount: z.number().int() }).strict(),
            apply: (prev, input: { readonly amount: number }) => ({
              model: { ...prev, count: prev.count + input.amount },
            }),
          },
        },
      };
      const fixNoCodecSave = await createFixture({
        editor: mutableEditor,
        withDraftHost: true,
      });
      await fixNoCodecSave.session.apply("increment", { amount: 4 });
      Reflect.deleteProperty(mutableCodec, "save");
      const resNoCodecSave = await fixNoCodecSave.session.negotiateShutdown();
      expect(resNoCodecSave).toEqual({
        status: "rejected",
        code: "UNSAVED_CHANGES",
        reason:
          "存在未保存修改且当前运行环境不支持本机草稿暂存；请回到应用内显式保存或放弃修改后再关闭。",
      });
      expect(fixNoCodecSave.submit).toHaveBeenCalledTimes(0);
      expect(fixNoCodecSave.session.status).toBe("open");
      expect(fixNoCodecSave.session.dirty).toBe(true);
      await fixNoCodecSave.session.apply("increment", { amount: 1 });
      expect(fixNoCodecSave.session.model.count).toBe(5);

      // Scenario 3A: storage.saveOpenDraft throws IpabAbiError("OPERATION_FAILED", "draftTarget is null")
      const fixDraftFail = await createFixture({ withDraftHost: true });
      await fixDraftFail.session.apply("increment", { amount: 9 });
      fixDraftFail.saveOpenDraft.mockRejectedValueOnce(
        new IpabAbiError("OPERATION_FAILED", "draftTarget is null"),
      );
      const resDraftFail = await fixDraftFail.session.negotiateShutdown();
      expect(resDraftFail.status).toBe("rejected");
      if (resDraftFail.status !== "rejected") {
        throw new Error("expected rejected");
      }
      expect(resDraftFail.code).toBe("DRAFT_SAVE_FAILED");
      expect(resDraftFail.reason).toContain("draftTarget is null");
      expect(fixDraftFail.submit).toHaveBeenCalledTimes(0);
      expect(fixDraftFail.session.status).toBe("open");
      expect(fixDraftFail.session.dirty).toBe(true);
      expect(fixDraftFail.session.model.count).toBe(9);
      await fixDraftFail.session.apply("increment", { amount: 1 });
      expect(fixDraftFail.session.model.count).toBe(10);

      // Scenario 3B: codec.save throws and non-Error fallback formatting
      const failingCodecEditor = defineEditor({
        name: "failing-codec-editor",
        version: "1.0.0",
        model: modelSchema,
        codecs: [
          makeCodec({
            save: () => {
              throw new IpabAbiError("OPERATION_FAILED", "draftTarget is null");
            },
          }),
        ],
        operators: {
          increment: {
            description: "Inc",
            input: z.object({ amount: z.number().int() }).strict(),
            apply: (prev, input) => ({
              model: { ...prev, count: prev.count + input.amount },
            }),
          },
        },
      });
      const fixCodecFail = await createFixture({
        editor: failingCodecEditor,
        withDraftHost: true,
      });
      await fixCodecFail.session.apply("increment", { amount: 3 });
      const resCodecFail = await fixCodecFail.session.negotiateShutdown();
      expect(resCodecFail.status).toBe("rejected");
      if (resCodecFail.status !== "rejected") {
        throw new Error("expected rejected");
      }
      expect(resCodecFail.code).toBe("DRAFT_SAVE_FAILED");
      expect(resCodecFail.reason).toContain("draftTarget is null");
      expect(fixCodecFail.submit).toHaveBeenCalledTimes(0);
      expect(fixCodecFail.session.status).toBe("open");
      expect(fixCodecFail.session.dirty).toBe(true);

      // Non-Error string & unknown rejection formatting
      fixDraftFail.saveOpenDraft.mockRejectedValueOnce("disk-readonly");
      const resStrFail = await fixDraftFail.session.negotiateShutdown();
      expect(resStrFail).toMatchObject({
        status: "rejected",
        code: "DRAFT_SAVE_FAILED",
      });
      if (resStrFail.status === "rejected") {
        expect(resStrFail.reason).toContain("disk-readonly");
      }
      fixDraftFail.saveOpenDraft.mockRejectedValueOnce(null);
      const resNullFail = await fixDraftFail.session.negotiateShutdown();
      expect(resNullFail).toMatchObject({
        status: "rejected",
        code: "DRAFT_SAVE_FAILED",
      });
      if (resNullFail.status === "rejected") {
        expect(resNullFail.reason).toContain("未知错误");
      }
    });

    it("TC-10: serializes negotiateShutdown strictly after concurrent apply(), save(), and CAS-conflicting save()", async () => {
      // Scenario 1: concurrent apply() -> negotiateShutdown() (no TOCTOU loss)
      const applyGate = deferred();
      const applyStarted = deferred();
      const order1: string[] = [];
      const editor1 = defineEditor({
        name: "concurrent-apply",
        version: "1.0.0",
        model: modelSchema,
        codecs: [makeCodec()],
        operators: {
          slow_edit: {
            description: "Slow edit",
            input: z.object({ label: z.string() }).strict(),
            apply: async (prev, input) => {
              order1.push("apply:start");
              applyStarted.resolve();
              await applyGate.promise;
              order1.push("apply:end");
              return { model: { ...prev, label: input.label } };
            },
          },
        },
      });
      const fix1 = await createFixture({
        editor: editor1,
        withDraftHost: true,
      });
      fix1.saveOpenDraft.mockImplementationOnce(() => {
        order1.push("saveOpenDraft");
        return Promise.resolve({ status: "saved", draftPath: "draft://1" });
      });
      fix1.submit.mockImplementationOnce(() => {
        order1.push("submit");
        return Promise.resolve();
      });

      expect(fix1.session.dirty).toBe(false);
      const applyPromise = fix1.session.apply("slow_edit", {
        label: "change-A",
      });
      await applyStarted.promise;
      // Still clean at the instant negotiateShutdown() is called!
      expect(fix1.session.dirty).toBe(false);
      const shutdownPromise1 = fix1.session.negotiateShutdown();
      applyGate.resolve();
      const [, res1] = await Promise.all([applyPromise, shutdownPromise1]);
      expect(order1).toEqual([
        "apply:start",
        "apply:end",
        "saveOpenDraft",
        "submit",
      ]);
      expect(res1).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 1,
        draftSuspended: true,
      });
      expect(fix1.saveOpenDraft).toHaveBeenCalledTimes(1);
      expect(fix1.submit.mock.calls[0]?.[0]).toBe(initialCid);

      // Scenario 2: concurrent save() succeeds -> negotiateShutdown() submits new confirmedCid cleanly
      const saveGate = deferred();
      const saveStarted = deferred();
      const fix2 = await createFixture({ withDraftHost: true });
      await fix2.session.apply("increment", { amount: 5 });
      const origSave = fix2.save.getMockImplementation()!;
      fix2.save.mockImplementationOnce(async (args) => {
        saveStarted.resolve();
        await saveGate.promise;
        return origSave(args);
      });

      const savePromise2 = fix2.session.save();
      await saveStarted.promise;
      const shutdownPromise2 = fix2.session.negotiateShutdown();
      saveGate.resolve();
      const [saveRes2, shutdownRes2] = await Promise.all([
        savePromise2,
        shutdownPromise2,
      ]);
      expect(saveRes2.status).toBe("saved");
      if (saveRes2.status !== "saved") throw new Error("expected saved");
      expect(shutdownRes2).toEqual({
        status: "closed",
        bundleCid: saveRes2.bundleCid,
        revision: 1,
        draftSuspended: false,
      });
      expect(fix2.saveOpenDraft).not.toHaveBeenCalled();
      expect(fix2.submit).toHaveBeenCalledTimes(1);
      expect(fix2.submit.mock.calls[0]?.[0]).toBe(saveRes2.bundleCid);

      // Scenario 3: concurrent save() CAS conflict / reject -> queue does not deadlock,
      // negotiateShutdown() suspends conflicting local edit to draft and submits old confirmedCid
      const typeCid = (await encodeSchema(counterType)).cid.toString();
      const conflictGate = deferred();
      const conflictStarted = deferred();
      const bundles3 = new Map<string, Uint8Array>([
        [initialCid, toBytes(initialModel)],
      ]);
      let seq3 = 0;
      const saveOpenTarget3 = vi.fn(async () => {
        conflictStarted.resolve();
        await conflictGate.promise;
        throw new Error("CAS conflict: remote advanced");
      });
      const saveOpenDraft3 = vi.fn<NonNullable<OpenStorage["saveOpenDraft"]>>(
        () =>
          Promise.resolve({
            status: "saved" as const,
            draftPath: "draft://cas-conflict",
          }),
      );
      const submit3 = vi.fn<OpenStorage["submit"]>(async () => {});
      const storage3: OpenStorage = {
        open(bundleCid) {
          const data = bundles3.get(bundleCid);
          if (!data) return Promise.reject(new Error(`Missing ${bundleCid}`));
          return Promise.resolve({
            cid: bundleCid,
            typeCid,
            type: counterType,
            manifest: {
              title: "Counter",
              description: "",
              entry: "entry.json",
              type: "type.json",
            },
            files: [".bundle.yaml", "type.json", "entry.json"],
            readFile: () => Promise.resolve(ReadableStream.from([data])),
          });
        },
        save({ files }) {
          const nextCid = `bafy-cas-${String(++seq3)}`;
          bundles3.set(nextCid, files["entry.json"]!);
          return Promise.resolve(nextCid);
        },
        submit: submit3,
        getOpenTarget: () =>
          Promise.resolve({
            uri: "ipab://local/counters/cas.json",
            writable: true,
            baseCid: initialCid,
          }),
        saveOpenTarget: saveOpenTarget3,
        saveOpenDraft: saveOpenDraft3,
      };
      const session3 = await createOpenSession({
        editor: fix2.editor,
        bundleCid: initialCid,
        storage: storage3,
      });
      await session3.apply("rename", { label: "local-conflict" });

      const failingSave = session3.save();
      await conflictStarted.promise;
      const shutdownPromise3 = session3.negotiateShutdown();
      conflictGate.resolve();

      await expect(failingSave).rejects.toThrow("CAS conflict");
      const shutdownRes3 = await shutdownPromise3;
      expect(shutdownRes3).toEqual({
        status: "closed",
        bundleCid: initialCid,
        revision: 1,
        draftSuspended: true,
      });
      expect(saveOpenDraft3).toHaveBeenCalledTimes(1);
      expect(submit3).toHaveBeenCalledTimes(1);
      expect(submit3.mock.calls[0]?.[0]).toBe(initialCid);
    });

    it("TC-11: respects signal.aborted fences before submit, handles aborted sessions, and blocks queued post-close apply", async () => {
      // Pre-aborted signal returns ABORTED immediately without mutating state
      const fixPre = await createFixture({ withDraftHost: true });
      const preAc = new AbortController();
      preAc.abort(new Error("pre-cancelled"));
      expect(
        await fixPre.session.negotiateShutdown({ signal: preAc.signal }),
      ).toMatchObject({ status: "rejected", code: "ABORTED" });
      expect(fixPre.submit).not.toHaveBeenCalled();
      expect(fixPre.session.status).toBe("open");

      // Aborted while queued behind an in-flight apply()
      const gate = deferred();
      const started = deferred();
      const slowEditor = defineEditor({
        name: "slow-abort",
        version: "1.0.0",
        model: modelSchema,
        codecs: [makeCodec()],
        operators: {
          slow: {
            description: "Slow",
            input: z.object({}).strict(),
            apply: async (prev) => {
              started.resolve();
              await gate.promise;
              return { model: { ...prev, count: prev.count + 1 } };
            },
          },
        },
      });
      const fixQueued = await createFixture({
        editor: slowEditor,
        withDraftHost: true,
      });
      const inFlight = fixQueued.session.apply("slow", {});
      await started.promise;
      const queuedAc = new AbortController();
      const queuedShutdown = fixQueued.session.negotiateShutdown({
        signal: queuedAc.signal,
      });
      queuedAc.abort(new Error("cancelled while queued"));
      gate.resolve();
      await inFlight;
      expect(await queuedShutdown).toMatchObject({
        status: "rejected",
        code: "ABORTED",
      });
      expect(fixQueued.saveOpenDraft).not.toHaveBeenCalled();
      expect(fixQueued.submit).not.toHaveBeenCalled();
      expect(fixQueued.session.status).toBe("open");

      // Aborted right as saveOpenDraft completes -> submit() MUST NOT be called, status rolls back to open
      const fixMid = await createFixture({ withDraftHost: true });
      await fixMid.session.apply("increment", { amount: 2 });
      const midAc = new AbortController();
      fixMid.saveOpenDraft.mockImplementationOnce(() => {
        midAc.abort(new Error("cancelled after saveOpenDraft"));
        return Promise.resolve({ status: "saved", draftPath: "draft://mid" });
      });
      const midRes = await fixMid.session.negotiateShutdown({
        signal: midAc.signal,
      });
      expect(midRes).toMatchObject({ status: "rejected", code: "ABORTED" });
      expect(fixMid.saveOpenDraft).toHaveBeenCalledTimes(1);
      expect(fixMid.submit).not.toHaveBeenCalled();
      expect(fixMid.session.status).toBe("open");
      expect(fixMid.session.dirty).toBe(true);

      // Aborted during deriveCurrentBundle (codec.save throws AbortError / OPERATION_ABORTED)
      const fixDeriveAbort = await createFixture({ withDraftHost: true });
      await fixDeriveAbort.session.apply("increment", { amount: 1 });
      const deriveAc = new AbortController();
      fixDeriveAbort.save.mockImplementationOnce(() => {
        deriveAc.abort();
        return Promise.reject(
          new IpabAbiError("OPERATION_ABORTED", "aborted during derive"),
        );
      });
      expect(
        await fixDeriveAbort.session.negotiateShutdown({
          signal: deriveAc.signal,
        }),
      ).toMatchObject({ status: "rejected", code: "ABORTED" });
      expect(fixDeriveAbort.session.status).toBe("open");

      // Already aborted session returns ABORTED
      await fixDeriveAbort.session.abort();
      expect(await fixDeriveAbort.session.negotiateShutdown()).toMatchObject({
        status: "rejected",
        code: "ABORTED",
      });

      // Operator queued right after negotiateShutdown is rejected once shutdown closes session
      const fixPost = await createFixture({ withDraftHost: true });
      const postShutdown = fixPost.session.negotiateShutdown();
      const postApply = fixPost.session.apply("increment", { amount: 1 });
      expect((await postShutdown).status).toBe("closed");
      await expect(postApply).rejects.toThrow("Open session is closed");
    });
  },
);
