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
  readdir,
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
import { IpfsStore } from "@ipab/ipfs-store";
import { openBundle } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car";
import { stringify } from "yaml";
import { message as formatErrorMessage } from "../src/errors.js";
import type { SwarmContext, SharedSkill } from "../src/swarm.js";
import {
  inspectSkillBundle,
  skillIdentity,
  skillType,
} from "../src/skill-definition.js";
import {
  expectedFilesFromEntries,
  manageSkills,
  planSwarmSkillsReadOnly,
  sanitizeInstallerStderr,
  syncDaemonSkills,
  syncDaemonSwarm,
  requireSkillsNode,
  skillFingerprint,
  parseSkillsLedger,
  verifyInstallerOutcome,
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
  readBundleError: null as Error | null,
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
  readBundleFiles: async (_store: unknown, cid: string) => {
    if (mocks.readBundleError) throw mocks.readBundleError;
    const sourceDir = mocks.sources.get(cid)!;
    const files = new Map<string, AsyncIterable<Uint8Array>>();
    const walk = async (dir: string, prefix: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, rel);
        } else if (entry.isFile()) {
          const bytes = await readFile(full);
          files.set(rel, {
            async *[Symbol.asyncIterator]() {
              await Promise.resolve();
              yield bytes;
            },
          });
        }
      }
    };
    await walk(sourceDir, "");
    return files;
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
    mocks.readBundleError = null;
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
    expect(first.results[1]?.error).toContain("exit 1");
    expect(first.results[1]?.error).toContain("interrupted");
    expect(first.results[1]?.error).not.toContain("Unexpected end of JSON");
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
  describe("BUG-034: installer outcome classification and stderr sanitization", () => {
    it("sanitizes ANSI/control sequences, credentials, tokenized URLs, and bounds oversized stderr tails", () => {
      expect(
        sanitizeInstallerStderr("  \r\n\t\u001b[31m\u001b[0m\u0000\u007f  "),
      ).toBe("");
      const dirty = [
        "\u001b[31mQA error\u001b[0m",
        "\u001b]0;title\u0007",
        "\u001b]8;;https://evil.test\u001b\\link\u001b]8;;\u001b\\",
        "\u001bM\u009b32mC1\u009b0m",
        "bad\u0000\u0007\u007f\u0085text",
        "https://alice:topsecret@registry.example.test/pkg?token=tok123&x-amz-signature=sig456&keep=ok#access_token=frag789",
        "Authorization: Bearer super_secret_bearer_token",
        "Authorization: Basic dXNlcjpwYXNz",
        "//registry.npmjs.org/:_authToken=npm_1234567890abcdef",
        "password=my_secret_pw",
        "ghp_1234567890abcdef github_pat_1234567890_abcdef",
        "\u001b[31",
      ].join("\n");
      const clean = sanitizeInstallerStderr(dirty);
      expect(clean).toContain("QA error");
      expect(clean).toContain("link");
      expect(clean).toContain("C1");
      expect(clean).toContain("badtext");
      expect(clean).toContain("keep=ok");
      expect(clean).not.toContain("\u001b");
      expect(clean).not.toContain("\u009b");
      expect(clean).not.toContain("\u0000");
      expect(clean).not.toContain("\u0007");
      expect(clean).not.toContain("\u007f");
      expect(clean).not.toContain("\u0085");
      expect(clean).not.toContain("\n");
      expect(clean).not.toContain("topsecret");
      expect(clean).not.toContain("tok123");
      expect(clean).not.toContain("sig456");
      expect(clean).not.toContain("frag789");
      expect(clean).not.toContain("super_secret_bearer_token");
      expect(clean).not.toContain("dXNlcjpwYXNz");
      expect(clean).not.toContain("npm_1234567890abcdef");
      expect(clean).not.toContain("my_secret_pw");
      expect(clean).not.toContain("ghp_1234567890abcdef");
      expect(clean).not.toContain("github_pat_1234567890_abcdef");
      expect(sanitizeInstallerStderr("unterminated\u001b]0;abc")).toBe(
        "unterminated",
      );
      expect(sanitizeInstallerStderr("lone-esc\u001b")).toBe("lone-esc");

      // Secret straddling the 1,000-char tail boundary must be redacted before slicing.
      const prefix = "x".repeat(490);
      const boundarySecret = "https://bob:boundary_secret@example.test/pkg ";
      const tailMarker = "FINAL_DIAGNOSTIC_MARKER";
      const oversized = `${prefix}${boundarySecret}${"y".repeat(960)}${tailMarker}`;
      const bounded = sanitizeInstallerStderr(oversized);
      expect(bounded.length).toBeLessThanOrEqual(1000);
      expect(bounded).toContain(tailMarker);
      expect(bounded).not.toContain("boundary_secret");
    });

    it("prioritizes 130/143 abort and nonzero exit diagnostics over stdout parsing and fingerprinting", async () => {
      const targetPath = join(home, ".claude", "skills", "hello");
      const targetKey =
        process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
      const expectedFiles = { "SKILL.md": "a".repeat(64) };
      const plausibleSuccessStdout = JSON.stringify([
        {
          name: "hello",
          status: "installed",
          path: targetPath,
          agents: ["claude-code"],
        },
      ]);

      for (const interruptCode of [130, 143] as const) {
        const readFingerprint = vi.fn(() => Promise.resolve(expectedFiles));
        await expect(
          verifyInstallerOutcome({
            installed: {
              code: interruptCode,
              stdout: "",
              stderr: "signal interrupted",
            },
            identity: "hello",
            expectedPathKey: targetKey,
            expectedAgentName: "claude-code",
            expectedFiles,
            readFingerprint,
          }),
        ).rejects.toMatchObject({
          exitCode: interruptCode,
          code: "ABORTED",
        });
        expect(readFingerprint).not.toHaveBeenCalled();
      }

      // Nonzero exits with empty, malformed, and plausible success stdout all preserve primary failure diagnostics.
      for (const stdout of ["", "{broken-json", plausibleSuccessStdout]) {
        const readFingerprint = vi.fn(() =>
          Promise.reject(new Error("fingerprint should not run on nonzero")),
        );
        const attempt = verifyInstallerOutcome({
          installed: {
            code: 2,
            stdout,
            stderr: "QA partial failure after first agent",
          },
          identity: "hello",
          expectedPathKey: targetKey,
          expectedAgentName: "claude-code",
          expectedFiles,
          readFingerprint,
        });
        await expect(attempt).rejects.toThrow("exit 2");
        await expect(attempt).rejects.toThrow(
          "QA partial failure after first agent",
        );
        await expect(attempt).rejects.toThrow("Pending attribution preserved");
        await expect(attempt).rejects.not.toThrow("Unexpected end of JSON");
        expect(readFingerprint).not.toHaveBeenCalled();
      }

      // Nonzero exit with empty stderr still returns actionable pending/retry guidance without trailing space.
      const readFingerprintEmpty = vi.fn(() => Promise.resolve(expectedFiles));
      await expect(
        verifyInstallerOutcome({
          installed: { code: 1, stdout: "RAW_STDOUT_SECRET", stderr: "" },
          identity: "hello",
          expectedPathKey: targetKey,
          expectedAgentName: "claude-code",
          expectedFiles,
          readFingerprint: readFingerprintEmpty,
        }),
      ).rejects.toMatchObject({
        message:
          "Official installer failed (exit 1). Pending attribution preserved; retry the same sync.",
      });
      expect(readFingerprintEmpty).not.toHaveBeenCalled();

      // Code 0 with malformed JSON or invalid receipt shape translates to a specific invalid-receipt error without dumping raw stdout.
      for (const badJson of ["", "not-json-RAW_SECRET"]) {
        const readFingerprint = vi.fn(() => Promise.resolve(expectedFiles));
        const attempt = verifyInstallerOutcome({
          installed: { code: 0, stdout: badJson, stderr: "" },
          identity: "hello",
          expectedPathKey: targetKey,
          expectedAgentName: "claude-code",
          expectedFiles,
          readFingerprint,
        });
        await expect(attempt).rejects.toThrow("malformed JSON");
        await expect(attempt).rejects.not.toThrow("RAW_SECRET");
        await expect(attempt).rejects.not.toThrow("Unexpected end of JSON");
        expect(readFingerprint).not.toHaveBeenCalled();
      }

      for (const badShape of ["{}", "[]", "[{},{}]", "[null]"]) {
        const readFingerprint = vi.fn(() => Promise.resolve(expectedFiles));
        await expect(
          verifyInstallerOutcome({
            installed: { code: 0, stdout: badShape, stderr: "" },
            identity: "hello",
            expectedPathKey: targetKey,
            expectedAgentName: "claude-code",
            expectedFiles,
            readFingerprint,
          }),
        ).rejects.toThrow("invalid receipt");
        expect(readFingerprint).not.toHaveBeenCalled();
      }

      // Code 0 with wrong receipt fields rejects before fingerprinting.
      const badReceipts = [
        {
          status: "skipped",
          name: "hello",
          path: targetPath,
          agents: ["claude-code"],
        },
        {
          status: "installed",
          name: "other",
          path: targetPath,
          agents: ["claude-code"],
        },
        {
          status: "installed",
          name: "hello",
          path: "relative/path",
          agents: ["claude-code"],
        },
        {
          status: "installed",
          name: "hello",
          path: join(home, "wrong"),
          agents: ["claude-code"],
        },
        {
          status: "installed",
          name: "hello",
          path: targetPath,
          agents: ["other-agent"],
        },
      ];
      for (const bad of badReceipts) {
        const readFingerprint = vi.fn(() => Promise.resolve(expectedFiles));
        await expect(
          verifyInstallerOutcome({
            installed: {
              code: 0,
              stdout: JSON.stringify([bad]),
              stderr: "warn detail",
            },
            identity: "hello",
            expectedPathKey: targetKey,
            expectedAgentName: "claude-code",
            expectedFiles,
            readFingerprint,
          }),
        ).rejects.toThrow("did not confirm the expected installation (exit 0)");
        expect(readFingerprint).not.toHaveBeenCalled();
      }

      // Code 0 with valid receipt but missing or mismatched fingerprint fails without committing.
      for (const actual of [null, { "SKILL.md": "b".repeat(64) }]) {
        const readFingerprint = vi.fn(() => Promise.resolve(actual));
        await expect(
          verifyInstallerOutcome({
            installed: {
              code: 0,
              stdout: plausibleSuccessStdout,
              stderr: "checksum note",
            },
            identity: "hello",
            expectedPathKey: targetKey,
            expectedAgentName: "claude-code",
            expectedFiles,
            readFingerprint,
          }),
        ).rejects.toThrow("did not produce the expected Skill files (exit 0)");
        expect(readFingerprint).toHaveBeenCalledOnce();
      }

      // Exact success returns the verified fingerprint.
      const readFingerprintOk = vi.fn(() => Promise.resolve(expectedFiles));
      await expect(
        verifyInstallerOutcome({
          installed: { code: 0, stdout: plausibleSuccessStdout, stderr: "" },
          identity: "hello",
          expectedPathKey: targetKey,
          expectedAgentName: "claude-code",
          expectedFiles,
          readFingerprint: readFingerprintOk,
        }),
      ).resolves.toEqual(expectedFiles);
      expect(readFingerprintOk).toHaveBeenCalledOnce();
    });

    it("stops remaining agents immediately on 130/143 abort while keeping earlier committed agent", async () => {
      const baseInstall = port.install;
      port.install = vi.fn<SkillsPort["install"]>(
        async (source, identity, agent, env) => {
          if (agent === "claude-code")
            return { code: 130, stdout: "", stderr: "SIGINT" };
          return baseInstall(source, identity, agent, env);
        },
      );
      const aborted = await manageSkills(
        context,
        swarm,
        {
          ...options,
          agents: ["github-copilot", "claude-code", "antigravity"],
        },
        port,
      );
      expect(aborted.ok).toBe(false);
      expect(
        aborted.results.map((entry) => [entry.agent, entry.status]),
      ).toEqual([
        ["github-copilot", "installed"],
        ["claude-code", "failed"],
      ]);
      expect(port.install).toHaveBeenCalledTimes(2);
    });

    it("redacts OAuth client_secret and percent-encoded uppercase HTTPS URL tokens through manageSkills projection", async () => {
      const baseInstall = port.install;
      const cases = [
        {
          label: "persisted-oauth-secret",
          stderr:
            "QA partial failure after first agent client_secret=QA_OAUTH_CLIENT_SECRET",
          leaks: ["QA_OAUTH_CLIENT_SECRET"],
        },
        {
          label: "persisted-encoded-url",
          stderr:
            "QA partial failure after first agent HTTPS://example.test/pkg?%74oken=QA_ENCODED_QUERY_SECRET&keep=ok#access%5Ftoken=QA_ENCODED_FRAGMENT_SECRET",
          leaks: ["QA_ENCODED_QUERY_SECRET", "QA_ENCODED_FRAGMENT_SECRET"],
        },
      ] as const;

      for (const vector of cases) {
        port.install = vi.fn<SkillsPort["install"]>(
          async (source, identity, agent, env) => {
            if (agent === "claude-code") {
              return { code: 1, stdout: "", stderr: vector.stderr };
            }
            return baseInstall(source, identity, agent, env);
          },
        );
        const failed = await manageSkills(
          context,
          swarm,
          { ...options, agents: ["github-copilot", "claude-code"] },
          port,
        );
        expect(failed.ok, vector.label).toBe(false);
        const second = failed.results.find(
          (entry) => entry.agent === "claude-code",
        );
        expect(second?.status, vector.label).toBe("failed");
        expect(second?.error, vector.label).toContain("exit 1");
        expect(second?.error, vector.label).toContain(
          "QA partial failure after first agent",
        );
        expect(second?.error, vector.label).toContain(
          "Pending attribution preserved",
        );
        for (const leak of vector.leaks) {
          expect(second?.error, vector.label).not.toContain(leak);
        }
      }
    });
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

  describe("BUG-006: read-only Skill list and dry-run preview isolation", () => {
    async function snapshotTree(
      base: string,
    ): Promise<Array<{ rel: string; kind: "dir" | "file"; content?: string }>> {
      const entries: Array<{
        rel: string;
        kind: "dir" | "file";
        content?: string;
      }> = [];
      const walk = async (dir: string, prefix: string): Promise<void> => {
        const list = (await readdir(dir, { withFileTypes: true })).sort(
          (a, b) => a.name.localeCompare(b.name),
        );
        for (const entry of list) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            entries.push({ rel, kind: "dir" });
            await walk(full, rel);
          } else if (entry.isFile()) {
            entries.push({
              rel,
              kind: "file",
              content: (await readFile(full)).toString("base64"),
            });
          }
        }
      };
      await walk(base, "");
      return entries;
    }

    it("performs zero HOME writes (no .ipab dir, lock, staging, ledger, confirm, or install) on list and repeated dry-run, with full plan parity and installer exclusions", async () => {
      // Populate nested files and installer-excluded files in source.
      const source = mocks.sources.get(payload1)!;
      await mkdir(join(source, "references"), { recursive: true });
      await writeFile(join(source, "references", "USAGE.md"), "# Usage\n");
      await writeFile(join(source, "metadata.json"), '{"ignored":true}\n');
      await mkdir(join(source, ".git"), { recursive: true });
      await writeFile(join(source, ".git", "HEAD"), "ref: refs/heads/main\n");
      await mkdir(join(source, "__pycache__"), { recursive: true });
      await writeFile(join(source, "__pycache__", "mod.pyc"), "bin");

      // Missing HOME/.ipab before list & dry-run.
      const beforeMissing = await snapshotTree(home);
      expect(beforeMissing).toEqual([]);

      const listed = await manageSkills(
        context,
        swarm,
        { ...options, sync: false, dryRun: false },
        port,
      );
      expect(listed.ok).toBe(true);
      expect(listed.items[0]?.status).toBe("not installed");
      expect(await snapshotTree(home)).toEqual(beforeMissing);

      const previewSpy = vi.fn();
      const confirmSpy = vi.fn().mockResolvedValue(true);
      const dryRun1 = await manageSkills(
        context,
        swarm,
        {
          ...options,
          sync: true,
          dryRun: true,
          yes: false,
          preview: previewSpy,
          confirm: confirmSpy,
        },
        port,
      );
      expect(dryRun1.ok).toBe(true);
      expect(dryRun1.dryRun).toBe(true);
      expect(dryRun1.results).toEqual([]);
      expect(previewSpy).toHaveBeenCalledOnce();
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(port.install).not.toHaveBeenCalled();
      expect(await snapshotTree(home)).toEqual(beforeMissing);

      // Expected additions include materialized parent dir marker and exclude metadata.json/.git/__pycache__.
      const plannedAdded = dryRun1.items[0]!.agents[0]!.changes!.added.sort();
      expect(plannedAdded).toEqual([
        "SKILL.md",
        "references/",
        "references/USAGE.md",
        "tool.js",
      ]);

      // Repeat dry-run keeps HOME byte-for-byte identical.
      const dryRun2 = await manageSkills(
        context,
        swarm,
        { ...options, sync: true, dryRun: true, yes: false },
        port,
      );
      expect(dryRun2.items[0]!.agents[0]!.changes!.added.sort()).toEqual(
        plannedAdded,
      );
      expect(await snapshotTree(home)).toEqual(beforeMissing);

      // Real apply (filtering excluded files like the official skills@1.9.1 installer) produces identical expected additions and installs cleanly.
      const baseInstall = port.install;
      port.install = vi.fn<SkillsPort["install"]>(
        async (src, identity, id, envArg) => {
          const res = await baseInstall(src, identity, id, envArg);
          const info = supported.find((agent) => agent.id === id)!;
          const dest = join(
            info.universal && id !== "antigravity"
              ? join(home, ".agents", "skills")
              : info.globalSkillsDir!,
            identity,
          );
          await rm(join(dest, "metadata.json"), { force: true });
          await rm(join(dest, ".git"), { recursive: true, force: true });
          await rm(join(dest, "__pycache__"), { recursive: true, force: true });
          return res;
        },
      );
      const realApply = await manageSkills(
        context,
        swarm,
        { ...options, sync: true, dryRun: false, yes: true },
        port,
      );
      expect(realApply.ok).toBe(true);
      expect(realApply.items[0]!.agents[0]!.changes!.added.sort()).toEqual(
        plannedAdded,
      );

      // Update + removal preview on existing HOME preserves existing ledger, lock, and installed files byte-for-byte.
      const sourceV2 = join(root, "source-v2");
      await mkdir(join(sourceV2, "references"), { recursive: true });
      await writeFile(
        join(sourceV2, "SKILL.md"),
        "---\nname: hello\ndescription: Hello v2\n---\nUpdated\n",
      );
      await writeFile(join(sourceV2, "references", "NEW.md"), "new\n");
      mocks.sources.set(payload2, sourceV2);
      mocks.discovered[0]!.cid = payload2;

      const beforeUpdatePreview = await snapshotTree(home);
      const updatePreview = await manageSkills(
        context,
        swarm,
        { ...options, sync: true, dryRun: true, yes: false },
        port,
      );
      expect(updatePreview.ok).toBe(true);
      expect(updatePreview.results).toEqual([]);
      const updateChanges = updatePreview.items[0]!.agents[0]!.changes!;
      expect(updateChanges.added).toEqual(["references/NEW.md"]);
      expect(updateChanges.updated).toEqual(["SKILL.md"]);
      expect([...updateChanges.removed].sort()).toEqual([
        "references/USAGE.md",
        "tool.js",
      ]);
      expect(await snapshotTree(home)).toEqual(beforeUpdatePreview);

      // Local edit conflict on dry-run reports ok:false and makes zero HOME mutations.
      await writeFile(
        join(home, ".agents", "skills", "hello", "SKILL.md"),
        "local edit",
      );
      const beforeConflict = await snapshotTree(home);
      const conflictPreview = await manageSkills(
        context,
        swarm,
        { ...options, sync: true, dryRun: true, yes: false },
        port,
      );
      expect(conflictPreview.ok).toBe(false);
      expect(conflictPreview.items[0]?.problems.length).toBeGreaterThan(0);
      expect(await snapshotTree(home)).toEqual(beforeConflict);
    });

    it("rejects corrupt ledger on dry-run instead of treating it as empty, and releases unique discovery owner on thrown read", async () => {
      const skillsDir = join(home, ".ipab", "skills");
      await mkdir(skillsDir, { recursive: true });
      await writeFile(join(skillsDir, "installations.json"), "{not-json");
      await expect(
        manageSkills(
          context,
          swarm,
          { ...options, sync: true, dryRun: true },
          port,
        ),
      ).rejects.toThrow();

      await rm(join(home, ".ipab"), { recursive: true, force: true });
      mocks.readBundleError = new Error("simulated block read failure");
      const recoverSpy = vi.spyOn(context.store, "recoverOwner");
      const reconcileSpy = vi.spyOn(context.store, "reconcile");
      await expect(
        manageSkills(
          context,
          swarm,
          { ...options, sync: true, dryRun: true },
          port,
        ),
      ).rejects.toThrow("simulated block read failure");
      expect(await snapshotTree(home)).toEqual([]);
      expect(recoverSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^skills-discovery:[a-f0-9]{64}:/),
        [],
      );
      expect(reconcileSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^skills-discovery:[a-f0-9]{64}:/),
        [],
      );
    });

    it("isolates concurrent preview and apply discovery owners so preview never clears apply holds, and exposes reusable read-only planner and entry bounds", async () => {
      const seenOwners: string[] = [];
      const recoverSpy = vi
        .spyOn(context.store, "recoverOwner")
        .mockImplementation((owner) => {
          if (owner.startsWith("skills-discovery:")) seenOwners.push(owner);
          return Promise.resolve();
        });
      mocks.discovery.mockImplementation((_ctx, _swarm, _names, owner) => {
        if (typeof owner === "string") seenOwners.push(owner);
      });

      const [previewRes, applyRes] = await Promise.all([
        manageSkills(
          context,
          swarm,
          { ...options, sync: true, dryRun: true },
          port,
        ),
        manageSkills(
          context,
          swarm,
          { ...options, sync: true, dryRun: false, yes: true },
          port,
        ),
      ]);
      expect(previewRes.ok).toBe(true);
      expect(applyRes.ok).toBe(true);
      const uniqueDiscoveryOwners = new Set(seenOwners);
      expect(uniqueDiscoveryOwners.size).toBe(2);
      expect(recoverSpy).toHaveBeenCalled();

      // Reusable read-only planner (for Hub catalog integration) works cleanly without HOME writes.
      const freshHome = join(root, "planner-home");
      await mkdir(freshHome, { recursive: true });
      const planned = await planSwarmSkillsReadOnly({
        swarm,
        discovered: mocks.discovered,
        options: {
          sync: true,
          names: [],
          agents: ["universal"],
          overrideExisting: false,
          dryRun: true,
        },
        port: { ...port, home: freshHome },
        expectedFilesFor: () =>
          expectedFilesFromEntries(
            new Map<string, string | Uint8Array>([
              ["SKILL.md", "---\nname: hello\ndescription: Hello\n---\n"],
              ["docs/guide.md", new TextEncoder().encode("# Guide\n")],
              ["metadata.json", "{}"],
            ]),
          ),
      });
      expect(planned.result.ok).toBe(true);
      expect(planned.result.items[0]!.agents[0]!.changes!.added.sort()).toEqual(
        ["SKILL.md", "docs/", "docs/guide.md"],
      );
      expect(await snapshotTree(freshHome)).toEqual([]);

      // Depth & reserved segment bounds on expectedFilesFromEntries.
      await expect(
        expectedFilesFromEntries(
          new Map([[`${"a/".repeat(65)}file.txt`, "too deep"]]),
        ),
      ).rejects.toThrow("depth limit");
      await expect(
        expectedFilesFromEntries(new Map([["CON.txt", "reserved"]])),
      ).rejects.toThrow("Windows reserved device names");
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

describe(
  "BUG-034 Round 2: unit redaction for OAuth client_secret and percent-encoded uppercase URL tokens",
  { tags: ["unit"] },
  () => {
    it("redacts OAuth client_secret and sibling credential forms while preserving diagnostic markers", () => {
      const qaOauth =
        "QA partial failure after first agent client_secret=QA_OAUTH_CLIENT_SECRET";
      const sanitizedOauth = sanitizeInstallerStderr(qaOauth);
      expect(sanitizedOauth).toContain("QA partial failure after first agent");
      expect(sanitizedOauth).toContain("client_secret=[REDACTED]");
      expect(sanitizedOauth).not.toContain("QA_OAUTH_CLIENT_SECRET");

      const siblings = [
        'client_secret="QUOTED_OAUTH_SECRET"',
        "client-secret=KEBAB_OAUTH_SECRET",
        "clientSecret=CAMEL_OAUTH_SECRET",
        "--client-secret SPACE_FLAG_SECRET",
        "--api-key SPACE_API_KEY_SECRET",
        '{"client_secret":"JSON_OAUTH_SECRET","clientSecret":"JSON_CAMEL_SECRET"}',
        "proxy_password=PROXY_PW_SECRET",
        "aws_secret_access_key=AWS_KEY_SECRET",
        "x-api-key: HEADER_API_KEY_SECRET",
        "session_cookie=COOKIE_SECRET",
        "client_credential=CRED_SECRET",
        "keep=ok code=E404",
      ].join(" ");
      const sanitizedSiblings = sanitizeInstallerStderr(siblings);
      expect(sanitizedSiblings).toContain("keep=ok code=E404");
      for (const secret of [
        "QUOTED_OAUTH_SECRET",
        "KEBAB_OAUTH_SECRET",
        "CAMEL_OAUTH_SECRET",
        "SPACE_FLAG_SECRET",
        "SPACE_API_KEY_SECRET",
        "JSON_OAUTH_SECRET",
        "JSON_CAMEL_SECRET",
        "PROXY_PW_SECRET",
        "AWS_KEY_SECRET",
        "HEADER_API_KEY_SECRET",
        "COOKIE_SECRET",
        "CRED_SECRET",
      ]) {
        expect(sanitizedSiblings).not.toContain(secret);
      }
    });

    it("redacts percent-encoded query/fragment token parameters across case-insensitive URL schemes", () => {
      const qaEncoded =
        "QA partial failure after first agent HTTPS://example.test/pkg?%74oken=QA_ENCODED_QUERY_SECRET&keep=ok#access%5Ftoken=QA_ENCODED_FRAGMENT_SECRET";
      const sanitized = sanitizeInstallerStderr(qaEncoded);
      expect(sanitized).toContain("QA partial failure after first agent");
      expect(sanitized).toContain("keep=ok");
      expect(sanitized).not.toContain("QA_ENCODED_QUERY_SECRET");
      expect(sanitized).not.toContain("QA_ENCODED_FRAGMENT_SECRET");

      const moreUrls = [
        "HTTP://example.test/pkg?%2574oken=DOUBLE_ENCODED_SECRET;client%5fsecret=SEMI_CLIENT_SECRET&empty_token=",
        "HtTpS://alice:MIXED_USERINFO_SECRET@example.test/app#/cb?access+token=PLUS_TOKEN_SECRET",
        "/relative/pkg?%74oken=REL_SECRET&keep=yes#client%20secret=FRAG_SPACE_SECRET",
      ].join(" ");
      const sanitizedMore = sanitizeInstallerStderr(moreUrls);
      expect(sanitizedMore).toContain("keep=yes");
      expect(sanitizedMore).toContain("empty_token=");
      for (const secret of [
        "DOUBLE_ENCODED_SECRET",
        "SEMI_CLIENT_SECRET",
        "MIXED_USERINFO_SECRET",
        "PLUS_TOKEN_SECRET",
        "REL_SECRET",
        "FRAG_SPACE_SECRET",
      ]) {
        expect(sanitizedMore).not.toContain(secret);
      }

      // Downstream error message() projection also handles uppercase HTTP/HTTPS schemes consistently.
      const projected = formatErrorMessage(
        new Error(
          "Failed HTTPS://example.test/pkg?%74oken=SECRET1#access%5Ftoken=SECRET2 and HTTP://user:pass@example.test/a?k=v",
        ),
      );
      expect(projected).not.toContain("SECRET1");
      expect(projected).not.toContain("SECRET2");
      expect(projected).not.toContain("pass");
      expect(projected).toContain("https://example.test/pkg");
      expect(projected).toContain("http://example.test/a");
    });

    it("redacts OAuth client_secret and encoded uppercase URL tokens in verifyInstallerOutcome nonzero errors", async () => {
      const targetPath = resolve(".test-work", "unit-target", "hello");
      const targetKey =
        process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
      const expectedFiles = { "SKILL.md": "a".repeat(64) };
      const vectors = [
        {
          label: "nonzero-oauth-secret",
          stderr:
            "QA partial failure after first agent client_secret=QA_OAUTH_CLIENT_SECRET",
          leaks: ["QA_OAUTH_CLIENT_SECRET"],
        },
        {
          label: "nonzero-encoded-url",
          stderr:
            "QA partial failure after first agent HTTPS://example.test/pkg?%74oken=QA_ENCODED_QUERY_SECRET&keep=ok#access%5Ftoken=QA_ENCODED_FRAGMENT_SECRET",
          leaks: ["QA_ENCODED_QUERY_SECRET", "QA_ENCODED_FRAGMENT_SECRET"],
        },
      ] as const;

      for (const vector of vectors) {
        const readFingerprint = vi.fn(() => Promise.resolve(expectedFiles));
        let caught: unknown;
        try {
          await verifyInstallerOutcome({
            installed: { code: 7, stdout: "", stderr: vector.stderr },
            identity: "hello",
            expectedPathKey: targetKey,
            expectedAgentName: "qa-second",
            expectedFiles,
            readFingerprint,
          });
        } catch (error) {
          caught = error;
        }
        expect(caught, vector.label).toBeInstanceOf(Error);
        const rawMessage = (caught as Error).message;
        const projectedMessage = formatErrorMessage(caught);
        for (const text of [rawMessage, projectedMessage]) {
          expect(text, vector.label).toContain("exit 7");
          expect(text, vector.label).toContain(
            "QA partial failure after first agent",
          );
          expect(text, vector.label).toContain("Pending attribution preserved");
          for (const leak of vector.leaks) {
            expect(text, vector.label).not.toContain(leak);
          }
        }
        expect(readFingerprint).not.toHaveBeenCalled();
      }
    });
  },
);

describe(
  "BUG-034: persisted SQLite/Store ledger two-agent installer failure and retry recovery",
  { tags: ["release-e2e"] },
  () => {
    it("preserves primary stderr diagnostics, pending attribution, and Store retention roots across partial failure and retry without reinstalling agent 1", async () => {
      const workRoot = resolve(".test-work", `bug034-ledger-${randomUUID()}`);
      const workHome = join(workRoot, "home");
      const store = new IpfsStore({
        backend: "local",
        dataDir: join(workRoot, "blocks"),
      });
      const swarmUrl =
        "https://example.test/v1/3333333333333333/4444444444444444";
      try {
        await mkdir(workHome, { recursive: true });
        const encoded = await encodeBundleCar(
          memoryTree(
            new Map<string, Uint8Array>([
              [
                ".bundle.yaml",
                new TextEncoder().encode(
                  stringify({
                    title: "Hello Skill",
                    description: "Hello Skill",
                    entry: "SKILL.md",
                    type: ".bundle-type.yaml",
                  }),
                ),
              ],
              [
                ".bundle-type.yaml",
                new TextEncoder().encode(stringify(skillType)),
              ],
              [
                "SKILL.md",
                new TextEncoder().encode(
                  "---\nname: hello\ndescription: Hello persisted\n---\nBody\n",
                ),
              ],
            ]),
          ),
        );
        const blocks: { cid: CID; bytes: Uint8Array }[] = [];
        try {
          const reader = await CarBlockIterator.fromIterable(
            streamChunks(encoded.stream),
          );
          for await (const block of reader)
            blocks.push({ cid: block.cid, bytes: block.bytes });
        } finally {
          await encoded.close();
        }
        const skillCid = encoded.cid.toString();
        await store.importBlocks(
          `seed:${randomUUID()}`,
          blocks,
          encoded.cid,
          "seed-skill",
        );
        await store.confirmRetained("seed-skill", [skillCid]);
        const sourceDir = join(workRoot, "staged-source");
        await mkdir(sourceDir, { recursive: true });
        await writeFile(
          join(sourceDir, "SKILL.md"),
          "---\nname: hello\ndescription: Hello persisted\n---\nBody\n",
        );
        mocks.sources.set(skillCid, sourceDir);
        mocks.discovered = [
          {
            name: "ipab/skills/global/hello",
            identity: "hello",
            cid: skillCid,
            description: "Hello persisted",
          },
        ];
        const supportedAgents: AgentInfo[] = [
          {
            id: "github-copilot",
            name: "GitHub Copilot",
            projectSkillsDir: ".github/skills",
            globalSkillsDir: join(workHome, ".copilot", "skills"),
            universal: true,
          },
          {
            id: "claude-code",
            name: "Claude Code",
            projectSkillsDir: ".claude/skills",
            globalSkillsDir: join(workHome, ".claude", "skills"),
            universal: false,
          },
        ];
        let failSecond = true;
        const installCalls: string[] = [];
        const injectedPort: SkillsPort = {
          home: workHome,
          catalog: () =>
            Promise.resolve({
              supported: supportedAgents,
              detected: supportedAgents,
            }),
          install: vi.fn<SkillsPort["install"]>(async (src, identity, id) => {
            installCalls.push(id);
            if (id === "claude-code" && failSecond) {
              return {
                code: 1,
                stdout: "",
                stderr: "QA partial failure after first agent",
              };
            }
            const info = supportedAgents.find((entry) => entry.id === id)!;
            const dest = join(
              info.universal
                ? join(workHome, ".agents", "skills")
                : info.globalSkillsDir!,
              identity,
            );
            await rm(dest, { recursive: true, force: true });
            await cp(src, dest, { recursive: true });
            return {
              code: 0,
              stdout: JSON.stringify([
                {
                  name: identity,
                  status: "installed",
                  scope: "global",
                  path: dest,
                  agents: [info.name],
                  mode: "copy",
                },
              ]),
              stderr: "",
            };
          }),
        };
        const realContext: SwarmContext = {
          stateDir: join(workRoot, "state"),
          env: { ...process.env, HOME: workHome, USERPROFILE: workHome },
          store,
        };
        const syncOptions: SkillsOptions = {
          sync: true,
          names: [],
          agents: ["github-copilot", "claude-code"],
          overrideExisting: false,
          dryRun: false,
          yes: true,
          tty: false,
          confirm: () => Promise.resolve(false),
          preview: () => {},
        };

        const first = await manageSkills(
          realContext,
          swarmUrl,
          syncOptions,
          injectedPort,
        );
        expect(first.ok).toBe(false);
        expect(
          first.results.map((entry) => [entry.agent, entry.status]),
        ).toEqual([
          ["github-copilot", "installed"],
          ["claude-code", "failed"],
        ]);
        expect(first.results[1]?.error).toContain("exit 1");
        expect(first.results[1]?.error).toContain(
          "QA partial failure after first agent",
        );
        expect(first.results[1]?.error).toContain(
          "Pending attribution preserved",
        );
        expect(first.results[1]?.error).not.toContain(
          "Unexpected end of JSON input",
        );
        expect(installCalls).toEqual(["github-copilot", "claude-code"]);

        const ledgerAfterFail = parseSkillsLedger(
          JSON.parse(
            await readFile(
              join(workHome, ".ipab", "skills", "installations.json"),
              "utf8",
            ),
          ) as unknown,
        );
        const entriesAfterFail = Object.values(ledgerAfterFail.installations);
        expect(entriesAfterFail).toHaveLength(2);
        const firstEntry = entriesAfterFail.find((item) =>
          item.agents.includes("github-copilot"),
        )!;
        const secondEntry = entriesAfterFail.find((item) =>
          item.agents.includes("claude-code"),
        )!;
        expect(firstEntry.pending).toBeUndefined();
        expect(secondEntry.pending).toBeDefined();
        expect(secondEntry.retentions?.[0]?.roots).toContain(skillCid);

        // Release the temporary seed owner: only Skill install/pending retention keeps the CID alive across GC.
        await store.recoverOwner("seed-skill", []);
        await store.reconcile("seed-skill", []);
        await store.gc();
        expect((await store.block.get(skillCid)).byteLength).toBeGreaterThan(0);

        failSecond = false;
        const retried = await manageSkills(
          realContext,
          swarmUrl,
          syncOptions,
          injectedPort,
        );
        expect(retried.ok).toBe(true);
        expect(
          retried.results.map((entry) => [entry.agent, entry.status]),
        ).toEqual([["claude-code", "installed"]]);
        // First agent was NOT reinstalled on retry.
        expect(installCalls).toEqual([
          "github-copilot",
          "claude-code",
          "claude-code",
        ]);

        const ledgerAfterRetry = parseSkillsLedger(
          JSON.parse(
            await readFile(
              join(workHome, ".ipab", "skills", "installations.json"),
              "utf8",
            ),
          ) as unknown,
        );
        for (const item of Object.values(ledgerAfterRetry.installations)) {
          expect(item.pending).toBeUndefined();
          expect(item.retentions?.[0]?.roots).toEqual([skillCid]);
        }
        await store.gc();
        expect((await store.block.get(skillCid)).byteLength).toBeGreaterThan(0);
      } finally {
        await store.close();
        await rm(workRoot, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    });
  },
);
