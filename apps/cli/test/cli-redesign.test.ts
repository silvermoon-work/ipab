import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import * as childProcess from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeSchema } from "@ipab/bundle";
import { initHub, startHubServer } from "@ipab/hub";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { help, parse } from "../src/cli.js";
import { COMMAND_SPECS, SESSION_STATUSES } from "../src/cli-spec.js";
import {
  BUILTIN_SCHEMA_CIDS,
  isBuiltinReference,
  isBuiltinUri,
  parseBuiltinUri,
} from "../src/builtin-uri.js";
import { builtinContent } from "../src/builtins.js";
import { DaemonService, createDaemonApiHandler } from "../src/daemon-api.js";
import { serveDaemon, stopDaemon } from "../src/daemon.js";
import { accountIdentity } from "../src/identity.js";
import { isProcessAlive, killProcessTree } from "../src/process-kill.js";
import { State } from "../src/state.js";
import { bundledSkillSource, seedSkillSource } from "../src/skill-source.js";
import { startHarness } from "./daemon-mcp-harness.js";
import {
  cli,
  consoleFixtureApp,
  content,
  fixture,
  importFiles,
  record,
  app,
  schemaCar,
} from "./helpers.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof childProcess>()),
}));

describe(
  "CLI Redesign Unit Contracts (I01–I08, I27, I29–I30, I41)",
  { tags: ["unit"] },
  () => {
    const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

    it("I01: exposes exactly 16 top-level entries and bare group invocations return help", () => {
      const rootHelp = help();
      expect(rootHelp.split("\n")[0]).toBe(
        "IPAB — InterPlanetary Artifact Bench CLI",
      );
      const entries = [...rootHelp.matchAll(/^ {2}([a-z]+)\s+/gm)].map(
        (m) => m[1],
      );
      expect(entries.sort()).toEqual([
        "app",
        "binding",
        "bundle",
        "config",
        "daemon",
        "doctor",
        "exec",
        "fs",
        "mcp",
        "open",
        "profile",
        "session",
        "skill",
        "store",
        "swarm",
        "template",
      ]);

      for (const group of [
        "fs",
        "session",
        "swarm",
        "app",
        "binding",
        "template",
        "skill",
        "bundle",
        "store",
        "profile",
        "config",
        "daemon",
      ]) {
        const parsed = parse([group]);
        expect(parsed.help, `bare '${group}' should print help`).toBe(true);
        expect(help(group)).toContain("Usage:");
      }

      for (const sub of [
        "session note",
        "swarm member",
        "swarm request",
        "swarm authority",
      ]) {
        const parsed = parse(sub.split(" "));
        expect(parsed.help, `bare '${sub}' should print help`).toBe(true);
        expect(help(sub)).toContain("Usage:");
      }

      // Every registered leaf spec renders valid self-contained help
      for (const specPath of Object.keys(COMMAND_SPECS)) {
        const leafHelp = help(specPath);
        const spec = COMMAND_SPECS[specPath]!;
        expect(leafHelp, specPath).toContain("Usage:");
        expect(leafHelp, specPath).toContain("Examples:");
        expect(leafHelp, specPath).toContain("--state-dir PATH");
        if (spec.acceptsSwarm !== "none") {
          expect(leafHelp, specPath).toContain("--swarm URL_OR_ALIAS");
        }
        if (spec.acceptsJson) {
          expect(leafHelp, specPath).toContain("--json");
        }
      }

      // Session subcommand help examples use canonical UUIDs, never legacy s1/s2 IDs
      for (const sub of [
        "session show",
        "session note get",
        "session note set",
        "session note clear",
        "session note history",
        "session view",
        "session call",
        "session close",
        "session kill",
        "session rm",
      ]) {
        const sessionHelp = help(sub);
        expect(sessionHelp, sub).not.toMatch(/\bs[12]\b/);
        expect(sessionHelp, sub).toContain(
          "550e8400-e29b-41d4-a716-446655440000",
        );
      }

      // Root & leaf help reflect CLI contracts accurately
      expect(rootHelp).toMatch(/^\s+session\s+.*\bnote\b/m);
      expect(rootHelp).toMatch(
        /^\s+skill\s+List, resolve, set, rm, and sync Skills$/m,
      );
      expect(help("fs set")).toContain("--source SOURCE");
      expect(help("bundle assemble")).toContain("ipab.build.yaml");
    });

    it("I02: rejects all removed legacy commands and dead flags with exit code 2", () => {
      const removedInvocations: string[][] = [
        ["get", cid],
        ["search", "hello"],
        ["publish", "docs/a", cid],
        ["pin", cid],
        ["pin", "list"],
        ["unpin", cid],
        ["history", "list"],
        ["history", "show", "r1"],
        ["history", "remove", "r1"],
        ["register", "list"],
        ["templates", "list"],
        ["skills", "list"],
        ["build", "."],
        ["hub", "member", "list"],
        ["hub", "ui"],
        ["daemon", "ui"],
        ["swarm", "set", "work", "https://example.com/v1/a/b"],
        ["swarm", "remove", "work"],
        ["swarm", "members"],
        ["swarm", "profile"],
        ["setup"],
        ["init", "my-app"],
        // Removed / renamed commands and flags
        ["skill", "show", cid],
        ["skill", "set", cid, "--type", cid],
        ["skill", "rm", "--type", cid],
        ["template", "set", "starter", cid],
        ["template", "render", "starter", "my-app", "./dir"],
        ["swarm", "join", "https://hub.example", "--owner", "A".repeat(43)],
        [
          "swarm",
          "join",
          "https://hub.example",
          "--owner-key",
          "A".repeat(43),
          "--code",
          "abc",
        ],
        ["swarm", "connect", "https://hub.example", "--owner", "A".repeat(43)],
        [
          "swarm",
          "member",
          "list",
          "--url",
          "https://hub.example",
          "--owner-key",
          "A".repeat(43),
        ],
        ["fs", "search", "q", "--all"],
        ["open", cid, "--open"],
        ["open", cid, "--no-open"],
        ["exec", "--no-open", "console"],
        ["session", "view", "s1", "--no-open"],
        ["profile", "--name", "Alice"],
        ["profile", "set"],
        ["session", "note", "s1"],
        ["session", "note", "s1", "--clear"],
        ["session", "note", "s1", "--history"],
        // Dead flags
        ["fs", "cat", "docs/a", "--limit", "10"],
        ["fs", "ls", "--force"],
        ["fs", "ls", "--no-force"],
        ["skill", "sync", "--override-existing"],
        ["skill", "rm", "--global", "my-skill"],
        ["swarm", "request", "review", "req-1", "--approve"],
      ];

      for (const argv of removedInvocations) {
        expect(() => parse(argv), JSON.stringify(argv)).toThrow(
          expect.objectContaining({ exitCode: 2 }),
        );
      }
    });

    it("I03: enforces top-level vs command-local option placement and --flag=value syntax", () => {
      // Top-level rejects --swarm, --json, --store-gateway before command with usage
      for (const argv of [
        ["--swarm", "team", "fs", "ls"],
        ["--swarm=team", "fs", "ls"],
        ["--json", "fs", "ls"],
        ["--store-gateway", "http://127.0.0.1:8080", "fs", "ls"],
        ["--store-gateway=http://127.0.0.1:8080", "fs", "ls"],
        ["fs", "ls", "--store-gateway=http://127.0.0.1:8080"],
      ]) {
        expect(() => parse(argv), JSON.stringify(argv)).toThrow(
          expect.objectContaining({ exitCode: 2 }),
        );
        expect(() => parse(argv), JSON.stringify(argv)).toThrow(/Usage:/);
      }

      // --state-dir accepted before or after command; --swarm and --json accepted after command
      const cases = [
        ["fs", "ls", "docs/", "--swarm", "team", "--json"],
        ["fs", "ls", "--swarm=team", "--json", "docs/"],
        ["--state-dir=/tmp/st", "fs", "ls", "docs/", "--swarm", "team"],
        ["fs", "ls", "docs/", "--state-dir", "/tmp/st", "--json"],
      ];
      for (const argv of cases) {
        const parsed = parse(argv);
        expect(parsed.path).toBe("fs ls");
        expect(parsed.positional).toEqual(["docs/"]);
      }
      expect(parse(cases[0]!).flags).toMatchObject({
        swarm: "team",
        json: true,
      });
      expect(parse(cases[1]!).flags).toMatchObject({
        swarm: "team",
        json: true,
      });
      expect(parse(cases[2]!).flags).toMatchObject({
        stateDir: "/tmp/st",
        swarm: "team",
      });
      expect(parse(cases[3]!).flags).toMatchObject({
        stateDir: "/tmp/st",
        json: true,
      });
    });

    it("I04/I27: enforces --swarm cardinality, forbidden-swarm commands, and --hub-url/--owner-key pairing", () => {
      // binding set/rm allow multiple --swarm after command
      const multi = parse([
        "binding",
        "set",
        cid,
        cid,
        "--swarm",
        "local",
        "--swarm=team",
      ]);
      expect(multi.bindingSwarms).toEqual(["local", "team"]);

      const multiRm = parse([
        "binding",
        "rm",
        cid,
        "--swarm",
        "local",
        "--swarm",
        "team",
      ]);
      expect(multiRm.bindingSwarms).toEqual(["local", "team"]);

      // Single-domain commands reject multiple --swarm
      expect(() => parse(["fs", "ls", "--swarm", "a", "--swarm", "b"])).toThrow(
        expect.objectContaining({ exitCode: 2 }),
      );

      // Commands with acceptsSwarm: "none" reject --swarm with usage
      for (const argv of [
        ["session", "list", "--swarm", "local"],
        ["swarm", "list", "--swarm", "local"],
        ["swarm", "use", "local", "--swarm", "local"],
        ["swarm", "rm", "team", "--swarm", "local"],
        ["bundle", "inspect", cid, "--swarm", "local"],
        ["store", "usage", "--swarm", "local"],
        ["config", "get", "--swarm", "local"],
        ["doctor", "--swarm", "local"],
        ["daemon", "status", "--swarm", "local"],
        ["mcp", "--swarm", "local"],
      ]) {
        expect(() => parse(argv), JSON.stringify(argv)).toThrow(
          expect.objectContaining({ exitCode: 2 }),
        );
        expect(() => parse(argv), JSON.stringify(argv)).toThrow(/Usage:/);
      }

      // --hub-url / --owner-key must be paired and cannot combine with --swarm
      expect(() =>
        parse(["swarm", "member", "list", "--hub-url", "https://hub.example"]),
      ).toThrow(expect.objectContaining({ exitCode: 2 }));
      expect(() =>
        parse(["swarm", "member", "list", "--owner-key", "A".repeat(43)]),
      ).toThrow(expect.objectContaining({ exitCode: 2 }));
      expect(() =>
        parse([
          "swarm",
          "member",
          "list",
          "--swarm",
          "team",
          "--hub-url",
          "https://hub.example",
          "--owner-key",
          "A".repeat(43),
        ]),
      ).toThrow(expect.objectContaining({ exitCode: 2 }));

      // Explicit profile & session note subcommands parse cleanly
      expect(
        parse(["profile", "show", "--swarm", "team", "--json"]),
      ).toMatchObject({
        path: "profile show",
        flags: { swarm: "team", json: true },
      });
      expect(
        parse(["profile", "set", "--name", "Alice", "--description", ""]),
      ).toMatchObject({
        path: "profile set",
        options: { name: "Alice", description: "" },
      });
      expect(parse(["session", "note", "get", "s1", "--json"])).toMatchObject({
        path: "session note get",
        positional: ["s1"],
        flags: { json: true },
      });
      expect(
        parse([
          "session",
          "note",
          "set",
          "s1",
          "hello",
          "--expect-version",
          "2",
        ]),
      ).toMatchObject({
        path: "session note set",
        positional: ["s1", "hello"],
        options: { "expect-version": "2" },
      });
      expect(
        parse(["session", "note", "clear", "s1", "--expect-version", "3"]),
      ).toMatchObject({
        path: "session note clear",
        positional: ["s1"],
        options: { "expect-version": "3" },
      });
      expect(
        parse([
          "session",
          "note",
          "history",
          "s1",
          "--limit",
          "10",
          "--order",
          "asc",
          "--after-seq",
          "1",
        ]),
      ).toMatchObject({
        path: "session note history",
        positional: ["s1"],
        options: { limit: "10", order: "asc", "after-seq": "1" },
      });
    });

    it("I05/I06/I08: enforces --json bans, exec first-positional pass-through, and switch mutual exclusions", () => {
      // --json forbidden on fs cat, mcp, and daemon run (with usage)
      for (const argv of [
        ["fs", "cat", "docs/a", "--json"],
        ["mcp", "--json"],
        ["daemon", "run", "--json"],
      ]) {
        expect(() => parse(argv), JSON.stringify(argv)).toThrow(
          expect.objectContaining({ exitCode: 2 }),
        );
        expect(() => parse(argv), JSON.stringify(argv)).toThrow(/Usage:/);
      }

      // exec stops option parsing immediately at APP
      const execParsed = parse([
        "--state-dir",
        "/tmp/st",
        "exec",
        "--json",
        "--swarm",
        "local",
        "--wait",
        "--no-browser",
        "console",
        "--json",
        "--swarm",
        "other",
        "--help",
        "-h",
        "--unknown",
      ]);
      expect(execParsed.flags).toMatchObject({
        stateDir: "/tmp/st",
        json: true,
        swarm: "local",
      });
      expect(execParsed.options).toMatchObject({
        wait: true,
        "no-browser": true,
      });
      expect(execParsed.help).toBe(false);
      expect(execParsed.positional).toEqual([
        "console",
        "--json",
        "--swarm",
        "other",
        "--help",
        "-h",
        "--unknown",
      ]);

      // Refresh & browser switch mutual exclusions
      expect(() => parse(["open", cid, "--browser", "--no-browser"])).toThrow(
        expect.objectContaining({ exitCode: 2 }),
      );
      expect(() => parse(["open", cid, "--refresh", "--no-refresh"])).toThrow(
        expect.objectContaining({ exitCode: 2 }),
      );
      expect(() =>
        parse(["session", "view", "s1", "--browser", "--no-browser"]),
      ).toThrow(expect.objectContaining({ exitCode: 2 }));
    });

    it("I29/I30: parses builtin://schema/* URIs and rejects builtin://<app> and legacy builtin: prefixes", async () => {
      expect(isBuiltinUri("builtin://console")).toBe(false);
      expect(isBuiltinUri("builtin://swarm-explorer")).toBe(false);
      expect(isBuiltinUri("builtin://schema/node-app.v1")).toBe(true);
      expect(isBuiltinUri("builtin://schema/project-template.v1")).toBe(true);
      for (const disallowed of [
        "builtin://console",
        "builtin://swarm-explorer",
        "builtin://schema",
        "builtin://app",
        "builtin://template",
        "builtin://skill",
      ]) {
        expect(isBuiltinUri(disallowed)).toBe(false);
        expect(() => parseBuiltinUri(disallowed)).toThrow(
          expect.objectContaining({ exitCode: 2, code: "INVALID_BUILTIN_URI" }),
        );
      }

      expect(parseBuiltinUri("builtin://schema/node-app.v1")).toEqual({
        kind: "schema",
        name: "node-app.v1",
        uri: "builtin://schema/node-app.v1",
      });

      expect(BUILTIN_SCHEMA_CIDS.get("builtin://schema/node-app.v1")).toBe(cid);
      expect(
        BUILTIN_SCHEMA_CIDS.get("builtin://schema/project-template.v1"),
      ).toBeTruthy();

      const builtins = await builtinContent();
      expect(Object.keys(builtins)).toEqual(["blocks"]);
      expect(builtins.blocks.size).toBe(2);

      // Legacy builtin: prefixes are recognized as builtin references and rejected with INVALID_BUILTIN_URI
      for (const legacy of [
        "builtin:app.system-console",
        "builtin:app.swarm-explorer",
        "builtin:node-app.v1",
        "builtin:project-template.v1",
        "builtin:skill.ipab",
      ]) {
        expect(isBuiltinReference(legacy)).toBe(true);
        expect(isBuiltinUri(legacy)).toBe(false);
        expect(() => parseBuiltinUri(legacy)).toThrow(
          expect.objectContaining({ exitCode: 2, code: "INVALID_BUILTIN_URI" }),
        );
      }
    });

    it("I41: bundled skill.ipab.car seed is valid, accurate, and free of removed legacy CLI entries (BUG-002)", async () => {
      const seed = await seedSkillSource();
      expect(seed.cid).toBeTruthy();
      expect(seed.blocks.size).toBeGreaterThan(0);

      const bundled = await bundledSkillSource();
      expect(bundled.cid).toBe(seed.cid);
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const skillMd = decoder.decode(bundled.files.get("SKILL.md"));
      const usageMd = decoder.decode(bundled.files.get("references/USAGE.md"));
      const combined = `${skillMd}\n${usageMd}`;
      for (const forbidden of [
        "ipab history ",
        "ipab pin ",
        "ipab unpin",
        "ipab register ",
        "ipab templates ",
        "ipab skills ",
        "ipab hub ",
        "ipab daemon ui",
        "builtin:app.",
        "builtin:node-app.v1",
        "builtin:project-template.v1",
        "暂不支持远端 Hub Swarm",
      ]) {
        expect(combined).not.toContain(forbidden);
      }

      // 1. FS command inventory matches supported verbs only (no retired fs publish; keep valid template publish & session close --publish)
      const fsLayerMatch = usageMd.match(
        /Layer\s+1（共享文件系统）[^`]*`fs`（([^）]+)）/u,
      );
      expect(fsLayerMatch).not.toBeNull();
      const fsVerbs = [...fsLayerMatch![1]!.matchAll(/`([^`]+)`/g)].map(
        (m) => m[1],
      );
      expect(fsVerbs).toEqual([
        "ls",
        "stat",
        "cat",
        "get",
        "search",
        "set",
        "rm",
      ]);
      expect(usageMd).not.toMatch(/\bipab\s+fs\s+publish\b/u);
      expect(usageMd).toContain("ipab template publish");
      expect(usageMd).toContain("--publish TARGET");

      // 2. Distinct fs set --json (.cid) vs fs get --json (.cid === .targetCid); never attribute targetCid to fs set
      expect(usageMd).not.toMatch(
        /ipab fs set --json[^。\n]*ipab fs get --json[^。\n]*targetCid/su,
      );
      expect(usageMd).toMatch(/`ipab fs set --json`\s*返回的\s*`cid`/u);
      expect(usageMd).toMatch(
        /`ipab fs get --json`\s*返回的\s*`cid`\s*与\s*`targetCid`\s*相等/u,
      );

      // 3. bundle_inspect never unwraps Artifacts; --raw still validates; MCP fs_set/fs_rm signatures distinguished
      expect(usageMd).not.toMatch(/(?<!永不|绝不|不会|不)自动解包\s*Artifact/u);
      expect(usageMd).toMatch(
        /`bundle_inspect`[^。]*永不自动解包\s*Artifact/su,
      );
      expect(usageMd).toMatch(/`--raw`[^。]*不\s*跳过校验|不\s*跳过验证/su);
      expect(usageMd).toContain("fs_set(target, cid, expectedCid?)");
      expect(usageMd).toContain("fs_rm(target, expectedCid?)");

      // 4. All four template renders work without mandatory SDK overrides; SDK params are optional overrides
      expect(usageMd).not.toMatch(
        /必填\s*`--param\s+(?:webAppDependency|mcpAppsSdkDependency|openSdkDependency)=/u,
      );
      expect(usageMd).toContain("ipab template render node hello");
      expect(usageMd).toContain(
        "ipab template render web-app dashboard -o ./my-dashboard",
      );
      expect(usageMd).toContain(
        "ipab template render mcp-app tool-ui -o ./my-mcp-app",
      );
      expect(usageMd).toContain(
        "ipab template render open-app doc-editor -o ./my-open-app",
      );
      expect(usageMd).toContain("webAppDependency");
      expect(usageMd).toContain("mcpAppsSdkDependency");
      expect(usageMd).toContain("openSdkDependency");

      // 5. Remote Hub catalog support + no implicit installation on discovery/swarm sync
      expect(usageMd).toContain("ipab skill list --swarm work --refresh");
      expect(usageMd).toContain("ipab template list --swarm work --refresh");
      expect(usageMd).toMatch(/绝不[^。]*隐式安装/u);

      expect(combined).toContain("ipab exec console");
      expect(combined).toContain("ipab fs get");
      expect(combined).toContain("ipab session list");
      expect(usageMd).toContain("ipab.build.yaml");
    });

    it("DR-07: CLI root and subcommand help omit builtin://<app> while preserving builtin://schema/*", () => {
      const paths = [
        "",
        "fs get",
        "open",
        "exec",
        "session list",
        "session rm",
        "app inspect",
        "app set",
        "binding set",
      ] as const;

      for (const path of paths) {
        const rendered = help(path);
        expect(rendered, path || "root").not.toContain("builtin://console");
        expect(rendered, path || "root").not.toContain("builtin://<app>");
        expect(rendered, path || "root").not.toContain("builtin://<name>");
      }

      const rootHelp = help("");
      expect(rootHelp).toContain("builtin://schema/node-app.v1");
      expect(rootHelp).toContain("builtin://schema/project-template.v1");

      expect(help("exec")).toContain("ipab exec console");
      expect(help("exec")).toContain("ipab/apps/<name>");
      expect(help("open")).toContain("ipab/apps/<name>");
      expect(help("app inspect")).toContain("ipab/apps/<name>");
      expect(help("binding set")).toContain("console");
      expect(help("fs get")).toContain("builtin://schema/<name>");
    });
  },
);

describe(
  "CLI Redesign Integration (I09–I12, I16–I18, I23, I33–I38)",
  { tags: ["release-e2e"] },
  () => {
    let work: Awaited<ReturnType<typeof fixture>>;

    beforeEach(async () => {
      work = await fixture();
      const storeConfig = join(work.root, "store.json");
      await writeFile(storeConfig, JSON.stringify(work.store.configuration));
      vi.stubEnv("TASK_CONTENT_CONFIG", storeConfig);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await work.cleanup();
    });

    it("I09–I12: fs get exports plain UnixFS dir/file, direct Bundle vs --raw, installed Console, and enforces safety", async () => {
      // 1. Plain UnixFS directory (e.g. runs/.../output)
      const dirCid = await importFiles(work.store, {
        "report.txt": "hello output",
        "sub/data.json": '{"ok":true}',
      });
      const setDir = await cli(work.stateDir, [
        "fs",
        "set",
        "runs/2026-12-11/r1/output",
        dirCid,
      ]);
      expect(setDir.code, setDir.err).toBe(0);

      const dirOut = join(work.root, "plain-dir-out");
      const gotDir = await cli(work.stateDir, [
        "fs",
        "get",
        "runs/2026-12-11/r1/output",
        "-o",
        dirOut,
        "--json",
      ]);
      expect(gotDir.code, gotDir.err).toBe(0);
      const gotDirJson = JSON.parse(gotDir.out) as Record<string, unknown>;
      expect(gotDirJson).toMatchObject({
        kind: "directory",
        raw: false,
        destination: dirOut,
        filesWritten: 2,
      });
      expect(gotDirJson).not.toHaveProperty("unwrapped");
      expect(await readFile(join(dirOut, "report.txt"), "utf8")).toBe(
        "hello output",
      );
      expect(await readFile(join(dirOut, "sub", "data.json"), "utf8")).toBe(
        '{"ok":true}',
      );

      // 2. Single plain raw UnixFS file to explicit path and to existing empty directory
      const rawBytes = new TextEncoder().encode("single file content");
      const rawFileCid = CID.createV1(0x55, await sha256.digest(rawBytes));
      await work.store.put(rawFileCid, rawBytes);
      const fileCid = rawFileCid.toString();
      const setFile = await cli(work.stateDir, [
        "fs",
        "set",
        "notes/hello.txt",
        fileCid,
        "--json",
      ]);
      expect(setFile.code, setFile.err).toBe(0);

      const explicitFileOut = join(work.root, "copied.txt");
      const gotFile = await cli(work.stateDir, [
        "fs",
        "get",
        "notes/hello.txt",
        "-o",
        explicitFileOut,
        "--json",
      ]);
      expect(gotFile.code, gotFile.err).toBe(0);
      expect(await readFile(explicitFileOut, "utf8")).toBe(
        "single file content",
      );

      const emptyExistingDir = join(work.root, "existing-empty");
      mkdirSync(emptyExistingDir);
      const gotIntoDir = await cli(work.stateDir, [
        "fs",
        "get",
        "notes/hello.txt",
        "-o",
        emptyExistingDir,
        "--json",
      ]);
      expect(gotIntoDir.code, gotIntoDir.err).toBe(0);
      expect(await readFile(join(emptyExistingDir, "hello.txt"), "utf8")).toBe(
        "single file content",
      );

      // 3. I11: Non-empty destination directory is rejected
      const nonEmptyDir = join(work.root, "non-empty");
      mkdirSync(nonEmptyDir);
      writeFileSync(join(nonEmptyDir, "existing.txt"), "keep");
      const conflictDir = await cli(work.stateDir, [
        "fs",
        "get",
        "runs/2026-12-11/r1/output",
        "-o",
        nonEmptyDir,
      ]);
      expect(conflictDir.code).toBe(1);

      // 4. I11: Symlink destination is rejected
      const linkTarget = join(work.root, "symlink-target");
      mkdirSync(linkTarget);
      const symlinkDest = join(work.root, "symlink-dest");
      symlinkSync(linkTarget, symlinkDest, "junction");
      expect(lstatSync(symlinkDest).isSymbolicLink()).toBe(true);
      const symReject = await cli(work.stateDir, [
        "fs",
        "get",
        "runs/2026-12-11/r1/output",
        "-o",
        symlinkDest,
      ]);
      expect(symReject.code).toBe(1);

      // 5. I10: Direct Bundle default export vs --raw
      const note = await content(work.store, { text: "payload-v1" });
      const pub = await cli(work.stateDir, [
        "fs",
        "set",
        "docs/article",
        note.root,
        "--json",
      ]);
      expect(pub.code, pub.err).toBe(0);
      const boundCid = (JSON.parse(pub.out) as { cid: string }).cid;
      expect(boundCid).toBe(note.root);

      const exportDir = join(work.root, "bundle-export");
      const gotDefault = await cli(work.stateDir, [
        "fs",
        "get",
        "docs/article",
        "-o",
        exportDir,
        "--json",
      ]);
      expect(gotDefault.code, gotDefault.err).toBe(0);
      const gotDefaultJson = JSON.parse(gotDefault.out) as Record<
        string,
        unknown
      >;
      expect(gotDefaultJson).toMatchObject({
        targetCid: note.root,
        cid: note.root,
        raw: false,
      });
      expect(gotDefaultJson).not.toHaveProperty("unwrapped");

      const rawDir = join(work.root, "bundle-raw");
      const gotRaw = await cli(work.stateDir, [
        "fs",
        "get",
        "docs/article",
        "--raw",
        "-o",
        rawDir,
        "--json",
      ]);
      expect(gotRaw.code, gotRaw.err).toBe(0);
      const gotRawJson = JSON.parse(gotRaw.out) as Record<string, unknown>;
      expect(gotRawJson).toMatchObject({
        targetCid: note.root,
        cid: note.root,
        raw: true,
      });
      expect(gotRawJson).not.toHaveProperty("unwrapped");

      // 6. I12: Export installed Console via ipab://local/ipab/apps/console and reject builtin://console
      const consoleCid = await consoleFixtureApp(work.store);
      const installConsole = await cli(work.stateDir, [
        "app",
        "set",
        "console",
        consoleCid,
        "--swarm",
        "local",
      ]);
      expect(installConsole.code, installConsole.err).toBe(0);
      const consoleOut = join(work.root, "installed-console-out");
      const gotConsole = await cli(work.stateDir, [
        "fs",
        "get",
        "ipab://local/ipab/apps/console",
        "-o",
        consoleOut,
        "--json",
      ]);
      expect(gotConsole.code, gotConsole.err).toBe(0);
      expect(existsSync(join(consoleOut, ".bundle.yaml"))).toBe(true);

      const rejectedBuiltin = await cli(work.stateDir, [
        "fs",
        "get",
        "builtin://console",
        "-o",
        join(work.root, "rejected-builtin-out"),
        "--json",
      ]);
      expect(rejectedBuiltin.code).toBe(2);
      expect(JSON.parse(rejectedBuiltin.out)).toMatchObject({
        code: "INVALID_BUILTIN_URI",
      });

      // 7. I09 step 5: ipfs://<fileCid> export
      const ipfsOut = join(work.root, "ipfs-out");
      const gotIpfs = await cli(work.stateDir, [
        "fs",
        "get",
        `ipfs://${fileCid}`,
        "-o",
        ipfsOut,
        "--json",
      ]);
      expect(gotIpfs.code, gotIpfs.err).toBe(0);
    });

    it("I34: preserves directly bound Bundles across store gc and releases inactive holds", async () => {
      // Seed an inactive hold and confirm store gc reconciles it cleanly
      const initial = new State(work.stateDir);
      initial.saveHold({
        owner: `ipab:${initial.identity}:inactive:test-hold`,
        roots: ["bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku"],
        pid: null,
        backend: work.store.configuration,
        session: null,
        recordId: null,
      });
      initial.close();

      const gcCleanup = await cli(work.stateDir, ["store", "gc", "--json"]);
      expect(gcCleanup.code, gcCleanup.err).toBe(0);
      const reopened = new State(work.stateDir);
      try {
        expect(
          reopened.holds().some((h) => h.owner.includes(":inactive:test-hold")),
        ).toBe(false);
      } finally {
        reopened.close();
      }

      // I34: Bind Bundle to local Swarm (without pin), run store gc, verify payload is intact
      const note = await content(work.store, { important: "must-survive-gc" });
      const pub = await cli(work.stateDir, [
        "fs",
        "set",
        "important/doc",
        note.root,
        "--json",
      ]);
      expect(pub.code, pub.err).toBe(0);
      expect((JSON.parse(pub.out) as { cid: string }).cid).toBe(note.root);

      const gc = await cli(work.stateDir, ["store", "gc", "--json"]);
      expect(gc.code, gc.err).toBe(0);

      const afterGcDir = join(work.root, "after-gc");
      const got = await cli(work.stateDir, [
        "fs",
        "get",
        "important/doc",
        "-o",
        afterGcDir,
        "--json",
      ]);
      expect(got.code, got.err).toBe(0);
      expect(
        JSON.parse(await readFile(join(afterGcDir, "data.json"), "utf8")),
      ).toEqual({ important: "must-survive-gc" });
    });

    it("I16/I17/I23: session list supports all 8 SessionStatus v2 values, --all merges archived runs, and session rm --delete-output unmounts outputs", async () => {
      expect(SESSION_STATUSES).toEqual([
        "starting",
        "active",
        "detached",
        "disconnected",
        "closing",
        "finished",
        "interrupted",
        "crashed",
      ]);

      const appCid =
        "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
      const outCid = await importFiles(work.store, { "res.txt": "output" });
      const mounted = await cli(work.stateDir, [
        "fs",
        "set",
        "runs/2026-12-11/r-fin/output",
        outCid,
      ]);
      expect(mounted.code, mounted.err).toBe(0);

      const st = new State(work.stateDir);
      st.saveRun(
        record("r-fin", appCid, {
          status: "succeeded",
          outputCid: outCid,
          outputPath: "runs/2026-12-11/r-fin/output",
        }),
      );
      st.saveRun(
        record("r-crash", appCid, { status: "failed", appExitCode: 2 }),
      );
      st.saveRun(record("r-int", appCid, { status: "cancelled" }));
      st.close();

      // Default session list excludes finished archived runs
      const defList = await cli(work.stateDir, ["session", "list", "--json"]);
      expect(defList.code, defList.err).toBe(0);
      const defJson = JSON.parse(defList.out) as {
        sessionStatusVersion: number;
        sessions: Array<{ sessionId: string; status: string }>;
      };
      expect(defJson.sessionStatusVersion).toBe(2);
      expect(defJson.sessions.some((s) => s.sessionId === "r-fin")).toBe(false);

      // --all includes all archived runs mapped to v2 statuses
      const allList = await cli(work.stateDir, [
        "session",
        "list",
        "--all",
        "--json",
      ]);
      expect(allList.code, allList.err).toBe(0);
      const allSessions = (
        JSON.parse(allList.out) as {
          sessions: Array<{ sessionId: string; status: string }>;
        }
      ).sessions;
      expect(allSessions.find((s) => s.sessionId === "r-fin")?.status).toBe(
        "finished",
      );
      expect(allSessions.find((s) => s.sessionId === "r-crash")?.status).toBe(
        "crashed",
      );
      expect(allSessions.find((s) => s.sessionId === "r-int")?.status).toBe(
        "interrupted",
      );

      // --status filters each v2 status
      const crashedOnly = await cli(work.stateDir, [
        "session",
        "list",
        "--all",
        "--status",
        "crashed",
        "--json",
      ]);
      expect(
        (
          JSON.parse(crashedOnly.out) as {
            sessions: Array<{ sessionId: string }>;
          }
        ).sessions.map((s) => s.sessionId),
      ).toEqual(["r-crash"]);

      // I23: session rm --delete-output unmounts recorded outputPath from local Swarm
      const rmRes = await cli(work.stateDir, [
        "session",
        "rm",
        "r-fin",
        "--delete-output",
        "--yes",
        "--json",
      ]);
      expect(rmRes.code, rmRes.err).toBe(0);
      expect(JSON.parse(rmRes.out)).toMatchObject({
        removedRuns: ["r-fin"],
        deletedOutputs: ["runs/2026-12-11/r-fin/output"],
        failed: [],
      });
      const statAfter = await cli(work.stateDir, [
        "fs",
        "stat",
        "runs/2026-12-11/r-fin/output",
        "--json",
      ]);
      expect(statAfter.code).not.toBe(0);
    });

    it("I24/I28/I35/I38: binding resolve, swarm sync, local swarm admin guard, and profile scope", async () => {
      // I24: local Swarm rejects hub-only member set/rm, request, authority
      for (const argv of [
        ["swarm", "member", "set", "A".repeat(43), "--swarm", "local"],
        ["swarm", "member", "rm", "A".repeat(43), "--swarm", "local"],
        ["swarm", "request", "list", "--swarm", "local"],
        ["swarm", "request", "approve", "req-1", "--swarm", "local"],
        ["swarm", "request", "reject", "req-1", "--swarm", "local"],
        ["swarm", "authority", "update", "A".repeat(43), "--swarm", "local"],
      ]) {
        const res = await cli(work.stateDir, argv);
        expect(res.code, JSON.stringify(argv)).toBe(2);
      }

      // I28: swarm sync works on local Swarm
      const synced = await cli(work.stateDir, ["swarm", "sync", "--json"]);
      expect(synced.code, synced.err).toBe(0);

      // I35: binding set & binding resolve by Schema CID and Bundle target
      const note = await content(work.store, { hello: "binding" });
      const schema = await encodeSchema(note.definition);
      const appCid = await app(
        work.store,
        "process.exit(0);",
        schemaCar([schema.cid], [schema]),
      );
      const setBinding = await cli(work.stateDir, [
        "binding",
        "set",
        note.schema,
        appCid,
        "--json",
      ]);
      expect(setBinding.code, setBinding.err).toBe(0);

      const resolvedBySchema = await cli(work.stateDir, [
        "binding",
        "resolve",
        note.schema,
        "--json",
      ]);
      expect(resolvedBySchema.code, resolvedBySchema.err).toBe(0);
      expect(JSON.parse(resolvedBySchema.out)).toMatchObject({
        schemaCid: note.schema,
        appCid,
      });

      const resolvedByTarget = await cli(work.stateDir, [
        "binding",
        "resolve",
        note.root,
        "--json",
      ]);
      expect(resolvedByTarget.code, resolvedByTarget.err).toBe(0);
      expect(JSON.parse(resolvedByTarget.out)).toMatchObject({
        schemaCid: note.schema,
        appCid,
      });

      // I38: profile set --swarm local is rejected (local Swarm has no Hub member profile)
      const localProfile = await cli(work.stateDir, [
        "profile",
        "set",
        "--swarm",
        "local",
        "--name",
        "Nope",
      ]);
      expect(localProfile.code).toBe(2);

      // I01: bare `ipab daemon` prints help and never creates stateDir
      const freshRoot = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-bare-daemon-"),
      );
      try {
        const freshState = join(freshRoot, "state");
        const bareDaemon = await cli(freshState, ["daemon"]);
        expect(bareDaemon.code).toBe(0);
        expect(bareDaemon.out).toContain("Usage:");
        expect(bareDaemon.out).toContain("start");
        expect(bareDaemon.out).toContain("run");
        expect(existsSync(freshState)).toBe(false);
      } finally {
        await rm(freshRoot, { recursive: true, force: true });
      }
    });

    it("I22 (unit/real): isProcessAlive and killProcessTree handle invalid PIDs, exited PIDs, and live child trees", async () => {
      expect(isProcessAlive(0)).toBe(false);
      expect(isProcessAlive(-5)).toBe(false);
      expect(isProcessAlive(1.5)).toBe(false);
      expect(isProcessAlive(process.pid)).toBe(true);
      expect(killProcessTree(99999999)).toEqual({
        killed: false,
        method: "already_exited",
      });

      const child = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore", windowsHide: true },
      );
      expect(child.pid).toBeGreaterThan(0);
      expect(isProcessAlive(child.pid!)).toBe(true);
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => {
          resolve();
        });
      });
      const res = killProcessTree(child.pid!, child);
      expect(res.killed).toBe(true);
      await exited;
      expect(isProcessAlive(child.pid!)).toBe(false);
    });

    it(
      "I18–I22/I40: active session show/view/call/close/kill via CLI and MCP session_kill + session_list(includeArchived)",
      { timeout: 30_000 },
      async () => {
        const harness = await startHarness();
        const closeServer = await serveDaemon(harness.stateDir, {
          port: 0,
          publishEndpoint: true,
          onEndpoint: (info) => {
            harness.service.setDaemonPort(info.port);
          },
          apiHandler: createDaemonApiHandler(harness.service),
        });
        try {
          const consoleCid = await consoleFixtureApp(harness.store);
          harness.service.state.setConfig("console.cid", consoleCid);
          expect(
            (
              await cli(harness.stateDir, [
                "app",
                "set",
                "console",
                consoleCid,
                "--swarm",
                "local",
              ])
            ).code,
          ).toBe(0);
          // 1. Launch installed console via CLI exec --no-browser --json console
          const launched = await cli(harness.stateDir, [
            "exec",
            "--no-browser",
            "--json",
            "console",
          ]);
          expect(launched.code, launched.err).toBe(0);
          const sessionId = (JSON.parse(launched.out) as { sessionId: string })
            .sessionId;
          expect(sessionId).toBeTruthy();

          // 2. session list (human & json)
          const listHuman = await cli(harness.stateDir, ["session", "list"]);
          expect(listHuman.code, listHuman.err).toBe(0);
          expect(listHuman.out).toContain(sessionId);

          // 3. session show (human & json)
          const showHuman = await cli(harness.stateDir, [
            "session",
            "show",
            sessionId,
          ]);
          expect(showHuman.code, showHuman.err).toBe(0);
          expect(showHuman.out).toContain(`Session: ${sessionId}`);
          expect(showHuman.out).toContain("Tools:");
          expect(showHuman.out).toContain("Views:");

          // 4. session view --no-browser (human & json)
          const viewHuman = await cli(harness.stateDir, [
            "session",
            "view",
            sessionId,
            "--no-browser",
          ]);
          expect(viewHuman.code, viewHuman.err).toBe(0);
          const viewJson = await cli(harness.stateDir, [
            "session",
            "view",
            sessionId,
            "--no-browser",
            "--json",
          ]);
          expect(viewJson.code, viewJson.err).toBe(0);

          // 5. session call with --args and --args-file
          const callRes = await cli(harness.stateDir, [
            "session",
            "call",
            sessionId,
            "console_overview",
            "--args",
            "{}",
            "--json",
          ]);
          expect(callRes.code, callRes.err).toBe(0);

          const argsFile = join(work.root, "call-args.json");
          await writeFile(argsFile, "{}", "utf8");
          const callFileRes = await cli(harness.stateDir, [
            "session",
            "call",
            sessionId,
            "console_overview",
            "--args-file",
            argsFile,
          ]);
          expect(callFileRes.code, callFileRes.err).toBe(0);

          // 6. Graceful session close (human)
          const closeRes = await cli(harness.stateDir, [
            "session",
            "close",
            sessionId,
          ]);
          expect(closeRes.code, closeRes.err).toBe(0);
          expect(closeRes.out.trim()).toBe(`Closed session ${sessionId}.`);

          // 7. Launch a second session and kill it via CLI `session kill`
          const launched2 = await cli(harness.stateDir, [
            "exec",
            "--no-browser",
            "--json",
            "console",
          ]);
          expect(launched2.code, launched2.err).toBe(0);
          const sessionId2 = (
            JSON.parse(launched2.out) as { sessionId: string }
          ).sessionId;
          const killRes = await cli(harness.stateDir, [
            "session",
            "kill",
            sessionId2,
            "--json",
          ]);
          expect(killRes.code, killRes.err).toBe(0);
          expect(JSON.parse(killRes.out)).toMatchObject({
            sessionId: sessionId2,
          });

          // 8. MCP session_kill & session_list(includeArchived: true)
          const mcpClient = await harness.connectClient({ name: "i40-test" });
          const launched3 = await mcpClient.callTool({
            name: "session_exec",
            arguments: { app: "console", openBrowser: false },
          });
          expect(launched3.isError).toBeFalsy();
          const sessionId3 = (
            launched3.structuredContent as { sessionId: string }
          ).sessionId;
          const killed3 = await mcpClient.callTool({
            name: "session_kill",
            arguments: { sessionId: sessionId3 },
          });
          expect(killed3.isError).toBeFalsy();
          const listedMcp = await mcpClient.callTool({
            name: "session_list",
            arguments: { includeArchived: true },
          });
          expect(listedMcp.isError).toBeFalsy();
        } finally {
          await closeServer();
          await harness.close();
        }
      },
    );

    it(
      "I39: daemon status/stop when stopped, then start/status/restart/stop full lifecycle",
      { timeout: 30_000 },
      async () => {
        const dRoot = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-daemon-life-"),
        );
        const dState = join(dRoot, "state");
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          IPAB_DAEMON_IDLE_TIMEOUT_MS: "30000",
        };
        delete env.VITEST;
        const daemonExits: Promise<void>[] = [];
        const spawnChild = spawn;
        vi.spyOn(childProcess, "spawn").mockImplementation((...args) => {
          const forwardedOptions = Array.isArray(args[1]) ? args[2] : args[1];
          expect(forwardedOptions).toMatchObject({ windowsHide: true });
          const child = spawnChild(...args);
          if (Array.isArray(args[1]) && args[1].includes(dState)) {
            daemonExits.push(
              new Promise<void>((resolve) => {
                child.once("close", () => {
                  resolve();
                });
              }),
            );
          }
          return child;
        });
        try {
          // Not running yet
          const stBefore = await cli(dState, ["daemon", "status"], { env });
          expect(stBefore.code).toBe(1);
          expect(stBefore.out).toContain("Daemon is not running");

          const stopBefore = await cli(dState, ["daemon", "stop", "--json"], {
            env,
          });
          expect(stopBefore.code).toBe(1);
          expect(JSON.parse(stopBefore.out)).toMatchObject({
            running: false,
            stopped: false,
          });

          // Start
          const started = await cli(dState, ["daemon", "start", "--json"], {
            env,
          });
          expect(started.code, started.err).toBe(0);
          const pid1 = (JSON.parse(started.out) as { pid: number }).pid;
          expect(pid1).toBeGreaterThan(0);

          // Idempotent start -> already_running
          const already = await cli(dState, ["daemon", "start"], { env });
          expect(already.code, already.err).toBe(0);
          expect(already.out).toContain("already running");

          // Status human
          const stRunning = await cli(dState, ["daemon", "status"], { env });
          expect(stRunning.code, stRunning.err).toBe(0);
          expect(stRunning.out).toContain("Daemon is running");

          // Restart -> new PID
          const restarted = await cli(dState, ["daemon", "restart", "--json"], {
            env,
          });
          expect(restarted.code, restarted.err).toBe(0);
          const pid2 = (
            JSON.parse(restarted.out) as { pid: number; previousPid: number }
          ).pid;
          expect(pid2).toBeGreaterThan(0);
          expect(pid2).not.toBe(pid1);
          expect(isProcessAlive(pid1)).toBe(false);

          // Stop
          const stopped = await cli(dState, ["daemon", "stop"], { env });
          expect(stopped.code, stopped.err).toBe(0);
          expect(stopped.out).toContain("Stopped daemon");
          expect(isProcessAlive(pid2)).toBe(false);
          if (process.platform !== "win32") {
            expect(daemonExits).toHaveLength(2);
          }
        } finally {
          await stopDaemon(dState, { ignoreNotRunning: true });
          // PID liveness can clear before Windows releases child resources.
          await Promise.all(daemonExits);
          await rm(dRoot, { recursive: true, force: true });
        }
      },
    );

    it(
      "I12/I24: hub-cli diagnostics recording with initialized stateDir and daemon-hub offline fs cat/get",
      { timeout: 30_000 },
      async () => {
        const hRoot = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-hub-off-"),
        );
        const ownerHome = join(hRoot, "owner-home");
        const memberState = join(hRoot, "member-state");
        const hubDir = join(hRoot, "hub-data");
        const ownerEnv: NodeJS.ProcessEnv = {
          HOME: ownerHome,
          USERPROFILE: ownerHome,
        };
        let hubClose: (() => Promise<void>) | undefined;
        let closeDaemon: (() => Promise<void>) | undefined;
        let service: DaemonService | undefined;
        try {
          const ownerId = await accountIdentity(ownerEnv, true);
          const init = await initHub({
            hubDir,
            name: "Offline Hub",
            ownerIdentity: ownerId,
          });
          const hub = await startHubServer({
            hubDir,
            host: "127.0.0.1",
            port: 0,
          });
          hubClose = () => hub.close();

          // Initialize stateDir first so hub-cli onObservation records diagnostics + health
          service = await DaemonService.create({
            stateDir: memberState,
            env: ownerEnv,
          });
          closeDaemon = await serveDaemon(memberState, {
            port: 0,
            env: ownerEnv,
            publishEndpoint: true,
            onEndpoint: (info) => {
              service!.setDaemonPort(info.port);
            },
            apiHandler: createDaemonApiHandler(service),
          });

          // Connect as owner, publish a file, read it while online to populate cache
          const conn = await cli(
            memberState,
            [
              "swarm",
              "connect",
              hub.url,
              "--owner-key",
              init.owner,
              "--alias",
              "offhub",
              "--json",
            ],
            { env: ownerEnv },
          );
          expect(conn.code, conn.err).toBe(0);

          // Exercise hub-cli onObservation with initialized stateDir
          const mems = await cli(
            memberState,
            ["swarm", "member", "list", "--swarm", "offhub"],
            { env: ownerEnv },
          );
          expect(mems.code, mems.err).toBe(0);

          const srcFile = join(hRoot, "cached.txt");
          await writeFile(srcFile, "cached-for-offline", "utf8");
          const setRes = await cli(
            memberState,
            [
              "fs",
              "set",
              "docs/cached.txt",
              "--source",
              srcFile,
              "--swarm",
              "offhub",
              "--json",
            ],
            { env: ownerEnv },
          );
          expect(setRes.code, setRes.err).toBe(0);
          const onlineCat = await cli(
            memberState,
            ["fs", "cat", "docs/cached.txt", "--swarm", "offhub"],
            { env: ownerEnv },
          );
          expect(onlineCat.code, onlineCat.err).toBe(0);

          // Stop Hub server -> verify offline fs cat & fs get succeed from verified cache!
          await hubClose();
          hubClose = undefined;

          const offlineCat = await cli(
            memberState,
            ["fs", "cat", "docs/cached.txt", "--swarm", "offhub"],
            { env: ownerEnv },
          );
          expect(offlineCat.code, offlineCat.err).toBe(0);

          const offlineOut = join(hRoot, "offline-export");
          const offlineGet = await cli(
            memberState,
            [
              "fs",
              "get",
              "docs/cached.txt",
              "-o",
              offlineOut,
              "--swarm",
              "offhub",
              "--json",
            ],
            { env: ownerEnv },
          );
          expect(offlineGet.code, offlineGet.err).toBe(0);
          expect(await readFile(join(offlineOut, "cached.txt"), "utf8")).toBe(
            "cached-for-offline",
          );
        } finally {
          if (closeDaemon) await closeDaemon();
          if (service) await service.close();
          if (hubClose) await hubClose();
          await rm(hRoot, { recursive: true, force: true });
        }
      },
    );
  },
);
