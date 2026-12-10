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
  effectiveConfig,
  parseValue,
  publicUrl,
  stateLocation,
  storeConfiguration,
  validateUserConfig,
} from "../src/config.js";
import { HostError, message, object } from "../src/errors.js";
import { pinName, exactCid, State, createAssociation } from "../src/state.js";
import { appSchemaCid } from "../src/space.js";
import { appBuiltinAlias } from "../src/app-definition.js";
import { builtinContent } from "../src/builtins.js";
import { seedSkillSource } from "../src/skill-source.js";
import { pinDetails } from "../src/pins.js";
import * as swarmModule from "../src/swarm.js";
import * as identityModule from "../src/identity.js";
import * as templatePresentation from "../src/template-presentation.js";
import { keyId } from "@ipab/bundle/pointer/crypto";
import * as configSecret from "../src/config-secret.js";
import * as skillsModule from "../src/skills.js";
import {
  fixture,
  cli,
  record,
  importFiles,
  seedDisplayPin,
} from "./helpers.js";

describe("CLI object semantics", { tags: ["unit"] }, () => {
  const cid = appSchemaCid.toString();
  it("I01: discovers all root commands once in operational object sections", () => {
    const text = help();
    const entries = [...text.matchAll(/^ {2}([a-z]+)\s+/gm)].map(
      (entry) => entry[1],
    );
    const roots = [
      "swarm",
      "hub",
      "fs",
      "publish",
      "search",
      "register",
      "templates",
      "skills",
      "build",
      "bundle",
      "get",
      "exec",
      "open",
      "mcp",
      "pin",
      "unpin",
      "history",
      "profile",
      "config",
      "store",
      "doctor",
      "daemon",
    ];
    expect(entries.sort()).toEqual(roots.sort());
    expect(text).toContain("daemon ui [--open]");
    expect(text).toContain("saved null never falls back");
    expect(text).toContain("without Artifact wrapping");
    for (const root of roots) expect(help(root)).toContain("Usage:");
    expect(help("fs set")).toContain("--source SOURCE");
    expect(help("publish")).toContain("Every valid Content Bundle");
  });
  it("I03: rejects snapshot at every publish position before execution", async () => {
    for (const args of [
      ["--snapshot", "note", "missing.car"],
      ["note", "--snapshot", "missing.car"],
      ["note", "missing.car", "--snapshot", "--expect", cid],
    ]) {
      const out: string[] = [],
        err: string[] = [];
      const result = await runCli(["--swarm", "unknown", "publish", ...args], {
        out: (text) => {
          out.push(text);
        },
        err: (text) => {
          err.push(text);
        },
        tty: false,
        confirm: () => Promise.resolve(false),
      });
      expect(result).toBe(2);
      expect(out).toEqual([]);
      expect(err.join("")).toContain(
        "ipab fs set NAME --source SOURCE [--expect OLD_CID]",
      );
    }
    for (const flag of [
      "--versioned",
      "--artifact",
      "--adopt",
      "--replace",
      "--yes",
    ])
      expect(() => parse(["publish", "version", cid, flag])).toThrow();
    expect(
      parse(["publish", "version", cid, "--expect", cid]).positional,
    ).toEqual(["version", cid]);
  });
  it("I04/I06: rejects repeated single-domain selection but preserves registry batches and opaque App tails", () => {
    for (const args of [
      ["fs", "ls"],
      ["publish", "x", cid],
      ["search", "x"],
      ["templates", "list"],
      ["skills", "sync"],
      ["register", "list"],
      ["swarm", "members"],
      ["get", cid],
      ["open", cid],
      ["pin", cid],
      ["exec", cid],
    ])
      expect(() =>
        parse(["--swarm", "local", "--swarm", "local", ...args]),
      ).toThrow("--swarm");
    expect(() =>
      parse(["--swarm", "local", "register", "list", "--swarm", "local"]),
    ).toThrow();
    expect(
      parse(["--swarm", "a", "register", "set", cid, cid, "--swarm", "b"])
        .registrySwarms,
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
    expect(() => parse(["--json", "exec", cid])).toThrow();
    expect(() => parse(["exec", "--refresh", "--no-force", cid])).toThrow();
  });
});

describe("management contract", { tags: ["release-e2e"] }, () => {
  let work: Awaited<ReturnType<typeof fixture>>;
  let builtinPins: ReturnType<typeof pinDetails>[];
  beforeEach(async () => {
    work = await fixture();
    const storeConfig = join(work.root, "store.json");
    await writeFile(storeConfig, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", storeConfig);
    builtinPins = (await builtinContent()).pins.map(pinDetails);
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
    const listed = await cli(work.stateDir, ["--json", "skills", "list"]);
    expect(listed.code, listed.err).toBe(0);
    expect(JSON.parse(listed.out)).toMatchObject({ swarm: current, ok: true });
    const synced = await cli(work.stateDir, [
      "--json",
      "--swarm",
      explicit,
      "skills",
      "sync",
      "ipab",
      "--agent",
      "github-copilot",
      "--dry-run",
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
      const response = await cli(work.stateDir, ["skills", command]);
      expect(response.code, response.err).toBe(0);
    }
    expect(managed).toHaveBeenCalledTimes(2);
    expect(managed.mock.calls[0]?.[1]).toBe(LOCAL_SWARM_URL);
    expect(managed.mock.calls[1]?.[1]).toBe(LOCAL_SWARM_URL);
  });

  it("archives legacy User storage losslessly without publishing and leaves fresh state without a local registry", async () => {
    const state = new State(work.stateDir);
    expect(
      state.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='registrations'")
        .get(),
    ).toBeUndefined();
    state.db.exec(
      "CREATE TABLE registrations (schema_cid TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    const legacy = '{"unrecognized":"preserve these bytes too"}';
    state.db
      .prepare("INSERT INTO registrations VALUES (?,?)")
      .run("legacy-key", legacy);
    seedDisplayPin(state, "preserved-pin", another);
    state.close();
    const publication = vi.spyOn(swarmModule, "setSwarmAssociation");
    const result = await cli(work.stateDir, ["--json", "register", "list"]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      swarms: [{ configUrl: LOCAL_SWARM_URL, items: [] }],
    });
    expect(result.err).toContain("legacy_user_registrations");
    expect(result.err).toContain("nothing was uploaded or deleted");
    expect(publication).not.toHaveBeenCalled();
    for (let attempt = 0; attempt < 2; attempt++) {
      const reopened = new State(work.stateDir);
      expect(reopened.legacyRegistrationCount).toBe(1);
      expect(
        reopened.db.prepare("SELECT * FROM legacy_user_registrations").all(),
      ).toEqual([{ schema_cid: "legacy-key", value: legacy }]);
      expect(
        reopened.db
          .prepare("SELECT 1 FROM sqlite_master WHERE name='registrations'")
          .get(),
      ).toBeUndefined();
      expect(
        reopened.archivedPins().find((pin) => pin.name === "preserved-pin")
          ?.cid,
      ).toBe(another);
      reopened.close();
    }
  });

  it("refuses a legacy archive table conflict without altering either table", () => {
    const state = new State(work.stateDir);
    state.db.exec(
      "CREATE TABLE registrations (value TEXT); INSERT INTO registrations VALUES ('old'); CREATE TABLE legacy_user_registrations (value TEXT); INSERT INTO legacy_user_registrations VALUES ('archive')",
    );
    expect(() => new State(work.stateDir)).toThrow("Preserve both tables");
    expect(
      state.db.prepare("SELECT value FROM registrations").get()?.value,
    ).toBe("old");
    expect(
      state.db.prepare("SELECT value FROM legacy_user_registrations").get()
        ?.value,
    ).toBe("archive");
    state.close();
  });

  it("creates Requests without fingerprint input and prints verification guidance without prompting", async () => {
    const url = "https://pointer.example/v1/1111111111111111/2222222222222222";
    const result = {
      ownerFingerprint: "observed",
      request: {
        v: 2 as const,
        requestedAt: "2026-11-30T00:00:00.000Z",
        configUrl: url,
        owner: "owner",
        member: "member",
        role: "ordinary" as const,
        signature: "signature",
      },
    };
    const file = join(work.root, "request.json");
    const request = vi
      .spyOn(swarmModule, "requestMembership")
      .mockImplementation((_context, _url, options) =>
        Promise.resolve({
          ...result,
          ...(options.output === undefined ? {} : { file }),
        }),
      );
    const confirm = vi.fn(() => Promise.resolve(false));
    const state = new State(work.stateDir);
    state.registerSwarm(url, "work");
    state.close();
    for (const [json, output] of [
      [false, undefined],
      [true, undefined],
      [false, "request.json"],
      [true, "request.json"],
    ] as const) {
      const response = await cli(
        work.stateDir,
        [
          ...(json ? ["--json"] : []),
          "swarm",
          "request",
          json ? url : "work",
          ...(output === undefined ? [] : ["--output", output]),
        ],
        { tty: true, confirm },
      );
      expect(response.code, response.err).toBe(0);
      expect(response.err).toContain(
        `Owner fingerprint: ${result.ownerFingerprint}`,
      );
      expect(response.err).toContain("independent trusted channel");
      expect(response.err).toContain(
        "before manually sending the Request file",
      );
      if (output === undefined)
        expect(JSON.parse(response.out)).toEqual(result.request);
      else {
        expect(response.err).toContain(`Request saved to: ${file}`);
        if (json)
          expect(JSON.parse(response.out)).toEqual({
            file,
            member: result.request.member,
            ownerFingerprint: result.ownerFingerprint,
          });
        else expect(response.out).toBe("");
      }
    }
    expect(confirm).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls[0]!.slice(1)).toEqual([url, {}]);
    expect(request.mock.calls[2]!.slice(1)).toEqual([
      url,
      { output: "request.json" },
    ]);
    expect(help("swarm request")).not.toContain("--owner-fingerprint");
    const input = async function* () {
      yield await Promise.resolve(JSON.stringify(result.request));
    };
    vi.spyOn(swarmModule, "verifiedRequestStream").mockResolvedValue(
      result.request,
    );
    vi.spyOn(swarmModule, "membershipRequestSummary").mockResolvedValue(
      "Verified applicant",
    );
    const approve = vi
      .spyOn(swarmModule, "approveMembership")
      .mockResolvedValue(url);
    const approved = await cli(
      work.stateDir,
      ["--swarm", url, "swarm", "approve", "-", "--yes"],
      { tty: true, confirm, requestInput: input },
    );
    expect(approved.code, approved.err).toBe(0);
    expect(approved.out).toBe(url);
    expect(approved.err).toContain("Verified applicant");
    expect(approve.mock.calls[0]!.slice(1)).toEqual([
      result.request,
      { again: false, pivot: false },
    ]);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("requires explicit approval before reading stdin and rejects invalid JSON without prompting", async () => {
    const url = "https://pointer.example/v1/1111111111111111/2222222222222222";
    const input = vi.fn(async function* () {
      yield await Promise.resolve("not JSON");
    });
    const confirm = vi.fn(() => Promise.resolve(true));
    const args = ["--swarm", url, "swarm", "approve", "-"];
    const missing = await cli(work.stateDir, args, {
      tty: true,
      requestInput: input,
      confirm,
    });
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("requires explicit --yes");
    expect(input).not.toHaveBeenCalled();
    const invalid = await cli(work.stateDir, [...args, "--yes"], {
      requestInput: input,
      confirm,
    });
    expect(invalid.code).not.toBe(0);
    expect(invalid.err).toContain("Invalid Request JSON");
    expect(input).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["update", ["--name", "Organization"]],
    ["resume", []],
    ["profile", ["--address", "/ip4/192.168.1.2/tcp/4001/p2p/PEER"]],
    ["export", ["--output", "request.json"]],
    ["exclude", ["A".repeat(43), "--yes"]],
    ["approve", ["request.json", "--yes"]],
  ] as const)(
    "rejects remote-only swarm %s on the default built-in local Swarm",
    async (command, args) => {
      const rejected = await cli(work.stateDir, ["swarm", command, ...args]);
      expect(rejected.code).not.toBe(0);
      expect(rejected.err).toContain('built-in "local" Swarm');
    },
  );
  it.each([
    ["status", "Mode: local"],
    ["members", "Mode: local"],
  ] as const)(
    "runs swarm %s locally on the default built-in local Swarm",
    async (command, expected) => {
      const ok = await cli(work.stateDir, ["swarm", command]);
      expect(ok.code, ok.err).toBe(0);
      expect(ok.out).toContain(expected);
    },
  );
  it("honors global Swarm override and lists full member keys", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    const state = new State(work.stateDir);
    state.registerSwarm(first, "work");
    state.registerSwarm(second, "team");
    state.setConfig("swarm.forceRefresh", true);
    state.close();
    const members = [
      {
        publicKey: "A".repeat(43),
        name: "Owner",
        description: "Organization founder",
        role: "owner",
        pivot: true,
        localStatus: null,
        peerId: "peer-owner",
        updatedAt: "2026-12-01T00:00:00Z",
      },
      {
        publicKey: "B".repeat(43),
        name: "Member",
        description: "Developer",
        role: "member",
        pivot: false,
        localStatus: null,
        peerId: "peer-member",
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ];
    const cache = {
      source: "cache" as const,
      freshness: "current" as const,
      updatedAt: "2026-12-01T00:00:00Z",
    };
    const local = {
      status: "unavailable" as const,
      updatedAt: null,
      verifiedAt: null,
      error: null,
    };
    const listing = vi
      .spyOn(swarmModule, "swarmMembers")
      .mockImplementation((_context, url) =>
        Promise.resolve({ configUrl: url, members, cache, local }),
      );
    const normal = await cli(work.stateDir, ["swarm", "members"]);
    expect(normal.code, normal.err).toBe(0);
    expect(listing.mock.calls[0]![1]).toBe(first);
    expect(normal.out).toContain(members[0]!.publicKey);
    expect(normal.out).toContain("Developer");
    expect(normal.out).toContain("PIVOT");
    expect(normal.out).toContain("candidate");
    expect(normal.out).not.toContain("SELECTED");
    expect(listing.mock.lastCall?.[2]).toBe(false);
    for (const flag of ["refresh", "force", "no-refresh", "no-force"]) {
      const result = await cli(work.stateDir, [
        "--json",
        "swarm",
        "members",
        `--${flag}`,
      ]);
      expect(result.code, result.err).toBe(0);
      expect(listing.mock.lastCall?.[2]).toBe(!flag.startsWith("no-"));
    }
    const override = await cli(work.stateDir, [
      "--json",
      "--swarm",
      "team",
      "swarm",
      "members",
    ]);
    expect(override.code, override.err).toBe(0);
    expect(JSON.parse(override.out)).toEqual({
      configUrl: second,
      members,
      cache,
      local,
    });
    listing.mockImplementation((_context, url) =>
      Promise.resolve({
        configUrl: url,
        cache,
        local,
        members: members.map((member) => ({
          ...member,
          localStatus: member.pivot ? ("selected" as const) : null,
        })),
      }),
    );
    const localMembers = await cli(work.stateDir, [
      "swarm",
      "members",
      "--local",
    ]);
    expect(localMembers.code, localMembers.err).toBe(0);
    expect(listing.mock.lastCall?.[2]).toBe(false);
    expect(localMembers.out).toContain("selected");
    expect(localMembers.out.match(/PIVOT/g)).toHaveLength(1);
    const update = vi
      .spyOn(swarmModule, "updateSwarm")
      .mockImplementation((_context, url, changes) =>
        Promise.resolve({
          configUrl: url,
          headId: "5555555555555555",
          valueCid: another,
          properties: {
            name: changes.name ?? "Unchanged",
            description: changes.description ?? "Unchanged",
          },
        }),
      );
    expect(
      (
        await cli(work.stateDir, [
          "--swarm",
          "team",
          "swarm",
          "update",
          "--description",
          "Selected",
        ])
      ).code,
    ).toBe(0);
    expect(update.mock.calls[0]!.slice(1)).toEqual([
      second,
      { description: "Selected" },
    ]);
    const rejected = await cli(work.stateDir, ["swarm", "status", "team"]);
    expect(rejected.code).not.toBe(0);
    expect(rejected.err).toContain("--swarm URL_OR_ALIAS");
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
    const result = await cli(work.stateDir, ["--json", "profile"]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ profile, localPersisted: true });
    expect(read).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
    const partial = await cli(work.stateDir, [
      "--json",
      "profile",
      "--description",
      "",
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
    const defaultLocal = await cli(work.stateDir, ["templates", "list"]);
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
      "--json",
      "templates",
      "list",
      "--no-force",
    ]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ items: [item] });
    expect(list).toHaveBeenLastCalledWith(
      expect.objectContaining({ forceRefresh: false }),
      second,
    );
    const text = await cli(work.stateDir, ["templates", "list"]);
    expect(text.code, text.err).toBe(0);
    for (const value of ["Swarm: team", second, "Templates: 1", item.selector])
      expect(text.out).toContain(value);
    list.mockResolvedValueOnce([]);
    const empty = await cli(work.stateDir, ["templates", "list"]);
    expect(empty.code, empty.err).toBe(0);
    expect(empty.out).toContain("Templates: 0");
    expect(empty.out).toContain("ipab templates set NAME SOURCE");
    expect(preview).not.toHaveBeenCalled();
    const jsonShow = await cli(work.stateDir, [
      "--json",
      "templates",
      "show",
      "team/node",
    ]);
    expect(JSON.parse(jsonShow.out)).toEqual(item);
    expect(preview).not.toHaveBeenCalled();
    const shown = await cli(work.stateDir, [
      "--swarm",
      "work",
      "templates",
      "show",
      "team/node",
      "--force",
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
        `  ipab --swarm 'work' templates render '${swarmModule.formatNameReference("work", item.name)}' 'my-project'`,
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
    const wrapped = await cli(work.stateDir, [
      "templates",
      "show",
      "team/node",
    ]);
    expect(wrapped.out).toContain(`Target CID (--expect): ${schema}`);
    expect(wrapped.out).toContain(
      "... truncated: entry limit (64); more files may exist.",
    );
    preview.mockRejectedValueOnce(new Error("preview source unavailable"));
    const failedShow = await cli(work.stateDir, [
      "templates",
      "show",
      "team/node",
    ]);
    expect(failedShow.code).not.toBe(0);
    expect(failedShow.err).toContain("preview source unavailable");
    expect(failedShow.out).toBe("");
    const fallbackUrl =
      "https://pointer.example/v1/5555555555555555/6666666666666666";
    const fallback = await cli(work.stateDir, [
      "--swarm",
      fallbackUrl,
      "templates",
      "show",
      "team/node",
    ]);
    expect(fallback.code, fallback.err).toBe(0);
    expect(fallback.out).toContain(`Swarm: ${fallbackUrl}`);
    expect(fallback.out).toContain(
      `ipab --swarm '${fallbackUrl}' templates render`,
    );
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
      "--json",
      "templates",
      "remove",
      item.selector,
      "--expect",
      another,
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
      (await cli(work.stateDir, ["templates", "set", "team/node", another]))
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
    const value = createAssociation(schema, another, ["%"]);
    const list = vi
      .spyOn(swarmModule, "swarmRegistrations")
      .mockResolvedValue([value]);
    const current = await cli(work.stateDir, ["register", "list"]);
    expect(current.code, current.err).toBe(0);
    expect(current.out).toContain(
      `Swarm: work\nConfig URL: ${first}\nAssociations: 1`,
    );
    expect(current.out).toContain("TYPE CID");
    expect(current.out).toContain(schema);
    expect(current.out).toContain(another);
    expect(current.out).not.toContain("ARGV");
    expect(current.out).not.toContain(second);
    expect(list.mock.calls.map(([, url]) => url)).toEqual([first]);
    list.mockClear();
    list.mockResolvedValue([]);
    const empty = await cli(work.stateDir, [
      "register",
      "list",
      "--swarm",
      "team",
    ]);
    expect(empty.code, empty.err).toBe(0);
    expect(empty.out).toContain(
      `Swarm: team\nConfig URL: ${second}\nAssociations: 0`,
    );
    expect(empty.out).toContain("No associations registered in this Swarm.");
    expect(empty.out).toContain(
      "ipab register set TYPE_CID APP_CID --swarm URL_OR_ALIAS",
    );
    expect(list.mock.calls.map(([, url]) => url)).toEqual([second]);
    const json = await cli(work.stateDir, [
      "--json",
      "--swarm",
      "team",
      "register",
      "list",
    ]);
    expect(json.code, json.err).toBe(0);
    expect(JSON.parse(json.out)).toEqual({
      swarms: [{ configUrl: second, items: [] }],
    });
    const unaliased = await cli(work.stateDir, [
      "--swarm",
      "https://pointer.example/v1/5555555555555555/6666666666666666",
      "register",
      "list",
    ]);
    expect(unaliased.code, unaliased.err).toBe(0);
    expect(unaliased.out).toContain("Swarm: (no local alias)");
    list.mockRejectedValue(new HostError("Meta is missing"));
    const failed = await cli(work.stateDir, ["register", "list"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain(
      `Cannot list associations for Swarm ${first}: Meta is missing`,
    );
    expect(failed.err).not.toContain("Multiple Swarm edits");
    expect(failed.out).toBe("");
  });
  it.each([
    ["register", "list", "--swarm", "work", "--swarm", "team"],
    ["--swarm", "work", "register", "list", "--swarm", "team"],
    ["--swarm", "work", "--swarm", "work", "register", "list"],
  ])(
    "rejects repeated register list selectors before reading any Swarm: %j",
    async (...args) => {
      const list = vi.spyOn(swarmModule, "swarmRegistrations");
      const response = await cli(work.stateDir, args);
      expect(response.code).toBe(2);
      expect(response.err).toContain(
        "register list accepts --swarm at most once",
      );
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
    const set = vi
      .spyOn(swarmModule, "setSwarmAssociation")
      .mockResolvedValue(value);
    const list = vi
      .spyOn(swarmModule, "swarmRegistrations")
      .mockResolvedValue([value]);
    const remove = vi
      .spyOn(swarmModule, "removeSwarmAssociation")
      .mockResolvedValue(schema);
    const defaults = await cli(work.stateDir, [
      "register",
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
    const defaultList = await cli(work.stateDir, [
      "--json",
      "register",
      "list",
    ]);
    expect(JSON.parse(defaultList.out)).toEqual({
      swarms: [{ configUrl: second, items: [value] }],
    });
    const defaultRemove = await cli(work.stateDir, [
      "--json",
      "register",
      "remove",
      schema,
    ]);
    expect(JSON.parse(defaultRemove.out)).toEqual({
      swarms: [{ configUrl: second, removed: [schema] }],
    });
    set.mockClear();
    list.mockClear();
    remove.mockClear();
    const custom = await cli(work.stateDir, [
      "register",
      "set",
      schema,
      another,
      "--",
      "%",
      "--swarm",
      "app-value",
    ]);
    expect(custom.code).toBe(2);
    expect(custom.err).toContain("Custom per-association argv");
    expect(set).not.toHaveBeenCalled();
    const shared = await cli(work.stateDir, [
      "--json",
      "--swarm",
      "work",
      "register",
      "set",
      schema,
      another,
      "--swarm",
      "team",
      "--swarm",
      first,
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
      "--json",
      "register",
      "list",
      "--swarm",
      "work",
    ]);
    expect(JSON.parse(listed.out)).toEqual({
      swarms: [{ configUrl: first, items: [value] }],
    });
    expect(list).toHaveBeenCalledOnce();
    const removed = await cli(work.stateDir, [
      "--json",
      "register",
      "remove",
      schema,
      "--swarm",
      "work",
      "--swarm",
      "team",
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
      "register",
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
      "--json",
      "register",
      "set",
      schema,
      another,
      "--swarm",
      first,
      "--swarm",
      second,
    ]);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`failed for ${second}`);
    expect(result.err).toContain(`Completed Swarms: ${first}`);
    expect(result.err).toContain("not atomic");
  });
  it.each([false, true])(
    "always includes cache and daemon diagnostics without activation (--local=%s)",
    async (local) => {
      const url =
        "https://pointer.example/v1/1111111111111111/2222222222222222";
      const owner = "A".repeat(43);
      const peerId = "12D3KooWEmERJagwdPjoWDh8qrLpawVtKeZAbuWF4GBdJi7cMcLN";
      const addresses = [
        `/ip4/100.64.0.1/tcp/52159/p2p/${peerId}`,
        `/ip4/192.168.3.117/tcp/52159/p2p/${peerId}`,
        `/ip4/127.0.0.1/tcp/52159/p2p/${peerId}`,
      ];
      const header: swarmModule.SwarmHeader = {
        head: {
          value: { root: another },
          root: another,
          cid: schema,
          etag: schema,
        },
        snapshot: { v: 2, names: {} },
        config: {
          v: 1,
          scopeId: "1111111111111111",
          owner,
          name: "Family\nContent",
          description: "",
          headId: "3333333333333333",
          epoch: 1,
          bootstrap: [],
          members: [],
        },
        source: "network",
        verifiedAt: new Date().toISOString(),
        stateCid: schema,
      };
      vi.spyOn(swarmModule, "swarmHeader").mockImplementation((context) => {
        context.node = {
          repo: join(work.stateDir, "unused-node"),
          peerId,
          api: "http://127.0.0.1:1",
          gateway: "http://127.0.0.1:2",
          auth: "test",
          addresses,
        };
        return Promise.resolve(header);
      });
      const shared = vi.spyOn(swarmModule, "sharedSwarmStatus");
      const networking: Awaited<
        ReturnType<typeof swarmModule.swarmNetworking>
      > = {
        daemon: {
          status: "unavailable",
          updatedAt: null,
          verifiedAt: null,
          error: "No daemon observations.",
        },
        connections: {
          observedAt: null,
          error: "Owned Kubo API is unavailable.",
          peers: [],
          freshness: "unavailable",
        },
        pivots: [],
      };
      const cache = {
        source: "cache" as const,
        freshness: "stale" as const,
        updatedAt: "2026-12-01T00:00:00Z",
      };
      const contentState = {
        status: "unavailable" as const,
        error: "State not fetched.",
      };
      const inspect = vi
        .spyOn(swarmModule, "inspectSwarmStatus")
        .mockResolvedValue({
          ...header,
          lastWriter: null,
          cache,
          state: contentState,
          networking,
        });
      const protect = vi
        .spyOn(configSecret, "secureConfigurationStorage")
        .mockImplementation(() => {});
      const state = new State(work.stateDir);
      state.setConfig(
        "pointers.apiKey",
        Buffer.alloc(32).toString("base64url"),
      );
      state.setConfig("swarm.forceRefresh", true);
      state.close();
      protect.mockClear();
      const localOptions = local ? ["--local"] : [];
      const fingerprint = await keyId(owner);
      const result = await cli(work.stateDir, [
        "--swarm",
        url,
        "swarm",
        "status",
        ...localOptions,
      ]);
      expect(result.code, result.err).toBe(0);
      expect(result.out).toBe(
        [
          "Swarm",
          `  Directory: cache (stale), observed ${cache.updatedAt}`,
          "  Name: Family\\nContent",
          "  Description: (none)",
          "  Config URL:",
          `    ${url}`,
          "",
          "Identity",
          "  Owner fingerprint:",
          `    ${fingerprint}`,
          "",
          "Content",
          "  HEAD (publication root):",
          `    ${another}`,
          "  Content CID (HEAD value):",
          `    ${schema}`,
          "  Last HEAD writer/time: unknown (legacy record or service without update metadata).",
          "  State: unavailable. State not fetched.",
          "",
          "Local networking",
          "  Daemon observations: unavailable",
          "  Updated: unknown",
          "  Control-plane verified: unknown",
          "  Observation error: No daemon observations.",
          "  Connections observed: unknown (unavailable)",
          "  Connection error: Owned Kubo API is unavailable.",
          "No declared Pivots.",
          "  Selected is configuration, not connection success. Relay connectivity does not guarantee content availability.",
        ].join("\n"),
      );
      const json = await cli(work.stateDir, [
        "--json",
        "--swarm",
        url,
        "swarm",
        "status",
        ...localOptions,
      ]);
      expect(json.code, json.err).toBe(0);
      expect(JSON.parse(json.out)).toEqual({
        configUrl: url,
        owner,
        ownerFingerprint: fingerprint,
        epoch: 1,
        scopeId: header.config.scopeId,
        headId: header.config.headId,
        networking,
        cache,
        state: contentState,
        root: another,
        valueCid: schema,
        lastWriter: null,
        properties: { name: "Family\nContent", description: "" },
      });
      header.config.description = "Shared family notes";
      const described = await cli(work.stateDir, [
        "--swarm",
        url,
        "swarm",
        "status",
        ...localOptions,
      ]);
      expect(described.code, described.err).toBe(0);
      expect(described.out).toContain("  Description: Shared family notes\n");
      networking.connections.error = null;
      networking.connections.freshness = "current";
      networking.connections.peers = [
        { peerId, address: addresses[0]!, transport: "direct" },
      ];
      const connected = await cli(work.stateDir, [
        "--swarm",
        url,
        "swarm",
        "status",
      ]);
      expect(connected.code, connected.err).toBe(0);
      expect(connected.out).toContain("No declared Pivots.");
      expect(connected.out).toContain("CONNECTED PEER ID");
      expect(connected.out).toContain(addresses[0]);
      expect(connected.out).toContain("Selected is configuration");
      expect(connected.out).not.toContain("Connection error:");
      expect(swarmModule.swarmHeader).not.toHaveBeenCalled();
      expect(shared).not.toHaveBeenCalled();
      expect(protect).not.toHaveBeenCalled();
      expect(inspect.mock.calls[0]![0].pointerApiKey).toBeUndefined();
      expect(inspect.mock.calls[0]![2]).toBe(false);
      for (const flag of ["refresh", "force", "no-refresh", "no-force"]) {
        const response = await cli(work.stateDir, [
          "--json",
          "--swarm",
          url,
          "swarm",
          "status",
          `--${flag}`,
        ]);
        expect(response.code, response.err).toBe(0);
        expect(inspect.mock.lastCall?.[2]).toBe(!flag.startsWith("no-"));
      }
    },
  );

  it("registers and renames local Swarm aliases offline without identity or membership", async () => {
    const url = "https://pointer.example/v1/1111111111111111/2222222222222222";
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("offline"));
    const identity = vi
      .spyOn(identityModule, "accountIdentity")
      .mockRejectedValue(new Error("no identity"));
    const store = vi.spyOn(IpfsStore.prototype, "close");
    const env = { HOME: join(work.root, "empty-home") };
    for (const alias of ["pending", "pending", "work"]) {
      const result = await cli(
        work.stateDir,
        ["--json", "swarm", "set", alias, url],
        { env },
      );
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out)).toEqual({
        configUrl: url,
        alias,
        savedCurrent: url,
      });
    }
    const listed = await cli(work.stateDir, ["swarm", "list"], { env });
    expect(listed.out).toBe(
      `  local [local]  ${LOCAL_SWARM_URL}\n* work           ${url}`,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(identity).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    expect(existsSync(env.HOME)).toBe(false);
  });

  it("requires consent before retargeting a local alias and preserves the old registration and default", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/3333333333333333/4444444444444444";
    expect(
      (await cli(work.stateDir, ["swarm", "set", "work", first])).code,
    ).toBe(0);
    const conflict = await cli(work.stateDir, ["swarm", "set", "work", second]);
    expect(conflict.code).not.toBe(0);
    expect(conflict.err).toContain("--yes or interactive confirmation");
    expect(conflict.out).toBe("");
    const confirm = vi.fn(() => Promise.resolve(false));
    const declined = await cli(
      work.stateDir,
      ["swarm", "set", "work", second],
      { tty: true, confirm },
    );
    expect(declined.code).not.toBe(0);
    expect(confirm).toHaveBeenCalledOnce();
    const invalid = await cli(work.stateDir, [
      "swarm",
      "set",
      "invalid",
      "https://pointer.example/invalid",
    ]);
    expect(invalid.code).not.toBe(0);
    const state = new State(work.stateDir);
    try {
      expect(state.swarms()).toEqual([{ cid: first, alias: "work" }]);
      expect(state.config()["swarm.default"]).toBe(first);
    } finally {
      state.close();
    }
    const changed = await cli(work.stateDir, [
      "--json",
      "swarm",
      "set",
      "work",
      second,
      "--yes",
    ]);
    expect(changed.code, changed.err).toBe(0);
    expect(changed.err).toContain(`${first} -> ${second}`);
    expect(JSON.parse(changed.out)).toEqual({
      configUrl: second,
      alias: "work",
      savedCurrent: first,
    });
    const reopened = new State(work.stateDir);
    try {
      expect(reopened.swarms()).toEqual([
        { cid: first, alias: null },
        { cid: second, alias: "work" },
      ]);
    } finally {
      reopened.close();
    }
    const approved = await cli(work.stateDir, ["swarm", "set", "work", first], {
      tty: true,
      confirm: () => Promise.resolve(true),
    });
    expect(approved.code, approved.err).toBe(0);
  });

  it("does not overwrite a mapping changed while retargeting is being confirmed", async () => {
    const first =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const second =
      "https://pointer.example/v1/1111111111111111/3333333333333333";
    const third =
      "https://pointer.example/v1/1111111111111111/4444444444444444";
    await cli(work.stateDir, ["swarm", "set", "work", first]);
    const changed = await cli(work.stateDir, ["swarm", "set", "work", second], {
      tty: true,
      confirm: () => {
        const concurrent = new State(work.stateDir);
        try {
          concurrent.setSwarm("work", third, first);
        } finally {
          concurrent.close();
        }
        return Promise.resolve(true);
      },
    });
    expect(changed.code).not.toBe(0);
    expect(changed.err).toContain("changed while setting");
    const state = new State(work.stateDir);
    try {
      expect(state.resolveSwarm("work")).toBe(third);
      expect(state.swarms().some((entry) => entry.cid === second)).toBe(false);
    } finally {
      state.close();
    }
  });

  it("marks the effective Swarm without redundant defaults and explains only overrides", async () => {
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
    const override = await cli(work.stateDir, [
      "--swarm",
      "work",
      "swarm",
      "list",
    ]);
    expect(override.out).toBe(
      `  local [local]  ${LOCAL_SWARM_URL}\n  family         ${first}\n* work           ${second}\nSelected via --swarm: work; saved default: family.`,
    );
    const json = await cli(work.stateDir, [
      "--json",
      "--swarm",
      "work",
      "swarm",
      "list",
    ]);
    expect(JSON.parse(json.out)).toMatchObject({
      savedCurrent: first,
      effectiveCurrent: second,
      source: "flag",
    });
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
    const machine = await cli(work.stateDir, ["--json", "swarm", "list"]);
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
        "--json",
        "search",
        "template",
        ...flags,
      ]);
      expect(result.code, result.err).toBe(0);
      expect(search.mock.lastCall?.[2]).toEqual([
        { cid: first, alias: "family" },
      ]);
    }
    const selected = await cli(work.stateDir, [
      "--swarm",
      "work",
      "search",
      "template",
    ]);
    expect(selected.code).toBe(1);
    expect(selected.err).toContain("work is offline");
    expect(search.mock.lastCall?.[2]).toEqual([{ cid: second, alias: "work" }]);
    const all = await cli(work.stateDir, ["search", "template", "--all"]);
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
    const fallbackLocal = await cli(work.stateDir, ["search", "template"]);
    expect(fallbackLocal.code, fallbackLocal.err).toBe(0);
    expect(search.mock.lastCall?.[2]).toEqual([
      { cid: LOCAL_SWARM_URL, alias: "local" },
    ]);
    search.mockResolvedValue({ matches: [], swarms: [] });
    expect(
      (await cli(work.stateDir, ["search", "template", "--all"])).code,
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
        [
          "ipab://work/notes",
          'Unknown swarm alias "work". Run ipab swarm list',
        ],
        [`ipab://${another}/notes`, "old Swarm CID protocol"],
        [
          `ipab://${CID.parse(another).toString(base58btc)}/notes`,
          "old Swarm CID protocol",
        ],
        ["ipab://bafyNotACid/notes", 'Unknown swarm alias "bafyNotACid"'],
        ["IPAB://https://service.example/notes", "Unencoded configuration URL"],
        ["ipab://Work/a%2Fb", "Invalid IPAB URI path separator"],
      ] as const) {
        const result = await cli(work.stateDir, ["--json", "get", reference]);
        expect(result.code).not.toBe(0);
        expect(result.err).toContain(diagnostic);
        expect(result.out).toBe("");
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
    const removed = await cli(work.stateDir, ["get", "builtin:skill.ipab"]);
    expect(removed.code).not.toBe(0);
    {
      const byCid = await cli(work.stateDir, ["--json", "get", seed.cid]);
      expect(byCid.code, byCid.err).toBe(0);
      const result = JSON.parse(byCid.out) as { directory: string };
      try {
        expect(JSON.parse(byCid.out)).toEqual({
          cid: seed.cid,
          targetCid: seed.cid,
          directory: result.directory,
        });
        for (const path of ["SKILL.md", join("references", "USAGE.md")])
          expect(await readFile(join(result.directory, path))).toEqual(
            await readFile(join("..", "..", "skills", "ipab", path)),
          );
        const rebuilt = await cli(work.stateDir, [
          "--json",
          "bundle",
          "build",
          result.directory,
          "--no-import",
          "--output",
          join(work.root, "skill.car"),
        ]);
        expect(rebuilt.code, rebuilt.err).toBe(0);
        expect(JSON.parse(rebuilt.out)).toMatchObject({ cid: seed.cid });
      } finally {
        await rm(result.directory, { recursive: true, force: true });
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

  it("persists stdin-only pointer API keys with account-only storage", async () => {
    const key = Buffer.alloc(32, 7).toString("base64url");
    expect(() => parse(["config", "set", "pointers.apiKey", key])).toThrow(
      "piped stdin",
    );
    const saved = await cli(
      work.stateDir,
      ["--json", "config", "set", "pointers.apiKey", "-"],
      {
        readSecret: () => Promise.resolve(key),
      },
    );
    expect(saved.code).toBe(0);
    expect(JSON.parse(saved.out) as unknown).toEqual({
      key: "pointers.apiKey",
      value: "<redacted>",
      source: "user",
    });
    const reopened = new State(work.stateDir);
    try {
      expect(reopened.config()["pointers.apiKey"]).toBe(key);
    } finally {
      reopened.close();
    }
  });
  it.each([
    ["config", "get"],
    ["config", "get", "pointers.apiKey"],
    ["--json", "config", "get", "pointers.apiKey"],
  ])(
    "redacts protected pointer API keys in configuration query %j",
    async (...args) => {
      const key = Buffer.alloc(32, 7).toString("base64url");
      const state = new State(work.stateDir);
      state.setConfig("pointers.apiKey", key);
      state.close();
      const result = await cli(work.stateDir, args);
      expect(result.code).toBe(0);
      expect(result.out).toContain("<redacted>");
      expect(result.out + result.err).not.toContain(key);
    },
  );
  it("redacts an environment-masked pointer key save", async () => {
    const key = Buffer.alloc(32, 7).toString("base64url");
    const human = await cli(
      work.stateDir,
      ["config", "set", "pointers.apiKey", "-"],
      {
        readSecret: () => Promise.resolve(key),
        env: {
          IPAB_POINTERS_API_KEY: Buffer.alloc(32, 8).toString("base64url"),
        },
      },
    );
    expect(human.code, human.err).toBe(0);
    expect(human.out).toContain("<redacted>");
    expect(human.err).toContain("masked by env");
    expect(human.out + human.err).not.toContain(key);
  });
  it("rejects invalid stdin credentials without echoing them", async () => {
    const invalid = await cli(
      work.stateDir,
      ["--json", "config", "set", "pointers.apiKey", "-"],
      {
        readSecret: () => Promise.resolve("private-invalid-value"),
      },
    );
    expect(invalid.code).toBe(2);
    expect(invalid.err).not.toContain("private-invalid-value");
  });
  it("resets a protected pointer key and reports the default", async () => {
    const state = new State(work.stateDir);
    state.setConfig(
      "pointers.apiKey",
      Buffer.alloc(32, 7).toString("base64url"),
    );
    state.close();
    expect(
      (await cli(work.stateDir, ["config", "reset", "pointers.apiKey"])).code,
    ).toBe(0);
    expect(
      JSON.parse(
        (
          await cli(work.stateDir, [
            "--json",
            "config",
            "get",
            "pointers.apiKey",
          ])
        ).out,
      ) as unknown,
    ).toEqual({
      items: [{ key: "pointers.apiKey", value: null, source: "default" }],
    });
  });

  it("saves a pointer service origin and applies aligned environment overrides independently of API key output", async () => {
    expect(
      (
        await cli(work.stateDir, [
          "config",
          "set",
          "pointers.service",
          "https://pointer.example",
        ])
      ).code,
    ).toBe(0);
    const result = await cli(
      work.stateDir,
      ["--json", "config", "get", "pointers.service"],
      {
        env: { IPAB_POINTERS_SERVICE: "http://127.0.0.1:8787" },
      },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out) as unknown).toEqual({
      items: [
        {
          key: "pointers.service",
          value: "http://127.0.0.1:8787",
          source: "env",
        },
      ],
    });
    const key = Buffer.alloc(32, 9).toString("base64url");
    const secret = await cli(
      work.stateDir,
      ["--json", "config", "get", "pointers.apiKey"],
      { env: { IPAB_POINTERS_API_KEY: key } },
    );
    expect(secret.code).toBe(0);
    expect(secret.out).not.toContain(key);
    expect(JSON.parse(secret.out) as unknown).toEqual({
      items: [{ key: "pointers.apiKey", value: "<redacted>", source: "env" }],
    });
  });

  it("rejects removed RPC flags and environment, and explicitly resets legacy configuration without changing pins", async () => {
    const configPath = join(work.root, "store.json");
    await writeFile(configPath, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", configPath);
    const state = new State(work.stateDir);
    seedDisplayPin(state, "existing", another);
    state.db
      .prepare("INSERT INTO config VALUES (?,?)")
      .run("store.rpc", JSON.stringify("http://localhost:5001"));
    state.close();
    const unsupported = await cli(work.stateDir, ["store", "usage"]);
    expect(unsupported.code).toBe(1);
    expect(unsupported.err).toContain("ipab config reset store.rpc");
    const reset = await cli(work.stateDir, [
      "--json",
      "config",
      "reset",
      "store.rpc",
    ]);
    expect(reset.code).toBe(0);
    expect(JSON.parse(reset.out) as unknown).toEqual({ reset: ["store.rpc"] });
    const reopened = new State(work.stateDir);
    try {
      expect(
        reopened.archivedPins().find((pin) => pin.name === "existing")?.cid,
      ).toBe(another);
      expect(reopened.config()).toEqual({});
    } finally {
      reopened.close();
    }
    expect((await cli(work.stateDir, ["store", "usage"])).code).toBe(0);
    expect(() =>
      parse(["--store-rpc", "http://localhost:5001", "store", "gc"]),
    ).toThrow("no longer supported");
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
      `Cached blocks: ${block.length + orphan.length} bytes\nPinned blocks (deduplicated): ${block.length} bytes`,
    );
    expect(
      JSON.parse(
        (await cli(work.stateDir, ["--json", "store", "usage"])).out,
      ) as unknown,
    ).toEqual({
      cachedBytes: block.length + orphan.length,
      pinnedBytes: block.length,
    });
    const collected = await cli(work.stateDir, ["--json", "store", "gc"]);
    expect(collected.code).toBe(0);
    expect(JSON.parse(collected.out) as unknown).toEqual({
      removedBlocks: 1,
      reclaimedBytes: orphan.length,
    });
    expect((await cli(work.stateDir, ["store", "gc"])).out).toBe(
      "Removed 0 blocks; reclaimed 0 bytes.",
    );
    await expect(
      readFile(join(work.root, "blocks", "blocks", orphanCid.toString())),
    ).rejects.toThrow();
    const offline = await cli(work.stateDir, [
      "--store-gateway",
      "http://127.0.0.1:1",
      "store",
      "gc",
    ]);
    expect(offline.code).toBe(0);
    expect(offline.err).toBe("");
    expect(help("store")).toContain(
      "Usage: ipab [GLOBAL_OPTIONS] store COMMAND",
    );
    expect(help("store gc")).toContain("Preserves pins");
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
        `Cached blocks: ${display}\nPinned blocks (deduplicated): ${display}`,
      );
      expect((await cli(work.stateDir, ["store", "gc"])).out).toBe(
        `Removed 1 blocks; reclaimed ${display}.`,
      );
      expect(
        JSON.parse(
          (await cli(work.stateDir, ["--json", "store", "usage"])).out,
        ) as unknown,
      ).toEqual({
        cachedBytes: bytes,
        pinnedBytes: bytes,
      });
    },
  );

  it("Swarm registry tables are human-readable and JSON identifies the selected Swarm", async () => {
    const association = createAssociation(schema, another, ["%"]);
    const registryUrl =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    vi.spyOn(swarmModule, "swarmRegistrations").mockResolvedValue([
      association,
    ]);
    const registered = await cli(work.stateDir, [
      "register",
      "list",
      "--swarm",
      registryUrl,
    ]);
    expect(registered.code, registered.err).toBe(0);
    expect(registered.err).toBe("");
    expect(registered.out).toMatch(/TYPE CID\s+APP CID\n/);
    expect(registered.out).not.toContain("ARGV");
    const machine = await cli(work.stateDir, [
      "--json",
      "register",
      "list",
      "--swarm",
      registryUrl,
    ]);
    expect(machine.code, machine.err).toBe(0);
    expect(machine.err).toBe("");
    expect(JSON.parse(machine.out) as unknown).toEqual({
      swarms: [{ configUrl: registryUrl, items: [association] }],
    });
  });

  it("management tables/details are human-readable while JSON schemas remain unchanged", async () => {
    const state = new State(work.stateDir);
    const output = await importFiles(work.store, { file: "output" });
    seedDisplayPin(state, "reader", another);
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
    const pins = await cli(work.stateDir, ["pin", "list"]);
    expect(pins.out).toMatch(/^REFERENCE\s+CID\s+STATUS\s+SOURCE\n/);
    expect(pins.out).toContain(another);
    expect(
      JSON.parse(
        (await cli(work.stateDir, ["--json", "pin", "list"])).out,
      ) as unknown,
    ).toMatchObject({
      items: [],
      builtins: builtinPins,
      archived: [
        {
          name: "reader",
          cid: another,
        },
      ],
    });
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
            "--json",
            "config",
            "get",
            "history.enabled",
          ])
        ).out,
      ) as unknown,
    ).toEqual({
      items: [{ key: "history.enabled", value: true, source: "default" }],
    });
    const page = await cli(work.stateDir, ["history", "list", "--limit", "1"]);
    expect(page.out).toMatch(/^run run-002\n {2}Status: {3}succeeded\n/);
    expect(page.out).not.toContain("reader");
    expect(page.out).toContain(`Output:   ${output}`);
    expect(page.out).toContain("use --before run-002 with the same filters");
    const machine = JSON.parse(
      (await cli(work.stateDir, ["--json", "history", "list", "--limit", "1"]))
        .out,
    ) as unknown;
    expect(machine).toEqual({
      items: [
        {
          id: succeeded.id,
          appCid: succeeded.appCid,
          argv: succeeded.argv,
          startedAt: succeeded.startedAt,
          endedAt: succeeded.endedAt,
          status: succeeded.status,
          outputCid: succeeded.outputCid,
          outputPath: null,
        },
      ],
      nextBefore: "run-002",
    });
    const details = await cli(work.stateDir, ["history", "show", "run-001"]);
    expect(details.code).toBe(0);
    expect(details.out).toContain("Run: run-001\nOrigin: exec");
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
        (await cli(work.stateDir, ["--json", "history", "show", "run-001"]))
          .out,
      ) as unknown,
    ).toEqual(failed);
    const retained = await cli(work.stateDir, ["history", "show", "run-002"]);
    expect(retained.out).toContain("Retention: retained (record-owned)");
    expect(retained.out).toContain("Error: none");
    expect(retained.out).toContain("Retention owner: record-owner");
    expect(
      [pins, config, page, details, retained].every((result) =>
        result.err.includes("Legacy local pin names are inactive"),
      ),
    ).toBe(true);
  });

  it("history lists full references and joined arguments without reviving archived local pin names", async () => {
    const argv = ["--flag", "two words", "", 'quote"x', "\n"];
    const state = new State(work.stateDir);
    seedDisplayPin(state, "z-reader", another);
    seedDisplayPin(state, "reader", another);
    seedDisplayPin(state, "result", schema);
    state.saveRun(record("readable-run", another, { argv, outputCid: schema }));
    state.close();
    const result = await cli(work.stateDir, ["history", "list"]);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("reader");
    expect(result.out).not.toContain("result");
    expect(result.out).not.toContain("z-reader");
    expect(result.out).toContain(another);
    expect(result.out).toContain(schema);
    expect(result.out).toContain('--flag two words  quote"x \\n');
    expect(result.out.split("\n")).toHaveLength(8);
    const machine = await cli(work.stateDir, ["--json", "history", "list"]);
    expect(JSON.parse(machine.out) as unknown).toMatchObject({
      items: [{ appCid: another, outputCid: schema, argv }],
    });
    const details = await cli(work.stateDir, [
      "history",
      "show",
      "readable-run",
    ]);
    expect(details.out).toContain(`App CID: ${another}`);
    expect(details.out).toContain(`Output CID: ${schema}`);
    expect(details.out).toContain(`Argv: ${JSON.stringify(argv)}`);
  });

  it("history preserves long arguments, Unicode and full names without truncation", async () => {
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
    const result = await cli(work.stateDir, ["history", "list"]);
    expect(result.code).toBe(0);
    for (const length of [47, 48, 49]) {
      expect(result.out).toContain(`Argv:     ${"x".repeat(length)}`);
    }
    expect(result.out).toContain(`Argv:     ${"\u{1f600}".repeat(49)}`);
    expect(result.out).toContain(another);
    expect(result.out).toContain(schema);
    const updated = new State(work.stateDir);
    seedDisplayPin(updated, "a-long-readable-app-name", another);
    updated.close();
    const aliased = await cli(work.stateDir, ["history", "list"]);
    expect(aliased.out).toContain(another);
    expect(aliased.out).not.toContain("a-long-readable-app-name");
  });

  it("lists full run IDs while unique prefixes resolve safely for show, pagination and removal", async () => {
    const firstId = "01234567-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const secondId = "01234567-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const state = new State(work.stateDir);
    state.saveRun(
      record(firstId, another, { endedAt: "2026-11-23T00:00:02Z" }),
    );
    state.saveRun(record(secondId, another));
    state.close();
    const page = await cli(work.stateDir, ["history", "list", "--limit", "1"]);
    expect(page.code).toBe(0);
    expect(page.out).toMatch(new RegExp(`^run ${firstId}\n`));
    expect(page.out).toContain("use --before 01234567-a with the same filters");
    expect(page.out).not.toContain(secondId);
    const next = await cli(work.stateDir, [
      "history",
      "list",
      "--before",
      "01234567-a",
    ]);
    expect(next.out).toMatch(new RegExp(`^run ${secondId}\n`));
    const details = await cli(work.stateDir, [
      "--json",
      "history",
      "show",
      "01234567-a",
    ]);
    expect(JSON.parse(details.out) as unknown).toMatchObject({ id: firstId });
    const ambiguous = await cli(work.stateDir, [
      "history",
      "remove",
      "01234567",
      "--yes",
    ]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.err).toContain("Ambiguous run ID prefix");
    const remaining = await cli(work.stateDir, [
      "--json",
      "history",
      "list",
      "--limit",
      "1",
    ]);
    expect(JSON.parse(remaining.out) as unknown).toMatchObject({
      items: [{ id: firstId }],
      nextBefore: firstId,
    });
    const short = await cli(work.stateDir, ["history", "show", "0123456"]);
    expect(short.code).toBe(1);
    const removed = await cli(work.stateDir, [
      "--json",
      "history",
      "remove",
      "01234567-a",
      firstId,
      "--yes",
    ]);
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.out) as unknown).toEqual({
      removed: [firstId],
      retentionClaimsReleased: true,
      garbageCollectionGuaranteed: false,
      unmountedPaths: [],
      skippedMountPaths: [],
    });
    for (const wildcard of ["0123456*", "0123456?"]) {
      const rejected = await cli(work.stateDir, [
        "history",
        "remove",
        wildcard,
        "--yes",
      ]);
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain("does not exist");
    }
    expect((await cli(work.stateDir, ["history", "show", secondId])).code).toBe(
      0,
    );
    const literal = new State(work.stateDir);
    literal.saveRun(record("literal[*?]-abcdef", another));
    literal.close();
    const escaped = await cli(work.stateDir, [
      "--json",
      "history",
      "show",
      "literal[*?",
    ]);
    expect(escaped.code).toBe(0);
    expect(JSON.parse(escaped.out) as unknown).toMatchObject({
      id: "literal[*?]-abcdef",
    });
  });

  it("history preserves all fields regardless of terminal width", async () => {
    vi.stubEnv("TZ", "UTC");
    const argv = ["--flag", "x".repeat(90)];
    const state = new State(work.stateDir);
    state.saveRun(record("term-run", another, { argv, outputCid: schema }));
    state.close();
    for (const columns of [10, 70, 80, 120, 200]) {
      const result = await cli(work.stateDir, ["history", "list"], { columns });
      expect(result.code).toBe(0);
      expect(result.out).toContain("run term-run\n");
      expect(result.out).toContain("Status:   succeeded");
      expect(result.out).toContain("Started:  2026-11-23 00:00:00 +0000");
      expect(result.out).toContain("Ended:    2026-11-23 00:00:01 +0000");
      expect(result.out).toContain("Duration: 1s");
      expect(result.out).toContain(`App:      ${another}`);
      expect(result.out).toContain(`Output:   ${schema}`);
      expect(result.out).toContain(`Argv:     ${argv.join(" ")}`);
    }
    const machine = await cli(work.stateDir, ["--json", "history", "list"], {
      columns: 0,
    });
    expect(JSON.parse(machine.out) as unknown).toMatchObject({
      items: [{ argv }],
    });
  });

  it("history preserves complete grapheme clusters in joined argv", async () => {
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
      const result = await cli(work.stateDir, ["history", "list"], {
        columns: 80,
      });
      expect(result.code).toBe(0);
      expect(result.out).toContain(`Argv:     ${glyph.repeat(40)}`);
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
    "formats history times in %s without relative ages or milliseconds",
    async (zone, started, ended) => {
      vi.stubEnv("TZ", zone);
      const startedAt = "2026-11-24T07:59:59.987+08:00";
      const endedAt = "2026-11-24T00:00:01.234Z";
      const state = new State(work.stateDir);
      state.saveRun(record("formatted-run", another, { startedAt, endedAt }));
      state.close();
      const listed = await cli(work.stateDir, ["history", "list"]);
      expect(listed.code).toBe(0);
      expect(listed.out).toContain(`Started:  ${started}\n`);
      expect(listed.out).toContain(`Ended:    ${ended}\n`);
      expect(listed.out).toContain("Duration: 1s\n");
      const details = await cli(work.stateDir, [
        "history",
        "show",
        "formatted-run",
      ]);
      expect(details.code).toBe(0);
      expect(details.out).toContain(`Started: ${started}\n`);
      expect(details.out).toContain(`Ended: ${ended}\n`);
      const machine = await cli(work.stateDir, ["--json", "history", "list"]);
      expect(JSON.parse(machine.out) as unknown).toMatchObject({
        items: [{ id: "formatted-run", startedAt, endedAt }],
      });
      const machineDetails = await cli(work.stateDir, [
        "--json",
        "history",
        "show",
        "formatted-run",
      ]);
      expect(JSON.parse(machineDetails.out) as unknown).toMatchObject({
        id: "formatted-run",
        startedAt,
        endedAt,
      });
    },
  );

  it("rejects invalid end times instead of formatting them", async () => {
    const corrupt = new State(work.stateDir);
    corrupt.saveRun(record("invalid", another, { endedAt: "not-a-date" }));
    corrupt.close();
    const failed = await cli(work.stateDir, ["history", "list"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("invalid end time");
  });

  it.each([
    ["succeeded", "2026-11-23T00:00:00Z", "0s"],
    ["failed", "2026-11-23T00:00:00.125Z", "0s"],
    ["cancelled", "2026-11-23T01:02:03.456Z", "3723s"],
  ] as const)(
    "labels %s runs with whole-second elapsed duration",
    async (status, endedAt, duration) => {
      const state = new State(work.stateDir);
      state.saveRun(record("timed-run", another, { status, endedAt }));
      state.close();
      const result = await cli(work.stateDir, ["history", "list"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`Status:   ${status}`);
      expect(result.out).toContain(`Duration: ${duration}\n`);
      expect(result.out).toContain("Output:   none\n");
      const machine = await cli(work.stateDir, ["--json", "history", "list"]);
      const page = JSON.parse(machine.out) as { items: unknown[] };
      expect(page.items).toEqual([
        {
          id: "timed-run",
          appCid: another,
          argv: [],
          startedAt: "2026-11-23T00:00:00Z",
          endedAt,
          status,
          outputCid: null,
          outputPath: null,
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
      const result = await cli(work.stateDir, ["history", "list"]);
      expect(result.code).toBe(1);
      expect(result.err).toContain(error);
    },
  );

  it("empty human lists succeed clearly and confirmations are not JSON fallbacks", async () => {
    for (const [group, text] of [["history", "No ended executions."]])
      expect((await cli(work.stateDir, [group!, "list"])).out).toBe(text);
    expect(
      (await cli(work.stateDir, ["config", "set", "history.limit", "5"])).out,
    ).toBe("Saved history.limit = 5 (user).");
    expect(
      (await cli(work.stateDir, ["config", "reset", "history.limit"])).out,
    ).toBe("Reset user override: history.limit.");
    expect((await cli(work.stateDir, ["register", "list"])).out).toContain(
      "No associations registered in this Swarm.",
    );
    expect(
      (await cli(work.stateDir, ["register", "remove", schema])).err,
    ).toContain("No association exists for this Schema.");
    const state = new State(work.stateDir);
    state.saveRun(record("unknown-exit", another, { appExitCode: null }));
    state.close();
    expect(
      (await cli(work.stateDir, ["history", "show", "unknown-exit"])).out,
    ).toContain("App exit: unavailable");
  });

  it("keeps navigation example-free and leaf help focused on its own operation", () => {
    const root = help();
    expect(root).not.toContain("Examples:");
    expect(root).toContain("--state-dir PATH");
    expect(root).toContain("NOT sandboxed");
    for (const command of ["templates", "build", "exec", "open"])
      expect(root).toMatch(new RegExp(`  ${command} +\\S`));
    const leaves = [
      "templates render",
      "build",
      "exec",
      "open",
      "pin",
      "unpin",
      "pin list",
      "pin show",
    ];
    for (const group of ["bundle", "register", "config", "history"]) {
      const navigation = help(group);
      expect(navigation).not.toContain("Examples:");
      expect(navigation).toContain(`ipab ${group} COMMAND --help`);
      for (const row of navigation
        .split("Commands:\n")[1]!
        .split("\n\n")[0]!
        .split("\n")) {
        const command = row.trim().split(/\s+/)[0]!;
        expect(row.trim()).toMatch(/^\S+\s+\S/);
        leaves.push(`${group} ${command}`);
      }
    }
    for (const path of leaves) {
      const text = help(path);
      expect(text).toContain("Usage:");
      expect(text.split("\n").length).toBeLessThanOrEqual(36);
      const examples = text
        .split("Examples:\n")[1]!
        .split("\n\n")[0]!
        .split("\n");
      expect(examples.length).toBeGreaterThanOrEqual(1);
      expect(examples.length, path).toBeLessThanOrEqual(3);
      for (const example of examples) {
        expect(example.trim()).toMatch(new RegExp(`^ipab ${path}(?: |$)`));
      }
    }
    expect(help("templates render")).not.toContain("--without-source");
    expect(help("build")).not.toContain("--template");
    expect(help("unpin")).not.toContain("--kind");
    expect(help("config get")).not.toContain("--log");
    expect(help("history remove")).toContain(
      "required outside an interactive terminal",
    );
    expect(help("build")).toContain("review private files");
  });

  it("help/version never read malformed config or create state", async () => {
    const paths = [
      "",
      "exec",
      "open",
      "pin",
      "register",
      "config",
      "history",
      ...[
        "pin list",
        "unpin",
        "pin show",
        "register list",
        "register set",
        "register remove",
        "config get",
        "config set",
        "config reset",
        "history list",
        "history show",
        "history remove",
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
    for (const group of ["pin", "register", "config", "history", ""])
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
    ["--json", "exec", another],
    ["--json", "open", another],
    ["alias", "list"],
    ["pin", "bad"],
    ["pin", "add"],
    ["pin", "list", "extra"],
    ["pin", "add", "name", another, "--replace"],
    ["pin", "add", "bad/name", another],
    ["pin", "rename", "name", "1bad"],
    ["pin", "list", "--kind", "content"],
    ["pin", "list", "--kind"],
    ["register", "set", schema, another, "--"],
    ["register", "set", schema, another, "--", "--cid=%"],
    ["config", "show"],
    ["config", "set", "history.limit", "0"],
    ["config", "get", "unknown"],
    ["history", "remove"],
    ["history", "remove", "--yes"],
    ["history", "remove", "id", "--status", "failed", "--yes"],
    ["history", "remove", "--status", "failed", "--limit", "1", "--yes"],
    ["history", "list", "--limit"],
    ["history", "list", "--limit", "0"],
    ["history", "show"],
    ["open", another, "--app", another],
  ])("syntax errors precede execution: %j", async (...args) => {
    const result = await cli(work.stateDir, args);
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain("Error:");
    expect(existsSync(work.stateDir)).toBe(false);
  });

  it("exec tail is wholly opaque, register custom argv is rejected", () => {
    expect(
      parse(["exec", another, "--help", "--cid", "--", "--json"]).positional,
    ).toEqual([another, "--help", "--cid", "--", "--json"]);
    expect(() =>
      parse([
        "register",
        "set",
        schema,
        another,
        "--replace",
        "--",
        "--replace",
        "%",
      ]),
    ).toThrow("Custom per-association argv");
    expect(() => help("unknown")).toThrow("Unknown command");
  });

  it("old local pin names remain inactive and opening State discards obsolete aliases without deleting archived pins", async () => {
    const state = new State(work.stateDir);
    seedDisplayPin(state, "a", schema);
    seedDisplayPin(state, "z", another);
    state.db.exec(
      "CREATE TABLE aliases (name TEXT PRIMARY KEY, cid TEXT NOT NULL)",
    );
    state.db.prepare("INSERT INTO aliases VALUES (?,?)").run("legacy", another);
    expect(() => state.resolve("a", true)).toThrow("aliases");
    expect(() => state.resolve("z")).toThrow("aliases");
    expect(() => state.resolve("legacy")).toThrow("Unknown");
    state.close();
    const listed = await cli(work.stateDir, ["--json", "pin", "list"]);
    expect(JSON.parse(listed.out) as unknown).toEqual({
      items: [],
      builtins: builtinPins,
      archived: [
        {
          name: "a",
          cid: schema,
          owner: "display-fixture:a",
          status: "ready",
          metadata: { kind: "bundle", title: "Fixture App", schemaCid: schema },
        },
        {
          name: "z",
          cid: another,
          owner: "display-fixture:z",
          status: "ready",
          metadata: { kind: "bundle", title: "Fixture App", schemaCid: schema },
        },
      ],
    });
    expect(listed.err).toContain("inactive");
    for (const name of ["1x", "../x", schema])
      expect(() => {
        pinName(name);
      }).toThrow();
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
    expect(
      reopened.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='aliases'",
        )
        .get(),
    ).toBeUndefined();
    expect(() => reopened.resolve("z")).toThrow("aliases");
    reopened.close();
  });

  it("runtime builtin Skill pins are removed while exact type aliases remain read-only", async () => {
    const listed = await cli(work.stateDir, ["pin", "list"]);
    expect(listed.code).toBe(0);
    expect(listed.out).not.toContain("builtin:skill.ipab");
    expect(listed.out).not.toContain("builtin:template.");
    expect(listed.out).not.toContain(appBuiltinAlias);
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
      (await cli(work.stateDir, ["register", "set", appBuiltinAlias, another]))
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
    ]) {
      const response = await cli(work.stateDir, args);
      expect(response.code).toBe(2);
    }
    expect(
      JSON.parse(
        (await cli(work.stateDir, ["--json", "pin", "list"])).out,
      ) as unknown,
    ).toEqual({ items: [], builtins: builtinPins, archived: [] });
    const shown = await cli(work.stateDir, [
      "pin",
      "show",
      "builtin:skill.ipab",
    ]);
    expect(shown.code).not.toBe(0);
    expect(shown.err).toContain("valid CID");
    expect(
      (await cli(work.stateDir, ["pin", "show", appBuiltinAlias])).code,
    ).toBe(2);
  });

  it("defaults registry operations to the built-in local Swarm when none is explicitly selected", async () => {
    const list = vi
      .spyOn(swarmModule, "swarmRegistrations")
      .mockResolvedValue([]);
    const result = await cli(work.stateDir, ["--json", "register", "list"]);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      swarms: [{ configUrl: LOCAL_SWARM_URL, items: [] }],
    });
    expect(list).toHaveBeenCalledWith(expect.anything(), LOCAL_SWARM_URL);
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
      (await cli(work.stateDir, ["--json", "config", "get", "history.enabled"]))
        .out,
    ).toBe(
      '{"items":[{"key":"history.enabled","value":false,"source":"user"}]}',
    );
    const masked = await cli(work.stateDir, [
      "--store-gateway",
      "http://localhost:6001",
      "--json",
      "config",
      "set",
      "store.gateway",
      "http://localhost:7001",
    ]);
    expect(masked.err).toContain("masked by flag");
    expect(masked.out).toContain('"source":"user"');
    const environment = await cli(
      work.stateDir,
      ["config", "set", "history.enabled", "true"],
      { env: { IPAB_HISTORY_ENABLED: "false" } },
    );
    expect(environment.err).toContain("masked by env");
    expect(
      (
        await cli(work.stateDir, ["--json", "config", "get", "store.gateway"], {
          env: { IPAB_STORE_GATEWAY: "default" },
        })
      ).out,
    ).toContain('"value":null,"source":"env"');
    for (let index = 0; index < 2; index++)
      expect(
        (
          await cli(work.stateDir, [
            "--json",
            "config",
            "reset",
            "history.limit",
          ])
        ).out,
      ).toBe('{"reset":["history.limit"]}');
    const current = await cli(work.stateDir, ["--json", "config", "get"]);
    expect(current.out).toContain('"value":20,"source":"default"');
    expect(current.out).toContain('"value":"none"');
    expect(current.out).toContain('"key":"state-dir"');
    expect(
      (await cli(work.stateDir, ["--json", "config", "get", "state-dir"])).out,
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
      const result = await cli(work.stateDir, ["pin", "list"]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("Malformed user configuration");
      expect(result.out).toBe("");
    },
  );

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
        [
          "--state-dir",
          work.stateDir,
          "--store-gateway",
          "http://user:secret@localhost",
          "exec",
          schema,
        ],
        {
          out() {},
          err(text) {
            err = text;
          },
          tty: false,
          confirm: () => Promise.resolve(false),
        },
        {},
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

    it("forwards search filter options, reports swarm use overrides, and formats pin show states", async () => {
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
        "--json",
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
        "--json",
        "search",
        "docs",
        "--limit",
        "10",
        "--offset",
        "bad",
      ]);
      expect(res2.code, res2.err).toBe(0);
      expect(search.mock.lastCall?.[3]?.limit).toBe(10);
      expect(Number.isNaN(search.mock.lastCall?.[3]?.offset)).toBe(true);

      // swarm use overridden by --swarm flag
      const useFlag = await cli(work.stateDir, [
        "--swarm",
        "beta",
        "swarm",
        "use",
        "alpha",
      ]);
      expect(useFlag.code, useFlag.err).toBe(0);
      expect(useFlag.err).toContain("overridden by flag");

      // swarm set updating existing alias requires --yes and logs change
      const setUpdateBlocked = await cli(work.stateDir, [
        "swarm",
        "set",
        "alpha",
        second,
      ]);
      expect(setUpdateBlocked.code).toBe(1);
      expect(setUpdateBlocked.err).toContain(`${first} -> ${second}`);

      const setUpdate = await cli(work.stateDir, [
        "swarm",
        "set",
        "alpha",
        second,
        "--yes",
      ]);
      expect(setUpdate.code, setUpdate.err).toBe(0);
      expect(setUpdate.err).toContain(`${first} -> ${second}`);

      // pin show: missing, archived, and content pin
      const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      const missingPin = await cli(work.stateDir, ["pin", "show", cid]);
      expect(missingPin.code).toBe(1);
      expect(missingPin.err).toContain("does not exist");

      const st2 = new State(work.stateDir);
      seedDisplayPin(st2, "legacy-pin", cid);
      st2.close();
      const archivedShow = await cli(work.stateDir, [
        "--json",
        "pin",
        "show",
        cid,
      ]);
      expect(archivedShow.code, archivedShow.err).toBe(0);
      expect(JSON.parse(archivedShow.out)).toMatchObject({
        pin: null,
        archived: [{ cid }],
      });
    });

    it("enforces swarm approve confirmation gates and formats swarm status diagnostics", async () => {
      const url =
        "https://pointer.example/v1/1111111111111111/2222222222222222";
      const otherUrl =
        "https://pointer.example/v1/3333333333333333/4444444444444444";
      const state = new State(work.stateDir);
      state.registerSwarm(url, "team");
      state.close();

      // stdin "-" without --yes fails with syntax error
      const stdinNoYes = await cli(work.stateDir, ["swarm", "approve", "-"]);
      expect(stdinNoYes.code).toBe(2);
      expect(stdinNoYes.err).toContain("requires explicit --yes");

      const fakeRequest = {
        v: 2 as const,
        configUrl: otherUrl,
        member: "A".repeat(43),
        peerId: "12D3KooWRBhwfeP2Y4TCx1SM6s9rUoHhR5STiGwxBhgFRcw3UERE",
        role: "pivot" as const,
        name: "Alice",
        addresses: [],
        timestamp: 1_750_000_000,
        nonce: "n".repeat(24),
        signature: "s".repeat(86),
      };
      vi.spyOn(swarmModule, "verifiedRequest").mockResolvedValue(
        fakeRequest as unknown as Awaited<
          ReturnType<typeof swarmModule.verifiedRequest>
        >,
      );
      vi.spyOn(swarmModule, "membershipRequestSummary").mockResolvedValue(
        "Request summary",
      );

      // Mismatched swarm URL
      const wrongSwarm = await cli(work.stateDir, [
        "swarm",
        "approve",
        "req.json",
        "--yes",
      ]);
      expect(wrongSwarm.code).toBe(2);
      expect(wrongSwarm.err).toContain("belongs to");

      // Matching swarm URL, non-tty without --yes
      vi.spyOn(swarmModule, "verifiedRequest").mockResolvedValue({
        ...fakeRequest,
        configUrl: url,
      } as unknown as Awaited<ReturnType<typeof swarmModule.verifiedRequest>>);
      const noConfirm = await cli(work.stateDir, [
        "swarm",
        "approve",
        "req.json",
      ]);
      expect(noConfirm.code).toBe(1);
      expect(noConfirm.err).toContain("explicit --yes or interactive");

      // Interactive confirm returns false
      const declined = await cli(
        work.stateDir,
        ["swarm", "approve", "req.json"],
        { tty: true, confirm: () => Promise.resolve(false) },
      );
      expect(declined.code).toBe(1);

      // Interactive confirm returns true
      const approveSpy = vi
        .spyOn(swarmModule, "approveMembership")
        .mockResolvedValue(url);
      const accepted = await cli(
        work.stateDir,
        ["--json", "swarm", "approve", "req.json", "--pivot"],
        { tty: true, confirm: () => Promise.resolve(true) },
      );
      expect(accepted.code, accepted.err).toBe(0);
      expect(approveSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ configUrl: url }),
        { again: false, pivot: true },
      );

      // swarm status human formatting with lastWriter, daemon error, connection error, and pivot probe error
      const headCid =
        "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      vi.spyOn(swarmModule, "inspectSwarmStatus").mockResolvedValue({
        head: { root: headCid, cid: headCid },
        config: {
          owner: "A".repeat(43),
          epoch: 3,
          scopeId: "1111111111111111",
          headId: "2222222222222222",
          name: "Team Swarm",
          description: "",
        },
        cache: {
          source: "cache",
          freshness: "fresh",
          updatedAt: "2026-12-01T00:00:00Z",
        },
        lastWriter: {
          name: null,
          subject: "W".repeat(43),
          peerId: null,
          updatedAt: "2026-12-01T00:00:00Z",
        },
        state: { status: "missing", error: "not cached locally" },
        networking: {
          daemon: {
            status: "running",
            updatedAt: "2026-12-01T00:00:00Z",
            verifiedAt: null,
            error: "daemon warning",
          },
          connections: {
            observedAt: null,
            freshness: "stale",
            error: "conn err",
            peers: [],
          },
          pivots: [
            {
              peerId: "12D3KooWRBhwfeP2Y4TCx1SM6s9rUoHhR5STiGwxBhgFRcw3UERE",
              localStatus: null,
              probe: {
                result: "failed",
                freshness: "fresh",
                at: null,
                error: "dial timeout",
              },
              failures: null,
              retryAt: null,
              connection: { status: "disconnected" },
              readiness: {
                status: "unknown",
                observedAt: null,
                headCid: null,
                indexedHeadCid: null,
                error: null,
              },
            },
          ],
        },
      } as unknown as Awaited<
        ReturnType<typeof swarmModule.inspectSwarmStatus>
      >);
      const statusHuman = await cli(work.stateDir, ["swarm", "status"]);
      expect(statusHuman.code, statusHuman.err).toBe(0);
      expect(statusHuman.out).toContain("profile name unavailable");
      expect(statusHuman.out).toContain("Observation error: daemon warning");
      expect(statusHuman.out).toContain("Connection error: conn err");
      expect(statusHuman.out).toContain("probe error: dial timeout");

      // parse() flag conflicts & missing values
      expect(() => parse(["--swarm"])).toThrow("--swarm needs a value");
      expect(() => parse(["--swarm", "-x"])).toThrow("--swarm needs a value");
      expect(() =>
        parse(["build", ".", "--with-source", "--without-source"]),
      ).toThrow();
      expect(() =>
        parse(["publish", "a", headCid, "--expect", headCid, "--snapshot"]),
      ).toThrow();

      // --json daemon is rejected cleanly
      const jsonDaemon = await cli(work.stateDir, ["--json", "daemon"]);
      expect(jsonDaemon.code).toBe(2);

      // swarm list with unregistered --swarm URL and no saved default
      const stReset = new State(work.stateDir);
      stReset.resetConfig("swarm.default");
      stReset.close();
      const unregList = await cli(work.stateDir, [
        "--swarm",
        otherUrl,
        "swarm",
        "list",
      ]);
      expect(unregList.code, unregList.err).toBe(0);
      expect(unregList.out).toContain(`Selected via --swarm: ${otherUrl}`);

      // swarm remove when default is null
      const rem = await cli(work.stateDir, [
        "--json",
        "swarm",
        "remove",
        "team",
      ]);
      expect(rem.code, rem.err).toBe(0);
      expect(JSON.parse(rem.out)).toMatchObject({ savedCurrent: null });

      // swarm status with loopback, pivot, pointerService, pointerApiKey configured
      const stCfg = new State(work.stateDir);
      stCfg.registerSwarm(url, "team");
      stCfg.setConfig("swarm.listen", "loopback");
      stCfg.setConfig("swarm.pivot", true);
      stCfg.setConfig("pointers.service", "https://pointer.example");
      stCfg.setConfig("pointers.apiKey", "A".repeat(43));
      stCfg.close();
      const statusConfigured = await cli(work.stateDir, ["swarm", "status"]);
      expect(statusConfigured.code, statusConfigured.err).toBe(0);

      // swarm members with local.error
      vi.spyOn(swarmModule, "swarmMembers").mockResolvedValue({
        cache: {
          source: "cache",
          freshness: "fresh",
          updatedAt: "2026-12-01T00:00:00Z",
        },
        local: { status: "unavailable", error: "daemon not running" },
        members: [],
      } as unknown as Awaited<ReturnType<typeof swarmModule.swarmMembers>>);
      const membersRes = await cli(work.stateDir, ["swarm", "members"]);
      expect(membersRes.code, membersRes.err).toBe(0);
      expect(membersRes.out + membersRes.err).toContain("daemon not running");

      // swarm approve ordinary request interactive confirm (false)
      vi.spyOn(swarmModule, "verifiedRequest").mockResolvedValue({
        ...fakeRequest,
        configUrl: url,
        role: "ordinary",
      } as unknown as Awaited<ReturnType<typeof swarmModule.verifiedRequest>>);
      const ordDeclined = await cli(
        work.stateDir,
        ["swarm", "approve", "req.json"],
        { tty: true, confirm: () => Promise.resolve(false) },
      );
      expect(ordDeclined.code).toBe(1);

      // swarm create with --service and --resume (human output)
      vi.spyOn(swarmModule, "createSwarm").mockResolvedValue(url);
      const created = await cli(work.stateDir, [
        "swarm",
        "create",
        "--service",
        "https://pointer.example",
        "--resume",
        "op-123",
      ]);
      expect(created.code, created.err).toBe(0);
      expect(created.err).toContain("Registered swarm");

      // swarm request with --pivot
      vi.spyOn(swarmModule, "requestMembership").mockResolvedValue({
        ownerFingerprint: "fp-1",
        file: null,
        request: fakeRequest,
      } as unknown as Awaited<
        ReturnType<typeof swarmModule.requestMembership>
      >);
      const reqRes = await cli(work.stateDir, [
        "--json",
        "swarm",
        "request",
        url,
        "--pivot",
      ]);
      expect(reqRes.code, reqRes.err).toBe(0);

      // swarm status with lastWriter.name, numeric failures, and connected peers
      vi.spyOn(swarmModule, "inspectSwarmStatus").mockResolvedValue({
        head: { root: headCid, cid: headCid },
        config: {
          owner: "A".repeat(43),
          epoch: 3,
          scopeId: "1111111111111111",
          headId: "2222222222222222",
          name: "Team Swarm",
          description: "Desc",
        },
        cache: {
          source: "cache",
          freshness: "fresh",
          updatedAt: "2026-12-01T00:00:00Z",
        },
        lastWriter: {
          name: "Alice",
          subject: "W".repeat(43),
          peerId: "12D3KooWRBhwfeP2Y4TCx1SM6s9rUoHhR5STiGwxBhgFRcw3UERE",
          updatedAt: "2026-12-01T00:00:00Z",
        },
        state: { status: "ready", error: "" },
        networking: {
          daemon: {
            status: "running",
            updatedAt: "2026-12-01T00:00:00Z",
            verifiedAt: "2026-12-01T00:00:00Z",
            error: null,
          },
          connections: {
            observedAt: "2026-12-01T00:00:00Z",
            freshness: "fresh",
            error: null,
            peers: [
              {
                peerId: "12D3KooWRBhwfeP2Y4TCx1SM6s9rUoHhR5STiGwxBhgFRcw3UERE",
                transport: "direct",
                address: "/ip4/10.0.0.1/tcp/4001",
              },
            ],
          },
          pivots: [
            {
              peerId: "12D3KooWRBhwfeP2Y4TCx1SM6s9rUoHhR5STiGwxBhgFRcw3UERE",
              localStatus: "selected",
              probe: {
                result: "ok",
                freshness: "fresh",
                at: "2026-12-01T00:00:00Z",
                error: null,
              },
              failures: 2,
              retryAt: "2026-12-01T00:01:00Z",
              connection: { status: "direct" },
              readiness: {
                status: "not-ready",
                observedAt: null,
                headCid: null,
                indexedHeadCid: null,
                error: "Missing blocks",
              },
            },
          ],
        },
      } as unknown as Awaited<
        ReturnType<typeof swarmModule.inspectSwarmStatus>
      >);
      const statusRich = await cli(work.stateDir, ["swarm", "status"]);
      expect(statusRich.code, statusRich.err).toBe(0);
      expect(statusRich.out).toContain("Alice");
      expect(statusRich.out).toContain("/ip4/10.0.0.1/tcp/4001");

      // pin list human output with a pending following shared Name pin with error and null cid
      const stPin = new State(work.stateDir);
      stPin.saveContentPin({
        reference: `ipab://${url}/docs/guide`,
        owner: `ipab:${stPin.identity}:pin:test-1`,
        cid: null,
        targetCid: null,
        swarm: url,
        name: "docs/guide",
        status: "pending",
        freshness: "stale",
        error: "fetch failed",
      });
      stPin.close();
      const pinListHuman = await cli(work.stateDir, ["pin", "list"]);
      expect(pinListHuman.code, pinListHuman.err).toBe(0);
      expect(pinListHuman.out).toContain("(none)");
      expect(pinListHuman.out).toContain("fetch failed");
      expect(pinListHuman.out).toContain("following shared Name");

      // Additional cli.ts & state.ts guards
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

      // history list with MAX_SAFE_INTEGER limit, history remove with positional id, templates list/show formatting
      const maxLim = await cli(work.stateDir, [
        "--json",
        "history",
        "list",
        "--limit",
        String(Number.MAX_SAFE_INTEGER),
      ]);
      expect(maxLim.code, maxLim.err).toBe(0);

      const remById = await cli(work.stateDir, [
        "--json",
        "history",
        "remove",
        "nonexistent-run",
        "--yes",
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
        "--swarm",
        otherUrl,
        "templates",
        "list",
      ]);
      expect(tplList.code, tplList.err).toBe(0);
      expect(tplList.out).toContain("(no local alias)");
      vi.spyOn(templatePresentation, "templateOutputTree").mockResolvedValue({
        entries: [],
        truncated: undefined,
      });
      const tplShow = await cli(work.stateDir, [
        "--swarm",
        otherUrl,
        "templates",
        "show",
        "empty-desc",
      ]);
      expect(tplShow.code, tplShow.err).toBe(0);
      expect(tplShow.out).toContain("(No description.)");
      expect(tplShow.out).toContain("(no output files)");

      // swarm set when default is null
      const stNullDef = new State(work.stateDir);
      stNullDef.resetConfig("swarm.default");
      stNullDef.close();
      const setNullDef = await cli(work.stateDir, [
        "--json",
        "swarm",
        "set",
        "brandnew",
        otherUrl,
      ]);
      expect(setNullDef.code, setNullDef.err).toBe(0);

      // register set with named app reference (ipab://...)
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
        "--json",
        "register",
        "set",
        "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        "ipab://team/apps/reader",
        "--swarm",
        url,
      ]);
      expect(regNamed.code, regNamed.err).toBe(0);
    });
  },
);
