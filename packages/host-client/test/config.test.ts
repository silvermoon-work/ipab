import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  configKey,
  defaults,
  diagnoseUserConfig,
  effectiveConfig,
  parseValue,
  readBundleConfig,
  readUserConfig,
  stateLocation,
  updateUserConfigKey,
  validateUserConfig,
  writeUserConfig,
} from "../src/index.js";

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

describe(
  "Flat config validation, dual read paths, and repair semantics (PC-10)",
  { tags: ["unit"] },
  () => {
    it("validates all 5 keys for CLI text and JSON types without echoing invalid values", () => {
      expect(defaults).toEqual({
        "bundle.outputDir": "dist",
        "gateway.enabled": false,
        "gateway.host": "127.0.0.1",
        "gateway.port": null,
        "gateway.identityRef": null,
      });

      // Valid CLI text values
      expect(parseValue("bundle.outputDir", "out", true)).toBe("out");
      expect(parseValue("gateway.enabled", "true", true)).toBe(true);
      expect(parseValue("gateway.enabled", "false", true)).toBe(false);
      expect(parseValue("gateway.host", "127.0.0.1", true)).toBe("127.0.0.1");
      expect(parseValue("gateway.host", "::1", true)).toBe("::1");
      expect(parseValue("gateway.port", "43117", true)).toBe(43117);
      expect(parseValue("gateway.port", "1", true)).toBe(1);
      expect(parseValue("gateway.port", "65535", true)).toBe(65535);
      expect(parseValue("gateway.identityRef", "ref:qa_host-1", true)).toBe(
        "ref:qa_host-1",
      );

      // Valid JSON values
      expect(parseValue("gateway.enabled", false, false)).toBe(false);
      expect(parseValue("gateway.port", 8080, false)).toBe(8080);

      // Invalid CLI text values — and assert invalid input is NOT echoed in error message
      const secretSentinel = "super-secret-token-xyz";
      const invalidTextCases: [Parameters<typeof parseValue>[0], string][] = [
        ["gateway.enabled", "1"],
        ["gateway.enabled", "yes"],
        ["gateway.host", "http://127.0.0.1:8080"],
        ["gateway.host", "localhost"],
        ["gateway.host", "fe80::1%eth0"],
        ["gateway.host", " 127.0.0.1 "],
        ["gateway.port", "0"],
        ["gateway.port", "65536"],
        ["gateway.port", "1.2"],
        ["gateway.port", "1e3"],
        ["gateway.port", "+80"],
        ["gateway.identityRef", secretSentinel],
        ["gateway.identityRef", "file:///etc/key"],
        ["gateway.identityRef", "ref:1bad"],
      ];
      for (const [key, bad] of invalidTextCases) {
        let thrown: Error | undefined;
        try {
          parseValue(key, bad, true);
        } catch (err) {
          thrown = err as Error;
        }
        expect(thrown).toBeDefined();
        expect(thrown!.message).not.toContain(bad);
      }

      // Invalid JSON values (string booleans, string ports, explicit null)
      for (const [key, bad] of [
        ["gateway.enabled", "false"],
        ["gateway.enabled", 0],
        ["gateway.enabled", null],
        ["gateway.port", "43117"],
        ["gateway.port", 1.5],
        ["gateway.port", null],
        ["gateway.identityRef", null],
        ["gateway.host", null],
      ] as [Parameters<typeof parseValue>[0], unknown][]) {
        expect(() => parseValue(key, bad, false)).toThrow();
      }

      // Unknown and nested keys rejected
      expect(() => configKey("gateway.foo")).toThrow();
      expect(() => validateUserConfig({ "gateway.foo": true })).toThrow(
        /CONFIG_INVALID|Unknown/,
      );
      expect(() =>
        validateUserConfig({ gateway: { enabled: false } }),
      ).toThrow();
      expect(() => validateUserConfig(["not", "object"])).toThrow();
    });

    it("computes effectiveConfig sources and isolates two state directories", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-cfg-iso-"));
      const dirA = path.join(root, "A");
      const dirB = path.join(root, "B");
      try {
        await updateUserConfigKey(dirA, "gateway.host", "127.0.0.1");
        await updateUserConfigKey(dirA, "gateway.port", 43117);
        await updateUserConfigKey(dirA, "gateway.identityRef", "ref:qa");
        await updateUserConfigKey(dirA, "gateway.enabled", false);

        const userA = await readUserConfig(dirA);
        const userB = await readUserConfig(dirB);
        expect(userA).toEqual({
          "gateway.host": "127.0.0.1",
          "gateway.port": 43117,
          "gateway.identityRef": "ref:qa",
          "gateway.enabled": false,
        });
        expect(userB).toEqual({});

        const itemsA = effectiveConfig(
          userA,
          { stateDir: dirA, json: false },
          { IPAB_BUNDLE_OUTPUT_DIR: "custom-out" },
        );
        expect(itemsA.find((i) => i.key === "bundle.outputDir")).toEqual({
          key: "bundle.outputDir",
          value: "custom-out",
          source: "env",
        });
        expect(itemsA.find((i) => i.key === "gateway.port")).toEqual({
          key: "gateway.port",
          value: 43117,
          source: "user",
        });

        await updateUserConfigKey(dirA, "gateway.port", undefined);
        const afterUnset = await readUserConfig(dirA);
        expect(afterUnset["gateway.port"]).toBeUndefined();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("supports diagnostic read, repairable known-key set/unset, bundle projection, and preserves corrupt files", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-cfg-diag-"));
      const cfgPath = path.join(dir, "config.json");
      try {
        // 1. Missing file -> ok, exists: false
        expect(await diagnoseUserConfig(dir)).toEqual({
          ok: true,
          config: {},
          exists: false,
        });

        // 2. Invalid known key ("gateway.enabled": "false") -> diagnostic CONFIG_INVALID,
        //    bundle projection still works, and set/unset repairs it!
        await writeFile(
          cfgPath,
          JSON.stringify({
            "bundle.outputDir": "my-dist",
            "gateway.enabled": "false",
          }),
          "utf8",
        );
        expect(await diagnoseUserConfig(dir)).toMatchObject({
          ok: false,
          code: "CONFIG_INVALID",
        });
        await expect(readUserConfig(dir)).rejects.toMatchObject({
          code: "CONFIG_INVALID",
        });
        expect(await readBundleConfig(dir)).toEqual({
          "bundle.outputDir": "my-dist",
        });

        await updateUserConfigKey(dir, "gateway.enabled", false);
        expect(await readUserConfig(dir)).toEqual({
          "bundle.outputDir": "my-dist",
          "gateway.enabled": false,
        });

        // 3. Unknown key cannot be silently dropped by writing another key
        const withUnknown = JSON.stringify({
          "gateway.foo": 123,
          "gateway.enabled": false,
        });
        await writeFile(cfgPath, withUnknown, "utf8");
        const hashBeforeUnknown = sha256(await readFile(cfgPath));
        await expect(
          updateUserConfigKey(dir, "gateway.enabled", false),
        ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
        expect(sha256(await readFile(cfgPath))).toBe(hashBeforeUnknown);

        // 4. Truncated JSON -> CONFIG_JSON_INVALID, never overwritten
        await writeFile(cfgPath, '{"gateway.enabled":', "utf8");
        const hashBadJson = sha256(await readFile(cfgPath));
        expect(await diagnoseUserConfig(dir)).toMatchObject({
          ok: false,
          code: "CONFIG_JSON_INVALID",
        });
        await expect(
          updateUserConfigKey(dir, "gateway.enabled", false),
        ).rejects.toMatchObject({ code: "CONFIG_JSON_INVALID" });
        expect(sha256(await readFile(cfgPath))).toBe(hashBadJson);

        // 5. Non-object JSON -> CONFIG_INVALID, never overwritten
        await writeFile(cfgPath, "[1,2,3]", "utf8");
        expect(await diagnoseUserConfig(dir)).toMatchObject({
          ok: false,
          code: "CONFIG_INVALID",
        });
        await expect(
          updateUserConfigKey(dir, "gateway.enabled", false),
        ).rejects.toMatchObject({ code: "CONFIG_INVALID" });

        // 6. Directory at config.json -> CONFIG_IO
        await rm(cfgPath);
        await mkdir(cfgPath);
        expect(await diagnoseUserConfig(dir)).toMatchObject({
          ok: false,
          code: "CONFIG_IO",
        });
        await expect(readUserConfig(dir)).rejects.toMatchObject({
          code: "CONFIG_IO",
        });
        await rm(cfgPath, { recursive: true });

        // 7. writeUserConfig atomic write round-trip
        await writeUserConfig(dir, { "bundle.outputDir": "clean-out" });
        expect(await readUserConfig(dir)).toEqual({
          "bundle.outputDir": "clean-out",
        });

        // 8. readBundleConfig on invalid bundle.outputDir & corrupt JSON & absent file
        await writeFile(
          cfgPath,
          JSON.stringify({ "bundle.outputDir": "" }),
          "utf8",
        );
        await expect(readBundleConfig(dir)).rejects.toMatchObject({
          code: "CONFIG_INVALID",
        });
        await writeFile(cfgPath, "{not-json", "utf8");
        await expect(readBundleConfig(dir)).rejects.toMatchObject({
          code: "CONFIG_JSON_INVALID",
        });
        await rm(cfgPath);
        expect(await readBundleConfig(dir)).toEqual({});

        // 9. stateLocation flag / env / XDG / HOME / USERPROFILE / homedir fallbacks
        expect(() =>
          stateLocation({ json: false, stateDir: "   " }, {}),
        ).toThrow(/nonempty/i);
        expect(stateLocation({ json: false, stateDir: dir }, {}).source).toBe(
          "flag",
        );
        expect(
          stateLocation({ json: false }, { IPAB_STATE_DIR: dir }).source,
        ).toBe("env");
        expect(
          stateLocation(
            { json: false },
            { XDG_DATA_HOME: "/tmp/xdg", HOME: "/tmp/home" },
          ).source,
        ).toBe("default");
        expect(
          stateLocation({ json: false }, { USERPROFILE: "/tmp/profile" })
            .source,
        ).toBe("default");
        expect(stateLocation({ json: false }, {}).source).toBe("default");

        // 10. effectiveConfig with env override and user override
        const eff = effectiveConfig(
          { "gateway.enabled": true },
          { json: false, stateDir: dir },
          { IPAB_BUNDLE_OUTPUT_DIR: "env-out" },
        );
        expect(eff.find((i) => i.key === "bundle.outputDir")).toMatchObject({
          value: "env-out",
          source: "env",
        });
        expect(eff.find((i) => i.key === "gateway.enabled")).toMatchObject({
          value: true,
          source: "user",
        });

        // 12. configKey unknown key throws syntax error
        expect(() => configKey("unknown.key")).toThrow(
          /Unknown configuration key/,
        );
        await mkdir(cfgPath);
        await expect(
          writeUserConfig(dir, { "gateway.enabled": false }),
        ).rejects.toThrow();
        // Also verify readBundleConfig / readUserConfig / diagnoseUserConfig on EISDIR
        await expect(readBundleConfig(dir)).rejects.toMatchObject({
          code: "CONFIG_IO",
        });
        expect((await diagnoseUserConfig(dir)).ok).toBe(false);
        await expect(
          updateUserConfigKey(dir, "gateway.enabled", false),
        ).rejects.toMatchObject({ code: "CONFIG_IO" });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
