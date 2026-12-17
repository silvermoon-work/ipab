import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import {
  cp,
  mkdir,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve, sep } from "node:path";
import type { AgentInfo } from "skills";
import type * as Identity from "../src/identity.js";
import type * as FileSystem from "node:fs/promises";
import type { Dirent } from "node:fs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { openBundle } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car";
import { stringify } from "yaml";
import type { SwarmContext, SharedSkill } from "../src/swarm.js";
import {
  inspectSkillBundle,
  skillIdentity,
  skillType,
} from "../src/skill-definition.js";
import {
  manageSkills,
  syncDaemonSkills,
  syncDaemonSwarm,
  requireSkillsNode,
  skillFingerprint,
  parseSkillsLedger,
  type SkillsOptions,
  type SkillsPort,
} from "../src/skills.js";
const payload1 = CID.createV1(
  0x55,
  await sha256.digest(new TextEncoder().encode("first")),
).toString();
const payload2 = CID.createV1(
  0x55,
  await sha256.digest(new TextEncoder().encode("second")),
).toString();

const mocks = vi.hoisted(() => ({
  inventory: null as string | null,
  discovered: [] as SharedSkill[],
  sources: new Map<string, string>(),
  discovery: vi.fn(),
  header: vi.fn<() => Promise<unknown>>(),
  syncTypeSkills: vi.fn<() => Promise<number>>(() => Promise.resolve(0)),
  syncTemplates: vi.fn<() => Promise<void>>(),
  syncRegistry: vi.fn<() => Promise<void>>(),
  syncPivot: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    readdir: (...args: Parameters<typeof actual.readdir>) => {
      const directory = String(args[0]);
      if (mocks.inventory && directory === mocks.inventory)
        return Promise.resolve(
          Array.from({ length: 4097 }, (_, index): Dirent => ({
            name: `d${index}`,
            parentPath: directory,
            isDirectory: () => true,
            isFile: () => false,
            isSymbolicLink: () => false,
            isBlockDevice: () => false,
            isCharacterDevice: () => false,
            isFIFO: () => false,
            isSocket: () => false,
          })),
        );
      if (mocks.inventory && directory.startsWith(mocks.inventory + sep))
        return Promise.resolve([]);
      return actual.readdir(...args);
    },
  };
});
vi.mock("../src/swarm.js", () => ({
  swarmHeader: mocks.header,
  syncPivotReplicationAndIndex: mocks.syncPivot,
  syncSwarmTypeSkills: mocks.syncTypeSkills,
  syncSwarmTemplates: mocks.syncTemplates,
  syncSwarmRegistry: mocks.syncRegistry,
  swarmTypeSkills: vi.fn(() => Promise.resolve([])),
  swarmSkills: (...args: unknown[]) => {
    mocks.discovery(...args);
    return Promise.resolve(mocks.discovered);
  },
}));
vi.mock("../src/get.js", () => ({
  getBundle: async (_store: unknown, cid: string, output: string) => {
    await cp(mocks.sources.get(cid)!, output, { recursive: true });
    return output;
  },
}));
vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof Identity>();
  return {
    ...identity,
    secureNew: identity.protectedPath,
    verifyAccountOnlyPaths: () => Promise.resolve(),
  };
});

describe("Swarm Skills synchronization", { tags: ["mock"] }, () => {
  let root: string;
  let home: string;
  let context: SwarmContext;
  let port: SkillsPort;
  let supported: AgentInfo[];
  let options: SkillsOptions;
  let retained: Mock<SwarmContext["store"]["retain"]>;
  const swarm = "https://example.test/v1/1111111111111111/2222222222222222";
  const savedLedger = async () =>
    parseSkillsLedger(
      JSON.parse(
        await readFile(
          join(home, ".ipab", "skills", "installations.json"),
          "utf8",
        ),
      ) as unknown,
    );
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.header
      .mockReset()
      .mockResolvedValue({ snapshot: { v: 2, names: {} } });
    mocks.syncTypeSkills.mockReset().mockResolvedValue(0);
    mocks.syncTemplates.mockReset().mockResolvedValue();
    mocks.syncRegistry.mockReset().mockResolvedValue();
    root = resolve(".test-work", randomUUID());
    home = join(root, "home");
    await mkdir(home, { recursive: true });
    mocks.discovered = [
      {
        name: "ipab/skills/global/hello",
        identity: "hello",
        cid: payload1,
        description: "Hello",
      },
    ];
    mocks.sources.clear();
    const source = join(root, "source");
    await mkdir(source);
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: hello\ndescription: Hello\n---\nContent\n",
    );
    await writeFile(
      join(source, "tool.js"),
      "throw new Error('never execute a Skill script');\n",
    );
    mocks.sources.set(payload1, source);
    const agent = (
      id: string,
      universal: boolean,
      directory: string | null,
    ): AgentInfo => ({
      id,
      name: id === "github-copilot" ? "GitHub Copilot" : id,
      projectSkillsDir: `.${id}/skills`,
      globalSkillsDir: directory,
      universal,
    });
    supported = [
      agent("github-copilot", true, join(home, ".copilot", "skills")),
      agent("claude-code", false, join(home, ".claude", "skills")),
      agent(
        "antigravity",
        true,
        join(home, ".gemini", "antigravity", "skills"),
      ),
      agent("unsupported", false, null),
      agent("universal", true, join(home, ".config", "agents", "skills")),
    ];
    retained = vi.fn<SwarmContext["store"]["retain"]>().mockResolvedValue();
    context = {
      stateDir: join(root, "state"),
      env: { ...process.env },
      store: {
        configuration: { backend: "local", dataDir: join(root, "blocks") },
        registerOwner: vi.fn(),
        retain: retained,
        confirmRetained: vi.fn().mockResolvedValue(undefined),
        recoverOwner: vi.fn().mockResolvedValue(undefined),
        reconcile: vi.fn().mockResolvedValue(0),
      } as unknown as SwarmContext["store"],
    };
    port = {
      home,
      catalog: () => Promise.resolve({ supported, detected: [supported[0]!] }),
      install: vi.fn<SkillsPort["install"]>(async (source, identity, id) => {
        const info = supported.find((agent) => agent.id === id)!;
        const base =
          info.universal && id !== "antigravity"
            ? join(home, ".agents", "skills")
            : info.globalSkillsDir!;
        const path = join(base, identity);
        await rm(path, { recursive: true, force: true });
        await cp(source, path, { recursive: true });
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              name: identity,
              status: "installed",
              scope: "global",
              path,
              agents: [info.name],
              mode: "copy",
            },
          ]),
          stderr: "",
        };
      }),
    };
    options = {
      sync: true,
      names: [],
      agents: [],
      overrideExisting: false,
      dryRun: false,
      yes: true,
      tty: false,
      confirm: vi.fn().mockResolvedValue(false),
      preview: vi.fn(),
    };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  it("refreshes HEAD before noninteractive daemon sync, installs all Skills only to universal and updates changed payloads", async () => {
    context.diagnostic = vi.fn();
    await syncDaemonSkills(context, swarm, port);
    expect(mocks.header).toHaveBeenCalledWith(
      context,
      swarm,
      true,
      "local-first",
    );
    expect(mocks.header.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.discovery.mock.invocationCallOrder[0]!,
    );
    expect(mocks.discovery).toHaveBeenCalledWith(
      context,
      swarm,
      [],
      expect.any(String),
    );
    expect(port.install).toHaveBeenCalledWith(
      expect.any(String),
      "hello",
      "universal",
      context.env,
    );
    const source = join(root, "updated");
    await mkdir(source);
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: hello\ndescription: Hello v2\n---\nUpdated\n",
    );
    mocks.sources.set(payload2, source);
    mocks.discovered[0]!.cid = payload2;
    await syncDaemonSkills(context, swarm, port);
    expect(port.install).toHaveBeenCalledTimes(2);
    expect(
      await readFile(
        join(home, ".agents", "skills", "hello", "SKILL.md"),
        "utf8",
      ),
    ).toContain("Updated");
    await syncDaemonSkills(context, swarm, port);
    expect(port.install).toHaveBeenCalledTimes(2);
    expect(mocks.header).toHaveBeenCalledTimes(3);
  });
  it("preserves local edits in daemon sync and reports conflicts instead of overriding", async () => {
    context.diagnostic = vi.fn();
    await syncDaemonSkills(context, swarm, port);
    const entry = join(home, ".agents", "skills", "hello", "SKILL.md");
    await writeFile(entry, "Custom local edits\n");
    await expect(syncDaemonSkills(context, swarm, port)).rejects.toThrow(
      "Skills synchronization failed",
    );
    expect(port.install).toHaveBeenCalledOnce();
    expect(await readFile(entry, "utf8")).toBe("Custom local edits\n");
    expect(context.diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("CONFLICT"),
    );
  });
  it("does not install from stale HEAD after a daemon refresh failure", async () => {
    mocks.header.mockRejectedValueOnce(new Error("HEAD is unavailable"));
    await expect(syncDaemonSkills(context, swarm, port)).rejects.toThrow(
      "HEAD is unavailable",
    );
    expect(mocks.discovery).not.toHaveBeenCalled();
    expect(port.install).not.toHaveBeenCalled();
  });
  it("syncs skills, templates and registry from one refreshed HEAD and isolates per-area failures", async () => {
    context.diagnostic = vi.fn();
    const header = { snapshot: { v: 2, names: {} } };
    mocks.header.mockResolvedValue(header);
    await syncDaemonSwarm(context, swarm, port);
    expect(mocks.header).toHaveBeenCalledTimes(1);
    expect(mocks.header).toHaveBeenCalledWith(
      context,
      swarm,
      true,
      "local-first",
    );
    expect(mocks.discovery).toHaveBeenCalledOnce();
    expect(mocks.syncTypeSkills).toHaveBeenCalledWith(context, swarm, header);
    expect(mocks.syncTemplates).toHaveBeenCalledWith(context, swarm, header);
    expect(mocks.syncRegistry).toHaveBeenCalledWith(context, swarm, header);

    mocks.syncTemplates.mockRejectedValueOnce(new Error("template offline"));
    await expect(syncDaemonSwarm(context, swarm, port)).rejects.toThrow(
      "templates: template offline",
    );
    expect(mocks.syncRegistry).toHaveBeenCalledTimes(2);
    expect(context.diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("templates sync failed: template offline"),
    );

    mocks.header.mockRejectedValueOnce(new Error("HEAD unreachable"));
    await expect(syncDaemonSwarm(context, swarm, port)).rejects.toThrow(
      "HEAD unreachable",
    );
    expect(mocks.syncTemplates).toHaveBeenCalledTimes(2);
    expect(mocks.syncRegistry).toHaveBeenCalledTimes(2);
  });
  it("TC-S3: isolates skills and typeSkills slots bidirectionally in syncDaemonSwarm", async () => {
    context.diagnostic = vi.fn();
    const header = { snapshot: { v: 2, names: {} } };
    mocks.header.mockResolvedValue(header);
    mocks.syncTypeSkills.mockResolvedValue(2);

    // 1. Normal sync: skills counts global/*, typeSkills counts types/*, port only gets global/*
    const summary1 = await syncDaemonSwarm(context, swarm, port);
    expect(summary1.skills).toEqual({ status: "ok", count: 1, error: null });
    expect(summary1.typeSkills).toEqual({
      status: "ok",
      count: 2,
      error: null,
    });
    expect(port.install).toHaveBeenCalledTimes(1);

    // 2. Global skills slot fails (local edit conflict), typeSkills/templates/registry still succeed
    await writeFile(
      join(home, ".agents", "skills", "hello", "SKILL.md"),
      "local-edit-conflict",
    );
    let capturedSummary: unknown;
    await expect(
      syncDaemonSwarm(context, swarm, port, (s) => {
        capturedSummary = s;
      }),
    ).rejects.toThrow("skills:");
    expect(capturedSummary).toMatchObject({
      skills: { status: "error", count: 0 },
      typeSkills: { status: "ok", count: 2, error: null },
      templates: { status: "ok", error: null },
      registry: { status: "ok", error: null },
    });

    // 3. Restore global skill, fail typeSkills slot -> global skills/templates/registry still succeed
    await writeFile(
      join(home, ".agents", "skills", "hello", "SKILL.md"),
      "---\nname: hello\ndescription: Hello\n---\nContent\n",
    );
    mocks.syncTypeSkills.mockRejectedValueOnce(
      new Error("invalid type skill artifact"),
    );
    capturedSummary = undefined;
    await expect(
      syncDaemonSwarm(context, swarm, port, (s) => {
        capturedSummary = s;
      }),
    ).rejects.toThrow("typeSkills: invalid type skill artifact");
    expect(capturedSummary).toMatchObject({
      skills: { status: "ok", count: 1, error: null },
      typeSkills: {
        status: "error",
        count: 0,
        error: "invalid type skill artifact",
      },
      templates: { status: "ok", error: null },
      registry: { status: "ok", error: null },
    });
  });
  it("previews exact source, changes, installer and agents without invoking npx or installing files", async () => {
    const result = await manageSkills(
      context,
      swarm,
      { ...options, dryRun: true, yes: false },
      port,
    );
    expect(result.items[0]).toMatchObject({
      name: "ipab/skills/global/hello",
      cid: payload1,
      identity: "hello",
      description: "Hello",
      status: "not installed",
    });
    expect(options.preview).toHaveBeenCalledWith(
      expect.stringContaining("skills@1.9.1"),
    );
    expect(options.preview).toHaveBeenCalledWith(
      expect.stringContaining(swarm),
    );
    expect(port.install).not.toHaveBeenCalled();
    expect(
      await skillFingerprint(join(home, ".agents", "skills", "hello")),
    ).toBeNull();
  });
  // TODO(flaky): Windows full checks hit the 5s timeout and SQLite EBUSY on cleanup;
  // isolated reruns pass. Investigate concurrency before changing this gate.
  it("requires non-TTY consent and defaults to the universal directory regardless of detected agents", async () => {
    port.catalog = () => Promise.resolve({ supported, detected: supported });
    await expect(
      manageSkills(context, swarm, { ...options, yes: false }, port),
    ).rejects.toThrow("requires --yes");
    expect(port.install).not.toHaveBeenCalled();
    const result = await manageSkills(context, swarm, options, port);
    expect(result.ok).toBe(true);
    expect(result.agents).toEqual(["universal"]);
    expect(result.results[0]?.status).toBe("installed");
    expect(result.items[0]?.status).toBe("current");
    expect(
      await readFile(
        join(home, ".agents", "skills", "hello", "tool.js"),
        "utf8",
      ),
    ).toContain("never execute");
    expect(retained).toHaveBeenCalledWith(
      expect.stringContaining("skills-install:"),
      [payload1],
    );
    expect(options.confirm).not.toHaveBeenCalled();
    await manageSkills(context, swarm, options, port);
    expect(port.install).toHaveBeenCalledTimes(1);
    const listed = await manageSkills(
      context,
      swarm,
      { ...options, sync: false },
      port,
    );
    expect(listed.items[0]?.status).toBe("current");
  });
  it("uses explicit agent directories, including canonical-read exceptions, and synchronizes only named Skills", async () => {
    mocks.discovered.push({
      name: "ipab/skills/global/other",
      identity: "other",
      cid: payload2,
      description: "Other",
    });
    const result = await manageSkills(
      context,
      swarm,
      {
        ...options,
        agents: ["claude-code", "antigravity"],
        names: ["hello"],
      },
      port,
    );
    expect(result.results.map((entry) => entry.agent)).toEqual([
      "claude-code",
      "antigravity",
    ]);
    expect(port.install).toHaveBeenCalledTimes(2);
    expect(
      await skillFingerprint(join(home, ".agents", "skills", "hello")),
    ).toBeNull();
    expect(
      await skillFingerprint(
        join(home, ".gemini", "antigravity", "skills", "hello"),
      ),
    ).not.toBeNull();
    await expect(
      manageSkills(
        context,
        swarm,
        { ...options, agents: ["unsupported"] },
        port,
      ),
    ).rejects.toThrow("not globally supported");
  });
  it("previews file-level changes for an updated CID and reinstalls an entirely absent managed copy safely", async () => {
    await manageSkills(context, swarm, options, port);
    const source = join(root, "next-source");
    await mkdir(source);
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: hello\ndescription: Hello v2\n---\nUpdated\n",
    );
    await writeFile(join(source, "README.md"), "New reference\n");
    mocks.sources.set(payload2, source);
    mocks.discovered[0]!.cid = payload2;
    const preview = await manageSkills(
      context,
      swarm,
      { ...options, dryRun: true },
      port,
    );
    expect(preview.items[0]?.agents[0]).toMatchObject({
      previousCid: payload1,
      changes: {
        added: ["README.md"],
        updated: ["SKILL.md"],
        removed: ["tool.js"],
      },
    });
    expect(port.install).toHaveBeenCalledTimes(1);
    const updated = await manageSkills(context, swarm, options, port);
    expect(updated.items[0]?.status).toBe("current");
    const path = join(home, ".agents", "skills", "hello");
    await rm(path, { recursive: true });
    const missing = await manageSkills(
      context,
      swarm,
      { ...options, sync: false },
      port,
    );
    expect(missing.items[0]?.status).toBe("not installed");
    expect((await manageSkills(context, swarm, options, port)).ok).toBe(true);
    expect(await readFile(join(path, "README.md"), "utf8")).toBe(
      "New reference\n",
    );
  });
  it("never overwrites unowned canonical or agent-specific installs, even with --yes", async () => {
    for (const base of [
      join(home, ".agents", "skills"),
      supported[1]!.globalSkillsDir!,
    ]) {
      const path = join(base, "hello");
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "SKILL.md"), "Private local Skill");
      const result = await manageSkills(context, swarm, options, port);
      expect(result.ok).toBe(false);
      expect(result.items[0]?.problems.join()).toContain("Non-IPAB-managed");
      expect(await readFile(join(path, "SKILL.md"), "utf8")).toBe(
        "Private local Skill",
      );
      await rm(path, { recursive: true });
    }
    expect(port.install).not.toHaveBeenCalled();
  });
  it.each(["universal", "claude-code"])(
    "previews and explicitly overwrites an unowned %s installation, then tracks it normally",
    async (agent) => {
      options.agents = [agent];
      options.overrideExisting = true;
      const path = join(
        home,
        agent === "universal" ? ".agents" : ".claude",
        "skills",
        "hello",
      );
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "SKILL.md"), "Private local Skill");
      await writeFile(join(path, "local.txt"), "Obsolete file");
      const preview = await manageSkills(
        context,
        swarm,
        { ...options, dryRun: true },
        port,
      );
      expect(preview.ok).toBe(true);
      expect(preview.items[0]?.agents[0]).toMatchObject({
        status: "overwrite",
        changes: {
          added: ["tool.js"],
          updated: ["SKILL.md"],
          removed: ["local.txt"],
        },
      });
      expect(port.install).not.toHaveBeenCalled();
      expect(await readFile(join(path, "SKILL.md"), "utf8")).toBe(
        "Private local Skill",
      );
      const result = await manageSkills(context, swarm, options, port);
      expect(result.ok).toBe(true);
      expect(result.results[0]?.status).toBe("installed");
      expect(await skillFingerprint(path)).toEqual(
        await skillFingerprint(mocks.sources.get(payload1)!),
      );
      expect(
        Object.values((await savedLedger()).installations)[0],
      ).toMatchObject({
        path,
        swarm,
        cid: payload1,
        agents: [agent],
      });
      await manageSkills(
        context,
        swarm,
        { ...options, overrideExisting: false },
        port,
      );
      expect(port.install).toHaveBeenCalledOnce();
    },
  );
  it("requires consent for override and refuses changes made to existing content after the preview", async () => {
    options.overrideExisting = true;
    options.yes = false;
    const path = join(home, ".agents", "skills", "hello");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "SKILL.md"), "Existing local Skill");
    await expect(manageSkills(context, swarm, options, port)).rejects.toThrow(
      "requires --yes",
    );
    options.tty = true;
    options.confirm = async () => {
      await writeFile(join(path, "SKILL.md"), "Edited during consent");
      return true;
    };
    const result = await manageSkills(context, swarm, options, port);
    expect(result.ok).toBe(false);
    expect(result.results[0]?.error).toContain("changed since preview");
    expect(port.install).not.toHaveBeenCalled();
    expect(await readFile(join(path, "SKILL.md"), "utf8")).toBe(
      "Edited during consent",
    );
  });
  it("overrides managed local edits even at the same CID without allowing cross-source replacement", async () => {
    await manageSkills(context, swarm, options, port);
    const path = join(home, ".agents", "skills", "hello", "SKILL.md");
    await writeFile(path, "Local edits");
    options.overrideExisting = true;
    const preview = await manageSkills(
      context,
      swarm,
      { ...options, dryRun: true },
      port,
    );
    expect(preview.items[0]?.agents[0]?.status).toBe("overwrite");
    expect(
      (
        await manageSkills(context, "https://other.test/v1/a/b", options, port)
      ).items[0]?.problems.join(),
    ).toContain("Cross-source collision");
    expect(port.install).toHaveBeenCalledTimes(1);
    expect((await manageSkills(context, swarm, options, port)).ok).toBe(true);
    expect(await readFile(path, "utf8")).toContain("name: hello");
    expect(port.install).toHaveBeenCalledTimes(2);
  });
  it("does not override an unselected Agent directory", async () => {
    const path = join(home, ".claude", "skills", "hello");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "SKILL.md"), "Private Agent-specific Skill");
    const result = await manageSkills(
      context,
      swarm,
      { ...options, overrideExisting: true },
      port,
    );
    expect(result.ok).toBe(false);
    expect(result.items[0]?.problems.join()).toContain("Non-IPAB-managed");
    expect(port.install).not.toHaveBeenCalled();
    expect(await readFile(join(path, "SKILL.md"), "utf8")).toBe(
      "Private Agent-specific Skill",
    );
  });
  it("preserves local edits and cross-Swarm ownership and reports removed sources without deleting", async () => {
    await manageSkills(context, swarm, options, port);
    const extra = join(home, ".agents", "skills", "hello", "__proto__");
    await writeFile(extra, "Local extra file");
    expect((await manageSkills(context, swarm, options, port)).ok).toBe(false);
    await rm(extra);
    const path = join(home, ".agents", "skills", "hello", "SKILL.md");
    await writeFile(path, "My local edits");
    expect((await manageSkills(context, swarm, options, port)).ok).toBe(false);
    expect(
      (
        await manageSkills(context, "https://other.test/v1/a/b", options, port)
      ).items[0]?.problems.join(),
    ).toContain("Cross-source collision");
    mocks.discovered = [];
    const removed = await manageSkills(
      context,
      swarm,
      { ...options, sync: false },
      port,
    );
    expect(removed.orphaned[0]?.name).toBe("ipab/skills/global/hello");
    expect(await readFile(path, "utf8")).toBe("My local edits");
    expect(port.install).toHaveBeenCalledTimes(1);
  });
  it("rejects junction/symlink aliases instead of writing through them", async () => {
    const external = join(root, "external");
    await mkdir(external);
    await mkdir(join(home, ".agents"), { recursive: true });
    await symlink(
      external,
      join(home, ".agents", "skills"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const result = await manageSkills(
      context,
      swarm,
      { ...options, overrideExisting: true },
      port,
    );
    expect(result.ok).toBe(false);
    expect(result.items[0]?.problems.join()).toContain("symlink");
    expect(port.install).not.toHaveBeenCalled();
  });
  it("reports partial successes and recovers a completed interrupted install without reinstalling it", async () => {
    const install = port.install;
    port.install = vi.fn<SkillsPort["install"]>(
      async (source, identity, agent, env) => {
        const result = await install(source, identity, agent, env);
        return agent === "claude-code"
          ? {
              ...result,
              code: 1,
              stdout: '[{"status":"failed"}]',
              stderr: "interrupted",
            }
          : result;
      },
    );
    const first = await manageSkills(
      context,
      swarm,
      { ...options, agents: ["github-copilot", "claude-code"] },
      port,
    );
    expect(first.ok).toBe(false);
    expect(first.results.map((entry) => entry.status)).toEqual([
      "installed",
      "failed",
    ]);
    const retried = await manageSkills(
      context,
      swarm,
      { ...options, agents: ["github-copilot", "claude-code"] },
      port,
    );
    expect(retried.ok).toBe(true);
    expect(retried.results.map((entry) => entry.status)).toEqual(["recovered"]);
    expect(port.install).toHaveBeenCalledTimes(2);
  });
  it("rejects edits after preview and before the destructive installer boundary", async () => {
    options.yes = false;
    options.tty = true;
    options.confirm = async () => {
      const path = join(home, ".agents", "skills", "hello");
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "SKILL.md"), "Created during consent");
      return true;
    };
    const result = await manageSkills(context, swarm, options, port);
    expect(result.ok).toBe(false);
    expect(result.results[0]?.error).toContain("changed since preview");
    expect(port.install).not.toHaveBeenCalled();
  });
  it("keeps previous/new roots through failure and prunes only after durable successful recovery", async () => {
    const install = port.install;
    let fail = false;
    const events: string[] = [];
    const recovery = vi
      .spyOn(context.store, "recoverOwner")
      .mockImplementation(async (owner, roots) => {
        if (!owner.startsWith("skills-install:")) return;
        const installation = Object.values(
          (await savedLedger()).installations,
        )[0]!;
        expect(installation.pending).toBeUndefined();
        expect(roots).toEqual([installation.cid]);
        expect(installation.retentions?.[0]?.roots).toEqual([installation.cid]);
        events.push(`pruned:${installation.cid}`);
      });
    port.install = vi.fn<SkillsPort["install"]>(
      async (source, identity, agent, env) => {
        const installation = Object.values(
          (await savedLedger()).installations,
        )[0]!;
        expect(installation.pending).toBeDefined();
        expect(installation.retentions?.[0]?.roots).toEqual(
          installation.cid === payload1 ? [payload1] : [payload1, payload2],
        );
        events.push(`installing:${installation.cid}`);
        const result = await install(source, identity, agent, env);
        return fail
          ? { ...result, code: 1, stdout: '[{"status":"failed"}]' }
          : result;
      },
    );
    await manageSkills(context, swarm, options, port);
    const source = mocks.sources.get(payload1)!;
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: hello\ndescription: Hello v2\n---\nUpdated\n",
    );
    mocks.sources.set(payload2, source);
    mocks.discovered[0]!.cid = payload2;
    fail = true;
    expect((await manageSkills(context, swarm, options, port)).ok).toBe(false);
    const pending = Object.values((await savedLedger()).installations)[0]!;
    expect(pending.pending).toBeDefined();
    expect(pending.retentions?.[0]?.roots).toEqual([payload1, payload2]);
    expect(
      recovery.mock.calls.filter(([owner]) =>
        owner.startsWith("skills-install:"),
      ),
    ).toHaveLength(1);
    const retried = await manageSkills(context, swarm, options, port);
    expect(retried.results.map((entry) => entry.status)).toEqual(["recovered"]);
    expect(events).toEqual([
      `installing:${payload1}`,
      `pruned:${payload1}`,
      `installing:${payload2}`,
      `pruned:${payload2}`,
    ]);
    expect(port.install).toHaveBeenCalledTimes(2);
  });
  it("preserves receipts in other Stores and reconciles each only when explicitly used again", async () => {
    const original = context.store;
    const originalRecovery = vi.spyOn(original, "recoverOwner");
    await manageSkills(context, swarm, options, port);
    const source = mocks.sources.get(payload1)!;
    await writeFile(
      join(source, "SKILL.md"),
      "---\nname: hello\ndescription: Hello v2\n---\nUpdated\n",
    );
    mocks.sources.set(payload2, source);
    mocks.discovered[0]!.cid = payload2;
    const otherRecovery = vi
      .fn<SwarmContext["store"]["recoverOwner"]>()
      .mockResolvedValue();
    context.store = {
      ...original,
      configuration: { backend: "local", dataDir: join(root, "other-store") },
      recoverOwner: otherRecovery,
      reconcile: vi.fn().mockResolvedValue(0),
    } as unknown as SwarmContext["store"];
    await manageSkills(context, swarm, options, port);
    expect(
      Object.values((await savedLedger()).installations)[0]?.retentions?.map(
        (receipt) => receipt.roots,
      ),
    ).toEqual([[payload1], [payload2]]);
    expect(
      originalRecovery.mock.calls.filter(([owner]) =>
        owner.startsWith("skills-install:"),
      ),
    ).toHaveLength(1);
    expect(otherRecovery.mock.calls).toContainEqual([
      expect.stringContaining("skills-install:"),
      [payload2],
    ]);
    context.store = original;
    await manageSkills(context, swarm, options, port);
    expect(
      Object.values((await savedLedger()).installations)[0]?.retentions?.map(
        (receipt) => receipt.roots,
      ),
    ).toEqual([[payload2], [payload2]]);
    expect(port.install).toHaveBeenCalledTimes(2);
    expect(
      originalRecovery.mock.calls.filter(([owner]) =>
        owner.startsWith("skills-install:"),
      ),
    ).toHaveLength(2);
  });
  it("reports an old identity as source removed when its shared Name now publishes a different identity", async () => {
    await manageSkills(context, swarm, options, port);
    mocks.discovered[0] = {
      name: "ipab/skills/global/hello",
      identity: "replacement",
      cid: payload2,
      description: "Replacement",
    };
    const listed = await manageSkills(
      context,
      swarm,
      { ...options, sync: false },
      port,
    );
    expect(listed.orphaned[0]).toMatchObject({
      name: "ipab/skills/global/hello",
      identity: "hello",
      status: "source removed",
    });
    expect(
      await readFile(
        join(home, ".agents", "skills", "hello", "SKILL.md"),
        "utf8",
      ),
    ).toContain("name: hello");
  });
  it("constructs validated ledger records and rejects malformed fingerprints, arrays, pending paths and Store receipts", () => {
    const path = join(home, ".agents", "skills", "hello");
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    const entry = {
      name: "ipab/skills/hello",
      identity: "hello",
      cid: payload1,
      swarm,
      path,
      agents: ["github-copilot"],
      files: { "SKILL.md": "a".repeat(64) },
    };
    const parseEntry = (value: unknown) =>
      parseSkillsLedger({ v: 1, installations: { [key]: value } });
    expect(parseEntry(entry).installations[key]).toEqual(entry);
    for (const invalid of [
      { ...entry, path: 1 },
      { ...entry, identity: "" },
      { ...entry, identity: "a".repeat(65) },
      { ...entry, identity: "Hello" },
      { ...entry, name: "bad\u007f" },
      { ...entry, name: "a".repeat(257) },
      { ...entry, path: "../hello" },
      { ...entry, identity: "another" },
      { ...entry, cid: "not-a-cid" },
      { ...entry, agents: ["github-copilot", "github-copilot"] },
      { ...entry, agents: [4] },
      { ...entry, agents: [] },
      { ...entry, agents: "github-copilot" },
      { ...entry, agents: Array<string>(4097).fill("github-copilot") },
      { ...entry, agents: ["invalid agent"] },
      { ...entry, files: {} },
      { ...entry, files: { "SKILL.md": 7 } },
      { ...entry, files: { "SKILL.md": "invalid" } },
      { ...entry, files: { "folder/": "invalid" } },
      {
        ...entry,
        files: Object.fromEntries(
          Array.from({ length: 4097 }, (_, i) => [`file${i}`, "a".repeat(64)]),
        ),
      },
      { ...entry, files: { "nested/file": "a".repeat(64) } },
      {
        ...entry,
        pending: { before: null, expected: { "../outside": "a".repeat(64) } },
      },
      { ...entry, pending: { before: [], expected: entry.files } },
      { ...entry, pending: { before: null, expected: {} } },
      { ...entry, retentions: [{ store: "bad", roots: [payload1] }] },
      { ...entry, retentions: {} },
      { ...entry, retentions: [{ store: "a".repeat(64), roots: [] }] },
      {
        ...entry,
        retentions: [
          { store: "a".repeat(64), roots: [payload1] },
          { store: "a".repeat(64), roots: [payload2] },
        ],
      },
      { ...entry, retentions: [{ store: "a".repeat(64), roots: ["invalid"] }] },
    ])
      expect(() => parseEntry(invalid)).toThrow();
    expect(
      parseEntry({
        ...entry,
        pending: { before: entry.files, expected: entry.files },
      }).installations[key]?.pending,
    ).toEqual({ before: entry.files, expected: entry.files });
    expect(parseSkillsLedger(undefined)).toEqual({ v: 1, installations: {} });
    expect(() => parseSkillsLedger({ v: 2, installations: {} })).toThrow(
      "Unsupported",
    );
    const files = {
      "SKILL.md": "a".repeat(64),
      "nested/": "directory",
      "nested/file": "b".repeat(64),
    };
    const retentions = [{ store: "a".repeat(64), roots: [payload1, payload2] }];
    expect(
      parseEntry({ ...entry, files, retentions }).installations[key],
    ).toEqual({ ...entry, files, retentions });
    expect(() =>
      parseSkillsLedger({ v: 1, installations: { incorrect: entry } }),
    ).toThrow("identity/path");
  });
  it("rejects older runtimes and accepts the unified minimum and newer supported versions", () => {
    expect(() => {
      requireSkillsNode("20.19.0");
    }).toThrow(">=22.20.0");
    expect(() => {
      requireSkillsNode("22.15.0");
    }).toThrow(">=22.20.0");
    expect(() => {
      requireSkillsNode("22.20.0");
    }).not.toThrow();
    expect(() => {
      requireSkillsNode("24.11.1");
    }).not.toThrow();
  });
  it("bounds installed Skill fingerprint depth and bytes and refuses linked content", async () => {
    const path = join(root, "fingerprint");
    await mkdir(path);
    await mkdir(join(path, "nested"));
    await writeFile(join(path, "nested", "file"), "retained");
    const fingerprint = await skillFingerprint(path);
    expect(fingerprint?.["nested/"]).toBe("directory");
    expect(fingerprint?.["nested/file"]).toMatch(/^[a-f0-9]{64}$/);
    await symlink(
      mocks.sources.get(payload1)!,
      join(path, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(skillFingerprint(path)).rejects.toThrow("symlink");
    await rm(join(path, "linked"));
    const oversized = join(path, "oversized");
    const handle = await open(oversized, "w");
    try {
      await handle.truncate(64 * 1024 * 1024 + 1);
    } finally {
      await handle.close();
    }
    await expect(skillFingerprint(path)).rejects.toThrow("byte limit");
    await rm(oversized);
    let current = path;
    for (let i = 0; i < 65; i++) {
      current = join(current, "d");
      await mkdir(current);
    }
    await expect(skillFingerprint(path)).rejects.toThrow("depth limit");
    await expect(
      skillFingerprint(join(path, "nested", "file")),
    ).rejects.toThrow("symlink, junction or file");
  });
  it("rechecks the destination after consent and refuses a concurrent unmanaged installation", async () => {
    options.yes = false;
    options.tty = true;
    options.confirm = async () => {
      const path = join(home, ".agents", "skills", "hello");
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "SKILL.md"), "concurrent local content");
      return true;
    };
    const result = await manageSkills(context, swarm, options, port);
    expect(result.ok).toBe(false);
    expect(result.results[0]?.error).toContain("changed since preview");
    expect(port.install).not.toHaveBeenCalled();
    expect(
      await readFile(
        join(home, ".agents", "skills", "hello", "SKILL.md"),
        "utf8",
      ),
    ).toBe("concurrent local content");
  });
  it("reports managed receipts without detected Agents and distinguishes stale source versions from absent installs", async () => {
    await manageSkills(context, swarm, options, port);
    port.catalog = () => Promise.resolve({ supported, detected: [] });
    const list = () =>
      manageSkills(context, swarm, { ...options, sync: false }, port);
    expect((await list()).items[0]?.status).toBe("current");
    mocks.discovered[0] = { ...mocks.discovered[0]!, cid: payload2 };
    expect((await list()).items[0]?.status).toBe("update");
    const ledger = await savedLedger();
    const record = Object.values(ledger.installations)[0]!;
    record.pending = { before: record.files, expected: record.files };
    record.cid = payload2;
    await writeFile(
      join(home, ".ipab", "skills", "installations.json"),
      JSON.stringify(ledger),
    );
    expect((await list()).items[0]?.status).toBe("update");
    await rm(record.path, { recursive: true });
    expect((await list()).items[0]?.status).toBe("not installed");
  });
  it.each([{ indices: [] }, { indices: [3] }])(
    "installs the universal target even when detection has no global Agents (%j)",
    async ({ indices }) => {
      port.catalog = () =>
        Promise.resolve({
          supported,
          detected: indices.map((index) => supported[index]!),
        });
      const result = await manageSkills(context, swarm, options, port);
      expect(result.ok).toBe(true);
      expect(result.agents).toEqual(["universal"]);
      expect(result.results[0]?.path).toBe(
        join(home, ".agents", "skills", "hello"),
      );
      expect(port.install).toHaveBeenCalledOnce();
    },
  );
  describe("installed Skill file budget", () => {
    let path: string;
    beforeEach(async () => {
      path = join(root, "many-files");
      await mkdir(path);
      mocks.inventory = path;
    });
    afterEach(() => {
      mocks.inventory = null;
    });
    it("refuses an oversized path inventory instead of returning a partial ownership fingerprint", async () => {
      await expect(skillFingerprint(path)).rejects.toThrow("file limit");
    });
  });
  describe("inspectSkillBundle & skillIdentity (TC-S1, TC-S2)", () => {
    const buildInMemoryBundle = async (
      files: Record<string, string | Uint8Array>,
    ) => {
      const encoded = await encodeBundleCar(
        memoryTree(
          new Map(
            Object.entries(files).map(([name, content]) => [
              name,
              typeof content === "string"
                ? new TextEncoder().encode(content)
                : content,
            ]),
          ),
        ),
      );
      const blocks = new Map<string, Uint8Array>();
      try {
        const reader = await CarBlockIterator.fromIterable(
          streamChunks(encoded.stream),
        );
        for await (const block of reader)
          blocks.set(block.cid.toV1().toString(), block.bytes);
      } finally {
        await encoded.close();
      }
      return openBundle(encoded.cid, {
        resolveCid: (cid) => {
          const bytes = blocks.get(cid.toV1().toString());
          if (!bytes)
            return Promise.reject(new Error(`Missing ${cid.toString()}`));
          return Promise.resolve(bytes);
        },
      });
    };

    it("TC-S1: extracts full and minimal SkillMetadata and keeps skillIdentity aligned", async () => {
      const fullBundle = await buildInMemoryBundle({
        ".bundle.yaml": stringify({
          title: "full-skill",
          type: ".bundle-type.yaml",
          entry: "SKILL.md",
        }),
        ".bundle-type.yaml": stringify(skillType),
        "SKILL.md": [
          "---",
          "name: full-skill",
          "description: Full skill description",
          "license: MIT",
          "compatibility: Node >=22.20",
          "allowed-tools: Bash Read",
          "metadata:",
          "  owner: team-a",
          "---",
          "",
          "# Full Skill",
        ].join("\n"),
      });
      expect(await inspectSkillBundle(fullBundle)).toEqual({
        name: "full-skill",
        description: "Full skill description",
        license: "MIT",
        compatibility: "Node >=22.20",
        allowedTools: "Bash Read",
        metadata: { owner: "team-a" },
      });
      expect(await skillIdentity(fullBundle)).toBe("full-skill");

      const minimalBundle = await buildInMemoryBundle({
        ".bundle.yaml": stringify({
          title: "min-skill",
          type: ".bundle-type.yaml",
          entry: "SKILL.md",
        }),
        ".bundle-type.yaml": stringify(skillType),
        "SKILL.md": "---\nname: min-skill\ndescription: Minimal\n---\n\nBody\n",
      });
      const minimal = await inspectSkillBundle(minimalBundle);
      expect(minimal).toEqual({
        name: "min-skill",
        description: "Minimal",
      });
      expect(minimal.license).toBeUndefined();
      expect(minimal.compatibility).toBeUndefined();
      expect(minimal.metadata).toBeUndefined();
      expect(minimal.allowedTools).toBeUndefined();
    });

    it("TC-S2: rejects missing/invalid description, invalid name, and non-Skill bundles", async () => {
      const validBundle = await buildInMemoryBundle({
        ".bundle.yaml": stringify({
          title: "valid",
          type: ".bundle-type.yaml",
          entry: "SKILL.md",
        }),
        ".bundle-type.yaml": stringify(skillType),
        "SKILL.md": "---\nname: valid-name\ndescription: ok\n---\nBody\n",
      });
      const withMd = (skillMd: string) => ({
        ...validBundle,
        readFile: () =>
          Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(skillMd));
                controller.close();
              },
            }),
          ),
      });

      for (const badDesc of [
        "---\nname: valid-name\n---\nBody\n",
        '---\nname: valid-name\ndescription: ""\n---\nBody\n',
        "---\nname: valid-name\ndescription: 123\n---\nBody\n",
        `---\nname: valid-name\ndescription: ${"a".repeat(1025)}\n---\nBody\n`,
      ]) {
        const bundle = withMd(badDesc) as unknown as Awaited<
          ReturnType<typeof openBundle>
        >;
        await expect(inspectSkillBundle(bundle)).rejects.toThrow(
          "Invalid Skill frontmatter description.",
        );
        await expect(skillIdentity(bundle)).rejects.toThrow(
          "Invalid Skill frontmatter description.",
        );
      }

      for (const badName of [
        "---\nname: BadName\ndescription: ok\n---\nBody\n",
        "---\nname: bad_name\ndescription: ok\n---\nBody\n",
        "---\nname: bad--name\ndescription: ok\n---\nBody\n",
        `---\nname: ${"a".repeat(65)}\ndescription: ok\n---\nBody\n`,
      ]) {
        const bundle = withMd(badName) as unknown as Awaited<
          ReturnType<typeof openBundle>
        >;
        await expect(inspectSkillBundle(bundle)).rejects.toThrow(
          "Invalid Skill frontmatter name.",
        );
      }

      const wrongEntry = await buildInMemoryBundle({
        ".bundle.yaml": stringify({
          title: "wrong-entry",
          type: ".bundle-type.yaml",
          entry: "OTHER.md",
        }),
        ".bundle-type.yaml": stringify(skillType),
        "OTHER.md": "---\nname: ok\ndescription: ok\n---\nBody\n",
      });
      await expect(inspectSkillBundle(wrongEntry)).rejects.toThrow(
        "Skill must use the exact Skill type and a validated root SKILL.md entry.",
      );
    });
  });
});
