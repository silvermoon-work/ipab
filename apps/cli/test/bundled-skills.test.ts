import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentInfo } from "skills";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { buildBundle } from "../src/authoring.js";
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
import {
  seedTemplateNames,
  seedTemplateSource,
} from "../src/template-source.js";
import { renderTemplate } from "../src/app-templates.js";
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
    const rejection = installBundledSkills({}, preview, port);
    await expect(rejection).rejects.toThrow("exit 1");
    await expect(rejection).rejects.toThrow("interrupted");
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

describe(
  "packaged skill.ipab.car fidelity and zero-override template renders (BUG-002)",
  { tags: ["release-e2e"] },
  () => {
    const distMainPath = fileURLToPath(
      new URL("../dist/main.js", import.meta.url),
    );
    const packedCarPath = fileURLToPath(
      new URL("../dist/builtins/skill.ipab.car", import.meta.url),
    );
    const skillSourceDir = fileURLToPath(
      new URL("../../../skills/ipab/", import.meta.url),
    );
    const cliPackageJsonPath = fileURLToPath(
      new URL("../package.json", import.meta.url),
    );

    function runBuiltCli(
      args: string[],
      env: NodeJS.ProcessEnv,
    ): Promise<{ code: number | null; stdout: string; stderr: string }> {
      return new Promise((accept, reject) => {
        const child = spawn(process.execPath, [distMainPath, ...args], {
          env,
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
        child.once("error", reject);
        child.once("close", (code) => {
          accept({
            code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          });
        });
      });
    }

    it(
      "matches source->packed->fresh-seed CID and bytes for SKILL.md and USAGE.md, and renders all 4 templates without overrides",
      { timeout: 60_000 },
      async () => {
        const root = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-bug002-fidelity-"),
        );
        const home = join(root, "home");
        const stateDir = join(root, "state");
        const storeDir = join(root, "store");
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          IPAB_STATE_DIR: stateDir,
          IPAB_STORE_DIR: storeDir,
        };
        try {
          // 1. Independent source build (--no-import) CID
          const tempCar = join(root, "source-skill.car");
          const sourceBuilt = await buildBundle(skillSourceDir, {
            output: tempCar,
            replace: true,
          });

          // 2. Packed dist/builtins/skill.ipab.car inspection CID
          const inspectPacked = await runBuiltCli(
            ["bundle", "inspect", packedCarPath, "--json"],
            env,
          );
          expect(inspectPacked.code, inspectPacked.stderr).toBe(0);
          const packedCid = (
            JSON.parse(inspectPacked.stdout) as { cid: string }
          ).cid;
          expect(packedCid).toBe(sourceBuilt.cid);

          // 3. Fresh local Swarm seed export of ipab/skills/global/ipab
          const exportDir = join(root, "exported-skill");
          const exported = await runBuiltCli(
            [
              "--state-dir",
              stateDir,
              "--store-data-dir",
              storeDir,
              "fs",
              "get",
              "ipab/skills/global/ipab",
              "-o",
              exportDir,
              "--json",
            ],
            env,
          );
          expect(exported.code, exported.stderr).toBe(0);
          const exportedJson = JSON.parse(exported.stdout) as {
            cid: string;
            targetCid: string;
          };
          expect(exportedJson.cid).toBe(sourceBuilt.cid);
          expect(exportedJson.targetCid).toBe(sourceBuilt.cid);

          // Byte-equal SKILL.md and references/USAGE.md
          expect(await readFile(join(exportDir, "SKILL.md"))).toEqual(
            await readFile(join(skillSourceDir, "SKILL.md")),
          );
          expect(
            await readFile(join(exportDir, "references", "USAGE.md")),
          ).toEqual(
            await readFile(join(skillSourceDir, "references", "USAGE.md")),
          );

          // 4. All 4 packaged templates render with NO SDK override and match candidate CLI version without installing
          const cliPkg = JSON.parse(
            await readFile(cliPackageJsonPath, "utf8"),
          ) as { version: string };
          for (const selector of seedTemplateNames) {
            const tpl = await seedTemplateSource(selector);
            const rendered = await renderTemplate(
              tpl.tree,
              `sample-${selector}`,
              {},
            );
            const pkgRaw = rendered.get("package.json");
            expect(pkgRaw, `${selector} package.json`).toBeDefined();
            const pkg = JSON.parse(
              typeof pkgRaw === "string"
                ? pkgRaw
                : new TextDecoder("utf-8", { fatal: true }).decode(pkgRaw),
            ) as {
              devDependencies?: Record<string, string>;
              dependencies?: Record<string, string>;
            };
            const cliDep =
              pkg.devDependencies?.["@ipab/cli"] ??
              pkg.dependencies?.["@ipab/cli"];
            expect(cliDep, `${selector} @ipab/cli version`).toBe(
              cliPkg.version,
            );
            expect(rendered.has("node_modules")).toBe(false);
          }

          // Stop the spawned daemon cleanly before cleanup
          await runBuiltCli(
            [
              "--state-dir",
              stateDir,
              "--store-data-dir",
              storeDir,
              "daemon",
              "stop",
            ],
            env,
          );
          await expect(access(join(home, ".agents"))).rejects.toThrow();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);
