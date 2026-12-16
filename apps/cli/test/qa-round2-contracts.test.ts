import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryTree } from "@ipab/bundle-builder";
import { initApp } from "../src/app-authoring.js";
import { appTemplate, renderTemplate } from "../src/app-templates.js";
import { parse as parseCli, runCli } from "../src/cli.js";
import {
  effectiveConfig,
  parseValue,
  validateUserConfig,
} from "../src/config.js";
import { doctorDevice, type DoctorOptions } from "../src/doctor.js";
import { HostError } from "../src/host-error.js";
import {
  MAX_SESSION_NOTE_CODE_POINTS,
  MAX_SESSION_NOTE_HISTORY_LIMIT,
  normalizeSessionNote,
  normalizeSessionNoteHistoryParams,
  parseExpectedNoteVersion,
} from "../src/session-note.js";
import { prepareStateStorage } from "../src/state-storage.js";
import { State } from "../src/state.js";
import { createConsoleGrant } from "../src/system-console.js";
import {
  templateParameters,
  templateSchema,
  type TemplateDefinition,
} from "../src/template-definition.js";
import { templateOutputPath } from "../src/template-paths.js";
import {
  seedTemplateNames,
  seedTemplateSource,
} from "../src/template-source.js";
import { startHarness } from "./daemon-mcp-harness.js";
import { fixture } from "./helpers.js";

async function makeCidV1(label: string): Promise<string> {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  return CID.createV1(0x55, digest).toString();
}

const VALID_CID_V0 = "QmYjtig7VJQ6XsnUjqqJvj7QaMcCAwtrgNdahSiFofrE7o";
const VALID_CID_V0_AS_V1 = CID.parse(VALID_CID_V0).toV1().toString();

function doctorOptions(): DoctorOptions {
  return {
    tty: false,
    confirm: () => Promise.resolve(false),
  };
}

describe("Round 2 QA: Area 1 — console.cid / IPAB_CONSOLE_CID / doctor system-console", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces IPAB_CONSOLE_CID env precedence over saved user config and resets with default/empty", async () => {
    const userCid = await makeCidV1("user-console");
    const envCid = await makeCidV1("env-console");

    const fromUser = effectiveConfig(
      { "console.cid": userCid },
      { json: false },
      {},
    ).find((item) => item.key === "console.cid");
    expect(fromUser).toEqual({
      key: "console.cid",
      value: userCid,
      source: "user",
    });

    const fromEnv = effectiveConfig(
      { "console.cid": userCid },
      { json: false },
      { IPAB_CONSOLE_CID: envCid },
    ).find((item) => item.key === "console.cid");
    expect(fromEnv).toEqual({
      key: "console.cid",
      value: envCid,
      source: "env",
    });

    const resetViaDefault = effectiveConfig(
      { "console.cid": userCid },
      { json: false },
      { IPAB_CONSOLE_CID: "default" },
    ).find((item) => item.key === "console.cid");
    expect(resetViaDefault).toEqual({
      key: "console.cid",
      value: null,
      source: "env",
    });

    const resetViaEmpty = effectiveConfig(
      { "console.cid": userCid },
      { json: false },
      { IPAB_CONSOLE_CID: "   " },
    ).find((item) => item.key === "console.cid");
    expect(resetViaEmpty).toEqual({
      key: "console.cid",
      value: null,
      source: "env",
    });
  });

  it("canonicalizes CIDv0 to CIDv1 and rejects invalid CIDs and non-string values with exit code 2", () => {
    expect(parseValue("console.cid", VALID_CID_V0, true)).toBe(
      VALID_CID_V0_AS_V1,
    );
    expect(parseValue("console.cid", `  ${VALID_CID_V0}  `, false)).toBe(
      VALID_CID_V0_AS_V1,
    );

    for (const bad of [
      "not-a-cid",
      "bafy",
      "builtin://console",
      "ipab://local/console",
      123,
      true,
      {},
      [],
    ]) {
      let caught: unknown;
      try {
        parseValue("console.cid", bad, typeof bad === "string");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HostError);
      expect((caught as HostError).exitCode).toBe(2);
      expect((caught as HostError).code).toBe("INVALID_ARGUMENT");
    }

    expect(() => validateUserConfig({ "console.cid": "invalid-cid" })).toThrow(
      "Malformed user configuration",
    );
  });

  it("doctor system-console respects IPAB_CONSOLE_CID precedence, handles invalid env without crashing, and rejects non-file block path", async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-qa-r2-doctor-"));
    tempDirs.push(root);
    const stateDir = join(root, "state");
    const homeDir = join(root, "home");
    const storeData = join(root, "store-data");
    const blocksDir = join(storeData, "blocks");
    const storeConfigPath = join(root, "store.json");
    await mkdir(homeDir, { recursive: true });
    await mkdir(blocksDir, { recursive: true });
    await writeFile(
      storeConfigPath,
      JSON.stringify({ backend: "local", dataDir: storeData }),
    );
    prepareStateStorage(stateDir);

    const savedCid = await makeCidV1("saved-console-block");
    const envCid = await makeCidV1("env-console-block");

    // Save savedCid in state.sqlite and create its block on disk
    const state = new State(stateDir);
    try {
      state.setConfig("console.cid", savedCid);
    } finally {
      state.close();
    }
    await writeFile(join(blocksDir, savedCid), new Uint8Array([1, 2, 3]));

    const baseEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      TASK_CONTENT_CONFIG: storeConfigPath,
    };

    // Saved CID has block -> ok
    const savedOk = await doctorDevice(stateDir, baseEnv, doctorOptions());
    expect(savedOk.checks.find((c) => c.id === "system-console")).toMatchObject(
      {
        id: "system-console",
        capability: "base",
        required: false,
        repairable: false,
        status: "ok",
      },
    );

    // Env CID overrides saved CID; env block is missing -> warning (non-blocking)
    const envMissing = await doctorDevice(
      stateDir,
      { ...baseEnv, IPAB_CONSOLE_CID: envCid },
      doctorOptions(),
    );
    const envMissingCheck = envMissing.checks.find(
      (c) => c.id === "system-console",
    );
    expect(envMissingCheck).toMatchObject({
      id: "system-console",
      capability: "base",
      required: false,
      repairable: false,
      status: "warning",
    });
    expect(envMissingCheck?.message).toContain(envCid);

    // Block path is a directory, not a regular file -> warning
    await mkdir(join(blocksDir, envCid), { recursive: true });
    const dirBlock = await doctorDevice(
      stateDir,
      { ...baseEnv, IPAB_CONSOLE_CID: envCid },
      doctorOptions(),
    );
    expect(
      dirBlock.checks.find((c) => c.id === "system-console"),
    ).toMatchObject({
      id: "system-console",
      required: false,
      status: "warning",
    });

    // Invalid IPAB_CONSOLE_CID -> flags state check as invalid and system-console as not-checked (does not crash doctor)
    const invalidEnv = await doctorDevice(
      stateDir,
      { ...baseEnv, IPAB_CONSOLE_CID: "not-a-valid-cid" },
      doctorOptions(),
    );
    expect(invalidEnv.ready).toBe(false);
    expect(invalidEnv.checks.find((c) => c.id === "state")?.status).toBe(
      "invalid",
    );
    expect(
      invalidEnv.checks.find((c) => c.id === "system-console"),
    ).toMatchObject({
      id: "system-console",
      required: false,
      status: "not-checked",
    });
  }, 15_000);

  it("never grants consoleGrant when unconfigured and returns CONSOLE_NOT_CONFIGURED without crashing daemon", async () => {
    const arbitraryCid = await makeCidV1("untrusted-app");
    expect(
      createConsoleGrant({
        runId: "run-1",
        appCid: arbitraryCid,
        currentBuiltinConsoleCid: null,
        generation: "gen-1",
      }),
    ).toBeNull();

    const harness = await startHarness();
    const mcpClient = await harness.connectClient();
    try {
      // Unconfigured console.cid: session_exec("builtin://console") -> CONSOLE_NOT_CONFIGURED
      const res = await mcpClient.callTool({
        name: "session_exec",
        arguments: {
          app: "builtin://console",
          openBrowser: false,
        },
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        code: "CONSOLE_NOT_CONFIGURED",
      });
      const mcpText = (res.content as Array<{ type: string; text?: string }>)[0]
        ?.text;
      expect(mcpText).toContain(
        "[CONSOLE_NOT_CONFIGURED] System Console is not configured (installed separately from @ipab/cli)",
      );
      expect(mcpText).toContain("ipab config set console.cid <CID>");
      expect(mcpText).toContain("IPAB_CONSOLE_CID");
      expect(mcpText).not.toContain("no longer bundled");
      expect(mcpText).not.toContain("ipab doctor");

      // CLI exec --json builtin://console returns CONSOLE_NOT_CONFIGURED on stderr and structured JSON on stdout
      const cliOut: string[] = [];
      const cliErr: string[] = [];
      const cliCode = await runCli(
        [
          "--state-dir",
          harness.stateDir,
          "--json",
          "exec",
          "--no-open",
          "builtin://console",
        ],
        {
          out: (text) => {
            cliOut.push(text);
          },
          err: (text) => {
            cliErr.push(text);
          },
          tty: false,
          confirm: () => Promise.resolve(false),
        },
      );
      expect(cliCode).toBe(1);
      expect(cliErr.join("\n")).toContain("[CONSOLE_NOT_CONFIGURED]");
      expect(cliErr.join("\n")).toContain(
        "System Console is not configured (installed separately from @ipab/cli)",
      );
      expect(cliErr.join("\n")).toContain("IPAB_CONSOLE_CID");
      expect(cliErr.join("\n")).not.toContain("no longer bundled");
      const parsedCliJson = JSON.parse(cliOut.join("\n")) as {
        code: string;
        exitCode: number;
        error: string;
      };
      expect(parsedCliJson).toMatchObject({
        code: "CONSOLE_NOT_CONFIGURED",
        exitCode: 1,
      });
      expect(parsedCliJson.error).toContain(
        "System Console is not configured (installed separately from @ipab/cli)",
      );

      // Daemon remains healthy after CONSOLE_NOT_CONFIGURED
      const statusRes = await mcpClient.callTool({
        name: "daemon_status",
        arguments: {},
      });
      expect(statusRes.isError).not.toBe(true);

      // Configured console.cid with missing local blocks -> fails cleanly without crashing daemon
      const missingBlockCid = await makeCidV1("missing-console-blocks");
      harness.service.state.setConfig("console.cid", missingBlockCid);
      const missingRes = await mcpClient.callTool({
        name: "session_exec",
        arguments: {
          app: "builtin://console",
          openBrowser: false,
        },
      });
      expect(missingRes.isError).toBe(true);
      expect(missingRes.structuredContent).not.toMatchObject({
        code: "CONSOLE_NOT_CONFIGURED",
      });

      // Daemon still healthy and no console session was created
      const listRes = await mcpClient.callTool({
        name: "session_list",
        arguments: {},
      });
      expect(listRes.isError).not.toBe(true);
      const sessions = (
        listRes.structuredContent as { sessions?: unknown[] } | undefined
      )?.sessions;
      expect(sessions ?? []).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });
});

describe("Round 2 QA: Area 2 — Built-in 4 project templates (node, web-app, mcp-app, open-app)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  const requiredParamsByTemplate: Record<
    (typeof seedTemplateNames)[number],
    readonly string[]
  > = {
    node: [],
    "web-app": ["webAppDependency=0.1.0"],
    "mcp-app": ["mcpAppsSdkDependency=0.1.0"],
    "open-app": ["openSdkDependency=0.1.0"],
  };

  it.each(seedTemplateNames)(
    "renders built-in template %s with special characters into valid JSON and YAML files",
    async (templateName) => {
      const source = await seedTemplateSource(templateName);
      const projectName = `qa-${templateName}-demo`;
      const trickyDescription =
        "Quotes \"double\" & 'single', backslash \\, colon: yes, hash #1, unicode 你好";
      const files = await renderTemplate(source.tree, projectName, {
        parameters: [
          `description=${trickyDescription}`,
          ...requiredParamsByTemplate[templateName],
        ],
      });

      expect(files.has("package.json")).toBe(true);
      expect(files.has(".bundle.yaml")).toBe(true);

      for (const [path, content] of files) {
        const text =
          typeof content === "string"
            ? content
            : new TextDecoder("utf-8", { fatal: true }).decode(content);
        if (path.endsWith(".json")) {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          expect(typeof parsed).toBe("object");
          if (path === "package.json") {
            expect(parsed.name).toBe(projectName);
            expect(parsed.description).toBe(trickyDescription);
          }
        } else if (path.endsWith(".yaml") || path.endsWith(".yml")) {
          const parsed = parseYaml(text) as Record<string, unknown>;
          expect(typeof parsed).toBe("object");
          if (path === ".bundle.yaml") {
            expect(parsed.title).toBe(projectName);
            expect(parsed.description).toBe(trickyDescription);
          }
        }
      }
    },
  );

  it("rejects invalid template name with a clear HostError", async () => {
    await expect(
      appTemplate("definitely-not-a-real-template-xyz", "my-app", {}),
    ).rejects.toThrow(/Unknown template/);
  });

  it("rejects non-empty target directory and regular file target without modifying existing contents", async () => {
    const work = await fixture();
    try {
      const templateDir = join(work.root, "tpl");
      await mkdir(join(templateDir, "project"), { recursive: true });
      await writeFile(
        join(templateDir, ".bundle.yaml"),
        stringifyYaml({
          title: "Simple",
          entry: "template.yaml",
          type: ".bundle-type.yaml",
        }),
      );
      await writeFile(
        join(templateDir, ".bundle-type.yaml"),
        stringifyYaml(templateSchema),
      );
      await writeFile(
        join(templateDir, "template.yaml"),
        stringifyYaml({
          version: 1,
          root: "project",
          render: { suffix: ".liquid" },
          parameters: {
            name: { type: "string", required: true },
            description: { type: "string", default: "" },
          },
        }),
      );
      await writeFile(
        join(templateDir, "project", "README.md.liquid"),
        "# {{ name }}\n",
      );

      // Non-empty directory
      const nonEmptyDir = join(work.root, "existing-dir");
      await mkdir(nonEmptyDir, { recursive: true });
      await writeFile(join(nonEmptyDir, "keep.txt"), "precious");
      await expect(
        initApp("my-app", nonEmptyDir, { template: templateDir }),
      ).rejects.toThrow(/not empty or not a regular directory/);
      expect(await readFile(join(nonEmptyDir, "keep.txt"), "utf8")).toBe(
        "precious",
      );

      // Regular file target
      const fileTarget = join(work.root, "existing-file");
      await writeFile(fileTarget, "untouched");
      await expect(
        initApp("my-app", fileTarget, { template: templateDir }),
      ).rejects.toThrow(/not empty or not a regular directory/);
      expect(await readFile(fileTarget, "utf8")).toBe("untouched");
    } finally {
      await work.cleanup();
    }
  });

  it("rejects path traversal and unsafe output paths in templates and prototype-pollution --param keys", async () => {
    for (const unsafe of [
      "project/../escape.txt",
      "project/sub/../../escape.txt",
      "project/node_modules/evil.js",
      "project/.git/config",
      "project/dist/out.js",
      "project/CON.txt",
      "project/nul",
    ]) {
      expect(() => templateOutputPath(unsafe, "file")).toThrow();
    }

    const def: TemplateDefinition = {
      version: 1,
      root: "project",
      render: { suffix: ".liquid" },
      parameters: {
        name: { type: "string", required: true },
        description: { type: "string", default: "" },
        meta: { type: "json", default: {} },
      },
    };
    expect(() =>
      templateParameters(def, "demo", ["__proto__=polluted"]),
    ).toThrow(/Invalid template parameter name/);
    expect(() =>
      templateParameters(def, "demo", ["constructor=polluted"]),
    ).toThrow(/Invalid template parameter name/);
    expect(() =>
      templateParameters(def, "demo", ['meta={"__proto__":{"a":1}}']),
    ).toThrow(/Unsafe template JSON key/);
    expect(() =>
      templateParameters(def, "demo", ['meta={"constructor":{}}']),
    ).toThrow(/Unsafe template JSON key/);

    // Also verify renderTemplate rejects a template tree containing traversal output paths
    const encode = (s: string) => new TextEncoder().encode(s);
    const badTree = memoryTree(
      new Map([
        [
          ".bundle.yaml",
          encode(
            stringifyYaml({
              title: "Bad",
              entry: "template.yaml",
              type: ".bundle-type.yaml",
            }),
          ),
        ],
        [".bundle-type.yaml", encode(stringifyYaml(templateSchema))],
        ["template.yaml", encode(stringifyYaml(def))],
        ["project/CON.txt", encode("nope")],
      ]),
    );
    await expect(renderTemplate(badTree, "demo", {})).rejects.toThrow(
      /Unsafe template output path/,
    );
  });
});

describe("Round 2 QA: Area 3 — CLI Exit Code (0/1/2/3) & Global Option Placement Contracts", () => {
  it("rejects duplicate --swarm on single-domain commands and rejects --swarm on non-swarm commands with exit code 2", async () => {
    const cases: readonly (readonly string[])[] = [
      ["--swarm", "local", "--swarm", "other", "fs", "ls"],
      ["fs", "ls", "--swarm", "local", "--swarm", "other"],
      ["--swarm", "local", "fs", "stat", "--swarm", "other", "/a"],
      ["--swarm", "local", "exec", "--swarm", "other", "builtin://console"],
      ["--swarm", "local", "doctor"],
      ["doctor", "--swarm", "local"],
      ["--swarm", "local", "config", "list"],
      ["--swarm", "local", "session", "list"],
    ];
    for (const argv of cases) {
      const err = vi.fn();
      const code = await runCli(argv, {
        tty: false,
        out: () => {},
        err,
        confirm: () => Promise.resolve(false),
      });
      expect(code, `argv=${argv.join(" ")}`).toBe(2);
    }
  });

  it("rejects fs cat --json in both pre-command and post-command placement with exit code 2", async () => {
    for (const argv of [
      ["--json", "fs", "cat", "/hello.txt"],
      ["fs", "cat", "--json", "/hello.txt"],
      ["fs", "cat", "/hello.txt", "--json"],
    ]) {
      const err = vi.fn();
      const code = await runCli(argv, {
        tty: false,
        out: () => {},
        err,
        confirm: () => Promise.resolve(false),
      });
      expect(code, `argv=${argv.join(" ")}`).toBe(2);
      expect(String(err.mock.calls[0]?.[0] ?? "")).toContain(
        "--json is not supported for fs cat",
      );
    }
  });

  it("stops option parsing at APP in ipab exec and forwards --json, --swarm, --help verbatim", () => {
    const parsed = parseCli([
      "--json",
      "--swarm",
      "local",
      "exec",
      "--no-open",
      "--wait",
      "builtin://console",
      "--json",
      "--swarm",
      "other",
      "--help",
      "-h",
      "--custom-flag=123",
    ]);
    expect(parsed.path).toBe("exec");
    expect(parsed.help).toBe(false);
    expect(parsed.flags.json).toBe(true);
    expect(parsed.flags.swarm).toBe("local");
    expect(parsed.options["no-open"]).toBe(true);
    expect(parsed.options.wait).toBe(true);
    expect(parsed.positional).toEqual([
      "builtin://console",
      "--json",
      "--swarm",
      "other",
      "--help",
      "-h",
      "--custom-flag=123",
    ]);

    // Help before APP still triggers CLI help
    const helpParsed = parseCli(["exec", "--help", "builtin://console"]);
    expect(helpParsed.path).toBe("exec");
    expect(helpParsed.help).toBe(true);
  });

  it("supports global options before and after command path and rejects duplicate global options with exit code 2", () => {
    const before = parseCli(["--json", "--state-dir", "C:\\s", "doctor"]);
    const after = parseCli(["doctor", "--json", "--state-dir", "C:\\s"]);
    expect(before.flags).toEqual(after.flags);

    expect(() => parseCli(["--json", "doctor", "--json"])).toThrow(
      /Duplicate option --json/,
    );
    expect(() =>
      parseCli(["--state-dir", "a", "doctor", "--state-dir", "b"]),
    ).toThrow(/Duplicate option --state-dir/);
  });

  it("rejects --swarm vs ipab:// URI conflict on fs ls/stat/cat/get with exit code 2 even if one alias is unregistered", async () => {
    const harness = await startHarness();
    const env: NodeJS.ProcessEnv = {
      HOME: join(harness.workDir, "home"),
      USERPROFILE: join(harness.workDir, "home"),
    };
    try {
      for (const cmd of [
        ["--swarm", "unregistered-a", "fs", "ls", "ipab://local/"],
        ["--swarm", "local", "fs", "stat", "ipab://unregistered-b/file.txt"],
        ["--swarm", "local", "fs", "cat", "ipab://unregistered-b/file.txt"],
        ["--swarm", "local", "fs", "get", "ipab://unregistered-b/file.txt"],
      ]) {
        const err = vi.fn();
        const code = await runCli(
          ["--state-dir", harness.stateDir, ...cmd],
          {
            tty: false,
            out: () => {},
            err,
            confirm: () => Promise.resolve(false),
          },
          env,
        );
        expect(code, `cmd=${cmd.join(" ")}`).toBe(2);
        expect(String(err.mock.calls[0]?.[0] ?? "")).toContain(
          "conflicts with --swarm",
        );
      }
    } finally {
      await harness.close();
    }
  });
});

describe("Round 2 QA: Area 4 — MCP proxy & session_note_* tool contracts", () => {
  it("validates session_note normalization and history parameter boundaries strictly", () => {
    // Control characters rejected
    for (const bad of ["a\u0000b", "a\u0007b", "a\u001fb", "a\u007fb"]) {
      expect(() => normalizeSessionNote(bad)).toThrow(
        /disallowed control characters/,
      );
    }
    // Tabs and newlines allowed, CRLF normalized, whitespace-only -> null
    expect(normalizeSessionNote("line1\r\nline2\t!")).toBe("line1\nline2\t!");
    expect(normalizeSessionNote("   \r\n\t  ")).toBeNull();
    expect(normalizeSessionNote(null)).toBeNull();

    // Exact code point boundary passes, +1 fails with NOTE_TOO_LONG
    expect(normalizeSessionNote("a".repeat(MAX_SESSION_NOTE_CODE_POINTS))).toBe(
      "a".repeat(MAX_SESSION_NOTE_CODE_POINTS),
    );
    let tooLong: unknown;
    try {
      normalizeSessionNote("a".repeat(MAX_SESSION_NOTE_CODE_POINTS + 1));
    } catch (err) {
      tooLong = err;
    }
    expect(tooLong).toBeInstanceOf(HostError);
    expect((tooLong as HostError).code).toBe("NOTE_TOO_LONG");

    // expectedNoteVersion rejects negative, float, string, NaN
    for (const bad of [-1, 1.5, "0", Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => parseExpectedNoteVersion(bad)).toThrow(
        /non-negative integer/,
      );
    }

    // History params validation
    expect(() => normalizeSessionNoteHistoryParams({ limit: 0 })).toThrow();
    expect(() =>
      normalizeSessionNoteHistoryParams({
        limit: MAX_SESSION_NOTE_HISTORY_LIMIT + 1,
      }),
    ).toThrow();
    expect(() => normalizeSessionNoteHistoryParams({ limit: 1.5 })).toThrow();
    expect(() => normalizeSessionNoteHistoryParams({ order: "ASC" })).toThrow();
    expect(() =>
      normalizeSessionNoteHistoryParams({ beforeSeq: 5, afterSeq: 1 }),
    ).toThrow(/cannot be used together/);
    expect(() =>
      normalizeSessionNoteHistoryParams({ order: "asc", beforeSeq: 5 }),
    ).toThrow(/order="desc"/);
    expect(() =>
      normalizeSessionNoteHistoryParams({ order: "desc", afterSeq: 1 }),
    ).toThrow(/order="asc"/);
    expect(() =>
      normalizeSessionNoteHistoryParams({ order: "desc", beforeSeq: 0 }),
    ).toThrow(/positive integer/);
    expect(() =>
      normalizeSessionNoteHistoryParams({ order: "asc", afterSeq: -1 }),
    ).toThrow(/non-negative integer/);
  });

  it("enforces MCP session_note_set and session_note_history validation and error codes over live MCP harness", async () => {
    const harness = await startHarness();
    const mcpClient = await harness.connectClient();
    try {
      // Missing required note
      const missingNote = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: "00000000-0000-4000-8000-000000000001",
          expectedNoteVersion: 0,
        },
      });
      expect(missingNote.isError).toBe(true);
      expect(missingNote.structuredContent).toMatchObject({
        code: "VALIDATION_ERROR",
      });

      // Missing required expectedNoteVersion
      const missingVer = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: "00000000-0000-4000-8000-000000000001",
          note: "hello",
        },
      });
      expect(missingVer.isError).toBe(true);
      expect(missingVer.structuredContent).toMatchObject({
        code: "VALIDATION_ERROR",
      });

      // Whitespace-only sessionId
      const blankId = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: "   ",
          note: "hello",
          expectedNoteVersion: 0,
        },
      });
      expect(blankId.isError).toBe(true);
      expect(blankId.structuredContent).toMatchObject({
        code: "VALIDATION_ERROR",
      });

      // Unknown session -> SESSION_NOT_FOUND
      const notFoundSet = await mcpClient.callTool({
        name: "session_note_set",
        arguments: {
          sessionId: "00000000-0000-4000-8000-000000000001",
          note: "hello",
          expectedNoteVersion: 0,
        },
      });
      expect(notFoundSet.isError).toBe(true);
      expect(notFoundSet.structuredContent).toMatchObject({
        code: "SESSION_NOT_FOUND",
      });

      const notFoundHist = await mcpClient.callTool({
        name: "session_note_history",
        arguments: {
          sessionId: "00000000-0000-4000-8000-000000000001",
        },
      });
      expect(notFoundHist.isError).toBe(true);
      expect(notFoundHist.structuredContent).toMatchObject({
        code: "SESSION_NOT_FOUND",
      });
    } finally {
      await harness.close();
    }
  });
});
