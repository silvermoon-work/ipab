import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  blockLength,
  createWriter,
  headerLength,
} from "@ipld/car/buffer-writer";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  buildBundle,
  deriveProtectedPreviewPaths,
  outputAvailable,
  readCar,
  scaffoldFiles,
  selectedTree,
} from "../src/authoring.js";
import { filesystemTree } from "@ipab/bundle-builder/node";
import {
  alignedRows,
  help,
  printable,
  processIO,
  shortCid,
  storageBytes,
  table,
} from "../src/cli/format.js";
import { readSupportedSchemaBlocks } from "../src/supported-schemas.js";
import {
  appDescription,
  builtinAppSchema,
  schemaAlias,
} from "../src/app-definition.js";
import {
  classifyAppReference,
  invalidAppReferenceError,
  isExplicitLocalAppPath,
  rejectBuiltinAppReference,
  validateAppName,
} from "../src/app-reference.js";
import {
  BUILTIN_NODE_APP_SCHEMA_CID,
  BUILTIN_NODE_APP_SCHEMA_URI,
  formatBuiltinSchemaUri,
  isBuiltinReference,
  isBuiltinUri,
  parseBuiltinUri,
} from "../src/builtin-uri.js";
import { builtinContent } from "../src/builtins.js";
import { readSecretStream } from "../src/config-secret.js";
import { message } from "../src/errors.js";
import {
  HostError,
  object,
  pathConflictError,
  syntax,
} from "@ipab/host-client";
import {
  prepareCliAppReference,
  resolveLocalBindingTarget,
  resolveLocalPathIfPresent,
  resolveOpenOrExecTarget,
} from "../src/local-path-resolve.js";
import {
  formalName,
  formatNameReference,
  parseNameReference,
  templateName,
} from "../src/name-reference.js";

const SAMPLE_UNIXFS_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const SAMPLE_CBOR_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

describe("CLI utility modules coverage", { tags: ["unit"] }, () => {
  it("covers builtin-uri and builtins", async () => {
    expect(isBuiltinReference(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(true);
    expect(isBuiltinReference("https://example.com")).toBe(false);
    expect(isBuiltinUri(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(true);
    expect(isBuiltinUri("builtin://app/foo")).toBe(false);
    expect(formatBuiltinSchemaUri("node-app.v1")).toBe(
      BUILTIN_NODE_APP_SCHEMA_URI,
    );
    expect(parseBuiltinUri("normal")).toBeUndefined();
    expect(parseBuiltinUri("builtin://schema/Node-App.V1")).toEqual({
      kind: "schema",
      name: "node-app.v1",
      uri: BUILTIN_NODE_APP_SCHEMA_URI,
    });
    expect(() => parseBuiltinUri("builtin://app/console")).toThrow(HostError);

    const snap = await builtinContent();
    expect(snap.blocks.has(BUILTIN_NODE_APP_SCHEMA_CID)).toBe(true);
    const snap2 = await builtinContent();
    expect(snap2).toBe(snap);
  });

  it("covers config-secret, errors, and host-error", async () => {
    async function* chunks(parts: string[]) {
      await Promise.resolve();
      for (const p of parts) yield p;
    }
    expect(await readSecretStream(chunks(["  sec", "ret\n"]))).toBe("secret");
    await expect(readSecretStream(chunks(["x".repeat(65)]))).rejects.toThrow(
      /64 bytes/,
    );

    expect(message("non-error")).toBe("Unknown operation failure.");
    expect(
      message(new Error("failed at https://user:pass@example.com/p?tok=1#h")),
    ).toBe("failed at https://example.com/p");
    expect(message(new Error("bad url http://[invalid"))).toContain(
      "[redacted URL]",
    );
    const bundleErr = Object.assign(new Error("invalid manifest"), {
      name: "ContentBundleError",
      path: ".bundle.yaml",
      pointer: "/title",
    });
    expect(message(bundleErr)).toBe(
      "invalid manifest [.bundle.yaml] at /title",
    );

    const conflict = pathConflictError("conflict", {
      path: "/a",
      expectedCid: null,
      actualCid: SAMPLE_UNIXFS_CID,
      oursCid: SAMPLE_UNIXFS_CID,
      headCid: SAMPLE_UNIXFS_CID,
      seq: 3,
    });
    expect(conflict.exitCode).toBe(3);
    expect(conflict.details?.seq).toBe(3);
    const customConflict = pathConflictError("conflict2", {
      path: "/b",
      expectedCid: null,
      actualCid: null,
      conflicts: [
        {
          path: "/b",
          expectedCid: null,
          actualCid: null,
          baseCid: null,
          oursCid: null,
          theirsCid: null,
        },
      ],
    });
    expect(customConflict.details?.conflicts).toHaveLength(1);

    expect(() => syntax("Bad arg")).toThrow(/Run ipab --help\./);
    expect(() =>
      syntax("Bad arg. Run 'ipab fs ls --help' for details."),
    ).toThrow(/Run 'ipab fs ls --help' for details\.$/);
    expect(object({ a: 1 }, "item")).toEqual({ a: 1 });
    expect(() => object([], "item")).toThrow(/Invalid item/);
  });

  it("covers name-reference and app-reference", () => {
    expect(formalName("docs/a.md")).toBe("docs/a.md");
    expect(() => formalName("builtin:foo")).toThrow(HostError);
    expect(parseNameReference("plain")).toBeUndefined();
    expect(() => parseNameReference("name:foo")).toThrow(HostError);
    expect(() => parseNameReference("ipab:invalid")).toThrow(HostError);
    expect(parseNameReference("ipab://my%20swarm/a/b%20c")).toEqual({
      swarm: "my swarm",
      name: "a/b c",
    });
    expect(parseNameReference("ipab://swarm")).toEqual({
      swarm: "swarm",
      name: "",
    });
    expect(formatNameReference("my swarm!", "a/b(1)")).toBe(
      "ipab://my%20swarm%21/a/b%281%29",
    );
    expect(templateName("my-tpl")).toBe("my-tpl");
    expect(() => templateName("ipab://s/t")).toThrow(HostError);

    expect(validateAppName("demo-app.1")).toBe("demo-app.1");
    expect(() => validateAppName("BAD")).toThrow(HostError);
    expect(() => validateAppName("a..b")).toThrow(HostError);
    expect(() => validateAppName(SAMPLE_UNIXFS_CID)).toThrow(HostError);

    expect(isExplicitLocalAppPath("./app")).toBe(true);
    expect(isExplicitLocalAppPath("foo.car")).toBe(true);
    expect(isExplicitLocalAppPath("console")).toBe(false);

    expect(classifyAppReference("   ").kind).toBe("invalid");
    expect(classifyAppReference("builtin://schema/node-app.v1").kind).toBe(
      "builtin",
    );
    expect(classifyAppReference("ipab://s/app").kind).toBe("ipab-uri");
    expect(classifyAppReference(`ipfs://${SAMPLE_UNIXFS_CID}`).kind).toBe(
      "ipfs-cid",
    );
    expect(() =>
      classifyAppReference(`ipfs://${SAMPLE_UNIXFS_CID}/sub`),
    ).toThrow(HostError);
    expect(() => classifyAppReference("ipfs://not-a-cid")).toThrow(HostError);
    expect(classifyAppReference(SAMPLE_UNIXFS_CID).kind).toBe("cid");
    expect(classifyAppReference("./local-app").kind).toBe(
      "explicit-local-path",
    );
    expect(classifyAppReference("console").kind).toBe("bare-app-name");
    expect(classifyAppReference("UPPER_INVALID!").kind).toBe("invalid");

    expect(() =>
      rejectBuiltinAppReference(BUILTIN_NODE_APP_SCHEMA_URI),
    ).toThrow(HostError);
    expect(invalidAppReferenceError("bad").code).toBe("VALIDATION_ERROR");
  });

  it("covers app-definition (builtinAppSchema, schemaAlias, appDescription)", async () => {
    const block = await builtinAppSchema();
    expect(block.cid.toString()).toBe(BUILTIN_NODE_APP_SCHEMA_CID);
    expect(schemaAlias(SAMPLE_UNIXFS_CID)).toBe(SAMPLE_UNIXFS_CID);
    expect(schemaAlias(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
      BUILTIN_NODE_APP_SCHEMA_CID,
    );
    expect(() => schemaAlias("builtin://schema/unknown.v1")).toThrow(HostError);

    const full = appDescription({
      name: "Demo",
      version: "1.2.3-rc.1+build.1",
      description: "desc",
      entry: "dist/main.js",
      author: { name: "Alice", email: "alice@example.com" },
      license: "MIT",
      icon: "icon.svg",
      supportedSchemas: "schemas.json",
      source: { cid: SAMPLE_UNIXFS_CID },
      i18n: {
        "en-US": { name: "Demo EN", description: "English" },
      },
    });
    expect(full.name).toBe("Demo");
    expect(full.author?.email).toBe("alice@example.com");

    // Validation error branches
    expect(() =>
      appDescription({ name: "A", version: "1.0.0", entry: "a.js", extra: 1 }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({ name: " ", version: "1.0.0", entry: "a.js" }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({ name: "A", version: "^1.0.0", entry: "a.js" }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({
        name: "A",
        version: "1.0.0",
        entry: "a.js",
        author: { name: "Alice", extra: 1 },
      }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({
        name: "A",
        version: "1.0.0",
        entry: "a.js",
        author: { name: "Alice", email: "bad-email" },
      }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({
        name: "A",
        version: "1.0.0",
        entry: "a.js",
        source: { cid: "not-a-cid" },
      }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({
        name: "A",
        version: "1.0.0",
        entry: "a.js",
        source: { cid: SAMPLE_CBOR_CID },
      }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({
        name: "A",
        version: "1.0.0",
        entry: "a.js",
        source: { cid: SAMPLE_UNIXFS_CID, extra: true },
      }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({
        name: "A",
        version: "1.0.0",
        entry: "a.js",
        i18n: { "not_valid_locale!!!": { name: "x" } },
      }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({
        name: "A",
        version: "1.0.0",
        entry: "a.js",
        i18n: { "en-us": { name: "x" }, "en-US": { name: "y" } },
      }),
    ).toThrow(HostError);
    expect(() =>
      appDescription({
        name: "A",
        version: "1.0.0",
        entry: "a.js",
        i18n: { en: { bad: "x" } },
      }),
    ).toThrow(HostError);
  });

  it("covers local-path-resolve helpers", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ipab-lpr-cov-"));
    try {
      const f = path.join(dir, "sample.car");
      await writeFile(f, "car", "utf8");

      await expect(
        prepareCliAppReference(BUILTIN_NODE_APP_SCHEMA_URI),
      ).rejects.toThrow(HostError);
      expect(await prepareCliAppReference(SAMPLE_UNIXFS_CID)).toEqual({
        app: SAMPLE_UNIXFS_CID,
      });
      expect(
        await prepareCliAppReference(f, { verifyExplicitPathExists: true }),
      ).toEqual({ app: f });
      await expect(
        prepareCliAppReference(path.join(dir, "nope.car"), {
          verifyExplicitPathExists: true,
        }),
      ).rejects.toThrow(/does not exist/);
      expect(await prepareCliAppReference("nonexistent-app-name")).toEqual({
        app: "nonexistent-app-name",
      });
      await expect(prepareCliAppReference("INVALID!!")).rejects.toThrow(
        HostError,
      );

      expect(await resolveLocalPathIfPresent("ipab://s/a")).toBe("ipab://s/a");
      expect(await resolveLocalPathIfPresent(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
        BUILTIN_NODE_APP_SCHEMA_URI,
      );
      expect(await resolveLocalPathIfPresent(SAMPLE_UNIXFS_CID)).toBe(
        SAMPLE_UNIXFS_CID,
      );
      expect(await resolveLocalPathIfPresent("./foo.car")).toContain("foo.car");
      expect(await resolveLocalPathIfPresent(f)).toBe(f);
      expect(await resolveLocalPathIfPresent("nonexistent-bare")).toBe(
        "nonexistent-bare",
      );

      expect(resolveLocalBindingTarget("ipfs://x")).toBe("ipfs://x");
      expect(resolveLocalBindingTarget(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
        BUILTIN_NODE_APP_SCHEMA_URI,
      );
      expect(resolveLocalBindingTarget(SAMPLE_UNIXFS_CID)).toBe(
        SAMPLE_UNIXFS_CID,
      );
      expect(resolveLocalBindingTarget("local-file")).toBe(
        path.resolve("local-file"),
      );

      expect(await resolveOpenOrExecTarget("ipab://s/a")).toBe("ipab://s/a");
      expect(await resolveOpenOrExecTarget(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
        BUILTIN_NODE_APP_SCHEMA_URI,
      );
      expect(await resolveOpenOrExecTarget(SAMPLE_UNIXFS_CID)).toBe(
        SAMPLE_UNIXFS_CID,
      );
      expect(await resolveOpenOrExecTarget(f)).toBe(f);
      await expect(
        resolveOpenOrExecTarget(path.join(dir, "missing.car")),
      ).rejects.toThrow(/does not exist/);
      expect(
        await resolveOpenOrExecTarget("/nonexistent-swarm-path", "my-swarm"),
      ).toBe("nonexistent-swarm-path");
      await expect(
        resolveOpenOrExecTarget("/nonexistent-swarm-path"),
      ).rejects.toThrow(/does not exist/);
      expect(await resolveOpenOrExecTarget("custom:uri")).toBe("custom:uri");
      await expect(
        resolveOpenOrExecTarget("nonexistent-local-target"),
      ).rejects.toThrow(/does not exist/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("covers errors.ts message formatting, cli/format.ts helpers, scaffoldFiles rollback, and supported-schemas CAR validation", async () => {
    // errors.ts: ContentBundleError with path/pointer/neither + non-Error + invalid URL
    const cbBoth = Object.assign(new Error("bad bundle"), {
      name: "ContentBundleError",
      path: "/a.json",
      pointer: "/x",
    });
    expect(message(cbBoth)).toBe("bad bundle [/a.json] at /x");
    const cbNeither = Object.assign(new Error("bad bundle"), {
      name: "ContentBundleError",
    });
    expect(message(cbNeither)).toBe("bad bundle");
    expect(message("not-an-error")).toBe("Unknown operation failure.");
    expect(
      message(new Error("failed at https://user:pass@example.com/p?q=1#h")),
    ).toBe("failed at https://example.com/p");
    expect(message(new Error("bad url https://[::1"))).toBe(
      "bad url [redacted URL]",
    );

    // cli/format.ts helpers + processIO edge branches
    expect(help("")).toContain("ipab");
    expect(() => help("no-such-cmd")).toThrow(/Unknown command/);
    expect(printable("a\tb\x7fc")).toBe("a\\tb\x7fc");
    expect(storageBytes(42)).toBe("42 bytes");
    expect(storageBytes(2500)).toContain("KB");
    expect(alignedRows([])).toEqual([]);
    expect(shortCid("short")).toBe("short");
    expect(
      shortCid("bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"),
    ).toContain("…");
    expect(table(["A"], [], "(none)")).toBe("(none)");
    expect(table(["A", "B"], [["1", "22"]], "(none)")).toContain("A");

    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const origStdinTty = Object.getOwnPropertyDescriptor(
      process.stdin,
      "isTTY",
    );
    const origStderrTty = Object.getOwnPropertyDescriptor(
      process.stderr,
      "isTTY",
    );
    const origStderrCols = Object.getOwnPropertyDescriptor(
      process.stderr,
      "columns",
    );
    try {
      processIO.out("hello");
      await processIO.outBytes?.(new Uint8Array([1, 2]));
      stdoutSpy.mockImplementationOnce(() => false);
      const drainP = processIO.outBytes?.(new Uint8Array([3]));
      process.stdout.emit("drain");
      await drainP;

      Object.defineProperty(process.stderr, "isTTY", {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stderr, "columns", {
        value: 40,
        configurable: true,
      });
      processIO.err("prog-tty", true);
      processIO.err("after-prog");
      Object.defineProperty(process.stderr, "columns", {
        value: 0,
        configurable: true,
      });
      processIO.err("prog-default-cols", true);
      processIO.err("reset");

      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
      });
      expect(() => processIO.requestInput?.()).toThrow(/Pipe input/);
      await expect(processIO.readSecret?.()).rejects.toThrow(/Pipe secret/);
      const abortedConfirm = new AbortController();
      abortedConfirm.abort(new Error("confirm-aborted"));
      await expect(
        processIO.confirm("proceed?", abortedConfirm.signal),
      ).rejects.toThrow();
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });
      expect(processIO.requestInput?.()).toBe(process.stdin);
      expect(await processIO.confirm("nope?")).toBe(false);

      expect(stdoutSpy).toHaveBeenCalled();
      expect(stderrSpy).toHaveBeenCalled();
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      if (origStdinTty)
        Object.defineProperty(process.stdin, "isTTY", origStdinTty);
      if (origStderrTty)
        Object.defineProperty(process.stderr, "isTTY", origStderrTty);
      if (origStderrCols)
        Object.defineProperty(process.stderr, "columns", origStderrCols);
    }

    // local-path-resolve.ts remaining branches (name-ref, existing dir fallback, absolute existing path, relative prefixes)
    const lpDir = await mkdtemp(path.join(tmpdir(), "ipab-lp-cov-"));
    const prevCwd = process.cwd();
    try {
      const bareDir = path.join(lpDir, "my-app");
      await mkdir(bareDir);
      process.chdir(lpDir);
      expect(await prepareCliAppReference("my-app")).toEqual({
        app: "my-app",
        appLocalFallbackPath: path.resolve("my-app"),
      });
      expect(await prepareCliAppReference("missing-app")).toEqual({
        app: "missing-app",
      });
      await expect(
        prepareCliAppReference(BUILTIN_NODE_APP_SCHEMA_URI),
      ).rejects.toThrow(HostError);
      expect(await prepareCliAppReference("ipab://s/app")).toEqual({
        app: "ipab://s/app",
      });
      await expect(
        prepareCliAppReference("./missing-local-app", {
          verifyExplicitPathExists: true,
        }),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(prepareCliAppReference("BAD_APP!")).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });

      expect(await resolveLocalPathIfPresent(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
        BUILTIN_NODE_APP_SCHEMA_URI,
      );
      expect(await resolveLocalPathIfPresent(SAMPLE_UNIXFS_CID)).toBe(
        SAMPLE_UNIXFS_CID,
      );
      expect(await resolveLocalPathIfPresent("bundle.car")).toBe(
        path.resolve("bundle.car"),
      );
      expect(await resolveLocalPathIfPresent("my-swarm:entry")).toBe(
        "my-swarm:entry",
      );
      expect(await resolveLocalPathIfPresent(".")).toBe(process.cwd());
      expect(await resolveLocalPathIfPresent("..")).toBe(path.resolve(".."));
      expect(await resolveLocalPathIfPresent("../x")).toBe(
        path.resolve("../x"),
      );
      expect(resolveLocalBindingTarget("ipab://my-swarm/entry")).toBe(
        "ipab://my-swarm/entry",
      );
      expect(resolveLocalBindingTarget(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
        BUILTIN_NODE_APP_SCHEMA_URI,
      );
      expect(resolveLocalBindingTarget(SAMPLE_UNIXFS_CID)).toBe(
        SAMPLE_UNIXFS_CID,
      );
      expect(resolveLocalBindingTarget("plain-rel")).toBe(
        path.resolve("plain-rel"),
      );
      expect(await resolveOpenOrExecTarget("ipab://my-swarm/entry")).toBe(
        "ipab://my-swarm/entry",
      );
      expect(await resolveOpenOrExecTarget(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
        BUILTIN_NODE_APP_SCHEMA_URI,
      );
      expect(await resolveOpenOrExecTarget(SAMPLE_UNIXFS_CID)).toBe(
        SAMPLE_UNIXFS_CID,
      );
      expect(await resolveOpenOrExecTarget(".")).toBe(process.cwd());
      expect(await resolveOpenOrExecTarget(bareDir)).toBe(bareDir);
      await expect(
        resolveOpenOrExecTarget("./does-not-exist-target"),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        resolveOpenOrExecTarget("/missing-swarm-target"),
      ).rejects.toThrow(/--swarm/);
      expect(
        await resolveOpenOrExecTarget("/missing-swarm-target", "my-swarm"),
      ).toBe("missing-swarm-target");
      expect(await resolveOpenOrExecTarget("custom:target")).toBe(
        "custom:target",
      );
      await expect(
        resolveOpenOrExecTarget("missing-plain-target"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      process.chdir(prevCwd);
      await rm(lpDir, { recursive: true, force: true });
    }

    // authoring.ts: scaffoldFiles rollback on abort & non-empty dir rejection
    const dir = await mkdtemp(path.join(tmpdir(), "ipab-util-cov-"));
    try {
      const nonEmpty = path.join(dir, "non-empty");
      await mkdir(nonEmpty);
      await writeFile(path.join(nonEmpty, "a.txt"), "x", "utf8");
      await expect(
        scaffoldFiles(nonEmpty, new Map([["b.txt", "y"]])),
      ).rejects.toThrow(/not empty/);

      const ac = new AbortController();
      ac.abort(new Error("stop-scaffold"));
      const abortDir = path.join(dir, "aborted", "nested");
      await expect(
        scaffoldFiles(abortDir, new Map([["sub/a.txt", "hello"]]), {
          signal: ac.signal,
        }),
      ).rejects.toThrow("stop-scaffold");

      // buildBundle & deriveProtectedPreviewPaths edge cases
      const soloType = path.join(dir, "solo.bundle-type.yaml");
      await writeFile(
        soloType,
        "contentType: application/json\nschema:\n  type: object\n",
        "utf8",
      );
      await expect(buildBundle(soloType)).rejects.toThrow(
        /Content build requires a folder/,
      );
      const schemaOut = path.join(dir, "out-schema.car");
      const schemaBuild = await buildBundle(soloType, {
        schemaOnly: true,
        output: schemaOut,
      });
      expect(schemaBuild.kind).toBe("bundle-schema");
      await expect(
        buildBundle(soloType, { schemaOnly: true, output: schemaOut }),
      ).rejects.toThrow(/Output already exists/);
      await expect(
        buildBundle(soloType, { schemaOnly: true, output: nonEmpty }),
      ).rejects.toThrow(/not a regular artifact file/);

      const bundleDir = path.join(dir, "bundle-with-preview");
      await mkdir(bundleDir);
      await writeFile(
        path.join(bundleDir, ".bundle.yaml"),
        "title: Demo\nentry: data.json\ntype: .bundle-type.yaml\npreview: preview.yaml\n",
        "utf8",
      );
      await writeFile(
        path.join(bundleDir, ".bundle-type.yaml"),
        "contentType: application/json\nschema:\n  type: object\n",
        "utf8",
      );
      await writeFile(path.join(bundleDir, "data.json"), "{}", "utf8");
      await writeFile(
        path.join(bundleDir, "preview.yaml"),
        "thumbnail: thumb.png\nsnapshots:\n  - thumb.png\n  - shot.png\n",
        "utf8",
      );
      await writeFile(path.join(bundleDir, "thumb.png"), "png", "utf8");
      await writeFile(path.join(bundleDir, "shot.png"), "png", "utf8");
      await expect(
        buildBundle(bundleDir, {
          output: path.join(bundleDir, ".bundle.yaml"),
        }),
      ).rejects.toThrow(/Output cannot overwrite/);
      await expect(
        buildBundle(bundleDir, {
          output: path.join(bundleDir, "preview.yaml"),
        }),
      ).rejects.toThrow(/Output cannot overwrite/);

      const tree = await filesystemTree(bundleDir);
      expect(
        await deriveProtectedPreviewPaths(tree, {
          title: "Demo",
          description: "",
          entry: "data.json",
          type: ".bundle-type.yaml",
        }),
      ).toEqual([]);
      expect(
        await deriveProtectedPreviewPaths(tree, {
          title: "Demo",
          description: "",
          entry: "data.json",
          type: ".bundle-type.yaml",
          preview: "missing-preview.yaml",
        }),
      ).toEqual(["missing-preview.yaml"]);
      await expect(
        deriveProtectedPreviewPaths(
          tree,
          {
            title: "Demo",
            description: "",
            entry: "data.json",
            type: ".bundle-type.yaml",
            preview: "preview.yaml",
          },
          { signal: ac.signal },
        ),
      ).rejects.toThrow("stop-scaffold");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    // supported-schemas.ts: invalid CAR root list, non-DAG-CBOR root, missing root block
    const emptyCar = createWriter(
      new ArrayBuffer(headerLength({ roots: [] })),
      {
        roots: [],
      },
    ).close();
    await expect(
      readSupportedSchemaBlocks(
        new ReadableStream({
          start(c) {
            c.enqueue(emptyCar);
            c.close();
          },
        }),
      ),
    ).rejects.toThrow(/bounded nonempty root list/);

    const rawBytes = new TextEncoder().encode("raw");
    const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
    const badRootSize =
      headerLength({ roots: [rawCid] }) +
      blockLength({ cid: rawCid, bytes: rawBytes });
    const badRootWriter = createWriter(new ArrayBuffer(badRootSize), {
      roots: [rawCid],
    });
    badRootWriter.write({ cid: rawCid, bytes: rawBytes });
    const badRootCar = badRootWriter.close();
    await expect(
      readSupportedSchemaBlocks(
        new ReadableStream({
          start(c) {
            c.enqueue(badRootCar);
            c.close();
          },
        }),
      ),
    ).rejects.toThrow(/unique CIDv1 DAG-CBOR SHA-256 roots/);

    const cborCid = CID.createV1(0x71, await sha256.digest(rawBytes));
    const missingBlockCar = createWriter(
      new ArrayBuffer(headerLength({ roots: [cborCid] })),
      { roots: [cborCid] },
    ).close();
    await expect(
      readSupportedSchemaBlocks(
        new ReadableStream({
          start(c) {
            c.enqueue(missingBlockCar);
            c.close();
          },
        }),
      ),
    ).rejects.toThrow(/missing a root block/);

    const otherBytes = new TextEncoder().encode("other");
    const otherCid = CID.createV1(0x71, await sha256.digest(otherBytes));
    const unrelatedSize =
      headerLength({ roots: [cborCid] }) +
      blockLength({ cid: otherCid, bytes: otherBytes });
    const unrelatedWriter = createWriter(new ArrayBuffer(unrelatedSize), {
      roots: [cborCid],
    });
    unrelatedWriter.write({ cid: otherCid, bytes: otherBytes });
    const unrelatedCar = unrelatedWriter.close();
    await expect(
      readSupportedSchemaBlocks(
        new ReadableStream({
          start(c) {
            c.enqueue(unrelatedCar);
            c.close();
          },
        }),
      ),
    ).rejects.toThrow(/unrelated or duplicate block/);

    // name-reference.ts error branches
    expect(() => parseNameReference("name:foo")).toThrow(/unsupported/);
    expect(() => parseNameReference("ipab:bad")).toThrow(/Invalid IPAB URI/);
    expect(() => templateName("a:b")).toThrow(/safe relative Name/);

    // authoring.ts: readCar error paths + selectedTree .bundle-ignore & outputDir + deriveProtectedPreviewPaths
    const authDir = await mkdtemp(path.join(tmpdir(), "ipab-auth-cov-"));
    try {
      const zeroRootCarPath = path.join(authDir, "zero.car");
      await writeFile(zeroRootCarPath, emptyCar);
      await expect(readCar(zeroRootCarPath, {})).rejects.toThrow(
        /exactly one root/,
      );

      const goodBytes = new TextEncoder().encode("good");
      const goodCid = CID.createV1(0x55, await sha256.digest(goodBytes));
      const tamperedBytes = new TextEncoder().encode("bad!");
      const corruptSize =
        headerLength({ roots: [goodCid] }) +
        blockLength({ cid: goodCid, bytes: tamperedBytes });
      const corruptWriter = createWriter(new ArrayBuffer(corruptSize), {
        roots: [goodCid],
      });
      corruptWriter.write({ cid: goodCid, bytes: tamperedBytes });
      const corruptCarPath = path.join(authDir, "corrupt.car");
      await writeFile(corruptCarPath, corruptWriter.close());
      await expect(readCar(corruptCarPath, {})).rejects.toThrow(
        /Corrupt or unsupported CAR block/,
      );

      const validSize =
        headerLength({ roots: [goodCid] }) +
        blockLength({ cid: goodCid, bytes: goodBytes });
      const validWriter = createWriter(new ArrayBuffer(validSize), {
        roots: [goodCid],
      });
      validWriter.write({ cid: goodCid, bytes: goodBytes });
      const validCarPath = path.join(authDir, "valid.car");
      await writeFile(validCarPath, validWriter.close());
      const loaded = await readCar(validCarPath, {});
      expect(() => loaded.resolveCid(otherCid)).toThrow(/missing block/);

      const bDir = path.join(authDir, "bundle");
      await mkdir(path.join(bDir, "sub"), { recursive: true });
      await mkdir(path.join(bDir, "dist"), { recursive: true });
      await writeFile(
        path.join(bDir, ".bundle.yaml"),
        'title: "T"\ndescription: "D"\nentry: "sub/index.md"\ntype: ".bundle-type.yaml"\npreview: ".bundle-preview.yaml"\n',
      );
      await writeFile(
        path.join(bDir, ".bundle-type.yaml"),
        'contentType: "text/markdown"\n',
      );
      await writeFile(path.join(bDir, "sub", "index.md"), "# Hi\n");
      await writeFile(
        path.join(bDir, ".bundle-preview.yaml"),
        'thumbnail:\n  path: "thumb.png"\n  alt: "Thumb"\n  width: 100\n  height: 100\nsnapshots:\n  - id: "s1"\n    path: "snap.png"\n',
      );
      await writeFile(path.join(bDir, "thumb.png"), "png");
      await writeFile(path.join(bDir, "snap.png"), "png");
      await writeFile(path.join(bDir, "dist", "out.car"), "x");

      const fsTree = await filesystemTree(bDir);
      const previewPaths = await deriveProtectedPreviewPaths(fsTree, {
        title: "T",
        description: "D",
        entry: "sub/index.md",
        type: ".bundle-type.yaml",
        preview: ".bundle-preview.yaml",
      });
      expect(previewPaths).toContain("thumb.png");
      expect(previewPaths).toContain("snap.png");

      const acPrev = new AbortController();
      acPrev.abort(new Error("preview-abort"));
      await expect(
        deriveProtectedPreviewPaths(
          fsTree,
          {
            title: "T",
            description: "D",
            entry: "sub/index.md",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          },
          { signal: acPrev.signal },
        ),
      ).rejects.toThrow("preview-abort");

      const sel = await selectedTree(
        bDir,
        path.join(bDir, "dist", "out.car"),
        path.join(bDir, "dist"),
        {},
      );
      expect(sel).toBeDefined();

      await writeFile(path.join(bDir, ".bundle-ignore"), "sub/\n");
      await expect(
        selectedTree(bDir, undefined, undefined, {}),
      ).rejects.toThrow(/Required bundle file is excluded/);

      // outputAvailable: non-file (directory) and existing file without replace vs with replace
      await expect(outputAvailable(bDir, false)).rejects.toThrow(
        /not a regular artifact file/,
      );
      const existingOut = path.join(authDir, "exists.car");
      await writeFile(existingOut, "x");
      await expect(outputAvailable(existingOut, false)).rejects.toThrow(
        /already exists/,
      );
      await outputAvailable(existingOut, true);
      await outputAvailable(path.join(authDir, "fresh.car"), false);

      // app-definition.ts: semver prerelease/build metadata + invalid builtin schema URI
      expect(
        appDescription({
          name: "demo",
          version: "1.0.0-rc.0+build.1",
          description: "desc",
          entry: "index.js",
        }).version,
      ).toBe("1.0.0-rc.0+build.1");
      expect(() =>
        appDescription({
          name: "demo",
          version: "01.0.0",
          description: "desc",
          entry: "index.js",
        }),
      ).toThrow();
      expect(() =>
        appDescription({
          name: "demo",
          version: "1.0.0-01",
          description: "desc",
          entry: "index.js",
        }),
      ).toThrow();
      expect(() => schemaAlias("builtin://bad")).toThrow(/Invalid builtin URI/);
      expect(() => schemaAlias("builtin://schema/nonexistent")).toThrow(
        /Unknown builtin schema URI/,
      );
    } finally {
      await rm(authDir, { recursive: true, force: true });
    }
  });
});
