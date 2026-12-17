import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type { AgentInfo } from "skills";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  inspectBundledSkills,
  installBundledSkills,
} from "../src/bundled-skills.js";
import {
  bundledSkillOrigin,
  parseSkillsLedger,
  type SkillsPort,
} from "../src/skills.js";
import { writePrivate } from "../src/swarm-files.js";
import type * as Identity from "../src/identity.js";

const source = vi.hoisted(() => ({
  cid: "",
  files: new Map<string, Uint8Array>(),
}));
vi.mock("../src/skill-source.js", () => ({
  bundledSkillSource: () => Promise.resolve(source),
}));
vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof Identity>();
  return {
    ...identity,
    secureNew: identity.protectedPath,
    verifyAccountOnlyPaths: () => Promise.resolve(),
  };
});

describe("bundled IPAB Skill setup", { tags: ["mock"] }, () => {
  let home: string;
  let supported: AgentInfo[];
  let port: SkillsPort;
  let detected: AgentInfo[];
  const preview = vi.fn();
  beforeEach(async () => {
    home = resolve(".test-work", `bootstrap-${randomUUID()}`);
    await mkdir(home, { recursive: true });
    source.cid = CID.createV1(
      0x55,
      await sha256.digest(Buffer.from("bundled-v1")),
    ).toString();
    source.files = new Map([
      [
        "SKILL.md",
        Buffer.from("---\nname: ipab\ndescription: IPAB\n---\nUse IPAB.\n"),
      ],
      ["references/USAGE.md", Buffer.from("Usage\n")],
    ]);
    supported = [
      {
        id: "github-copilot",
        name: "GitHub Copilot",
        universal: true,
        globalSkillsDir: join(home, ".copilot", "skills"),
        projectSkillsDir: ".github/skills",
      },
      {
        id: "claude-code",
        name: "Claude Code",
        universal: false,
        globalSkillsDir: join(home, ".claude", "skills"),
        projectSkillsDir: ".claude/skills",
      },
    ];
    detected = [...supported];
    port = {
      home,
      catalog: () => Promise.resolve({ supported, detected }),
      install: vi.fn<SkillsPort["install"]>(async (directory, identity, id) => {
        const agent = supported.find((agent) => agent.id === id)!;
        const path = join(
          agent.universal
            ? join(home, ".agents", "skills")
            : agent.globalSkillsDir!,
          identity,
        );
        await rm(path, { recursive: true, force: true });
        await cp(directory, path, { recursive: true });
        return {
          code: 0,
          stdout: JSON.stringify([
            { name: identity, status: "installed", path, agents: [agent.name] },
          ]),
          stderr: "",
        };
      }),
    };
    preview.mockClear();
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const canonical = () => join(home, ".agents", "skills", "ipab");
  it("inspects without creating HOME state, then installs for detected Agents without a Swarm and is idempotent", async () => {
    const report = await inspectBundledSkills(port);
    expect(report).toMatchObject({ status: "missing", repairable: true });
    expect(report.message).toContain(source.cid);
    expect(report.message).toContain("claude-code");
    expect(await readdir(home)).toEqual([]);
    await installBundledSkills({}, preview, port);
    expect(port.install).toHaveBeenCalledTimes(2);
    expect(await inspectBundledSkills(port)).toMatchObject({
      status: "ok",
      repairable: false,
    });
    await installBundledSkills({}, preview, port);
    expect(port.install).toHaveBeenCalledTimes(2);
    expect(
      await readFile(join(canonical(), "references", "USAGE.md"), "utf8"),
    ).toBe("Usage\n");
    expect(preview).toHaveBeenCalledWith(
      expect.stringContaining("Source CLI: bundled:ipab"),
    );
    expect(preview).toHaveBeenCalledWith(
      expect.stringContaining("references/USAGE.md"),
    );
  });
  it("reports no detected Agents without writing or invoking the installer", async () => {
    detected = [];
    expect(await inspectBundledSkills(port)).toMatchObject({
      status: "not-checked",
      repairable: false,
    });
    expect(await readdir(home)).toEqual([]);
    await expect(installBundledSkills({}, preview, port)).rejects.toThrow(
      "No globally supported agents",
    );
    expect(port.install).not.toHaveBeenCalled();
  });
  it.each(["canonical", "agent"])(
    "protects a preexisting custom Skill at the %s location",
    async (location) => {
      const path =
        location === "canonical"
          ? canonical()
          : join(home, ".copilot", "skills", "ipab");
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "SKILL.md"), "custom");
      expect(await inspectBundledSkills(port)).toMatchObject({
        status: "invalid",
        repairable: false,
      });
      await expect(installBundledSkills({}, preview, port)).rejects.toThrow(
        "Non-IPAB-managed",
      );
      expect(await readFile(join(path, "SKILL.md"), "utf8")).toBe("custom");
      expect(port.install).not.toHaveBeenCalled();
    },
  );
  // TODO(flaky): Windows full checks hit the 5s timeout and SQLite EBUSY on cleanup;
  // isolated reruns pass. Investigate concurrency before changing this gate.
  it("updates managed bundled versions, but never overwrites local edits", async () => {
    await installBundledSkills({}, preview, port);
    source.cid = CID.createV1(
      0x55,
      await sha256.digest(Buffer.from("bundled-v2")),
    ).toString();
    source.files.set("references/USAGE.md", Buffer.from("Updated\n"));
    expect(await inspectBundledSkills(port)).toMatchObject({
      status: "missing",
      repairable: true,
    });
    await installBundledSkills({}, preview, port);
    expect(
      await readFile(join(canonical(), "references", "USAGE.md"), "utf8"),
    ).toBe("Updated\n");
    await writeFile(join(canonical(), "SKILL.md"), "local edits");
    expect(await inspectBundledSkills(port)).toMatchObject({
      status: "invalid",
      repairable: false,
    });
    await expect(installBundledSkills({}, preview, port)).rejects.toThrow(
      "Local edits",
    );
    expect(await readFile(join(canonical(), "SKILL.md"), "utf8")).toBe(
      "local edits",
    );
  });
  it("does not adopt a Swarm-managed IPAB Skill", async () => {
    await installBundledSkills({}, preview, port);
    const directory = join(home, ".ipab", "skills");
    const ledger = parseSkillsLedger(
      JSON.parse(
        await readFile(join(directory, "installations.json"), "utf8"),
      ) as unknown,
    );
    for (const item of Object.values(ledger.installations)) {
      expect(item.swarm).toBe(bundledSkillOrigin);
      item.swarm = "https://example.test/v1/1111111111111111/2222222222222222";
    }
    await writePrivate(directory, "installations.json", ledger);
    expect(await inspectBundledSkills(port)).toMatchObject({
      status: "invalid",
      repairable: false,
    });
    await expect(installBundledSkills({}, preview, port)).rejects.toThrow(
      "Cross-source collision",
    );
  });
  it("reports partial failures and recovers pending installation on retry", async () => {
    const install = vi.mocked(port.install);
    const original = install.getMockImplementation()!;
    install.mockImplementationOnce(async (...args) => {
      await original(...args);
      return { code: 1, stdout: "[]", stderr: "interrupted" };
    });
    await expect(installBundledSkills({}, preview, port)).rejects.toThrow(
      "invalid receipt",
    );
    expect(await inspectBundledSkills(port)).toMatchObject({
      status: "missing",
      repairable: true,
    });
    await installBundledSkills({}, preview, port);
    expect(await inspectBundledSkills(port)).toMatchObject({
      status: "ok",
      repairable: false,
    });
    expect(port.install).toHaveBeenCalledTimes(2);
  });
});
