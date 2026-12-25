import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CarReader, CarWriter } from "@ipld/car";
import { CID } from "multiformats/cid";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBundle } from "../src/authoring.js";
import { diffBundles } from "../src/bundle-diff.js";
import { writePatch } from "../src/bundle-diff-patch.js";
import { runCli } from "../src/cli.js";
import { makeBundle } from "./bundle-diff-fixture.js";

const contains = (text: string): unknown => expect.stringContaining(text);
const matches = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const partial = (value: object): unknown => expect.objectContaining(value);
const includes = (values: unknown[]): unknown => expect.arrayContaining(values);

describe("bundle diff", { tags: ["unit"] }, () => {
  let root: string;
  let base: string;
  let target: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ipab-diff-"));
    base = await makeBundle(
      join(root, "base"),
      "Old",
      {
        "nested/中文.md": "\ufeffkeep\r\nbefore",
        "rename-old": "moved\n",
        x: "old leaf\n",
        unchanged: "same",
        "to-binary": "private text",
        "old-bin": Uint8Array.of(0xff),
      },
      "version: 0\n",
    );
    target = await makeBundle(
      join(root, "target"),
      "New",
      {
        "nested/中文.md": "\ufeffkeep\r\nafter",
        "rename-new": "moved\n",
        "x/child": "new leaf\n",
        unchanged: "same",
        "to-binary": Uint8Array.of(0, 7),
        "new-bin": Uint8Array.of(27),
        empty: "",
      },
      'description: ""\n',
    );
    await mkdir(join(target, "unused"));
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  const options = (json = true, signal = new AbortController().signal) => ({
    stateDir: join(root, "missing-state"),
    env: {},
    json,
    signal,
  });

  async function cli(args: string[], json: boolean) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["bundle", "diff", ...args, ...(json ? ["--json"] : [])],
      {
        out: (x) => out.push(x),
        err: (x) => err.push(x),
        tty: false,
        confirm: () => Promise.resolve(false),
      },
      { IPAB_STATE_DIR: options().stateDir },
    );
    return { code, out, err };
  }

  const digest = (data: number[]) => ({
    bytes: data.length,
    hash: {
      algorithm: "sha256",
      value: createHash("sha256").update(Uint8Array.from(data)).digest("hex"),
    },
  });

  it("reports exact v1 groups, manifest declarations and byte-level text and binary changes", async () => {
    const output = await diffBundles(base, target, options());
    expect(await diffBundles(base, target, options())).toBe(output);
    expect(JSON.parse(output)).toEqual({
      version: 1,
      baseCid: matches(/^bafy/u),
      targetCid: matches(/^bafy/u),
      added: [
        { path: "empty", kind: "text", patch: "--- /dev/null\n+++ b/empty\n" },
        { path: "new-bin", kind: "binary", before: null, after: digest([27]) },
        {
          path: "rename-new",
          kind: "text",
          patch: "--- /dev/null\n+++ b/rename-new\n@@ -0,0 +1,1 @@\n+moved\n",
        },
        { path: "x/child", kind: "text", patch: contains("+new leaf\n") },
      ],
      removed: [
        { path: "old-bin", kind: "binary", before: digest([255]), after: null },
        {
          path: "rename-old",
          kind: "text",
          patch: "--- a/rename-old\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-moved\n",
        },
        { path: "x", kind: "text", patch: contains("-old leaf\n") },
      ],
      modified: [
        {
          path: ".bundle.yaml",
          kind: "text",
          patch: contains('+description: ""\n'),
        },
        { path: "README.md", kind: "text", patch: contains("-Old\n+New\n") },
        {
          path: "nested/中文.md",
          kind: "text",
          patch:
            "--- a/nested/中文.md\n+++ b/nested/中文.md\n@@ -1,2 +1,2 @@\n \ufeffkeep\r\n-before\n\\ No newline at end of file\n+after\n\\ No newline at end of file\n",
        },
        {
          path: "to-binary",
          kind: "binary",
          before: digest([...Buffer.from("private text")]),
          after: digest([0, 7]),
        },
      ],
      manifestChanges: [
        { field: "description", change: "added", before: null, after: "" },
        { field: "title", change: "modified", before: "Old", after: "New" },
        { field: "version", change: "removed", before: 0, after: null },
      ],
    });
    const human = await diffBundles(base, target, options(false));
    expect(human).toContain("\nD rename-old\n");
    expect(human).toContain(`2 bytes sha256:${digest([0, 7]).hash.value}`);
    expect(human).not.toContain("private text");
    expect(await diffBundles(base, base, options(false))).toMatch(
      /\nNo changes\.$/u,
    );
  });

  it("distinguishes declaration changes from YAML formatting and type-file edits", async () => {
    await writeFile(
      join(target, ".bundle.yaml"),
      'type: ".bundle-type.yaml"\n# comment\nentry: README.md\ntitle: Old\nversion: 0\n',
    );
    await writeFile(
      join(target, ".bundle-type.yaml"),
      "contentType: text/plain\n",
    );
    expect(
      JSON.parse(await diffBundles(base, target, options())),
    ).toMatchObject({
      modified: includes([
        partial({ path: ".bundle.yaml" }),
        partial({ path: ".bundle-type.yaml" }),
      ]),
      manifestChanges: [],
    });
  });

  it("reports no file changes when only an empty directory changes the root", async () => {
    const copy = join(root, "copy");
    await cp(base, copy, { recursive: true });
    await mkdir(join(copy, "empty-directory"));
    const before = await buildBundle(base, { output: join(root, "base.car") });
    const after = await buildBundle(copy, { output: join(root, "copy.car") });
    expect(before.cid).not.toBe(after.cid);
    expect(JSON.parse(await diffBundles(base, copy, options()))).toEqual({
      version: 1,
      baseCid: before.cid,
      targetCid: after.cid,
      added: [],
      removed: [],
      modified: [],
      manifestChanges: [],
    });
  });

  it("renders bidi and lone carriage returns safely for terminals without altering JSON patches", async () => {
    await writeFile(join(target, "README.md"), "x\r\u202ey\r\n");
    await writeFile(join(target, "a\u202eb.txt"), "a\n");
    const human = await diffBundles(base, target, options(false));
    expect(human).toContain("A a\\u202eb.txt");
    expect(human).toContain("+x\\u000d\\u202ey\r\n");
    expect(human).not.toContain("\u202e");
    expect(
      JSON.parse(await diffBundles(base, target, options())),
    ).toMatchObject({
      modified: includes([
        partial({ path: "README.md", patch: contains("+x\r\u202ey\r\n") }),
      ]),
    });
  });

  it("preserves surrogate pairs and CRLF across patch output chunk boundaries", async () => {
    const prefix = "x".repeat(16_382);
    const payload = `${prefix}\u{1f600}\n${prefix}\r\n`;
    await writeFile(join(target, "long-lines.txt"), payload);
    const patch = `+${prefix}\u{1f600}\n+${prefix}\r\n`;
    expect(await diffBundles(base, target, options(false))).toContain(patch);
    expect(
      JSON.parse(await diffBundles(base, target, options())),
    ).toMatchObject({
      added: includes([
        partial({ path: "long-lines.txt", patch: contains(patch) }),
      ]),
    });
  });

  it("merges touching context, splits distant hunks and falls back without dropping lines", () => {
    const old = Array.from({ length: 28 }, (_, i) => `line ${i + 1}\n`);
    const next = [...old];
    next[0] = "one\n";
    next[7] = "eight\n";
    next[25] = "twenty-six\n";
    const parts: string[] = [];
    writePatch(
      "test",
      old.join(""),
      next.join(""),
      40,
      { cells: 8_000_000 },
      (p) => parts.push(p),
    );
    expect(parts.filter((p) => p.startsWith("@@"))).toEqual([
      "@@ -1,11 +1,11 @@\n",
      "@@ -23,6 +23,6 @@\n",
    ]);
    const checkFallback = (a: string, b: string, cells: number) => {
      const parts: string[] = [];
      writePatch("test", a, b, 5_000, { cells }, (p) => parts.push(p));
      expect(parts.slice(3).join("")).toBe(
        a.replace(/^./gmu, (c) => `-${c}`) + b.replace(/^./gmu, (c) => `+${c}`),
      );
    };
    checkFallback("a\n".repeat(1_001), "b\n".repeat(1_000), 8_000_000);
    checkFallback("a\nb\nc\n", "c\nb\na\n", 8);
  });

  it("ignores unrelated CAR blocks and order but verifies both sides even at the same root", async () => {
    const output = join(root, "base.car");
    const built = await buildBundle(base, { output });
    const reader = await CarReader.fromIterable(
      (await import("node:fs")).createReadStream(output),
    );
    const blocks: { cid: CID; bytes: Uint8Array }[] = [];
    for await (const block of reader.blocks()) blocks.push(block);
    const cid = CID.parse(built.cid);
    const save = async (name: string, roots: CID[], records: typeof blocks) => {
      const path = join(root, name);
      const { writer, out } = CarWriter.create(roots);
      await Promise.all([
        (async () => {
          for (const block of records) await writer.put(block);
          await writer.close();
        })(),
        writeFile(path, out),
      ]);
      return path;
    };
    const other = await buildBundle(target, {
      output: join(root, "other.car"),
    });
    const unrelated = CID.parse(other.cid);
    const otherReader = await CarReader.fromIterable(
      (await import("node:fs")).createReadStream(other.output),
    );
    const otherBlock = (await otherReader.get(unrelated))!;
    const reordered = await save(
      "reordered.car",
      [cid],
      [otherBlock, ...[...blocks].reverse()],
    );
    expect(JSON.parse(await diffBundles(base, reordered, options()))).toEqual({
      version: 1,
      baseCid: built.cid,
      targetCid: built.cid,
      added: [],
      removed: [],
      modified: [],
      manifestChanges: [],
    });
    const missing = await save(
      "missing.car",
      [cid],
      blocks.filter((b) => b.cid.equals(cid)),
    );
    const multi = await save("multi.car", [cid, unrelated], blocks);
    const corrupt = await save(
      "corrupt.car",
      [cid],
      [{ cid, bytes: Uint8Array.of(1) }],
    );
    for (const [file, category] of [
      [missing, "INVALID"],
      [multi, "CAR"],
      [corrupt, "CAR"],
    ] as const)
      for (const json of [false, true]) {
        const result = await cli([base, file], json);
        expect(result.code).toBe(1);
        if (json)
          expect(result.out.map((s): unknown => JSON.parse(s))).toEqual([
            {
              error: {
                code: `BUNDLE_DIFF_${category}`,
                message: matches(/^target: Invalid/u),
                details: { side: "target" },
              },
            },
          ]);
        else {
          expect(result.out).toEqual([]);
          expect(result.err).toEqual([
            expect.stringMatching(/^Error: target: Invalid/u),
          ]);
        }
      }
  });

  it.each([
    ["bytes", 16],
    ["blocks", 2],
    ["files", 2],
    ["expanded", 8],
    ["lines", 1],
    ["output", 170],
  ] as const)(
    "fails instead of emitting a partial result at the %s limit",
    async (key, value) => {
      const car = await buildBundle(base, { output: join(root, "base.car") });
      for (const json of [false, true])
        await expect(
          diffBundles(car.output, target, options(json), { [key]: value }),
        ).rejects.toMatchObject({ code: "BUNDLE_DIFF_LIMIT" });
    },
  );

  it("charges repeated DAG leaves against the expanded budget and JSON escapes against stdout", async () => {
    const shared = "a".repeat(12_000);
    const source = await makeBundle(join(root, "shared"), "Shared", {
      "first.txt": shared,
      "second.txt": shared,
    });

    const built = await buildBundle(source, {
      output: join(root, "shared.car"),
    });
    expect(built.bytes).toBeLessThan(20_000);
    await expect(
      diffBundles(built.output, built.output, options(), { expanded: 20_000 }),
    ).rejects.toMatchObject({
      code: "BUNDLE_DIFF_LIMIT",
      details: { side: "base" },
    });
    await writeFile(join(target, "quotes.txt"), '\t\\ "😀"\n');
    const result = await diffBundles(base, target, options());
    const encoded = Buffer.byteLength(result);
    await expect(
      diffBundles(base, target, options(), { output: encoded }),
    ).rejects.toMatchObject({
      code: "BUNDLE_DIFF_LIMIT",
      message: "Output byte budget exceeded.",
      details: undefined,
    });
    expect(
      await diffBundles(base, target, options(), { output: encoded + 1 }),
    ).toBe(result);
  });

  it("reports both the CAR framing and per-block byte limits on the input side", async () => {
    const car = await buildBundle(base, { output: join(root, "base.car") });
    for (const [limits, message] of [
      [{ bytes: 0, blocks: 1 }, "CAR input byte budget exceeded."],
      [{ blockBytes: 1 }, "CAR block/byte budget exceeded."],
    ] as const) {
      await expect(
        diffBundles(car.output, target, options(), limits),
      ).rejects.toMatchObject({
        code: "BUNDLE_DIFF_LIMIT",
        message: `base: ${message}`,
        details: { side: "base" },
      });
    }
  });

  it("rejects links, unsupported references, wrong options and missing inputs", async () => {
    const link = join(root, "link");
    await symlink(
      target,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
    const ordinary = join(root, "plain.txt");
    await writeFile(ordinary, "not a CAR");
    for (const json of [false, true]) {
      for (const input of [
        "ipab://local/foo",
        "ipfs://x",
        "file:///tmp/x",
        "name:x",
        "builtin://schema/foo",
        "\\\\server\\share",
        "  ",
        ordinary,
        link,
      ]) {
        const result = await cli([base, input], json);
        expect(result.code).toBe(1);
        if (json)
          expect(result.out.map((s): unknown => JSON.parse(s))).toEqual([
            {
              error: partial({
                code: "BUNDLE_DIFF_REFERENCE",
                details: { side: "target" },
              }),
            },
          ]);
        else expect(result.err[0]).toMatch(/target:.*(reference|regular)/u);
      }
      for (const args of [
        [],
        [base],
        [base, target, base],
        [base, target, "--swarm", "local"],
        [base, target, "--remote", "prod", "--state-dir", root],
      ])
        expect(await cli(args, json)).toMatchObject({ code: 2 });
      expect(await cli([base, target, "--remote", "prod"], json)).toMatchObject(
        { code: 1 },
      );
      expect(await cli([join(root, "absent"), target], json)).toMatchObject({
        code: 1,
      });
      expect(await cli([base, target, "--help"], json)).toMatchObject({
        code: 0,
        out: [
          expect.stringMatching(
            /Exit codes: 0[\s\S]*--state-dir PATH[\s\S]*--json/u,
          ),
        ],
      });
    }
    await expect(
      diffBundles("ipfs://x", "name:x", options()),
    ).rejects.toMatchObject({ details: { side: "base" } });
  });
});
