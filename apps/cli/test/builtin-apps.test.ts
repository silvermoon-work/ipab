import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as builtinUriModule from "../src/builtin-uri.js";
import {
  BUILTIN_NODE_APP_SCHEMA_CID,
  BUILTIN_NODE_APP_SCHEMA_URI,
  BUILTIN_PROJECT_TEMPLATE_SCHEMA_CID,
  BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI,
  BUILTIN_SCHEMA_CIDS,
  isBuiltinReference,
  isBuiltinUri,
  parseBuiltinUri,
} from "../src/builtin-uri.js";
import * as builtinsModule from "../src/builtins.js";
import { builtinContent } from "../src/builtins.js";
import { State } from "../src/state.js";
import { startHarness } from "./daemon-mcp-harness.js";
import { cli, content, fixture } from "./helpers.js";

describe(
  "builtin:// namespace convergence (BU-01–BU-04)",
  { tags: ["unit"] },
  () => {
    it("BU-01: preserves built-in Schema URIs and resolves canonical CIDs via State", async () => {
      const work = await fixture();
      const state = new State(work.stateDir);
      try {
        for (const uri of [
          BUILTIN_NODE_APP_SCHEMA_URI,
          BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI,
          "BUILTIN://SCHEMA/Node-App.v1",
        ]) {
          expect(isBuiltinReference(uri)).toBe(true);
          expect(isBuiltinUri(uri)).toBe(true);
        }

        expect(parseBuiltinUri("BUILTIN://SCHEMA/Node-App.v1")).toEqual({
          kind: "schema",
          name: "node-app.v1",
          uri: BUILTIN_NODE_APP_SCHEMA_URI,
        });
        expect(parseBuiltinUri(BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI)).toEqual({
          kind: "schema",
          name: "project-template.v1",
          uri: BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI,
        });

        expect(BUILTIN_SCHEMA_CIDS.get(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
          BUILTIN_NODE_APP_SCHEMA_CID,
        );
        expect(
          BUILTIN_SCHEMA_CIDS.get(BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI),
        ).toBe(BUILTIN_PROJECT_TEMPLATE_SCHEMA_CID);
        expect(state.resolve(BUILTIN_NODE_APP_SCHEMA_URI)).toBe(
          BUILTIN_NODE_APP_SCHEMA_CID,
        );
        expect(state.resolve(BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI)).toBe(
          BUILTIN_PROJECT_TEMPLATE_SCHEMA_CID,
        );
      } finally {
        state.close();
        await work.cleanup();
      }
    });

    it("BU-02: rejects builtin://console with INVALID_BUILTIN_URI and guidance", async () => {
      const work = await fixture();
      const state = new State(work.stateDir);
      try {
        for (const input of ["builtin://console", "BUILTIN://CONSOLE"]) {
          expect(isBuiltinReference(input)).toBe(true);
          expect(isBuiltinUri(input)).toBe(false);
          expect(() => parseBuiltinUri(input)).toThrow(
            expect.objectContaining({
              exitCode: 2,
              code: "INVALID_BUILTIN_URI",
            }),
          );
          expect(() => parseBuiltinUri(input)).toThrow(
            /ipab\/apps\/<name>.*console/i,
          );
          expect(() => state.resolve(input)).toThrow(
            expect.objectContaining({
              exitCode: 2,
              code: "INVALID_BUILTIN_URI",
            }),
          );
        }
      } finally {
        state.close();
        await work.cleanup();
      }
    });

    it("BU-03: rejects arbitrary builtin://<app> and malformed builtin: URIs and drops formatBuiltinAppUri", () => {
      for (const input of [
        "builtin://notes",
        "builtin://schema",
        "builtin://app/foo",
        "builtin://template",
        "builtin://skill",
        "builtin://",
        "builtin://schema/",
        "builtin:console",
      ]) {
        expect(isBuiltinReference(input), input).toBe(true);
        expect(isBuiltinUri(input), input).toBe(false);
        expect(() => parseBuiltinUri(input), input).toThrow(
          expect.objectContaining({
            exitCode: 2,
            code: "INVALID_BUILTIN_URI",
          }),
        );
      }
      expect("formatBuiltinAppUri" in builtinUriModule).toBe(false);
    });

    it("BU-04: removes builtin-apps.ts and exposes only kernel schema blocks from builtinContent()", async () => {
      const removedBuiltinAppsFile = fileURLToPath(
        new URL("../src/builtin-apps.ts", import.meta.url),
      );
      expect(existsSync(removedBuiltinAppsFile)).toBe(false);

      const snapshot = await builtinContent();
      expect(Object.keys(snapshot)).toEqual(["blocks"]);
      expect(snapshot.blocks.size).toBe(2);
      expect(snapshot.blocks.get(BUILTIN_NODE_APP_SCHEMA_CID)).toBeInstanceOf(
        Uint8Array,
      );
      expect(
        snapshot.blocks.get(BUILTIN_NODE_APP_SCHEMA_CID)!.byteLength,
      ).toBeGreaterThan(0);
      expect(
        snapshot.blocks.get(BUILTIN_PROJECT_TEMPLATE_SCHEMA_CID),
      ).toBeInstanceOf(Uint8Array);
      expect(
        snapshot.blocks.get(BUILTIN_PROJECT_TEMPLATE_SCHEMA_CID)!.byteLength,
      ).toBeGreaterThan(0);
      // Cached snapshot is reused across calls.
      expect(await builtinContent()).toBe(snapshot);

      expect("loadBuiltinApps" in builtinsModule).toBe(false);
      expect("resolveReservedBuiltinApp" in builtinsModule).toBe(false);

      const work = await fixture();
      const state = new State(work.stateDir);
      try {
        expect("builtinApps" in state).toBe(false);
        expect("builtinApp" in state).toBe(false);
      } finally {
        state.close();
        await work.cleanup();
      }
    });
  },
);

describe(
  "builtin://<app> rejection across CLI, MCP, and non-App entrypoints (BU-05, BU-06)",
  { tags: ["release-e2e"] },
  () => {
    it("BU-05 & BU-06: rejects builtin://<app> across launch, directory, binding, and non-App entrypoints while keeping builtin://schema/*", async () => {
      const harness = await startHarness();
      const mcpClient = await harness.connectClient();
      try {
        const target = await content(harness.store, "hello", {
          title: "Hello",
        });
        const targetCid = target.root;

        // BU-05: CLI launch, directory, and binding entrypoints reject builtin://console and builtin://foo
        for (const ref of ["builtin://console", "builtin://foo"]) {
          for (const argv of [
            ["exec", "--no-browser", "--json", ref],
            ["open", "--no-browser", "--json", targetCid, "--app", ref],
            ["app", "inspect", "--json", ref],
            ["app", "set", "--json", "demo", ref],
            ["binding", "set", "--json", BUILTIN_NODE_APP_SCHEMA_URI, ref],
          ]) {
            const res = await cli(harness.stateDir, argv);
            expect(res.code, argv.join(" ")).toBe(2);
            expect(JSON.parse(res.out)).toMatchObject({
              code: "INVALID_BUILTIN_URI",
            });
          }

          // BU-05: MCP tools reject builtin://console and builtin://foo with INVALID_BUILTIN_URI
          for (const call of [
            {
              name: "session_exec",
              arguments: { app: ref, openBrowser: false },
            },
            {
              name: "session_open",
              arguments: { target: targetCid, app: ref, openBrowser: false },
            },
            { name: "app_inspect", arguments: { app: ref } },
            { name: "app_set", arguments: { name: "demo", appRef: ref } },
            {
              name: "binding_set",
              arguments: {
                schemaCid: BUILTIN_NODE_APP_SCHEMA_URI,
                appRef: ref,
              },
            },
          ]) {
            const mcpRes = await mcpClient.callTool(call);
            expect(mcpRes.isError, `${call.name}(${ref})`).toBe(true);
            expect(mcpRes.structuredContent).toMatchObject({
              code: "INVALID_BUILTIN_URI",
            });
          }
        }

        // BU-06: Non-App entrypoints reject builtin://console with INVALID_BUILTIN_URI
        for (const argv of [
          [
            "fs",
            "get",
            "--json",
            "builtin://console",
            "-o",
            join(harness.workDir, "bad-export"),
          ],
          ["bundle", "inspect", "--json", "builtin://console"],
          ["session", "list", "--json", "--app", "builtin://console"],
          ["session", "rm", "--json", "--yes", "--app", "builtin://console"],
        ]) {
          const res = await cli(harness.stateDir, argv);
          expect(res.code, argv.join(" ")).toBe(2);
          expect(JSON.parse(res.out)).toMatchObject({
            code: "INVALID_BUILTIN_URI",
          });
        }

        const mcpInspect = await mcpClient.callTool({
          name: "bundle_inspect",
          arguments: { target: "builtin://console" },
        });
        expect(mcpInspect.isError).toBe(true);
        expect(mcpInspect.structuredContent).toMatchObject({
          code: "INVALID_BUILTIN_URI",
        });

        await expect(
          harness.client.store.import({
            mode: "build",
            path: "builtin://console",
          }),
        ).rejects.toMatchObject({ code: "INVALID_BUILTIN_URI" });

        // Positive control: builtin://schema/node-app.v1 still exports cleanly via fs get
        const schemaOut = join(harness.workDir, "node-app-schema");
        const exportedSchema = await cli(harness.stateDir, [
          "fs",
          "get",
          "--json",
          BUILTIN_NODE_APP_SCHEMA_URI,
          "-o",
          schemaOut,
        ]);
        expect(exportedSchema.code, exportedSchema.err).toBe(0);
        expect(JSON.parse(exportedSchema.out)).toMatchObject({
          cid: BUILTIN_NODE_APP_SCHEMA_CID,
        });
        expect(existsSync(schemaOut)).toBe(true);
      } finally {
        await harness.close();
      }
    }, 30_000);
  },
);
