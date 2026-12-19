import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { encodeSchema } from "@ipab/bundle";
import { swarmRootType } from "@ipab/bundle/swarm-state";
import { CID } from "multiformats/cid";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyAppReference,
  invalidAppReferenceError,
  isExplicitLocalAppPath,
  rejectBuiltinAppReference,
} from "../src/app-reference.js";
import { appSchema } from "../src/app-definition.js";
import { BUILTIN_NODE_APP_SCHEMA_URI } from "../src/builtin-uri.js";
import { prepareCliAppReference } from "../src/cli-daemon.js";
import { valueCid } from "../src/local-head.js";
import { startHarness } from "./daemon-mcp-harness.js";
import {
  app as makeStoreApp,
  cli,
  content,
  importFiles,
  schemaCar,
} from "./helpers.js";

const VALID_CID_V1 =
  "bafybeigw4cqy237dk2fk4ke2v3kaywvbr2vd7c7vc564ynrgskkvu2xoui";
const VALID_CID_V0 = "QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempWorkDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `ipab-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeLocalAppDir(
  dir: string,
  title: string,
  supportedSchemasCar: Uint8Array,
): Promise<void> {
  await mkdir(join(dir, "resources"), { recursive: true });
  await writeFile(
    join(dir, ".bundle.yaml"),
    JSON.stringify({
      title,
      entry: "app.json",
      type: ".bundle-type.yaml",
    }),
  );
  await writeFile(join(dir, ".bundle-type.yaml"), JSON.stringify(appSchema));
  await writeFile(
    join(dir, "app.json"),
    JSON.stringify({
      name: title.toLowerCase().replace(/\s+/g, "-"),
      version: "0.1.0",
      description: title,
      entry: "resources/app.cjs",
      supportedSchemas: "resources/schemas.car",
    }),
  );
  await writeFile(join(dir, "resources", "app.cjs"), "process.exit(0);\n");
  await writeFile(join(dir, "resources", "schemas.car"), supportedSchemasCar);
}

describe(
  "classifyAppReference 7-tier lexical priority (AR-01, AR-02)",
  { tags: ["unit"] },
  () => {
    it("AR-01: classifies explicit forms ahead of bare names and excludes *.car from bare names", () => {
      // Tier 1: builtin:
      expect(classifyAppReference("builtin://console")).toEqual({
        kind: "builtin",
        raw: "builtin://console",
      });
      expect(classifyAppReference(BUILTIN_NODE_APP_SCHEMA_URI)).toEqual({
        kind: "builtin",
        raw: BUILTIN_NODE_APP_SCHEMA_URI,
      });
      expect(() => rejectBuiltinAppReference("builtin://console")).toThrow(
        expect.objectContaining({ code: "INVALID_BUILTIN_URI", exitCode: 2 }),
      );
      expect(() =>
        rejectBuiltinAppReference(BUILTIN_NODE_APP_SCHEMA_URI),
      ).toThrow(
        expect.objectContaining({ code: "INVALID_BUILTIN_URI", exitCode: 2 }),
      );

      // Tier 2: ipab:// URI (and legacy name: syntax error)
      expect(classifyAppReference("ipab://local/ipab/apps/console")).toEqual({
        kind: "ipab-uri",
        raw: "ipab://local/ipab/apps/console",
        swarm: "local",
        name: "ipab/apps/console",
      });
      expect(classifyAppReference("ipab://hub-a/custom/app")).toEqual({
        kind: "ipab-uri",
        raw: "ipab://hub-a/custom/app",
        swarm: "hub-a",
        name: "custom/app",
      });
      expect(() => classifyAppReference("name:local/apps/console")).toThrow(
        expect.objectContaining({ exitCode: 2 }),
      );

      // Tier 3: ipfs://<CID> without subpath
      expect(classifyAppReference(`ipfs://${VALID_CID_V1}`)).toEqual({
        kind: "ipfs-cid",
        raw: `ipfs://${VALID_CID_V1}`,
        cid: VALID_CID_V1,
      });
      expect(classifyAppReference(`ipfs://${VALID_CID_V0}`)).toEqual({
        kind: "ipfs-cid",
        raw: `ipfs://${VALID_CID_V0}`,
        cid: CID.parse(VALID_CID_V0).toV1().toString(),
      });
      expect(() =>
        classifyAppReference(`ipfs://${VALID_CID_V1}/subpath`),
      ).toThrow(expect.objectContaining({ exitCode: 2 }));
      expect(() => classifyAppReference("ipfs://not-a-cid")).toThrow(
        expect.objectContaining({ exitCode: 2 }),
      );

      // Tier 4: exact CID (normalized to CIDv1)
      expect(classifyAppReference(VALID_CID_V1)).toEqual({
        kind: "cid",
        raw: VALID_CID_V1,
        cid: VALID_CID_V1,
      });
      expect(classifyAppReference(VALID_CID_V0)).toEqual({
        kind: "cid",
        raw: VALID_CID_V0,
        cid: CID.parse(VALID_CID_V0).toV1().toString(),
      });

      // Tier 5: explicit local paths (including *.car case-insensitively)
      for (const explicitPath of [
        ".",
        "..",
        "./console",
        "../console",
        ".\\console",
        "..\\console",
        "/abs/path/console",
        "C:\\apps\\console",
        "//server/share/console",
        "\\\\server\\share\\console",
        "dir/console",
        "dir\\console",
        "app.console.car",
        "APP.CONSOLE.CAR",
        "notes.Car",
      ]) {
        expect(isExplicitLocalAppPath(explicitPath), explicitPath).toBe(true);
        expect(classifyAppReference(explicitPath), explicitPath).toEqual({
          kind: "explicit-local-path",
          raw: explicitPath,
        });
      }

      // Tier 6: valid bare App names
      for (const bare of ["console", "notes", "my-app_1.0", "a"]) {
        expect(classifyAppReference(bare), bare).toEqual({
          kind: "bare-app-name",
          raw: bare,
          name: bare,
        });
      }
    });

    it("AR-02: rejects invalid bare names across classifyAppReference and prepareCliAppReference", async () => {
      const invalidInputs = [
        "",
        "   ",
        "Console",
        "MyApp",
        "-console",
        "console-",
        ".console",
        "console.",
        "my..app",
        "app@1",
        "my app",
        "foo:bar",
        "a".repeat(65),
      ];

      for (const input of invalidInputs) {
        const classified = classifyAppReference(input);
        expect(classified.kind, JSON.stringify(input)).toBe("invalid");
        await expect(prepareCliAppReference(input)).rejects.toMatchObject({
          exitCode: 2,
          code: "VALIDATION_ERROR",
        });
      }

      const err = invalidAppReferenceError("Console");
      expect(err.exitCode).toBe(2);
      expect(err.message).toMatch(/ipab\/apps\/<name>/);
      expect(err.message).toContain("./<path>");
    });
  },
);

describe(
  "prepareCliAppReference anti-hijack contract (AR-07, BUG-012)",
  { tags: ["unit"] },
  () => {
    it("omits appLocalFallbackPath by default and attaches it only when allowLocalCwdFallback is explicitly enabled for a regular non-symlink directory", async () => {
      const cwd = await makeTempWorkDir("prepare-cli-app");
      const regularDir = join(cwd, "console");
      await mkdir(regularDir, { recursive: true });
      const regularFile = join(cwd, "plain-file");
      await writeFile(regularFile, "not a directory\n");

      vi.spyOn(process, "cwd").mockReturnValue(cwd);

      // Default (management & explicit --swarm): NEVER probes or attaches cwd fallback
      expect(await prepareCliAppReference("console")).toEqual({
        app: "console",
      });

      // Implicit launch opt-in: attaches fallback path only for a regular non-symlink directory
      expect(
        await prepareCliAppReference("console", {
          allowLocalCwdFallback: true,
        }),
      ).toEqual({
        app: "console",
        appLocalFallbackPath: resolve(cwd, "console"),
      });

      // Regular file with same name: never attached as directory fallback
      expect(
        await prepareCliAppReference("plain-file", {
          allowLocalCwdFallback: true,
        }),
      ).toEqual({
        app: "plain-file",
      });

      // Nonexistent bare name: never attached
      expect(
        await prepareCliAppReference("missing-app", {
          allowLocalCwdFallback: true,
        }),
      ).toEqual({
        app: "missing-app",
      });

      // Symlink to directory: never attached as automatic fallback
      const linkPath = join(cwd, "symlink-app");
      let symlinkCreated = false;
      try {
        await symlink(regularDir, linkPath, "dir");
        symlinkCreated = true;
      } catch {
        /* Platform/privilege may disallow symlink creation. */
      }
      if (symlinkCreated) {
        expect(
          await prepareCliAppReference("symlink-app", {
            allowLocalCwdFallback: true,
          }),
        ).toEqual({
          app: "symlink-app",
        });
      }

      // Explicit local path resolves to absolute path without appLocalFallbackPath
      expect(await prepareCliAppReference("./console")).toEqual({
        app: resolve(cwd, "./console"),
      });
      await expect(
        prepareCliAppReference("./does-not-exist", {
          verifyExplicitPathExists: true,
        }),
      ).rejects.toThrow();

      // builtin:// rejected with INVALID_BUILTIN_URI
      await expect(
        prepareCliAppReference("builtin://console"),
      ).rejects.toMatchObject({
        code: "INVALID_BUILTIN_URI",
        exitCode: 2,
      });
    });
  },
);

describe(
  "Bare App name resolution, cwd anti-hijacking, fallback, and NOT_FOUND (AR-03–AR-10)",
  { tags: ["release-e2e"] },
  () => {
    it("AR-03/04/05/07/08/09/10: prioritizes ipab/apps/<name> over CLI cwd, falls back cleanly, isolates MCP from Daemon cwd, and reports clear NOT_FOUND", async () => {
      const harness = await startHarness();
      const cliCwd = await makeTempWorkDir("cli-cwd");
      const mcpClient = await harness.connectClient();
      try {
        const note = await content(harness.store, "hello", {
          title: "Target Note",
        });
        const encodedNote = await encodeSchema(note.definition);
        const supported = schemaCar(
          [encodedNote.cid],
          [{ cid: encodedNote.cid, bytes: encodedNote.bytes }],
        );

        // Build App A (installed in local Swarm at ipab/apps/console)
        const cidA = await makeStoreApp(
          harness.store,
          "/* app-a */ process.exit(0);\n",
          supported,
        );

        // Build local directory ./console (App B, distinct CID) in CLI cwd
        const localConsoleDir = join(cliCwd, "console");
        await writeLocalAppDir(
          localConsoleDir,
          "Local Folder App B",
          supported,
        );
        // Also build local directory ./my-local-app (not installed in Swarm) for fallback test AR-09
        const localFallbackDir = join(cliCwd, "my-local-app");
        await writeLocalAppDir(
          localFallbackDir,
          "Local Fallback App",
          supported,
        );
        // Place a regular file ./missing-app to confirm files never trigger fallback (AR-10)
        await writeFile(join(cliCwd, "missing-app"), "plain file");

        // Install App A at local Swarm ipab/apps/console
        const setConsole = await cli(harness.stateDir, [
          "app",
          "set",
          "console",
          cidA,
          "--swarm",
          "local",
          "--json",
        ]);
        expect(setConsole.code, setConsole.err).toBe(0);

        const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cliCwd);
        try {
          // AR-07: CLI cwd has ./console, yet all 4 CLI bare-name entrypoints prioritize ipab/apps/console (cidA)
          const inspectBare = await cli(harness.stateDir, [
            "app",
            "inspect",
            "console",
            "--json",
          ]);
          expect(inspectBare.code, inspectBare.err).toBe(0);
          expect(JSON.parse(inspectBare.out)).toMatchObject({
            app: { cid: cidA, path: "ipab/apps/console" },
          });

          // Explicit ./console hits the local folder (cidB !== cidA)
          const inspectExplicit = await cli(harness.stateDir, [
            "app",
            "inspect",
            "./console",
            "--json",
          ]);
          expect(inspectExplicit.code, inspectExplicit.err).toBe(0);
          const cidB = (
            JSON.parse(inspectExplicit.out) as { app: { cid: string } }
          ).app.cid;
          expect(cidB).not.toBe(cidA);

          const bindBare = await cli(harness.stateDir, [
            "binding",
            "set",
            note.schema,
            "console",
            "--json",
          ]);
          expect(bindBare.code, bindBare.err).toBe(0);
          const bindResolve = await cli(harness.stateDir, [
            "binding",
            "resolve",
            note.schema,
            "--json",
          ]);
          expect(bindResolve.code, bindResolve.err).toBe(0);
          const resolvedBinding = JSON.parse(bindResolve.out) as Record<
            string,
            unknown
          >;
          expect(resolvedBinding).toMatchObject({ appCid: cidA });
          expect("builtinDefault" in resolvedBinding).toBe(false);

          const execBare = await cli(harness.stateDir, [
            "exec",
            "--wait",
            "--no-browser",
            "--json",
            "console",
          ]);
          expect(execBare.code, execBare.err).toBe(0);
          expect(JSON.parse(execBare.out)).toMatchObject({ appCid: cidA });

          const openBare = await cli(harness.stateDir, [
            "open",
            "--wait",
            "--no-browser",
            "--json",
            note.root,
            "--app",
            "console",
          ]);
          expect(openBare.code, openBare.err).toBe(0);
          expect(JSON.parse(openBare.out)).toMatchObject({ appCid: cidA });

          // BUG-012: Management commands NEVER fall back to CLI cwd for bare names; explicit ./path still works
          const inspectBareMiss = await cli(harness.stateDir, [
            "app",
            "inspect",
            "my-local-app",
            "--json",
          ]);
          expect(inspectBareMiss.code).toBe(1);
          expect(JSON.parse(inspectBareMiss.out)).toMatchObject({
            code: "NOT_FOUND",
          });

          const inspectExplicitLocal = await cli(harness.stateDir, [
            "app",
            "inspect",
            "./my-local-app",
            "--json",
          ]);
          expect(inspectExplicitLocal.code, inspectExplicitLocal.err).toBe(0);
          const localDirCid = (
            JSON.parse(inspectExplicitLocal.out) as { app: { cid: string } }
          ).app.cid;
          expect(localDirCid).toBeTruthy();

          const bindBareMiss = await cli(harness.stateDir, [
            "binding",
            "set",
            note.schema,
            "my-local-app",
            "--replace",
            "--json",
          ]);
          expect(bindBareMiss.code).toBe(1);
          expect(JSON.parse(bindBareMiss.out)).toMatchObject({
            code: "NOT_FOUND",
          });

          const bindExplicitLocal = await cli(harness.stateDir, [
            "binding",
            "set",
            note.schema,
            "./my-local-app",
            "--replace",
            "--json",
          ]);
          expect(bindExplicitLocal.code, bindExplicitLocal.err).toBe(0);
          const bindFallbackResolved = await cli(harness.stateDir, [
            "binding",
            "resolve",
            note.schema,
            "--json",
          ]);
          expect(JSON.parse(bindFallbackResolved.out)).toMatchObject({
            appCid: localDirCid,
          });

          // Implicit CLI launch (no --swarm) falls back to CLI cwd ./my-local-app
          const execFallback = await cli(harness.stateDir, [
            "exec",
            "--wait",
            "--no-browser",
            "--json",
            "my-local-app",
          ]);
          expect(execFallback.code, execFallback.err).toBe(0);
          expect(JSON.parse(execFallback.out)).toMatchObject({
            appCid: localDirCid,
          });

          const openFallback = await cli(harness.stateDir, [
            "open",
            "--wait",
            "--no-browser",
            "--json",
            note.root,
            "--app",
            "my-local-app",
          ]);
          expect(openFallback.code, openFallback.err).toBe(0);
          expect(JSON.parse(openFallback.out)).toMatchObject({
            appCid: localDirCid,
          });

          // Explicit --swarm launch NEVER falls back to CLI cwd ./my-local-app
          const execExplicitSwarmMiss = await cli(harness.stateDir, [
            "exec",
            "--swarm",
            "local",
            "--no-browser",
            "--json",
            "my-local-app",
          ]);
          expect(execExplicitSwarmMiss.code).toBe(1);
          expect(JSON.parse(execExplicitSwarmMiss.out)).toMatchObject({
            code: "NOT_FOUND",
          });

          const openExplicitSwarmMiss = await cli(harness.stateDir, [
            "open",
            "--swarm",
            "local",
            "--no-browser",
            "--json",
            note.root,
            "--app",
            "my-local-app",
          ]);
          expect(openExplicitSwarmMiss.code).toBe(1);
          expect(JSON.parse(openExplicitSwarmMiss.out)).toMatchObject({
            code: "NOT_FOUND",
          });

          // AR-08: Daemon cwd (which is mocked to cliCwd containing ./console and ./my-local-app) NEVER pollutes MCP!
          // Stage A: ipab/apps/console installed -> MCP resolves cidA
          const mcpInspectInstalled = await mcpClient.callTool({
            name: "app_inspect",
            arguments: { app: "console" },
          });
          expect(mcpInspectInstalled.isError).not.toBe(true);
          expect(mcpInspectInstalled.structuredContent).toMatchObject({
            app: { cid: cidA },
          });

          // Stage B: my-local-app exists in Daemon cwd but NOT in Swarm -> MCP MUST return NOT_FOUND
          for (const call of [
            { name: "app_inspect", arguments: { app: "my-local-app" } },
            {
              name: "binding_set",
              arguments: {
                schemaCid: note.schema,
                appRef: "my-local-app",
              },
            },
            {
              name: "session_exec",
              arguments: { app: "my-local-app", openBrowser: false },
            },
            {
              name: "session_open",
              arguments: {
                target: note.root,
                app: "my-local-app",
                openBrowser: false,
              },
            },
          ]) {
            const mcpRes = await mcpClient.callTool(call);
            expect(mcpRes.isError, call.name).toBe(true);
            expect(mcpRes.structuredContent).toMatchObject({
              code: "NOT_FOUND",
            });
          }

          // MCP app_set with bare appRef MUST NOT probe Daemon cwd even when ./my-local-app exists
          const mcpAppSetBare = await mcpClient.callTool({
            name: "app_set",
            arguments: { name: "foo", appRef: "my-local-app" },
          });
          expect(mcpAppSetBare.isError).toBe(true);
          expect(mcpAppSetBare.structuredContent).toMatchObject({
            code: "VALIDATION_ERROR",
          });

          // CLI app set and MCP app_set accept ipfs://<CID> and normalize to canonical CIDv1
          const cliAppSetIpfs = await cli(harness.stateDir, [
            "app",
            "set",
            "ipfs-cli-app",
            `ipfs://${cidA}`,
            "--swarm",
            "local",
            "--json",
          ]);
          expect(cliAppSetIpfs.code, cliAppSetIpfs.err).toBe(0);
          expect(JSON.parse(cliAppSetIpfs.out)).toMatchObject({
            name: "ipfs-cli-app",
            cid: cidA,
          });

          const mcpAppSetIpfs = await mcpClient.callTool({
            name: "app_set",
            arguments: {
              name: "ipfs-mcp-app",
              appRef: `ipfs://${cidA}`,
            },
          });
          expect(mcpAppSetIpfs.isError).not.toBe(true);
          expect(mcpAppSetIpfs.structuredContent).toMatchObject({
            name: "ipfs-mcp-app",
            cid: cidA,
          });

          // AR-10: Neither Swarm nor fallback dir matches (even with regular file ./missing-app) -> clear NOT_FOUND
          for (const argv of [
            ["exec", "--no-browser", "--json", "missing-app"],
            [
              "open",
              "--no-browser",
              "--json",
              note.root,
              "--app",
              "missing-app",
            ],
            ["app", "inspect", "--json", "missing-app"],
            ["binding", "set", "--json", note.schema, "missing-app"],
          ]) {
            const res = await cli(harness.stateDir, argv);
            expect(res.code, argv.join(" ")).toBe(1);
            const payload = JSON.parse(res.out) as {
              code: string;
              error: string;
            };
            expect(payload.code).toBe("NOT_FOUND");
            expect(payload.error).toContain("missing-app");
            expect(payload.error).toContain("ipab/apps/missing-app");
            expect(payload.error).toContain("ipab app list");
            expect(payload.error).toContain("./missing-app");
          }

          // AR-05: Custom meta.appPath ("custom/apps") is respected for bare <name>
          const customRootCid = await importFiles(harness.store, {
            ".bundle.yaml": JSON.stringify({
              title: "Custom Local Swarm",
              entry: "entry.json",
              type: ".bundle-type.yaml",
            }),
            ".bundle-type.yaml": JSON.stringify(swarmRootType),
            "entry.json": JSON.stringify({
              appPath: "custom/apps",
              bindingPath: "ipab/bindings",
              templatePath: "templates",
              skillPath: "skills",
            }),
          });
          const existingHead = harness.service.state.localSwarmHead()!;
          const nextValueCid = await valueCid({ root: customRootCid });
          harness.service.state.compareAndSwapLocalSwarmHead(
            existingHead.valueCid,
            {
              headCid: customRootCid,
              valueCid: nextValueCid,
              updatedAt: new Date().toISOString(),
            },
          );
          const customAppCid = await makeStoreApp(
            harness.store,
            "/* custom-path-app */ process.exit(0);\n",
            supported,
          );
          const installCustom = await cli(harness.stateDir, [
            "fs",
            "set",
            "custom/apps/custom-tool",
            customAppCid,
            "--swarm",
            "local",
          ]);
          expect(installCustom.code, installCustom.err).toBe(0);
          const inspectCustom = await cli(harness.stateDir, [
            "app",
            "inspect",
            "custom-tool",
            "--json",
          ]);
          expect(inspectCustom.code, inspectCustom.err).toBe(0);
          expect(JSON.parse(inspectCustom.out)).toMatchObject({
            app: { cid: customAppCid, path: "custom/apps/custom-tool" },
          });
          const execCustom = await cli(harness.stateDir, [
            "exec",
            "--wait",
            "--no-browser",
            "--json",
            "custom-tool",
          ]);
          expect(execCustom.code, execCustom.err).toBe(0);
          expect(JSON.parse(execCustom.out)).toMatchObject({
            appCid: customAppCid,
          });
        } finally {
          cwdSpy.mockRestore();
        }
      } finally {
        await harness.close();
      }
    }, 45_000);
  },
);
