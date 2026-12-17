import { describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { base58btc } from "multiformats/bases/base58";
import {
  readCapabilityDeclaration,
  resolveEmbedGrant,
  snapshotEmbedPolicy,
} from "../src/app-capabilities.js";
import { Ownership } from "../src/history.js";
import { appSchema, appSchemaCid, loadApp } from "../src/space.js";
import { State } from "../src/state.js";
import { appData } from "./app-authoring-helpers.js";
import { fixture, importFiles } from "./helpers.js";

const path = "resources/ipab-capabilities.v1.json";
const canonical = '{"version":1,"capabilities":["session.embed"]}\n';

describe("App embed declaration", { tags: ["release-e2e"] }, () => {
  it("loads only canonical bytes from a verified regular App resource", async ({
    signal,
  }) => {
    const work = await fixture(signal);
    const state = new State(work.stateDir);
    const owner = await Ownership.create(
      state,
      work.store,
      "capability-test",
      null,
    );
    try {
      for (const [resources, status, expectEmbedGranted] of [
        [{}, "missing", false],
        [{ ["ui/" + path]: canonical }, "missing", false],
        [{ [path + "/index"]: canonical }, "invalid", false],
        [{ [path]: canonical.trim() }, "declared", true],
        [
          {
            [path]: JSON.stringify(
              { capabilities: ["session.embed"], version: 1 },
              null,
              2,
            ),
          },
          "declared",
          true,
        ],
        [
          {
            [path]: JSON.stringify({
              version: 1,
              capabilities: ["session.embed", "future.capability"],
            }),
          },
          "declared",
          true,
        ],
        [
          {
            [path]: JSON.stringify({
              version: 1,
              capabilities: ["future.capability"],
            }),
          },
          "declared",
          false,
        ],
        [
          { [path]: JSON.stringify({ version: 1, capabilities: [] }) },
          "declared",
          false,
        ],
        [{ [path]: canonical.replace("1", "2") }, "invalid", false],
        [
          { [path]: canonical.replace("{", '{"extra":true,') },
          "invalid",
          false,
        ],
        [{ [path]: canonical.padEnd(20_000) }, "invalid", false],
        [{ [path]: "not-json" }, "invalid", false],
        [{ [path]: canonical }, "declared", true],
      ] as const) {
        const root = await importFiles(work.store, {
          ".bundle.yaml": JSON.stringify({
            title: "App",
            entry: "app.json",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": JSON.stringify(appSchema),
          "app.json": JSON.stringify(appData),
          "resources/app.cjs": "module.exports = {};",
          ...resources,
        });
        const loaded = await loadApp(root, work.store, owner, signal);
        expect(loaded.path).toBe("resources/app.cjs");
        expect(loaded.capabilityDeclaration.status).toBe(status);
        expect(
          resolveEmbedGrant({}, root, loaded.capabilityDeclaration).granted,
        ).toBe(false);
        expect(
          resolveEmbedGrant(
            { IPAB_SESSION_EMBED_ALLOWLIST: root },
            root,
            loaded.capabilityDeclaration,
          ).granted,
        ).toBe(expectEmbedGranted);
      }
    } finally {
      await owner.release();
      state.close();
      await work.cleanup();
    }
  });
});

describe("Host embed policy", { tags: ["unit"] }, () => {
  it("propagates resource read failures", async () => {
    const failure = new Error("resource unavailable");
    await expect(
      readCapabilityDeclaration({
        files: [path],
        readFile: () => Promise.reject(failure),
      }),
    ).rejects.toBe(failure);
  });

  it("snapshots complete canonical lists, rejects mixed lists and does not authorize another version", async () => {
    const declaration = await readCapabilityDeclaration({
      files: [path],
      readFile: () => Promise.resolve(new Response(canonical).body!),
    });
    const root = appSchemaCid.toString();
    const other = CID.createV1(0x55, appSchemaCid.multihash).toString();
    const env = { IPAB_SESSION_EMBED_ALLOWLIST: ` ${root} ` };
    const snapshot = snapshotEmbedPolicy(env);
    env.IPAB_SESSION_EMBED_ALLOWLIST = `${other}, ${root}`;
    expect(resolveEmbedGrant(snapshot, root, declaration).granted).toBe(true);
    expect(resolveEmbedGrant(snapshot, other, declaration).granted).toBe(false);
    expect(
      resolveEmbedGrant(snapshotEmbedPolicy(env), other, declaration).granted,
    ).toBe(true);
    const warning = vi
      .spyOn(process, "emitWarning")
      .mockImplementation(() => {});
    try {
      for (const bad of [
        "",
        "  ",
        "*",
        "console",
        appSchemaCid.toString(base58btc),
        root.toUpperCase(),
      ]) {
        const invalid = { IPAB_SESSION_EMBED_ALLOWLIST: `${root},${bad}` };
        expect(
          resolveEmbedGrant(snapshotEmbedPolicy(invalid), root, declaration)
            .granted,
        ).toBe(false);
        expect(resolveEmbedGrant(invalid, root, declaration).granted).toBe(
          false,
        );
      }
      expect(warning).toHaveBeenCalledTimes(6);
    } finally {
      warning.mockRestore();
    }
  });
});
