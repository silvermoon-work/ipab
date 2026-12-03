import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@ipab/bundle/data";
import { checkSpecDefinition } from "@ipab/check-spec/bundle";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertRunnableSpec,
  executeCheckFromSource,
  executeLoadedCheck,
  toResultBundleData,
  writeResultBundle,
} from "../src/server/runner.js";
import {
  bytesStream,
  loadCheckBundle,
  type CheckAppHostContext,
} from "../src/server/source.js";

const tempDirs: string[] = [];

async function makeTempCheckFolder(options: {
  spec: Record<string, unknown>;
  files?: Record<string, string>;
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-check-runner-unit-"));
  tempDirs.push(dir);
  await writeFile(
    join(dir, ".bundle.yaml"),
    JSON.stringify({
      title: "Test Check",
      entry: "check.yaml",
      type: ".bundle-type.yaml",
    }),
  );
  await writeFile(
    join(dir, ".bundle-type.yaml"),
    JSON.stringify(checkSpecDefinition),
  );
  await writeFile(join(dir, "check.yaml"), JSON.stringify(options.spec));
  for (const [rel, content] of Object.entries(options.files ?? {})) {
    const dest = join(dir, ...rel.split("/"));
    await mkdir(join(dest, ".."), { recursive: true });
    await writeFile(dest, content);
  }
  return dir;
}

function baseSpec(overrides: Record<string, unknown> = {}) {
  return {
    name: "Sample Check",
    description: "Validates sample input.",
    implementation: { entry: "impl.mjs" },
    parameter: {
      schema: {
        type: "object",
        required: ["count", "label"],
        additionalProperties: false,
        properties: {
          count: { type: "integer", minimum: 1 },
          label: { type: "string", minLength: 1 },
          flag: { type: "boolean" },
        },
      },
    },
    checkpoints: [
      {
        id: "step-one",
        title: "Step One",
        description: "First step.",
        instructions: "Check step one.",
        handler: "checkOne",
        output: {
          description: "Returns doubled count.",
          fields: [{ name: "doubled", description: "count * 2" }],
        },
        rules: [
          { code: "count-too-large", description: "Count must be <= 10." },
        ],
      },
      {
        id: "step-two",
        title: "Step Two",
        description: "Second step.",
        instructions: "Check step two.",
        handler: "checkTwo",
        output: { description: "Final verdict." },
        rules: [
          { code: "label-forbidden", description: "Label cannot be 'bad'." },
        ],
      },
    ],
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Check execution engine", { tags: ["unit"] }, () => {
  it("does not load or execute implementation.entry when loading spec for viewing", async () => {
    const folder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `throw new Error("MUST_NOT_EXECUTE_ON_VIEW");`,
      },
    });
    const loaded = await loadCheckBundle(
      { kind: "folder", folder },
      undefined,
      new AbortController().signal,
    );
    expect(loaded.spec.name).toBe("Sample Check");
    expect(loaded.spec.implementation?.entry).toBe("impl.mjs");
  });

  it("rejects execution when implementation is missing", async () => {
    const spec = baseSpec();
    delete (spec as { implementation?: unknown }).implementation;
    spec.checkpoints = spec.checkpoints.map((cp) => {
      const copy = { ...cp };
      delete (copy as { handler?: unknown }).handler;
      return copy;
    });
    const folder = await makeTempCheckFolder({ spec });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder },
        { count: 2, label: "ok" },
      ),
    ).rejects.toThrow(/missing implementation\.entry/i);
  });

  it("rejects execution when any checkpoint omits handler", async () => {
    const spec = baseSpec();
    const second = { ...spec.checkpoints[1]! };
    delete (second as { handler?: unknown }).handler;
    spec.checkpoints = [spec.checkpoints[0]!, second];
    const folder = await makeTempCheckFolder({
      spec,
      files: {
        "impl.mjs": `export function checkOne() { return { pass: true }; }`,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder },
        { count: 2, label: "ok" },
      ),
    ).rejects.toThrow(/step-two/);
  });

  it("rejects execution when a declared handler is missing or not a function", async () => {
    const folder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() { return { pass: true }; }
          export const checkTwo = "not-a-function";
        `,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder },
        { count: 2, label: "ok" },
      ),
    ).rejects.toThrow(
      /missing exported handler function.*step-two -> checkTwo/i,
    );
  });

  it("rejects invalid input JSON without coercion", async () => {
    const folder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() { return { pass: true }; }
          export function checkTwo() { return { pass: true }; }
        `,
      },
    });
    // String "2" must not be coerced to integer 2.
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder },
        { count: "2", label: "ok" },
      ),
    ).rejects.toThrow(/Invalid Check input/i);
    // Missing required field.
    await expect(
      executeCheckFromSource({ kind: "folder", folder }, { count: 2 }),
    ).rejects.toThrow(/Invalid Check input/i);
    // Extra disallowed field.
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder },
        { count: 2, label: "ok", extra: true },
      ),
    ).rejects.toThrow(/Invalid Check input/i);
  });

  it("executes all checkpoints in order and passes outputs via outputOf", async () => {
    const folder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne(input, ctx) {
            if (ctx.checkpoint.id !== "step-one") throw new Error("wrong id");
            return { pass: true, output: { doubled: input.count * 2 } };
          }
          export async function checkTwo(input, ctx) {
            if (ctx.checkpoint.id !== "step-two") throw new Error("wrong id");
            const prev = ctx.outputOf("step-one");
            if (prev.doubled !== input.count * 2) throw new Error("wrong outputOf");
            return { pass: true };
          }
        `,
      },
    });
    const { outcome } = await executeCheckFromSource(
      { kind: "folder", folder },
      { count: 3, label: "ok" },
    );
    expect(outcome).toEqual({
      pass: true,
      checkpoint: "step-two",
      passedCheckpoints: ["step-one", "step-two"],
      steps: [
        { id: "step-one", title: "Step One", pass: true },
        { id: "step-two", title: "Step Two", pass: true },
      ],
    });
    expect(toResultBundleData(outcome)).toEqual({
      check: "check",
      checkpoint: "step-two",
      pass: true,
    });
  });

  it.each(["step-one", "step-two", "unknown-step"])(
    "throws when outputOf accesses unavailable checkpoint %s",
    async (targetId) => {
      const folder = await makeTempCheckFolder({
        spec: baseSpec(),
        files: {
          "impl.mjs": `
            export function checkOne(_input, ctx) {
              ctx.outputOf(${JSON.stringify(targetId)});
              return { pass: true };
            }
            export function checkTwo() { return { pass: true }; }
          `,
        },
      });
      await expect(
        executeCheckFromSource(
          { kind: "folder", folder },
          { count: 2, label: "ok" },
        ),
      ).rejects.toThrow(/not available/i);
    },
  );

  it("stops immediately on business failure and returns validated problems", async () => {
    const folder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne(input) {
            if (input.count > 10) {
              return {
                pass: false,
                problems: [{ code: "count-too-large", context: { count: input.count } }],
              };
            }
            return { pass: true, output: { doubled: input.count * 2 } };
          }
          export function checkTwo() {
            throw new Error("MUST_NOT_RUN_AFTER_FAILURE");
          }
        `,
      },
    });
    const { outcome } = await executeCheckFromSource(
      { kind: "folder", folder },
      { count: 25, label: "ok" },
    );
    expect(outcome).toEqual({
      pass: false,
      checkpoint: "step-one",
      passedCheckpoints: [],
      problems: [{ code: "count-too-large", context: { count: 25 } }],
      steps: [
        {
          id: "step-one",
          title: "Step One",
          pass: false,
          problems: [{ code: "count-too-large", context: { count: 25 } }],
        },
      ],
    });
    expect(toResultBundleData(outcome)).toEqual({
      check: "check",
      checkpoint: "step-one",
      pass: false,
      problems: [{ code: "count-too-large", context: { count: 25 } }],
    });
  });

  it("rejects undeclared rule code, empty problems, and non-JSON/cyclic context", async () => {
    const badCodeFolder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() {
            return { pass: false, problems: [{ code: "undeclared-code", context: {} }] };
          }
          export function checkTwo() { return { pass: true }; }
        `,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder: badCodeFolder },
        { count: 2, label: "ok" },
      ),
    ).rejects.toThrow(/undeclared rule code/i);

    const emptyProblemsFolder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() { return { pass: false, problems: [] }; }
          export function checkTwo() { return { pass: true }; }
        `,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder: emptyProblemsFolder },
        { count: 2, label: "ok" },
      ),
    ).rejects.toThrow(/non-empty problems/i);

    const cyclicFolder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() {
            const c = {};
            c.self = c;
            return { pass: false, problems: [{ code: "count-too-large", context: c }] };
          }
          export function checkTwo() { return { pass: true }; }
        `,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder: cyclicFolder },
        { count: 2, label: "ok" },
      ),
    ).rejects.toThrow(/non-JSON or cyclic context/i);
  });

  it("propagates handler exceptions and AbortSignal cancellation", async () => {
    const folder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() { throw new Error("boom-from-handler"); }
          export function checkTwo() { return { pass: true }; }
        `,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder },
        { count: 2, label: "ok" },
      ),
    ).rejects.toThrow("boom-from-handler");

    const controller = new AbortController();
    controller.abort(new Error("cancelled-by-caller"));
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder },
        { count: 2, label: "ok" },
        { signal: controller.signal },
      ),
    ).rejects.toThrow("cancelled-by-caller");
  });

  it("executes a Check Bundle loaded by CID with relative helper imports and cleans up temp dir", async () => {
    const spec = baseSpec();
    const files = new Map<string, Uint8Array>([
      [
        ".bundle.yaml",
        canonicalJson({
          title: "CID Check",
          entry: "check.yaml",
          type: ".bundle-type.yaml",
        }),
      ],
      [".bundle-type.yaml", canonicalJson(checkSpecDefinition)],
      ["check.yaml", canonicalJson(spec)],
      [
        "helper.mjs",
        new TextEncoder().encode(`export function double(n) { return n * 2; }`),
      ],
      [
        "impl.mjs",
        new TextEncoder().encode(`
          import { double } from "./helper.mjs";
          export function checkOne(input) {
            return { pass: true, output: { doubled: double(input.count) } };
          }
          export function checkTwo(input, ctx) {
            if (input.label === "bad") {
              return { pass: false, problems: [{ code: "label-forbidden", context: { doubled: ctx.outputOf("step-one").doubled } }] };
            }
            return { pass: true };
          }
        `),
      ],
    ]);

    const written = new Map<string, Uint8Array>();
    const linked: { path: string; cid: string }[] = [];
    const context: CheckAppHostContext = {
      appCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      inspectBundle(reference) {
        return Promise.resolve({
          cid: reference,
          files: [...files.keys()],
        });
      },
      readFile(_rootCid, path) {
        const content = files.get(path);
        if (!content) return Promise.reject(new Error(`Missing ${path}`));
        return Promise.resolve(bytesStream(content));
      },
      output: {
        async writeFile(path, stream) {
          const chunks: Uint8Array[] = [];
          await stream.pipeTo(
            new WritableStream({
              write(part) {
                chunks.push(part);
              },
            }),
          );
          written.set(path, Buffer.concat(chunks));
          return "cid";
        },
        link(path, cid) {
          linked.push({ path, cid });
          return Promise.resolve();
        },
      },
    };

    const beforeTmp = new Set(
      (await readdir(tmpdir())).filter((name) =>
        name.startsWith("ipab-check-run-"),
      ),
    );
    const source = {
      kind: "cid" as const,
      contentCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    };
    const { outcome } = await executeCheckFromSource(
      source,
      { count: 4, label: "bad" },
      { context },
    );
    expect(outcome.pass).toBe(false);
    expect(outcome.checkpoint).toBe("step-two");
    if (!outcome.pass) {
      expect(outcome.problems).toEqual([
        { code: "label-forbidden", context: { doubled: 8 } },
      ]);
    }

    const resultData = await writeResultBundle(
      context,
      outcome,
      source,
      new AbortController().signal,
    );
    expect(resultData.pass).toBe(false);
    expect(linked).toEqual([{ path: "check", cid: source.contentCid }]);
    expect(written.has(".bundle.yaml")).toBe(true);
    expect(written.has(".bundle-type.yaml")).toBe(true);
    expect(written.has("result.json")).toBe(true);

    const afterTmp = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("ipab-check-run-") && !beforeTmp.has(name),
    );
    expect(afterTmp).toEqual([]);
  });

  it("rejects non-.mjs entry, malformed outcomes, and returns result when context.output is omitted", async () => {
    const nonMjsSpec = baseSpec();
    (nonMjsSpec as { implementation: { entry: string } }).implementation.entry =
      "impl.js";
    expect(() => assertRunnableSpec(nonMjsSpec)).toThrow(/relative \.mjs path/);

    const nonObjFolder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() { return "not-an-object"; }
          export function checkTwo() { return { pass: true }; }
        `,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder: nonObjFolder },
        { count: 1, label: "ok" },
      ),
    ).rejects.toThrow(/invalid outcome/);

    const extraPropFolder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() { return { pass: true, unexpected: 1 }; }
          export function checkTwo() { return { pass: true }; }
        `,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder: extraPropFolder },
        { count: 1, label: "ok" },
      ),
    ).rejects.toThrow(/unexpected properties/);

    const malformedProbFolder = await makeTempCheckFolder({
      spec: baseSpec(),
      files: {
        "impl.mjs": `
          export function checkOne() { return { pass: false, problems: [{ code: 123, context: {} }] }; }
          export function checkTwo() { return { pass: true }; }
        `,
      },
    });
    await expect(
      executeCheckFromSource(
        { kind: "folder", folder: malformedProbFolder },
        { count: 1, label: "ok" },
      ),
    ).rejects.toThrow(/malformed problem entry/);

    // writeResultBundle without context.output returns data directly
    const noOutputContext: CheckAppHostContext = {
      appCid: "bafyapp",
      readFile: () => Promise.reject(new Error("unused")),
    };
    const res = await writeResultBundle(
      noOutputContext,
      {
        pass: true,
        checkpoint: "step-two",
        passedCheckpoints: ["step-one", "step-two"],
        steps: [],
      },
      { kind: "folder", folder: nonObjFolder },
      new AbortController().signal,
    );
    expect(res).toEqual({
      check: "check",
      checkpoint: "step-two",
      pass: true,
    });

    // executeLoadedCheck with folder source missing snapshot throws
    await expect(
      executeLoadedCheck(
        {
          spec: baseSpec(),
          source: { kind: "folder", folder: nonObjFolder },
          readFile: () => Promise.reject(new Error("unused")),
        },
        { count: 1, label: "ok" },
      ),
    ).rejects.toThrow(/Missing folder snapshot/);

    // executeLoadedCheck with CID source whose impl.mjs is missing cleans up temp dir
    await expect(
      executeLoadedCheck(
        {
          spec: baseSpec(),
          source: { kind: "cid", contentCid: "bafy-missing-impl" },
          readFile: () => Promise.reject(new Error("impl missing")),
        },
        { count: 1, label: "ok" },
      ),
    ).rejects.toThrow(/impl missing/);
  });
});
