import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import { base58btc } from "multiformats/bases/base58";
import { sha256 } from "multiformats/hashes/sha2";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli, help, parse } from "../src/cli.js";
import {
  LOCAL_SWARM_URL,
  configKey,
  defaults,
  effectiveConfig,
  parseValue,
  publicUrl,
  stateLocation,
  storeConfiguration,
  validateUserConfig,
} from "../src/config.js";
import { HostError, message, object } from "../src/errors.js";
import { exactCid, State, createAssociation } from "../src/state.js";
import { DaemonService } from "../src/daemon-api.js";
import { SessionRegistry } from "../src/daemon-session-registry.js";
import { DaemonTelemetry } from "../src/daemon-telemetry.js";
import { appSchemaCid } from "../src/space.js";
import { appBuiltinAlias } from "../src/app-definition.js";
import { builtinContent } from "../src/builtins.js";
import { bundledSkillSource, seedSkillSource } from "../src/skill-source.js";
import * as swarmModule from "../src/swarm.js";
import {
  SwarmDirectoryAggregator,
  type BindingDirectoryEntry,
  type BindingsDirectoryListResult,
} from "../src/swarm-directory.js";
import * as templatePresentation from "../src/template-presentation.js";
import * as skillsModule from "../src/skills.js";
import { fixture, cli, record, importFiles } from "./helpers.js";

function bindingDirectoryItem(
  schemaCid: string,
  appCid: string,
): BindingDirectoryEntry {
  return {
    schemaCid,
    appCid,
    contentType: null,
    schemaTitle: null,
    schemaDescription: null,
    schema: {
      schemaCid,
      contentType: null,
      title: null,
      description: null,
      metadataAvailable: false,
    },
    defaultApp: {
      cid: appCid,
      name: appCid,
      appName: null,
      appNames: [],
      title: null,
      description: null,
      version: null,
      source: "registry-only",
      discovery: null,
      discoveryStatus: "missing",
      metadataAvailable: false,
    },
    candidateApps: [],
    skill: null,
    metadataAvailable: false,
  };
}

function bindingDirectoryList(
  swarm: string,
  alias: string | null,
  items: readonly BindingDirectoryEntry[],
): BindingsDirectoryListResult {
  return {
    swarm,
    alias,
    bindingPath: "ipab/bindings",
    appPath: "ipab/apps",
    items,
  };
}

describe("CLI object semantics", { tags: ["unit"] }, () => {
  const cid = appSchemaCid.toString();
  it("I01: discovers all 16 root commands once in operational object sections", () => {
    const text = help();
    const entries = [...text.matchAll(/^ {2}([a-z]+)\s+/gm)].map(
      (entry) => entry[1],
    );
    const roots = [
      "fs",
      "open",
      "exec",
      "session",
      "mcp",
      "swarm",
      "app",
      "binding",
      "template",
      "skill",
      "bundle",
      "store",
      "profile",
      "config",
      "doctor",
      "daemon",
    ];
    expect(entries.sort()).toEqual(roots.sort());
    for (const root of roots) expect(help(root)).toContain("Usage:");
    expect(help("fs set")).toContain("--source SOURCE");
    expect(help("fs publish")).toContain("Content Bundle");
  });
  it("I03: rejects snapshot at every fs publish position before execution", async () => {
    for (const args of [
      ["--snapshot", "note", "missing.car"],
      ["note", "--snapshot", "missing.car"],
      ["note", "missing.car", "--snapshot", "--expect", cid],
    ]) {
      const out: string[] = [],
        err: string[] = [];
      const result = await runCli(
        ["fs", "publish", "--swarm", "unknown", ...args],
        {
          out: (text) => {
            out.push(text);
          },
          err: (text) => {
            err.push(text);
          },
          tty: false,
          confirm: () => Promise.resolve(false),
        },
      );
      expect(result).toBe(2);
      expect(out).toEqual([]);
    }
    for (const flag of [
      "--versioned",
      "--artifact",
      "--adopt",
      "--replace",
      "--yes",
    ])
      expect(() => parse(["fs", "publish", "version", cid, flag])).toThrow();
    expect(
      parse(["fs", "publish", "version", cid, "--expect", cid]).positional,
    ).toEqual(["version", cid]);
  });
  it("I04/I06: rejects repeated single-domain selection but preserves binding batches and opaque App tails", () => {
    for (const args of [
      ["fs", "ls"],
      ["fs", "publish", "x", cid],
      ["fs", "search", "x"],
      ["template", "list"],
      ["skill", "sync"],
      ["binding", "list"],
      ["swarm", "member", "list"],
      ["fs", "get", cid],
      ["open", cid],
      ["exec", "--swarm", "local", "--swarm", "local", cid],
    ]) {
      const argv =
        args[0] === "exec"
          ? args
          : [...args, "--swarm", "local", "--swarm", "local"];
      expect(() => parse(argv)).toThrow("--swarm");
    }
    expect(() =>
      parse(["binding", "list", "--swarm", "local", "--swarm", "local"]),
    ).toThrow();
    expect(
      parse(["binding", "set", cid, cid, "--swarm", "a", "--swarm", "b"])
        .bindingSwarms,
    ).toEqual(["a", "b"]);
    const tail = [
      "--swarm",
      "tail",
      "--source",
      "x",
      "--snapshot",
      "--json",
      "--help",
      "",
      "two words",
      "--",
    ];
    expect(parse(["exec", "--no-refresh", cid, ...tail]).positional).toEqual([
      cid,
      ...tail,
    ]);
    expect(parse(["exec", "--json", cid]).flags.json).toBe(true);
    expect(() => parse(["exec", "--refresh", "--no-refresh", cid])).toThrow();
  });
});

describe("management contract", { tags: ["release-e2e"] }, () => {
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
  const schema = appSchemaCid.toString();
  const another = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

  it("uses the current or explicitly selected Swarm and preserves Skills JSON on partial failure", async () => {
    const current =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const explicit =
      "https://pointer.example/v1/1111111111111111/3333333333333333";
    const state = new State(work.stateDir);
    state.setConfig("swarm.default", current);
    state.close();
    vi.spyOn(swarmModule, "swarmTypeSkills").mockResolvedValue([]);
    const managed = vi
      .spyOn(skillsModule, "manageSkills")
      .mockImplementation((_context, swarm, options) => {
        options.preview("Pinned installer preview");
        return Promise.resolve({
          swarm,
          installer: "skills@1.9.1",
          agents: [...options.agents],
          dryRun: options.dryRun,
          items: [],
          orphaned: [],
          results: [],
          ok: !options.sync,
        });
      });
    const listed = await cli(work.stateDir, ["skill", "list", "--json"]);
    expect(listed.code, listed.err).toBe(0);
    expect(JSON.parse(listed.out)).toMatchObject({ swarm: current, ok: true });
    const synced = await cli(work.stateDir, [
      "skill",
      "sync",
      "ipab",
      "--swarm",
      explicit,
      "--agent",
      "github-copilot",
      "--dry-run",
      "--json",
    ]);
    expect(synced.code).toBe(1);
    expect(JSON.parse(synced.out)).toMatchObject({
      swarm: explicit,
      agents: ["github-copilot"],
      dryRun: true,
      ok: false,
    });
    expect(synced.out).not.toContain("Pinned installer preview");
    expect(synced.err).toContain("Pinned installer preview");
    expect(managed.mock.calls[1]?.[2]).toMatchObject({
      sync: true,
      names: ["ipab"],
      dryRun: true,
      yes: false,
    });
  });

  it("defaults to built-in local Swarm when discovering or syncing Skills", async () => {
    const managed = vi.spyOn(skillsModule, "manageSkills").mockResolvedValue({
      swarm: LOCAL_SWARM_URL,
      installer: "npx",
      agents: [],
      dryRun: false,
      items: [],
      orphaned: [],
      results: [],
      ok: true,
    });
    for (const command of ["list", "sync"]) {
      const response = await cli(work.stateDir, ["skill", command]);
      expect(response.code, response.err).toBe(0);
    }
    expect(managed).toHaveBeenCalledTimes(2);
    expect(managed.mock.calls[0]?.[1]).toBe(LOCAL_SWARM_URL);
    expect(managed.mock.calls[1]?.[1]).toBe(LOCAL_SWARM_URL);
  });

  it("leaves fresh state without a local registrations table", async () => {
    const state = new State(work.stateDir);
    expect(
      state.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='registrations'")
        .get(),
    ).toBeUndefined();
    state.close();
    const publication = vi.spyOn(swarmModule, "setSwarmAssociation");
    const result = await cli(work.stateDir, ["binding", "list", "--json"]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      swarms: [{ configUrl: LOCAL_SWARM_URL, items: [] }],
    });
    expect(publication).not.toHaveBeenCalled();
  });

  it("keeps personal profile reads Swarm-independent and exposes nonzero partial synchronization results in JSON", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const state = new State(work.stateDir);
    state.registerSwarm(first, "work");
    state.close();
    const profile = {
      publicKey: "A".repeat(43),
      name: "Personal",
      description: "Biography",
      updatedAt: new Date().toISOString(),
    };
    const read = vi
      .spyOn(swarmModule, "accountProfile")
      .mockResolvedValue(profile);
    const update = vi
      .spyOn(swarmModule, "updateAccountProfile")
      .mockResolvedValue({
        profile: { ...profile, description: "" },
        localPersisted: true,
        swarms: [
          { configUrl: first, synchronized: false, error: "Write failed" },
          {
            configUrl:
              "https://pointer.example/v1/3333333333333333/4444444444444444",
            synchronized: true,
          },
        ],
      });
    const result = await cli(work.stateDir, ["profile", "show", "--json"]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      scope: "account",
      profile,
      localPersisted: true,
    });
    expect(read).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
    const partial = await cli(work.stateDir, [
      "profile",
      "set",
      "--description",
      "",
      "--json",
    ]);
    expect(partial.code).toBe(1);
    expect(JSON.parse(partial.out)).toMatchObject({
      localPersisted: true,
      swarms: [
        { configUrl: first, synchronized: false },
        { synchronized: true },
      ],
    });
    expect(update.mock.calls[0]![1]).toEqual({ description: "" });
    expect(partial.err).toContain("Profile saved locally");
    expect(partial.err).toContain("Retry");
  });

  it("selects only the saved or explicit template Swarm and emits consistent item metadata", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    const list = vi.spyOn(swarmModule, "swarmTemplates");
    const preview = vi
      .spyOn(templatePresentation, "templateOutputTree")
      .mockResolvedValue({
        entries: [{ path: "README.md", kind: "file" }],
        truncated: undefined,
      });
    const defaultLocal = await cli(work.stateDir, ["template", "list"]);
    expect(defaultLocal.code, defaultLocal.err).toBe(0);
    expect(list).toHaveBeenCalledWith(expect.anything(), LOCAL_SWARM_URL);
    list.mockClear();
    const state = new State(work.stateDir);
    state.registerSwarm(first, "work");
    state.registerSwarm(second, "team");
    state.setConfig("swarm.default", second);
    state.close();
    const item = {
      swarm: second,
      templatePath: "custom/templates",
      metaCid: another,
      name: "custom/templates/team/node",
      selector: "team/node",
      reference: swarmModule.formatNameReference(
        second,
        "custom/templates/team/node",
      ),
      targetCid: another,
      templateCid: another,
      typeCid: another,
      title: "Test Template",
      description: "Template metadata",
      definition: {
        version: 1 as const,
        root: "project" as const,
        render: { suffix: ".liquid" as const },
        parameters: {},
      },
      parameters: {},
    };
    list.mockResolvedValue([item]);
    const result = await cli(work.stateDir, [
      "template",
      "list",
      "--no-refresh",
      "--json",
    ]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ items: [item] });
    expect(list).toHaveBeenLastCalledWith(
      expect.objectContaining({ forceRefresh: false }),
      second,
    );
    const text = await cli(work.stateDir, ["template", "list"]);
    expect(text.code, text.err).toBe(0);
    for (const value of ["Swarm: team", second, "Templates: 1", item.selector])
      expect(text.out).toContain(value);
    list.mockResolvedValueOnce([]);
    const empty = await cli(work.stateDir, ["template", "list"]);
    expect(empty.code, empty.err).toBe(0);
    expect(empty.out).toContain("Templates: 0");
    expect(empty.out).toContain("ipab template publish NAME SOURCE");
    expect(preview).not.toHaveBeenCalled();
    const jsonShow = await cli(work.stateDir, [
      "template",
      "show",
      "team/node",
      "--json",
    ]);
    expect(JSON.parse(jsonShow.out)).toEqual(item);
    expect(preview).not.toHaveBeenCalled();
    const shown = await cli(work.stateDir, [
      "template",
      "show",
      "team/node",
      "--swarm",
      "work",
      "--refresh",
    ]);
    expect(shown.code, shown.err).toBe(0);
    expect(list).toHaveBeenLastCalledWith(
      expect.objectContaining({ forceRefresh: true }),
      first,
      "team/node",
    );
    for (const text of [
      item.title,
      item.description,
      item.name,
      "Parameters",
      "Create a project",
      "Output files (from project/)",
      "Versions",
      "Swarm: work",
      "README.md",
    ])
      expect(shown.out).toContain(text);
    expect(shown.out).not.toContain("Definition:");
    expect(shown.out).not.toContain("Meta CID:");
    expect(shown.out).not.toContain("Target CID");
    expect(preview).toHaveBeenCalledTimes(1);
    expect(shown.out).toBe(
      [
        "team/node — Test Template",
        "Template metadata",
        "",
        "Location",
        "  Swarm: work",
        "  Name: custom/templates/team/node",
        "",
        `Create a project (${process.platform === "win32" ? "PowerShell" : "POSIX shell"})`,
        `  ipab template render '${swarmModule.formatNameReference("work", item.name)}' 'my-project' --swarm 'work'`,
        "  Replace example parameter values as needed. No code is run by show.",
        "",
        "Parameters",
        "No parameters declared.",
        "Required means an input is needed when no default is declared.",
        "",
        "Output files (from project/)",
        "  my-project/",
        "    README.md",
        "",
        "Versions",
        `  Template CID: ${another}`,
        `  Reference: ${swarmModule.formatNameReference("work", item.name)}`,
      ].join("\n"),
    );
    preview.mockResolvedValueOnce({
      entries: [],
      truncated: "entry limit (64)",
    });
    list.mockResolvedValueOnce([{ ...item, targetCid: schema }]);
    const wrapped = await cli(work.stateDir, ["template", "show", "team/node"]);
    expect(wrapped.out).toContain(`Target CID (--expect): ${schema}`);
    expect(wrapped.out).toContain(
      "... truncated: entry limit (64); more files may exist.",
    );
    preview.mockRejectedValueOnce(new Error("preview source unavailable"));
    const failedShow = await cli(work.stateDir, [
      "template",
      "show",
      "team/node",
    ]);
    expect(failedShow.code).not.toBe(0);
    expect(failedShow.err).toContain("preview source unavailable");
    expect(failedShow.out).toBe("");
    const fallbackUrl =
      "https://pointer.example/v1/5555555555555555/6666666666666666";
    const fallback = await cli(work.stateDir, [
      "template",
      "show",
      "team/node",
      "--swarm",
      fallbackUrl,
    ]);
    expect(fallback.code, fallback.err).toBe(0);
    expect(fallback.out).toContain(`Swarm: ${fallbackUrl}`);
    expect(fallback.out).toContain(`--swarm '${fallbackUrl}'`);
    const previewCount = preview.mock.calls.length;
    const removed = {
      swarm: second,
      templatePath: item.templatePath,
      metaCid: item.metaCid,
      selector: item.selector,
      name: item.name,
      reference: item.reference,
      targetCid: item.targetCid,
    };
    const remove = vi
      .spyOn(swarmModule, "removeSwarmTemplate")
      .mockResolvedValue(removed);
    const removal = await cli(work.stateDir, [
      "template",
      "rm",
      item.selector,
      "--expect",
      another,
      "--json",
    ]);
    expect(removal.code, removal.err).toBe(0);
    expect(JSON.parse(removal.out)).toEqual({ removed });
    expect(remove).toHaveBeenCalledWith(
      expect.anything(),
      second,
      item.selector,
      another,
    );
    const set = vi
      .spyOn(swarmModule, "setSwarmTemplate")
      .mockResolvedValue(item);
    expect(
      (await cli(work.stateDir, ["template", "publish", "team/node", another]))
        .code,
    ).toBe(0);
    expect(set).toHaveBeenCalledWith(
      expect.anything(),
      second,
      "team/node",
      another,
      undefined,
    );
    expect(preview).toHaveBeenCalledTimes(previewCount);
  });
  it("lists only the current or selected Swarm with a useful summary and unchanged JSON", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    const state = new State(work.stateDir);
    state.registerSwarm(first, "work");
    state.registerSwarm(second, "team");
    state.setConfig("swarm.default", first);
    state.close();
    const entry = bindingDirectoryItem(schema, another);
    const aliases = new Map([
      [first, "work"],
      [second, "team"],
    ]);
    const list = vi
      .spyOn(SwarmDirectoryAggregator.prototype, "listBindings")
      .mockImplementation((source) =>
        Promise.resolve(
          bindingDirectoryList(
            source.swarmUrl,
            aliases.get(source.swarmUrl) ?? null,
            [entry],
          ),
        ),
      );
    const current = await cli(work.stateDir, ["binding", "list"]);
    expect(current.code, current.err).toBe(0);
    expect(current.out).toContain(
      `Swarm: work\nConfig URL: ${first}\nBindings: 1`,
    );
    expect(current.out).toContain("TYPE / SCHEMA");
    expect(current.out).toContain(schema.slice(0, 12));
    expect(current.out).toContain(another.slice(0, 12));
    expect(current.out).not.toContain("ARGV");
    expect(current.out).not.toContain(second);
    expect(list.mock.calls.map(([source]) => source.swarmUrl)).toEqual([first]);
    list.mockClear();
    list.mockImplementation((source) =>
      Promise.resolve(
        bindingDirectoryList(
          source.swarmUrl,
          aliases.get(source.swarmUrl) ?? null,
          [],
        ),
      ),
    );
    const empty = await cli(work.stateDir, [
      "binding",
      "list",
      "--swarm",
      "team",
    ]);
    expect(empty.code, empty.err).toBe(0);
    expect(empty.out).toContain(
      `Swarm: team\nConfig URL: ${second}\nBindings: 0`,
    );
    expect(empty.out).toContain("No bindings registered in this Swarm.");
    expect(list.mock.calls.map(([source]) => source.swarmUrl)).toEqual([
      second,
    ]);
    const json = await cli(work.stateDir, [
      "binding",
      "list",
      "--swarm",
      "team",
      "--json",
    ]);
    expect(json.code, json.err).toBe(0);
    expect(JSON.parse(json.out)).toEqual({
      swarms: [{ configUrl: second, items: [] }],
    });
    const unaliased = await cli(work.stateDir, [
      "binding",
      "list",
      "--swarm",
      "https://pointer.example/v1/5555555555555555/6666666666666666",
    ]);
    expect(unaliased.code, unaliased.err).toBe(0);
    expect(unaliased.out).toContain("Swarm: (no local alias)");
    list.mockRejectedValue(new HostError("Meta is missing"));
    const failed = await cli(work.stateDir, ["binding", "list"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain(
      `Cannot list bindings for Swarm ${first}: Meta is missing`,
    );
    expect(failed.err).not.toContain("Multiple Swarm edits");
    expect(failed.out).toBe("");
  });
  it.each([
    ["binding", "list", "--swarm", "work", "--swarm", "team"],
    ["binding", "list", "--swarm", "work", "--swarm", "work"],
  ])(
    "rejects repeated binding list selectors before reading any Swarm: %j",
    async (...args) => {
      const list = vi.spyOn(SwarmDirectoryAggregator.prototype, "listBindings");
      const response = await cli(work.stateDir, args);
      expect(response.code).toBe(2);
      expect(response.err).toContain("Duplicate option --swarm");
      expect(list).not.toHaveBeenCalled();
      expect(existsSync(work.stateDir)).toBe(false);
    },
  );
  it("uses the saved default registry and targets explicit Swarms once each, rejecting custom argv before writes", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    const state = new State(work.stateDir);
    state.registerSwarm(first, "work");
    state.registerSwarm(second, "team");
    state.setConfig("swarm.default", second);
    state.close();
    const value = {
      schemaCid: schema,
      appCid: another,
      argv: ["%"],
    };
    const directoryEntry = bindingDirectoryItem(schema, another);
    const set = vi
      .spyOn(swarmModule, "setSwarmAssociation")
      .mockResolvedValue(value);
    const list = vi
      .spyOn(SwarmDirectoryAggregator.prototype, "listBindings")
      .mockImplementation((source) =>
        Promise.resolve(
          bindingDirectoryList(source.swarmUrl, null, [directoryEntry]),
        ),
      );
    const remove = vi
      .spyOn(swarmModule, "removeSwarmAssociation")
      .mockResolvedValue(schema);
    const defaults = await cli(work.stateDir, [
      "binding",
      "set",
      schema,
      another,
    ]);
    expect(defaults.code, defaults.err).toBe(0);
    expect(set).toHaveBeenCalledWith(
      expect.anything(),
      second,
      createAssociation(schema, another, ["%"]),
      false,
    );
    const defaultList = await cli(work.stateDir, ["binding", "list", "--json"]);
    expect(JSON.parse(defaultList.out)).toEqual({
      swarms: [{ configUrl: second, items: [directoryEntry] }],
    });
    const defaultRemove = await cli(work.stateDir, [
      "binding",
      "rm",
      schema,
      "--json",
    ]);
    expect(JSON.parse(defaultRemove.out)).toEqual({
      swarms: [{ configUrl: second, removed: [schema] }],
    });
    set.mockClear();
    list.mockClear();
    remove.mockClear();
    const custom = await cli(work.stateDir, [
      "binding",
      "set",
      schema,
      another,
      "--",
      "%",
      "--swarm",
      "app-value",
    ]);
    expect(custom.code).toBe(2);
    expect(set).not.toHaveBeenCalled();
    const shared = await cli(work.stateDir, [
      "binding",
      "set",
      schema,
      another,
      "--swarm",
      "work",
      "--swarm",
      "team",
      "--swarm",
      first,
      "--json",
    ]);
    expect(shared.code, shared.err).toBe(0);
    expect(JSON.parse(shared.out)).toEqual({
      swarms: [
        { configUrl: first, association: value },
        { configUrl: second, association: value },
      ],
    });
    expect(
      set.mock.calls.map(([, url, association]) => [url, association]),
    ).toEqual([
      [first, value],
      [second, value],
    ]);
    const listed = await cli(work.stateDir, [
      "binding",
      "list",
      "--swarm",
      "work",
      "--json",
    ]);
    expect(JSON.parse(listed.out)).toEqual({
      swarms: [{ configUrl: first, items: [directoryEntry] }],
    });
    expect(list).toHaveBeenCalledOnce();
    const removed = await cli(work.stateDir, [
      "binding",
      "rm",
      schema,
      "--swarm",
      "work",
      "--swarm",
      "team",
      "--json",
    ]);
    expect(JSON.parse(removed.out)).toEqual({
      swarms: [
        { configUrl: first, removed: [schema] },
        { configUrl: second, removed: [schema] },
      ],
    });
    expect(remove).toHaveBeenCalledTimes(2);
    set.mockRejectedValueOnce(new HostError("write denied"));
    const failed = await cli(work.stateDir, [
      "binding",
      "set",
      schema,
      another,
      "--swarm",
      "work",
    ]);
    expect(failed.code).toBe(1);
    expect(failed.out).toBe("");
    expect(failed.err).toContain("write denied");
  });
  it("reports completed Swarms when a later registry write fails", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    const value = { schemaCid: schema, appCid: another, argv: ["%"] };
    vi.spyOn(swarmModule, "setSwarmAssociation")
      .mockResolvedValueOnce(value)
      .mockRejectedValueOnce(new Error("second write failed"));
    const result = await cli(work.stateDir, [
      "binding",
      "set",
      schema,
      another,
      "--swarm",
      first,
      "--swarm",
      second,
      "--json",
    ]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out) as unknown).toMatchObject({
      error: expect.stringContaining("second write failed") as unknown,
      code: "REGISTRY_FAILED",
      exitCode: 1,
      phase: "publication",
    });
    expect(result.err).toContain(`failed for ${second}`);
    expect(result.err).toContain(`Completed Swarms: ${first}`);
    expect(result.err).toContain("not atomic");
  });
  it("rejects removed swarm set command and lists registered Swarms cleanly", async () => {
    const url = "https://pointer.example/v1/1111111111111111/2222222222222222";
    const env = { HOME: join(work.root, "empty-home") };
    const rejected = await cli(
      work.stateDir,
      ["swarm", "set", "work", url, "--json"],
      { env },
    );
    expect(rejected.code).toBe(2);
    const state = new State(work.stateDir);
    state.registerSwarm(url, "work");
    state.close();
    const listed = await cli(work.stateDir, ["swarm", "list"], { env });
    expect(listed.out).toBe(
      `  local [local]  ${LOCAL_SWARM_URL}\n* work           ${url}`,
    );
    expect(existsSync(env.HOME)).toBe(false);
  });

  it("marks the effective Swarm in swarm list and rejects --swarm on swarm list", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    const empty = await cli(work.stateDir, ["swarm", "list"]);
    expect(empty.out).toBe(`* local [local]  ${LOCAL_SWARM_URL}`);
    const state = new State(work.stateDir);
    state.registerSwarm(first, "family");
    state.registerSwarm(second, "work");
    state.close();
    const listed = await cli(work.stateDir, ["swarm", "list"]);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toBe(
      `  local [local]  ${LOCAL_SWARM_URL}\n* family         ${first}\n  work           ${second}`,
    );
    expect(
      (await cli(work.stateDir, ["swarm", "list", "--swarm", "work"])).code,
    ).toBe(2);
    const reopened = new State(work.stateDir);
    expect(reopened.config()["swarm.default"]).toBe(first);
    reopened.resetConfig("swarm.default");
    reopened.close();
    expect((await cli(work.stateDir, ["swarm", "list"])).out).toBe(
      `* local [local]  ${LOCAL_SWARM_URL}\n  family         ${first}\n  work           ${second}`,
    );
  });
  it("aligns Swarm URLs when a later registration has no local alias", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    const state = new State(work.stateDir);
    state.registerSwarm(first, "work");
    state.registerSwarm(second);
    state.close();
    const listed = await cli(work.stateDir, ["swarm", "list"]);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toBe(
      `  local [local]${" ".repeat(second.length - "local [local]".length + 2)}${LOCAL_SWARM_URL}\n* work${" ".repeat(second.length - 4 + 2)}${first}\n  ${second}  ${second}`,
    );
    const machine = await cli(work.stateDir, ["swarm", "list", "--json"]);
    expect(JSON.parse(machine.out)).toMatchObject({
      swarms: [
        { configUrl: LOCAL_SWARM_URL, alias: "local", local: true },
        { configUrl: first, alias: "work", local: false },
        { configUrl: second, alias: null, local: false },
      ],
      effectiveCurrent: first,
    });
  });
  it("searches only the current or explicitly selected Swarm unless --all is requested", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    const state = new State(work.stateDir);
    state.registerSwarm(first, "family");
    state.registerSwarm(second, "work");
    state.close();
    const search = vi
      .spyOn(swarmModule, "searchNames")
      .mockImplementation((_context, _query, scope) => {
        if (scope.some((entry) => entry.cid === second))
          throw new Error("work is offline");
        return Promise.resolve({ matches: [], swarms: [] });
      });
    for (const flags of [[], ["--current"]]) {
      const result = await cli(work.stateDir, [
        "fs",
        "search",
        "template",
        ...flags,
        "--json",
      ]);
      expect(result.code, result.err).toBe(0);
      expect(search.mock.lastCall?.[2]).toEqual([
        { cid: first, alias: "family" },
      ]);
    }
    const selected = await cli(work.stateDir, [
      "fs",
      "search",
      "template",
      "--swarm",
      "work",
    ]);
    expect(selected.code).toBe(1);
    expect(selected.err).toContain("work is offline");
    expect(search.mock.lastCall?.[2]).toEqual([{ cid: second, alias: "work" }]);
    const all = await cli(work.stateDir, [
      "fs",
      "search",
      "template",
      "--all-swarms",
    ]);
    expect(all.code).toBe(1);
    expect(all.out).toBe("");
    expect(all.err).toContain("work is offline");
    expect(search.mock.lastCall?.[2]).toEqual([
      { cid: LOCAL_SWARM_URL, alias: "local", local: true },
      { cid: first, alias: "family" },
      { cid: second, alias: "work" },
    ]);
    const reopened = new State(work.stateDir);
    reopened.resetConfig("swarm.default");
    reopened.close();
    search.mockClear();
    const fallbackLocal = await cli(work.stateDir, [
      "fs",
      "search",
      "template",
    ]);
    expect(fallbackLocal.code, fallbackLocal.err).toBe(0);
    expect(search.mock.lastCall?.[2]).toEqual([
      { cid: LOCAL_SWARM_URL, alias: "local", local: true },
    ]);
    search.mockResolvedValue({ matches: [], swarms: [] });
    expect(
      (await cli(work.stateDir, ["fs", "search", "template", "--all-swarms"]))
        .code,
    ).toBe(0);
    expect(search.mock.lastCall?.[2]).toHaveLength(3);
  });
  it("reports URI and local alias errors on stderr without fetching a Swarm", async () => {
    const config = join(work.root, "content.json");
    await writeFile(
      config,
      JSON.stringify({ backend: "local", dataDir: join(work.root, "blocks") }),
    );
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("offline"));
    const state = new State(work.stateDir);
    try {
      state.registerSwarm(
        "https://pointer.example/v1/1111111111111111/2222222222222222",
        "Work",
      );
      for (const [reference, diagnostic] of [
        ["ipab://work/notes", 'Unknown Swarm "work". Run ipab swarm list'],
        [`ipab://${another}/notes`, `Unknown Swarm "${another}"`],
        [
          `ipab://${CID.parse(another).toString(base58btc)}/notes`,
          "Unknown Swarm",
        ],
        ["ipab://bafyNotACid/notes", 'Unknown Swarm "bafyNotACid"'],
        ["IPAB://https://service.example/notes", "Unencoded configuration URL"],
        ["ipab://Work/a%2Fb", "Invalid IPAB URI path separator"],
      ] as const) {
        const result = await cli(work.stateDir, [
          "fs",
          "get",
          reference,
          "--json",
        ]);
        expect(result.code).not.toBe(0);
        expect(result.err).toContain(diagnostic);
        expect(JSON.parse(result.out) as unknown).toMatchObject({
          error: expect.stringContaining(diagnostic) as unknown,
          code: expect.any(String) as unknown,
          exitCode: result.code,
          phase: expect.any(String) as unknown,
        });
      }
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      state.close();
    }
  });
  it("gets an explicitly cached Skill CID offline without a runtime builtin source", async () => {
    const contentConfig = join(work.root, "get-store.json");
    await writeFile(
      contentConfig,
      JSON.stringify({
        backend: "local",
        dataDir: join(work.root, "get-blocks"),
      }),
    );
    vi.stubEnv("TASK_CONTENT_CONFIG", contentConfig);
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Network must not be used for builtin get"));
    const seed = await seedSkillSource();
    const cached = new IpfsStore({ dataDir: join(work.root, "get-blocks") });
    try {
      for (const [cid, data] of seed.blocks)
        await cached.put(CID.parse(cid), data);
    } finally {
      await cached.close();
    }
    const removed = await cli(work.stateDir, [
      "fs",
      "get",
      "builtin:skill.ipab",
    ]);
    expect(removed.code).not.toBe(0);
    {
      const byCid = await cli(work.stateDir, ["fs", "get", seed.cid, "--json"]);
      expect(byCid.code, byCid.err).toBe(0);
      const result = JSON.parse(byCid.out) as { destination: string };
      try {
        expect(JSON.parse(byCid.out)).toMatchObject({
          cid: seed.cid,
          targetCid: seed.cid,
          destination: result.destination,
        });
        const bundled = await bundledSkillSource();
        for (const path of ["SKILL.md", "references/USAGE.md"])
          expect(await readFile(join(result.destination, path))).toEqual(
            Buffer.from(bundled.files.get(path)!),
          );
        const rebuilt = await cli(work.stateDir, [
          "bundle",
          "build",
          result.destination,
          "--no-import",
          "--output",
          join(work.root, "skill.car"),
          "--json",
        ]);
        expect(rebuilt.code, rebuilt.err).toBe(0);
        expect(JSON.parse(rebuilt.out)).toMatchObject({ cid: seed.cid });
      } finally {
        await rm(result.destination, { recursive: true, force: true });
      }
    }
    expect(fetcher).not.toHaveBeenCalled();
    const store = new IpfsStore({
      dataDir: join(work.root, "get-blocks"),
    });
    try {
      expect((await store.usage()).cachedBytes).toBeGreaterThan(0);
    } finally {
      await store.close();
    }
  });

  it("safely ignores retired pointers configuration fields in user config and state database", async () => {
    const { validateUserConfig } = await import("../src/config.js");
    expect(
      validateUserConfig({
        pointers: { service: "https://legacy.example", apiKey: "secret" },
        "pointers.service": "https://legacy.example",
        "pointers.apiKey": "A".repeat(43),
        "history.limit": 42,
      }),
    ).toEqual({ "history.limit": 42 });

    const state = new State(work.stateDir);
    state.db
      .prepare("INSERT OR REPLACE INTO config VALUES (?,?)")
      .run("pointers.service", JSON.stringify("https://legacy.example"));
    state.db
      .prepare("INSERT OR REPLACE INTO config VALUES (?,?)")
      .run("pointers.apiKey", JSON.stringify("A".repeat(43)));
    state.setConfig("history.limit", 35);
    expect(state.config()).toEqual({ "history.limit": 35 });
    state.close();

    const listed = await cli(work.stateDir, ["config", "get", "--json"]);
    expect(listed.code, listed.err).toBe(0);
    const items = (JSON.parse(listed.out) as { items: { key: string }[] })
      .items;
    expect(items.some((item) => item.key.startsWith("pointers."))).toBe(false);
  });

  it("rejects config set and get for retired pointers.service and pointers.apiKey", async () => {
    for (const args of [
      ["config", "set", "pointers.service", "https://legacy.example"],
      ["config", "set", "pointers.apiKey", "-"],
      ["config", "get", "pointers.service"],
      ["config", "get", "pointers.apiKey"],
    ]) {
      const res = await cli(work.stateDir, args);
      expect(res.code).toBe(2);
      expect(res.err).toContain("Unknown configuration key");
    }
  });

  it.each([
    ["swarm", "create"],
    [
      "swarm",
      "request",
      "https://example.com/v1/1111111111111111/2222222222222222",
    ],
    ["swarm", "approve", "request.json", "--yes"],
    ["swarm", "exclude", "A".repeat(43), "--yes"],
    ["swarm", "pivot"],
    ["swarm", "pivot", "grant", "A".repeat(43), "--yes"],
    ["swarm", "profile"],
    ["swarm", "profile", "--pivot", "true"],
    ["swarm", "replicate"],
  ])("rejects removed legacy command %j with exit code 2", async (...args) => {
    const res = await cli(work.stateDir, args);
    expect(res.code).toBe(2);
  });
  it("rejects removed RPC flags, config keys, and environment variables", async () => {
    const configPath = join(work.root, "store.json");
    await writeFile(configPath, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", configPath);
    const resetLegacy = await cli(work.stateDir, [
      "config",
      "reset",
      "store.rpc",
    ]);
    expect(resetLegacy.code).toBe(2);
    expect((await cli(work.stateDir, ["store", "usage"])).code).toBe(0);
    expect(() =>
      parse(["--store-rpc", "http://localhost:5001", "store", "gc"]),
    ).toThrow("Unknown option");
    const environment = await cli(work.stateDir, ["store", "gc"], {
      env: { IPAB_STORE_RPC: "http://localhost:5001" },
    });
    expect(environment.code).toBe(2);
    expect(environment.err).toContain("IPAB_STORE_GATEWAY");
    await writeFile(
      configPath,
      JSON.stringify({ backend: "kubo", apiUrl: "http://localhost:5001" }),
    );
    await expect(storeConfiguration("http://localhost:8080")).rejects.toThrow(
      "not migrated",
    );
  });

  it("queries local block bytes and explicitly collects unpinned cache with human and JSON output", async () => {
    const config = join(work.root, "content-config.json");
    await writeFile(config, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
    const block = Buffer.from("keep pinned");
    const cid = CID.createV1(0x55, await sha256.digest(block));
    const orphan = Buffer.from("collect me");
    const orphanCid = CID.createV1(0x55, await sha256.digest(orphan));
    await work.store.put(cid, block);
    await work.store.put(orphanCid, orphan);
    await work.store.pin(cid);
    const usage = await cli(work.stateDir, ["store", "usage"]);
    expect(usage.code).toBe(0);
    expect(usage.out).toBe(
      `Cached blocks: ${block.length + orphan.length} bytes\nRetained blocks (deduplicated): ${block.length} bytes`,
    );
    expect(
      JSON.parse(
        (await cli(work.stateDir, ["store", "usage", "--json"])).out,
      ) as unknown,
    ).toEqual({
      cachedBytes: block.length + orphan.length,
      pinnedBytes: block.length,
    });
    const collected = await cli(work.stateDir, ["store", "gc", "--json"]);
    expect(collected.code).toBe(0);
    expect(JSON.parse(collected.out) as unknown).toEqual({
      removedBlocks: 1,
      reclaimedBytes: orphan.length,
      hubCache: {
        removedBlocks: 0,
        reclaimedBytes: 0,
        retainedBlocks: 0,
        retainedBytes: 0,
      },
    });
    expect((await cli(work.stateDir, ["store", "gc"])).out).toBe(
      "Removed 0 blocks; reclaimed 0 bytes.",
    );
    await expect(
      readFile(join(work.root, "blocks", "blocks", orphanCid.toString())),
    ).rejects.toThrow();
    const offline = await cli(work.stateDir, ["store", "gc"], {
      env: { IPAB_STORE_GATEWAY: "http://127.0.0.1:1" },
    });
    expect(offline.code).toBe(0);
    expect(offline.err).toBe("");
    expect(help("store")).toContain(
      "Usage: ipab [--state-dir PATH] store COMMAND",
    );
    expect(() => parse(["store", "gc", "unexpected"])).toThrow();
    expect(() => parse(["store", "usage", "--yes"])).toThrow();
  });

  it.each([
    [0, "0 bytes"],
    [999, "999 bytes"],
    [1000, "1 KB (1,000 bytes)"],
    [999999, "1,000 KB (999,999 bytes)"],
    [1000000, "1 MB (1,000,000 bytes)"],
    [2664101, "2.66 MB (2,664,101 bytes)"],
    [1000000000, "1 GB (1,000,000,000 bytes)"],
  ])(
    "formats %i storage bytes for humans without changing JSON",
    async (bytes, display) => {
      const path = join(work.root, "store.json");
      await writeFile(path, JSON.stringify(work.store.configuration));
      vi.stubEnv("TASK_CONTENT_CONFIG", path);
      vi.spyOn(IpfsStore.prototype, "usage").mockResolvedValue({
        cachedBytes: bytes,
        pinnedBytes: bytes,
      });
      vi.spyOn(IpfsStore.prototype, "gc").mockResolvedValue({
        removedBlocks: 1,
        reclaimedBytes: bytes,
      });
      expect((await cli(work.stateDir, ["store", "usage"])).out).toBe(
        `Cached blocks: ${display}\nRetained blocks (deduplicated): ${display}`,
      );
      expect((await cli(work.stateDir, ["store", "gc"])).out).toBe(
        `Removed 1 blocks; reclaimed ${display}.`,
      );
      expect(
        JSON.parse(
          (await cli(work.stateDir, ["store", "usage", "--json"])).out,
        ) as unknown,
      ).toEqual({
        cachedBytes: bytes,
        pinnedBytes: bytes,
      });
    },
  );

  it("Swarm registry tables are human-readable and JSON identifies the selected Swarm", async () => {
    const entry = bindingDirectoryItem(schema, another);
    const registryUrl =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    vi.spyOn(
      SwarmDirectoryAggregator.prototype,
      "listBindings",
    ).mockResolvedValue(bindingDirectoryList(registryUrl, null, [entry]));
    const registered = await cli(work.stateDir, [
      "binding",
      "list",
      "--swarm",
      registryUrl,
    ]);
    expect(registered.code, registered.err).toBe(0);
    expect(registered.err).toBe("");
    expect(registered.out).toMatch(/TYPE \/ SCHEMA\s+DEFAULT APP/);
    expect(registered.out).not.toContain("ARGV");
    const machine = await cli(work.stateDir, [
      "binding",
      "list",
      "--swarm",
      registryUrl,
      "--json",
    ]);
    expect(machine.code, machine.err).toBe(0);
    expect(machine.err).toBe("");
    expect(JSON.parse(machine.out) as unknown).toEqual({
      swarms: [{ configUrl: registryUrl, items: [entry] }],
    });
  });

  it("management tables/details are human-readable while JSON schemas remain unchanged", async () => {
    const state = new State(work.stateDir);
    const output = await importFiles(work.store, { file: "output" });
    const failed = record("run-001", another, {
      argv: ["multi word", ""],
      status: "failed",
      appExitCode: 7,
      error: {
        phase: "execution",
        code: "APP_EXIT",
        message: "Failed\nsecond line",
      },
    });
    const succeeded = record("run-002", another, {
      origin: "open",
      endedAt: "2026-11-23T00:00:02Z",
      outputCid: output,
      retention: { owned: true, state: "retained", owner: "record-owner" },
    });
    state.saveRun(failed);
    state.saveRun(succeeded);
    state.close();
    expect((await cli(work.stateDir, ["pin", "list"])).code).toBe(2);
    const config = await cli(work.stateDir, [
      "config",
      "get",
      "history.enabled",
    ]);
    expect(config.out).toMatch(
      /^KEY\s+VALUE\s+SOURCE\nhistory.enabled\s+true\s+default$/,
    );
    expect(
      JSON.parse(
        (
          await cli(work.stateDir, [
            "config",
            "get",
            "history.enabled",
            "--json",
          ])
        ).out,
      ) as unknown,
    ).toEqual({
      items: [{ key: "history.enabled", value: true, source: "default" }],
    });
    const page = await cli(work.stateDir, [
      "session",
      "list",
      "--all",
      "--limit",
      "1",
    ]);
    expect(page.code, page.err).toBe(0);
    expect(page.out).toContain("run-002");
    const machine = JSON.parse(
      (
        await cli(work.stateDir, [
          "session",
          "list",
          "--all",
          "--limit",
          "1",
          "--json",
        ])
      ).out,
    ) as { sessions: unknown[]; nextBefore: string | null };
    expect(machine).toMatchObject({
      sessions: [
        {
          sessionId: succeeded.id,
          appCid: succeeded.appCid,
          status: "finished",
          outputCid: succeeded.outputCid,
        },
      ],
      nextBefore: "run-002",
    });
    const details = await cli(work.stateDir, ["session", "show", "run-001"]);
    expect(details.code).toBe(0);
    expect(details.out).toContain("Run: run-001\nOrigin: exec");
    expect(details.out).not.toContain("Run:\nRun:");
    const unknownOpt = await cli(work.stateDir, ["session", "show", "--bogus"]);
    expect(unknownOpt.code).toBe(2);
    expect(unknownOpt.err).toContain(
      "Run 'ipab session show --help' for details.",
    );
    expect(unknownOpt.err).not.toContain("Run ipab --help.");
    const unknownCmd = await cli(work.stateDir, ["nonexistent-cmd"]);
    expect(unknownCmd.code).toBe(2);
    expect(unknownCmd.err).toContain("Run 'ipab --help' for details.");
    expect(unknownCmd.err).not.toContain("Run ipab --help.");
    expect(details.out).toContain('Argv: ["multi word",""]');
    expect(details.out).toContain(
      "Status: failed\nApp exit: 7\nOutput CID: none",
    );
    expect(details.out).toContain("Retention: none (not record-owned)");
    expect(details.out).toContain(
      "Error: execution/APP_EXIT: Failed\\nsecond line",
    );
    expect(
      JSON.parse(
        (await cli(work.stateDir, ["session", "show", "run-001", "--json"]))
          .out,
      ) as unknown,
    ).toMatchObject({ run: failed });
    const retained = await cli(work.stateDir, ["session", "show", "run-002"]);
    expect(retained.out).toContain("Retention: retained (record-owned)");
    expect(retained.out).toContain("Error: none");
    expect(retained.out).toContain("Retention owner: record-owner");
  });

  it("session list and show preserve full references and arguments without reviving archived local pin names", async () => {
    const argv = ["--flag", "two words", "", 'quote"x', "\n"];
    const state = new State(work.stateDir);
    state.saveRun(record("readable-run", another, { argv, outputCid: schema }));
    state.close();
    const result = await cli(work.stateDir, ["session", "list", "--all"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("readable-run");
    const machine = await cli(work.stateDir, [
      "session",
      "list",
      "--all",
      "--json",
    ]);
    expect(JSON.parse(machine.out) as unknown).toMatchObject({
      sessions: [
        { sessionId: "readable-run", appCid: another, outputCid: schema },
      ],
    });
    const details = await cli(work.stateDir, [
      "session",
      "show",
      "readable-run",
    ]);
    expect(details.out).toContain(`App CID: ${another}`);
    expect(details.out).toContain(`Output CID: ${schema}`);
    expect(details.out).toContain(`Argv: ${JSON.stringify(argv)}`);
  });

  it("session show preserves long arguments, Unicode and full names without truncation", async () => {
    const state = new State(work.stateDir);
    for (const length of [47, 48, 49]) {
      state.saveRun(
        record(`run-${length}`, another, {
          outputCid: schema,
          argv: ["x".repeat(length)],
        }),
      );
    }
    state.saveRun(
      record("unicode-run", another, { argv: ["\u{1f600}".repeat(49)] }),
    );
    state.close();
    for (const length of [47, 48, 49]) {
      const result = await cli(work.stateDir, [
        "session",
        "show",
        `run-${length}`,
      ]);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`Argv: ["${"x".repeat(length)}"]`);
    }
    const unicode = await cli(work.stateDir, [
      "session",
      "show",
      "unicode-run",
    ]);
    expect(unicode.code).toBe(0);
    expect(unicode.out).toContain(`Argv: ["${"\u{1f600}".repeat(49)}"]`);
  });

  it("lists full run IDs while unique prefixes resolve safely for show and removal", async () => {
    const firstId = "01234567-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const secondId = "01234567-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const state = new State(work.stateDir);
    state.saveRun(
      record(firstId, another, { endedAt: "2026-11-23T00:00:02Z" }),
    );
    state.saveRun(record(secondId, another));
    state.close();
    const page = await cli(work.stateDir, [
      "session",
      "list",
      "--all",
      "--limit",
      "1",
      "--json",
    ]);
    expect(page.code).toBe(0);
    expect(JSON.parse(page.out)).toMatchObject({
      sessions: [{ sessionId: firstId }],
      nextBefore: firstId,
    });
    const next = await cli(work.stateDir, [
      "session",
      "list",
      "--all",
      "--before",
      firstId,
      "--json",
    ]);
    expect(JSON.parse(next.out)).toMatchObject({
      sessions: [{ sessionId: secondId }],
    });
    const details = await cli(work.stateDir, [
      "session",
      "show",
      "01234567-a",
      "--json",
    ]);
    expect(JSON.parse(details.out) as unknown).toMatchObject({
      run: { id: firstId },
    });
    const ambiguous = await cli(work.stateDir, [
      "session",
      "rm",
      "01234567",
      "--yes",
    ]);
    expect(ambiguous.code).toBe(1);
    const short = await cli(work.stateDir, ["session", "show", "0123456"]);
    expect(short.code).toBe(1);
    const removed = await cli(work.stateDir, [
      "session",
      "rm",
      "01234567-a",
      firstId,
      "--yes",
      "--json",
    ]);
    expect(removed.code, removed.err).toBe(0);
    expect(JSON.parse(removed.out) as unknown).toMatchObject({
      removedRuns: [firstId],
      failed: [],
    });
    for (const wildcard of ["0123456*", "0123456?"]) {
      const rejected = await cli(work.stateDir, [
        "session",
        "rm",
        wildcard,
        "--yes",
      ]);
      expect(rejected.code).toBe(1);
    }
    expect((await cli(work.stateDir, ["session", "show", secondId])).code).toBe(
      0,
    );
    const literal = new State(work.stateDir);
    literal.saveRun(record("literal[*?]-abcdef", another));
    literal.close();
    const escaped = await cli(work.stateDir, [
      "session",
      "show",
      "literal[*?",
      "--json",
    ]);
    expect(escaped.code).toBe(0);
    expect(JSON.parse(escaped.out) as unknown).toMatchObject({
      run: { id: "literal[*?]-abcdef" },
    });
  });

  it("session show preserves all fields regardless of terminal width", async () => {
    vi.stubEnv("TZ", "UTC");
    const argv = ["--flag", "x".repeat(90)];
    const state = new State(work.stateDir);
    state.saveRun(record("term-run", another, { argv, outputCid: schema }));
    state.close();
    for (const columns of [10, 70, 80, 120, 200]) {
      const result = await cli(work.stateDir, ["session", "show", "term-run"], {
        columns,
      });
      expect(result.code).toBe(0);
      expect(result.out).toContain("Run: term-run\n");
      expect(result.out).toContain("Status: succeeded");
      expect(result.out).toContain("Started: 2026-11-23 00:00:00 +0000");
      expect(result.out).toContain("Ended: 2026-11-23 00:00:01 +0000");
      expect(result.out).toContain(`App CID: ${another}`);
      expect(result.out).toContain(`Output CID: ${schema}`);
      expect(result.out).toContain(`Argv: ${JSON.stringify(argv)}`);
    }
  });

  it("session show preserves complete grapheme clusters in argv", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-23T12:00:00Z"));
    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}";
    for (const glyph of ["\u4f60", family, "e\u0301"]) {
      const state = new State(work.stateDir);
      state.saveRun(
        record("term-run", another, {
          outputCid: schema,
          argv: [glyph.repeat(40)],
        }),
      );
      state.close();
      const result = await cli(work.stateDir, ["session", "show", "term-run"], {
        columns: 80,
      });
      expect(result.code).toBe(0);
      expect(result.out).toContain(`Argv: ["${glyph.repeat(40)}"]`);
    }
  });

  it.each([
    ["UTC", "2026-11-23 23:59:59 +0000", "2026-11-24 00:00:01 +0000"],
    ["Asia/Shanghai", "2026-11-24 07:59:59 +0800", "2026-11-24 08:00:01 +0800"],
    [
      "America/New_York",
      "2026-11-23 18:59:59 -0500",
      "2026-11-23 19:00:01 -0500",
    ],
    ["Asia/Kolkata", "2026-11-24 05:29:59 +0530", "2026-11-24 05:30:01 +0530"],
  ])(
    "formats session show times in %s without relative ages or milliseconds",
    async (zone, started, ended) => {
      vi.stubEnv("TZ", zone);
      const startedAt = "2026-11-24T07:59:59.987+08:00";
      const endedAt = "2026-11-24T00:00:01.234Z";
      const state = new State(work.stateDir);
      state.saveRun(record("formatted-run", another, { startedAt, endedAt }));
      state.close();
      const details = await cli(work.stateDir, [
        "session",
        "show",
        "formatted-run",
      ]);
      expect(details.code).toBe(0);
      expect(details.out).toContain(`Started: ${started}\n`);
      expect(details.out).toContain(`Ended: ${ended}\n`);
      const machineDetails = await cli(work.stateDir, [
        "session",
        "show",
        "formatted-run",
        "--json",
      ]);
      expect(JSON.parse(machineDetails.out) as unknown).toMatchObject({
        run: { id: "formatted-run", startedAt, endedAt },
      });
    },
  );

  it("rejects invalid end times instead of formatting them", async () => {
    const corrupt = new State(work.stateDir);
    corrupt.saveRun(record("invalid", another, { endedAt: "not-a-date" }));
    corrupt.close();
    const failed = await cli(work.stateDir, ["session", "show", "invalid"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("invalid end time");
  });

  it.each([
    ["succeeded", "finished", "2026-11-23T00:00:00Z"],
    ["failed", "crashed", "2026-11-23T00:00:00.125Z"],
    ["cancelled", "interrupted", "2026-11-23T01:02:03.456Z"],
  ] as const)(
    "maps archived %s runs to SessionStatus v2 %s",
    async (status, v2Status, endedAt) => {
      const state = new State(work.stateDir);
      state.saveRun(record("timed-run", another, { status, endedAt }));
      state.close();
      const machine = await cli(work.stateDir, [
        "session",
        "list",
        "--all",
        "--json",
      ]);
      expect(machine.code, machine.err).toBe(0);
      const page = JSON.parse(machine.out) as {
        sessions: Array<{ sessionId: string; status: string }>;
      };
      expect(page.sessions).toMatchObject([
        {
          sessionId: "timed-run",
          status: v2Status,
        },
      ]);
    },
  );

  it.each([
    ["not-a-date", "invalid start time"],
    ["2026-11-23T00:00:02Z", "invalid duration"],
  ])(
    "rejects invalid elapsed times starting at %s",
    async (startedAt, error) => {
      const state = new State(work.stateDir);
      state.saveRun(record("invalid-duration", another, { startedAt }));
      state.close();
      const result = await cli(work.stateDir, [
        "session",
        "show",
        "invalid-duration",
      ]);
      expect(result.code).toBe(1);
      expect(result.err).toContain(error);
    },
  );

  it("empty human lists succeed clearly and confirmations are not JSON fallbacks", async () => {
    expect((await cli(work.stateDir, ["session", "list"])).code).toBe(0);
    expect(
      (await cli(work.stateDir, ["config", "set", "history.limit", "5"])).out,
    ).toBe("Saved history.limit = 5 (user).");
    expect(
      (await cli(work.stateDir, ["config", "reset", "history.limit"])).out,
    ).toBe("Reset user override: history.limit.");
    expect((await cli(work.stateDir, ["binding", "list"])).out).toContain(
      "No bindings registered in this Swarm.",
    );
    expect((await cli(work.stateDir, ["binding", "rm", schema])).err).toContain(
      "No association exists for this Schema.",
    );
    const state = new State(work.stateDir);
    state.saveRun(record("unknown-exit", another, { appExitCode: null }));
    state.close();
    expect(
      (await cli(work.stateDir, ["session", "show", "unknown-exit"])).out,
    ).toContain("App exit: unavailable");
  });

  it("keeps navigation example-free and leaf help focused on its own operation", () => {
    const root = help();
    expect(root).not.toContain("Examples:");
    expect(root).toContain("--state-dir PATH");
    for (const command of ["template", "bundle", "exec", "open"])
      expect(root).toMatch(new RegExp(`  ${command} +\\S`));
    const leaves = ["template render", "bundle assemble", "exec", "open"];
    const collectGroup = (group: string) => {
      const navigation = help(group);
      expect(navigation).not.toContain("Examples:");
      const sectionHeader = navigation.includes("Commands:\n")
        ? "Commands:\n"
        : "Actions:\n";
      expect(navigation).toContain(
        sectionHeader === "Commands:\n"
          ? `ipab ${group} COMMAND --help`
          : `ipab ${group} ACTION --help`,
      );
      for (const row of navigation
        .split(sectionHeader)[1]!
        .split("\n\n")[0]!
        .split("\n")) {
        const command = row.trim().split(/\s+/)[0]!;
        expect(row.trim()).toMatch(/^\S+\s+\S/);
        const child = `${group} ${command}`;
        const childHelp = help(child);
        if (
          childHelp.includes("Commands:\n") ||
          childHelp.includes("Actions:\n")
        )
          collectGroup(child);
        else leaves.push(child);
      }
    };
    for (const group of ["bundle", "binding", "config", "session"]) {
      collectGroup(group);
    }
    for (const path of leaves) {
      const text = help(path);
      expect(text).toContain("Usage:");
      expect(text.split("\n").length).toBeLessThanOrEqual(40);
      const examples = text
        .split("Examples:\n")[1]!
        .split("\n\n")[0]!
        .split("\n");
      expect(examples.length).toBeGreaterThanOrEqual(1);
      expect(examples.length, path).toBeLessThanOrEqual(4);
    }
    expect(help("template render")).not.toContain("--without-source");
    expect(help("bundle assemble")).not.toContain("--template");
    expect(help("config get")).not.toContain("--log");
  });

  it("help/version never read malformed config or create state", async () => {
    const paths = [
      "",
      "exec",
      "open",
      "binding",
      "config",
      "session",
      ...[
        "binding list",
        "binding set",
        "binding rm",
        "config get",
        "config set",
        "config reset",
        "session list",
        "session show",
        "session rm",
      ],
    ];
    for (const path of paths)
      for (const flag of ["-h", "--help"]) {
        const result = await cli(
          work.stateDir,
          [...path.split(" ").filter(Boolean), flag],
          { env: { IPAB_HISTORY_ENABLED: "bad" } },
        );
        expect(result.code).toBe(0);
        expect(result.out).toContain("Usage:");
        expect(result.err).toBe("");
      }
    for (const group of ["binding", "config", "session", ""])
      expect((await cli(work.stateDir, group ? [group] : [])).code).toBe(0);
    const pkg = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect((await cli(work.stateDir, ["--version"])).out).toBe(pkg.version);
    expect(existsSync(work.stateDir)).toBe(false);
  });

  it.each([
    ["unknown"],
    ["--unknown"],
    ["--state-dir"],
    ["--store-gateway"],
    ["--store-gateway", "default", "config", "get"],
    ["--version", "exec"],
    ["exec"],
    ["exec", "--cid"],
    ["alias", "list"],
    ["pin", "bad"],
    ["pin", "list"],
    ["binding", "set", schema, another, "--", "--cid=%"],
    ["config", "show"],
    ["config", "set", "history.limit", "0"],
    ["config", "get", "unknown"],
    ["session", "rm"],
    ["session", "rm", "--yes"],
    ["session", "rm", "id", "--status", "crashed", "--yes"],
    ["session", "rm", "--status", "crashed", "--limit", "1", "--yes"],
    ["session", "list", "--limit"],
    ["session", "list", "--limit", "0"],
    ["session", "show"],
  ])("syntax errors precede execution: %j", async (...args) => {
    const result = await cli(work.stateDir, args);
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain("Error:");
    expect(existsSync(work.stateDir)).toBe(false);
  });

  it("exec tail is wholly opaque, binding custom argv is rejected", () => {
    expect(
      parse(["exec", another, "--help", "--cid", "--", "--json"]).positional,
    ).toEqual([another, "--help", "--cid", "--", "--json"]);
    expect(() =>
      parse([
        "binding",
        "set",
        schema,
        another,
        "--replace",
        "--",
        "--replace",
        "%",
      ]),
    ).toThrow();
    expect(() => help("unknown")).toThrow("Unknown command");
  });

  it("rejects local content aliases and validates exact CIDs", async () => {
    const state = new State(work.stateDir);
    expect(() => state.resolve("a", true)).toThrow("aliases");
    expect(() => state.resolve("z")).toThrow("aliases");
    expect(() => state.resolve("legacy")).toThrow("Unknown");
    state.close();
    expect((await cli(work.stateDir, ["pin", "list", "--json"])).code).toBe(2);
    expect(() => exactCid("bad")).toThrow();
    expect(() => exactCid(another, true)).toThrow("DAG-CBOR");
    expect(() => exactCid("builtin:bundle-schema.v1", true)).toThrow(
      "valid CID",
    );
    expect(() =>
      exactCid(
        "bafybeidq5zd7tzccgueniq5fnv2yugw45ijmifw76sknpem7mz5jynmaxe",
        true,
      ),
    ).toThrow("DAG-CBOR");
    const reopened = new State(work.stateDir);
    expect(() => reopened.resolve("unknown")).toThrow("Unknown");
    expect(() => reopened.resolve(another, true)).toThrow("DAG-CBOR");
    expect(() => reopened.resolve("z")).toThrow("aliases");
    reopened.close();
  });

  it("runtime builtin Skill pins are removed while exact type aliases remain read-only", async () => {
    const builtins = await builtinContent();
    expect(Object.keys(builtins)).toEqual(["blocks"]);
    expect(builtins.blocks.size).toBe(2);
    const configured = new State(work.stateDir);
    configured.setConfig(
      "swarm.default",
      "https://pointer.example/v1/1111111111111111/2222222222222222",
    );
    configured.close();
    vi.spyOn(swarmModule, "setSwarmAssociation").mockImplementation(
      (_context, _url, association) => Promise.resolve(association),
    );
    expect(
      (await cli(work.stateDir, ["binding", "set", appBuiltinAlias, another]))
        .out,
    ).toContain(schema);
    const state = new State(work.stateDir);
    expect(
      state.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='aliases'",
        )
        .get(),
    ).toBeUndefined();
    state.close();
    for (const args of [
      ["pin", "add", appBuiltinAlias, another],
      ["pin", "delete", appBuiltinAlias],
      ["pin", "rename", appBuiltinAlias, "new-name"],
      ["pin", "rename", "reader", appBuiltinAlias],
      ["pin", "list"],
      ["pin", "show", "builtin:skill.ipab"],
      ["pin", "show", appBuiltinAlias],
    ]) {
      const response = await cli(work.stateDir, args);
      expect(response.code).toBe(2);
    }
  });

  it("defaults registry operations to the built-in local Swarm when none is explicitly selected", async () => {
    const list = vi
      .spyOn(SwarmDirectoryAggregator.prototype, "listBindings")
      .mockImplementation((source) =>
        Promise.resolve(bindingDirectoryList(source.swarmUrl, "local", [])),
      );
    const result = await cli(work.stateDir, ["binding", "list", "--json"]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      swarms: [{ configUrl: LOCAL_SWARM_URL, items: [] }],
    });
    expect(list.mock.calls.map(([source]) => source.swarmUrl)).toEqual([
      LOCAL_SWARM_URL,
    ]);
    expect(() => createAssociation(schema, another, [])).toThrow("template");
  });

  it("config preserves types, precedence and only removes a single user override", async () => {
    for (const [key, value] of [
      ["history.enabled", "false"],
      ["history.limit", "37"],
      ["output.retention", "none"],
      ["store.gateway", "http://localhost:5001"],
    ]) {
      expect(
        (await cli(work.stateDir, ["config", "set", key!, value!])).code,
      ).toBe(0);
    }
    expect(
      (await cli(work.stateDir, ["config", "get", "history.enabled", "--json"]))
        .out,
    ).toBe(
      '{"items":[{"key":"history.enabled","value":false,"source":"user"}]}',
    );
    const masked = await cli(
      work.stateDir,
      ["config", "set", "store.gateway", "http://localhost:7001", "--json"],
      { env: { IPAB_STORE_GATEWAY: "http://localhost:6001" } },
    );
    expect(masked.err).toContain("masked by env");
    expect(masked.out).toContain('"source":"user"');
    const environment = await cli(
      work.stateDir,
      ["config", "set", "history.enabled", "true"],
      { env: { IPAB_HISTORY_ENABLED: "false" } },
    );
    expect(environment.err).toContain("masked by env");
    expect(
      (
        await cli(work.stateDir, ["config", "get", "store.gateway", "--json"], {
          env: { IPAB_STORE_GATEWAY: "default" },
        })
      ).out,
    ).toContain('"value":null,"source":"env"');
    for (let index = 0; index < 2; index++)
      expect(
        (
          await cli(work.stateDir, [
            "config",
            "reset",
            "history.limit",
            "--json",
          ])
        ).out,
      ).toBe('{"reset":["history.limit"]}');
    const current = await cli(work.stateDir, ["config", "get", "--json"]);
    expect(current.out).toContain('"value":20,"source":"default"');
    expect(current.out).toContain('"value":"none"');
    expect(current.out).toContain('"key":"state-dir"');
    expect(
      (await cli(work.stateDir, ["config", "get", "state-dir", "--json"])).out,
    ).toContain('"source":"flag"');
    expect(
      (
        await cli(work.stateDir, ["config", "get"], {
          env: { IPAB_HISTORY_LIMIT: "oops" },
        })
      ).code,
    ).toBe(2);
  });

  it.each(["{bad", '"false"', "null"])(
    "malformed persisted config is never defaulted: %s",
    async (value) => {
      const state = new State(work.stateDir);
      state.db
        .prepare("INSERT INTO config VALUES (?,?)")
        .run("history.enabled", value);
      state.close();
      const result = await cli(work.stateDir, ["config", "get"]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("Malformed user configuration");
      expect(result.out).toBe("");
    },
  );

  it.each([false, true])(
    "preserves initialization errors and caller resources (ownsState=%s)",
    async (ownsState) => {
      const state = ownsState ? undefined : new State(work.stateDir);
      const failure = new Error("Registry initialization failed");
      vi.spyOn(SessionRegistry.prototype, "init").mockRejectedValueOnce(
        failure,
      );
      const closed = vi.spyOn(State.prototype, "close");
      const storeClosed = vi.spyOn(work.store, "close");
      try {
        await expect(
          DaemonService.create({
            stateDir: work.stateDir,
            ...(state ? { state } : {}),
            store: work.store,
          }),
        ).rejects.toBe(failure);
        expect(closed).toHaveBeenCalledTimes(ownsState ? 1 : 0);
        expect(storeClosed).not.toHaveBeenCalled();
        if (state) expect(state.db.prepare("SELECT 1").get()).toBeDefined();
      } finally {
        state?.close();
      }
    },
  );

  it("preserves the initialization error even when owned State cleanup fails", async () => {
    const failure = new Error("Registry initialization failed");
    const cleanupFailure = new Error("State cleanup failed");
    const telemetry = new DaemonTelemetry({ env: {} });
    const reported = vi.spyOn(telemetry, "recordCoordination");
    const original = Object.getOwnPropertyDescriptor(State.prototype, "close")!
      .value as State["close"];
    vi.spyOn(SessionRegistry.prototype, "init").mockRejectedValueOnce(failure);
    vi.spyOn(State.prototype, "close").mockImplementationOnce(function (
      this: State,
    ) {
      original.call(this);
      throw cleanupFailure;
    });
    await expect(
      DaemonService.create({
        stateDir: work.stateDir,
        store: work.store,
        telemetry,
      }),
    ).rejects.toBe(failure);
    expect(reported).toHaveBeenCalledWith({
      op: "daemon.startup.cleanup",
      phase: "prepare",
      durationMs: 0,
      error: cleanupFailure.message,
    });
  });

  it.each(["normal", "non-configurable", "throwing getter"])(
    "reports failed cleanup without inspecting or replacing %s initialization cause",
    async (kind) => {
      const failure = new Error("Registry initialization failed");
      const cleanupFailure = new Error("State cleanup failed");
      const causeGetter = vi.fn(() => {
        throw new Error("Cause getter must not run");
      });
      Object.defineProperty(
        failure,
        "cause",
        kind === "throwing getter"
          ? { get: causeGetter, configurable: true }
          : {
              value: new Error("Existing cause"),
              configurable: kind === "normal",
            },
      );
      const descriptor = Object.getOwnPropertyDescriptor(failure, "cause");
      const telemetry = new DaemonTelemetry({ env: {} });
      const reported = vi.spyOn(telemetry, "recordCoordination");
      const original = Object.getOwnPropertyDescriptor(
        State.prototype,
        "close",
      )!.value as State["close"];
      vi.spyOn(SessionRegistry.prototype, "init").mockRejectedValueOnce(
        failure,
      );
      const closed = vi
        .spyOn(State.prototype, "close")
        .mockImplementationOnce(function (this: State) {
          original.call(this);
          throw cleanupFailure;
        });
      const storeClosed = vi.spyOn(work.store, "close");
      await expect(
        DaemonService.create({
          stateDir: work.stateDir,
          store: work.store,
          telemetry,
        }),
      ).rejects.toBe(failure);
      expect(Object.getOwnPropertyDescriptor(failure, "cause")).toEqual(
        descriptor,
      );
      expect(causeGetter).not.toHaveBeenCalled();
      expect(closed).toHaveBeenCalledTimes(1);
      expect(storeClosed).not.toHaveBeenCalled();
      expect(reported).toHaveBeenCalledWith({
        op: "daemon.startup.cleanup",
        phase: "prepare",
        durationMs: 0,
        error: cleanupFailure.message,
      });
    },
  );

  it.each(["enqueue", "flush"])(
    "preserves initialization and releases owned State when cleanup diagnostics %s fails",
    async (stage) => {
      const failure = new Error("Registry initialization failed");
      const cleanupFailure = new Error("State cleanup failed");
      const diagnosticFailure = new Error("Telemetry failed");
      const telemetry = new DaemonTelemetry({ env: {} });
      if (stage === "enqueue") {
        vi.spyOn(telemetry, "recordCoordination").mockImplementationOnce(() => {
          throw diagnosticFailure;
        });
      } else {
        vi.spyOn(telemetry, "flush")
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(diagnosticFailure);
      }
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      const original = Object.getOwnPropertyDescriptor(
        State.prototype,
        "close",
      )!.value as State["close"];
      vi.spyOn(SessionRegistry.prototype, "init").mockRejectedValueOnce(
        failure,
      );
      const closed = vi
        .spyOn(State.prototype, "close")
        .mockImplementationOnce(function (this: State) {
          original.call(this);
          throw cleanupFailure;
        });
      const storeClosed = vi.spyOn(work.store, "close");
      await expect(
        DaemonService.create({
          stateDir: work.stateDir,
          store: work.store,
          telemetry,
        }),
      ).rejects.toBe(failure);
      expect(closed).toHaveBeenCalledTimes(1);
      expect(storeClosed).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledWith(
        "Error: Daemon startup cleanup failed: State cleanup failed. Cleanup diagnostics failed: Telemetry failed",
      );
    },
  );

  it("reports cleanup failure before service construction without replacing the error", async () => {
    const failure = new Error("Construction failed");
    const telemetry = new DaemonTelemetry({ env: {} });
    const reported = vi.spyOn(telemetry, "recordCoordination");
    const original = Object.getOwnPropertyDescriptor(State.prototype, "close")!
      .value as State["close"];
    const closed = vi
      .spyOn(State.prototype, "close")
      .mockImplementationOnce(function (this: State) {
        original.call(this);
        throw new Error("State cleanup failed");
      });
    const storeClosed = vi.spyOn(work.store, "close");
    await expect(
      DaemonService.create({
        stateDir: work.stateDir,
        store: work.store,
        telemetry,
        get diagnostic(): (text: string) => void {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(storeClosed).not.toHaveBeenCalled();
    expect(reported).toHaveBeenCalledWith({
      op: "daemon.startup.cleanup",
      phase: "prepare",
      durationMs: 0,
      error: "State cleanup failed",
    });
  });

  it("leaves caller resources open when construction inputs fail", async () => {
    const state = new State(work.stateDir);
    const failure = new Error("Construction failed");
    const closed = vi.spyOn(state, "close");
    const storeClosed = vi.spyOn(work.store, "close");
    try {
      await expect(
        DaemonService.create({
          stateDir: work.stateDir,
          state,
          store: work.store,
          get diagnostic(): (text: string) => void {
            throw failure;
          },
        }),
      ).rejects.toBe(failure);
      expect(closed).not.toHaveBeenCalled();
      expect(storeClosed).not.toHaveBeenCalled();
      expect(state.db.prepare("SELECT 1").get()).toBeDefined();
    } finally {
      state.close();
    }
  });

  it("typed config helpers reject unsupported/secret values without disclosing them", async () => {
    for (const url of [
      "https://user:secret@localhost",
      "http://localhost/?token=secret",
      "http://localhost/#secret",
      "ftp://localhost",
      "broken",
    ])
      expect(() => publicUrl(url)).toThrow("without credentials");
    expect(publicUrl("https://localhost")).toBe("https://localhost/");
    expect(() => configKey("state-dir")).toThrow();
    for (const [key, value] of [
      ["history.enabled", 0],
      ["history.limit", -1],
      ["history.limit", "2.3"],
      ["output.retention", "keep"],
    ])
      expect(() => parseValue(configKey(String(key)), value, true)).toThrow();
    expect(parseValue("history.enabled", "true", true)).toBe(true);
    expect(parseValue("store.gateway", null)).toBeNull();
    expect(() => validateUserConfig({ unknown: true })).toThrow("Malformed");
    expect(() => validateUserConfig([])).toThrow("Invalid");
    expect(() => stateLocation({ json: false, stateDir: "" }, {})).toThrow();
    expect(
      stateLocation({ json: false }, { IPAB_STATE_DIR: work.stateDir }).source,
    ).toBe("env");
    expect(stateLocation({ json: false }, {}).source).toBe("default");
    expect(effectiveConfig({}, { json: false }, {}).at(-1)?.source).toBe(
      "default",
    );
    const configPath = join(work.root, "gateway-config.json");
    await writeFile(configPath, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", configPath);
    expect(await storeConfiguration("http://localhost:8080")).toEqual({
      ...work.store.configuration,
      gateway: "http://localhost:8080/",
    });
    const isolatedHome = join(work.root, "isolated-home");
    expect(
      stateLocation({ json: false }, { HOME: isolatedHome }).path.startsWith(
        isolatedHome,
      ),
    ).toBe(true);
    expect(
      (
        await storeConfiguration(null, {
          TASK_CONTENT_CONFIG: configPath,
        })
      ).dataDir,
    ).toBe(work.store.configuration.dataDir);
    expect(
      (await storeConfiguration(null, { HOME: isolatedHome })).dataDir,
    ).toBe(join(isolatedHome, ".silvermoon.work", "content"));
    expect(
      message(new Error("http://user:secret@localhost/?token=secret")),
    ).not.toContain("secret");
    expect(message("bad")).toBe("Unknown operation failure.");
    expect(message(new Error("http://]"))).toBe("[redacted URL]");
    expect(() => object(null, "thing")).toThrow("Invalid thing");
    expect(new HostError("problem").name).toBe("HostError");
    let err = "";
    expect(
      await runCli(
        ["--state-dir", work.stateDir, "exec", schema],
        {
          out() {},
          err(text) {
            err = text;
          },
          tty: false,
          confirm: () => Promise.resolve(false),
        },
        { IPAB_STORE_GATEWAY: "http://user:secret@localhost" },
      ),
    ).toBe(2);
    expect(err).not.toContain("secret");
    expect(existsSync(join(work.stateDir, "runtime"))).toBe(false);
  });

  it("uses public local Store configuration defaults and validates gateway URLs without probing", async () => {
    const path = join(work.root, "public-config.json");
    const previous = process.env.TASK_CONTENT_CONFIG;
    process.env.TASK_CONTENT_CONFIG = path;
    try {
      const missing = await storeConfiguration(null);
      expect(missing.backend).toBe("local");
      await writeFile(
        path,
        JSON.stringify({
          ...work.store.configuration,
          gateway: ["https://gateway.example", "https://second.example"],
        }),
      );
      expect((await storeConfiguration(null)).backend).toBe("local");
      await writeFile(
        path,
        JSON.stringify({
          ...work.store.configuration,
          gateway: "https://gateway.example",
        }),
      );
      expect((await storeConfiguration(null)).backend).toBe("local");
      await writeFile(
        path,
        JSON.stringify({
          ...work.store.configuration,
          gateway: "https://user:secret@gateway.example",
        }),
      );
      await expect(storeConfiguration(null)).rejects.toThrow(
        "without credentials",
      );
      expect(parseValue("output.retention", "history")).toBe("history");
      expect(() => parseValue("store.gateway", 123)).toThrow("Invalid value");
      expect(() =>
        parseValue("history.limit", Number.MAX_SAFE_INTEGER + 1),
      ).toThrow("positive");
      expect(() => validateUserConfig({ "history.limit": "20" })).toThrow(
        "Malformed",
      );
      expect(() =>
        stateLocation({ json: false }, { IPAB_STATE_DIR: "" }),
      ).toThrow("nonempty");
    } finally {
      if (previous === undefined) delete process.env.TASK_CONTENT_CONFIG;
      else process.env.TASK_CONTENT_CONFIG = previous;
    }
  });

  it("TC-01: parses embed.maxPerParent defaults, aliases, env precedence, and rejects invalid inputs", () => {
    expect(defaults["embed.maxPerParent"]).toBe(4);
    expect(configKey("embed.maxPerParent")).toBe("embed.maxPerParent");

    expect(parseValue("embed.maxPerParent", "0", true)).toBe(0);
    expect(parseValue("embed.maxPerParent", "unlimited", true)).toBe(0);
    expect(parseValue("embed.maxPerParent", "default", true)).toBe(4);
    expect(parseValue("embed.maxPerParent", "8", true)).toBe(8);
    expect(parseValue("embed.maxPerParent", 0, false)).toBe(0);
    expect(parseValue("embed.maxPerParent", 6, false)).toBe(6);

    const fromEnv = effectiveConfig(
      { "embed.maxPerParent": 6 },
      { json: false },
      { IPAB_EMBED_MAX_PER_PARENT: "unlimited" },
    ).find((item) => item.key === "embed.maxPerParent");
    expect(fromEnv).toEqual({
      key: "embed.maxPerParent",
      value: 0,
      source: "env",
    });

    const fromUser = effectiveConfig(
      { "embed.maxPerParent": 6 },
      { json: false },
      {},
    ).find((item) => item.key === "embed.maxPerParent");
    expect(fromUser).toEqual({
      key: "embed.maxPerParent",
      value: 6,
      source: "user",
    });

    const fromDefault = effectiveConfig({}, { json: false }, {}).find(
      (item) => item.key === "embed.maxPerParent",
    );
    expect(fromDefault).toEqual({
      key: "embed.maxPerParent",
      value: 4,
      source: "default",
    });

    const invalidInputs: unknown[] = [
      -1,
      "-1",
      1.5,
      "1.5",
      "01",
      "",
      " 4 ",
      "abc",
      null,
      true,
      Number.MAX_SAFE_INTEGER + 1,
    ];
    for (const bad of invalidInputs) {
      let caughtText: unknown;
      try {
        parseValue("embed.maxPerParent", bad, true);
      } catch (error) {
        caughtText = error;
      }
      expect(caughtText).toBeInstanceOf(HostError);
      expect((caughtText as HostError).exitCode).toBe(2);

      let caughtRaw: unknown;
      try {
        parseValue("embed.maxPerParent", bad, false);
      } catch (error) {
        caughtRaw = error;
      }
      expect(caughtRaw).toBeInstanceOf(HostError);
      expect((caughtRaw as HostError).exitCode).toBe(2);

      if (typeof bad === "string") {
        let caughtEnv: unknown;
        try {
          effectiveConfig(
            {},
            { json: false },
            { IPAB_EMBED_MAX_PER_PARENT: bad },
          );
        } catch (error) {
          caughtEnv = error;
        }
        expect(caughtEnv).toBeInstanceOf(HostError);
        expect((caughtEnv as HostError).exitCode).toBe(2);
      }
    }
  });
});

describe(
  "CLI option, status, pin-show, and approve branches",
  { tags: ["mock"] },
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

    it("forwards search filter options and rejects removed swarm set/pin commands", async () => {
      const first =
        "https://pointer.example/v1/1111111111111111/2222222222222222";
      const second =
        "https://pointer.example/v1/3333333333333333/4444444444444444";
      const state = new State(work.stateDir);
      state.registerSwarm(first, "alpha");
      state.registerSwarm(second, "beta");
      state.close();

      const search = vi
        .spyOn(swarmModule, "searchNames")
        .mockResolvedValue({ matches: [], swarms: [] });
      const res1 = await cli(work.stateDir, [
        "fs",
        "search",
        "docs",
        "--prefix",
        "guides",
        "--kind",
        "bundle",
        "--schema",
        "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        "--limit",
        "15",
        "--offset",
        "5",
        "--json",
      ]);
      expect(res1.code, res1.err).toBe(0);
      expect(search.mock.lastCall?.[3]).toEqual({
        prefix: "guides",
        kind: "bundle",
        schemaCid:
          "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        limit: 15,
        offset: 5,
      });

      const res2 = await cli(work.stateDir, [
        "fs",
        "search",
        "docs",
        "--limit",
        "10",
        "--offset",
        "bad",
        "--json",
      ]);
      expect(res2.code).toBe(2);

      // swarm use rejects --swarm
      const useFlag = await cli(work.stateDir, [
        "swarm",
        "use",
        "alpha",
        "--swarm",
        "beta",
      ]);
      expect(useFlag.code).toBe(2);

      // swarm set and pin show are removed (exit 2)
      expect(
        (await cli(work.stateDir, ["swarm", "set", "alpha", second])).code,
      ).toBe(2);
      const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      expect((await cli(work.stateDir, ["pin", "show", cid])).code).toBe(2);
    });

    it("rejects removed pin and swarm subcommands", async () => {
      const url =
        "https://pointer.example/v1/1111111111111111/2222222222222222";
      const otherUrl =
        "https://pointer.example/v1/3333333333333333/4444444444444444";
      const headCid =
        "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      const stPin = new State(work.stateDir);
      stPin.registerSwarm(url, "team");
      stPin.close();
      expect((await cli(work.stateDir, ["pin", "list"])).code).toBe(2);

      expect(
        (await cli(work.stateDir, ["swarm", "remove-member", "A".repeat(43)]))
          .code,
      ).not.toBe(0);
      expect((await cli(work.stateDir, ["swarm", "resume"])).code).not.toBe(0);
      expect(
        (await cli(work.stateDir, ["swarm", "request-export"])).code,
      ).not.toBe(0);

      const stErr = new State(work.stateDir);
      try {
        expect(() => stErr.registerSwarm(LOCAL_SWARM_URL, "bad")).toThrow();
        expect(() => stErr.registerSwarm(otherUrl, "local")).toThrow();
        expect(() => stErr.setSwarm("team", otherUrl, otherUrl)).toThrow();
        stErr.setConfig("history.enabled", false);
      } finally {
        stErr.close();
      }
      const logDisabled = await cli(work.stateDir, ["exec", "--log", headCid]);
      expect(logDisabled.code).not.toBe(0);

      // session list with MAX_SAFE_INTEGER limit, session rm with positional id, template list/show formatting
      const maxLim = await cli(work.stateDir, [
        "session",
        "list",
        "--all",
        "--limit",
        String(Number.MAX_SAFE_INTEGER),
        "--json",
      ]);
      expect(maxLim.code, maxLim.err).toBe(0);

      const remById = await cli(work.stateDir, [
        "session",
        "rm",
        "nonexistent-run",
        "--yes",
        "--json",
      ]);
      expect(remById.code).not.toBe(0);

      vi.spyOn(swarmModule, "swarmTemplates").mockResolvedValue([
        {
          swarm: otherUrl,
          templatePath: "ipab/templates",
          selector: "empty-desc",
          name: "ipab/templates/empty-desc",
          targetCid: headCid,
          templateCid: headCid,
          metaCid: headCid,
          title: "Empty",
          description: "",
          parameters: {},
          definition: { parameters: {} },
          files: [],
        },
      ] as unknown as Awaited<ReturnType<typeof swarmModule.swarmTemplates>>);
      const tplList = await cli(work.stateDir, [
        "template",
        "list",
        "--swarm",
        otherUrl,
      ]);
      expect(tplList.code, tplList.err).toBe(0);
      expect(tplList.out).toContain("(no local alias)");
      vi.spyOn(templatePresentation, "templateOutputTree").mockResolvedValue({
        entries: [],
        truncated: undefined,
      });
      const tplShow = await cli(work.stateDir, [
        "template",
        "show",
        "empty-desc",
        "--swarm",
        otherUrl,
      ]);
      expect(tplShow.code, tplShow.err).toBe(0);
      expect(tplShow.out).toContain("(No description.)");
      expect(tplShow.out).toContain("(no output files)");

      // binding set with named app reference (ipab://...)
      vi.spyOn(swarmModule, "resolveReference").mockResolvedValue({
        cid: headCid,
        targetCid: headCid,
      });
      vi.spyOn(swarmModule, "setSwarmAssociation").mockResolvedValue({
        schemaCid:
          "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        appCid: headCid,
        argv: ["%"],
      });
      const regNamed = await cli(work.stateDir, [
        "binding",
        "set",
        "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        "ipab://team/apps/reader",
        "--swarm",
        url,
        "--json",
      ]);
      expect(regNamed.code, regNamed.err).toBe(0);
    });
  },
);
