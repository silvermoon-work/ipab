import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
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
} from "../src/host-error.js";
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
});
