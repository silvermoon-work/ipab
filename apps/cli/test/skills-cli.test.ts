import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentInfo } from "skills";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { stringify } from "yaml";
import { help, parse, runCli } from "../src/cli.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { daemonClientEndpoint } from "../src/daemon.js";
import { readBundleFiles } from "../src/get.js";
import { isProcessAlive } from "../src/process-kill.js";
import { skillType } from "../src/skill-definition.js";
import {
  expectedFilesFromEntries,
  manageSkills,
  parseSkillsLedger,
  requireSkillsNode,
  type SkillsPort,
} from "../src/skills.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import { IpfsStore } from "@ipab/ipfs-store";
import { importFiles } from "./helpers.js";

const NOTE_TYPE: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
  },
};

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      out: (text: string) => out.push(text),
      err: (text: string) => err.push(text),
      tty: false,
      confirm: () => Promise.resolve(false),
    },
    get stdout() {
      return out.join("\n");
    },
    get stderr() {
      return err.join("\n");
    },
  };
}

async function writeBundleDir(
  dir: string,
  files: Record<string, string>,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    await writeFile(target, content, "utf8");
  }
}

async function writeCarFile(
  path: string,
  files: Record<string, string>,
): Promise<string> {
  const encoded = await encodeBundleCar(
    memoryTree(
      new Map(
        Object.entries(files).map(([name, content]) => [
          name,
          new TextEncoder().encode(content),
        ]),
      ),
    ),
  );
  try {
    const chunks: Uint8Array[] = [];
    for await (const chunk of streamChunks(encoded.stream)) chunks.push(chunk);
    await writeFile(path, Buffer.concat(chunks));
    return encoded.cid.toString();
  } finally {
    await encoded.close();
  }
}

describe(
  "Skills CLI grammar and end-to-end commands",
  { tags: ["unit"] },
  () => {
    const cleanupDirs: string[] = [];

    afterEach(async () => {
      vi.unstubAllEnvs();
      while (cleanupDirs.length) {
        const dir = cleanupDirs.pop()!;
        await rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });

    const tempWork = async () => {
      const dir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-skills-cli-"),
      );
      cleanupDirs.push(dir);
      return dir;
    };

    it("TC-L1: parses skill grammar, validates arguments (exit code 2), and exposes discoverable help", async () => {
      const schemaCid = (await encodeSchema(NOTE_TYPE)).cid.toString();

      expect(
        parse([
          "skill",
          "sync",
          "ipab/skills/global/ipab",
          "--swarm",
          "work",
          "--json",
          "--agent",
          "github-copilot",
          "--agent",
          "claude-code",
          "--dry-run",
          "--replace",
          "--yes",
          "--no-refresh",
        ]),
      ).toMatchObject({
        path: "skill sync",
        flags: { json: true, swarm: "work" },
        positional: ["ipab/skills/global/ipab"],
        agents: ["github-copilot", "claude-code"],
        options: {
          "dry-run": true,
          replace: true,
          yes: true,
          "no-refresh": true,
        },
      });
      expect(parse(["skill", "list", "--refresh"])).toMatchObject({
        path: "skill list",
        options: { refresh: true },
      });
      expect(
        parse([
          "skill",
          "set",
          "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          "--global",
          "--schema",
          schemaCid,
          "--replace",
        ]),
      ).toMatchObject({
        path: "skill set",
        schemas: [schemaCid],
        options: { global: true, replace: true },
      });
      expect(
        parse(["skill", "rm", "my-skill", "--schema", schemaCid]),
      ).toMatchObject({
        path: "skill rm",
        positional: ["my-skill"],
        schemas: [schemaCid],
      });
      expect(
        parse(["skill", "resolve", schemaCid, "--no-refresh"]),
      ).toMatchObject({
        path: "skill resolve",
        positional: [schemaCid],
        options: { "no-refresh": true },
      });

      for (const args of [
        ["skill", "sync", "--all"],
        ["skill", "sync", "--agent"],
        ["skill", "list", "unexpected"],
        ["skill", "list", "--agent", "github-copilot"],
        ["skill", "list", "--replace"],
        ["skill", "sync", "--replace", "--replace"],
        ["skill", "list", "--swarm", "one", "--swarm", "two"],
        ["skill", "list", "--refresh", "--no-refresh"],
        [
          "skill",
          "set",
          "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        ],
        ["skill", "rm"],
        ["skill", "rm", "a", "b"],
        ["skill", "rm", "Bad_Name"],
        [
          "skill",
          "set",
          "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          "--schema",
          "not-a-cid",
        ],
        ["skill", "resolve"],
        ["skill", "resolve", schemaCid, "extra"],
        ["skill", "resolve", schemaCid, "--refresh", "--no-refresh"],
      ])
        expect(() => parse(args)).toThrow(
          expect.objectContaining({
            exitCode: 2,
            code: "INVALID_ARGUMENT",
            phase: "arguments",
          }),
        );

      expect(help()).toContain("skill");
      const groupHelp = help("skill");
      for (const sub of ["list", "resolve", "set", "rm", "sync"])
        expect(groupHelp).toContain(sub);
      expect(help("skill sync")).toContain("--dry-run");
      expect(help("skill sync")).toContain("--replace");
      expect(help("skill resolve")).toContain("SCHEMA_OR_CONTENT");
      expect(help("skill set")).toContain("--replace");
      expect(help("skill rm")).toContain("--schema");
    });

    it(
      "TC-L2..L5: runs skills set/show/remove/list end-to-end on local Swarm across CID, URI, CAR, directory and error cases",
      { timeout: 60_000 },
      async () => {
        const dir = await tempWork();
        const stateDir = join(dir, "state");
        const home = join(dir, "home");
        const localAppData = join(dir, "localappdata");
        const xdgDataHome = join(dir, "xdg-data");
        const contentConfig = join(dir, "content-config.json");
        await mkdir(home, { recursive: true });
        await writeFile(
          contentConfig,
          JSON.stringify({ backend: "local", dataDir: join(dir, "blocks") }),
        );
        vi.stubEnv("TASK_CONTENT_CONFIG", contentConfig);
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          LOCALAPPDATA: localAppData,
          XDG_DATA_HOME: xdgDataHome,
          TASK_CONTENT_CONFIG: contentConfig,
        };

        const noteSchemaCid = (await encodeSchema(NOTE_TYPE)).cid.toString();
        const unmappedSchemaCid = (
          await encodeSchema({
            contentType: "application/json",
            schema: {
              type: "object",
              properties: { unmapped: { type: "boolean" } },
            },
          })
        ).cid.toString();

        // Create Skill A as a local .car, Skill B as an assembled Bundle directory, and a bare SKILL.md directory
        const skillAFiles = {
          ".bundle.yaml": stringify({
            title: "doc-helper",
            type: ".bundle-type.yaml",
            entry: "SKILL.md",
          }),
          ".bundle-type.yaml": stringify(skillType),
          "SKILL.md":
            "---\nname: doc-helper\ndescription: Helps with structured notes\n---\n\n# Doc Helper\n",
        };
        const skillACar = join(dir, "doc-helper.car");
        const skillACid = await writeCarFile(skillACar, skillAFiles);

        const skillBDir = join(dir, "skill-b");
        await writeBundleDir(skillBDir, {
          ".bundle.yaml": stringify({
            title: "doc-helper-v2",
            type: ".bundle-type.yaml",
            entry: "SKILL.md",
          }),
          ".bundle-type.yaml": stringify(skillType),
          "SKILL.md":
            "---\nname: doc-helper\ndescription: Updated helper description\n---\n\n# Doc Helper v2\n",
        });

        const bareDir = join(dir, "bare-skill");
        await writeBundleDir(bareDir, {
          "SKILL.md":
            "---\nname: bare\ndescription: Bare skill\n---\n\n# Bare\n",
        });

        // Reject bare SKILL.md directory without .bundle.yaml
        const bareRes = captureIo();
        const bareCode = await runCli(
          ["--state-dir", stateDir, "skill", "set", bareDir, "--global"],
          bareRes.io,
          env,
        );
        expect(bareCode).toBe(1);

        // TC-L2: set from local .car with --global and --schema
        const setRes = captureIo();
        const setCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "set",
            skillACar,
            "--global",
            "--schema",
            noteSchemaCid,
            "--json",
          ],
          setRes.io,
          env,
        );
        expect(setCode, setRes.stderr).toBe(0);
        const setJson = JSON.parse(setRes.stdout) as {
          cid: string;
          identity: string;
          description: string;
          changed: boolean;
          headCid: string;
          targets: { scope: string; name: string; changed: boolean }[];
        };
        expect(setJson).toMatchObject({
          cid: skillACid,
          identity: "doc-helper",
          description: "Helps with structured notes",
          changed: true,
        });
        expect(setJson.targets).toHaveLength(2);

        // Idempotent repeat outputs Unchanged
        const noopRes = captureIo();
        const noopCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "set",
            skillACid,
            "--global",
            "--schema",
            noteSchemaCid,
          ],
          noopRes.io,
          env,
        );
        expect(noopCode, noopRes.stderr).toBe(0);
        expect(noopRes.stdout).toContain(
          `Unchanged: doc-helper (${skillACid})`,
        );

        // Conflict from assembled Skill directory without --replace exits with code 3
        const conflictRes = captureIo();
        const conflictCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "set",
            skillBDir,
            "--schema",
            noteSchemaCid,
          ],
          conflictRes.io,
          env,
        );
        expect(conflictCode).toBe(3);

        // Overwrite with --replace from assembled Skill directory
        const replaceRes = captureIo();
        const replaceCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "set",
            skillBDir,
            "--schema",
            noteSchemaCid,
            "--replace",
          ],
          replaceRes.io,
          env,
        );
        expect(replaceCode, replaceRes.stderr).toBe(0);
        expect(replaceRes.stdout).toContain("Skill: doc-helper");
        expect(replaceRes.stdout).toContain("(updated)");

        // TC-L4: skill resolve by exact schemaCid, local content .car, Swarm URI, content CID, and unmapped schemaCid
        const showSchemaRes = captureIo();
        const showSchemaCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "resolve",
            noteSchemaCid,
            "--json",
          ],
          showSchemaRes.io,
          env,
        );
        expect(showSchemaCode, showSchemaRes.stderr).toBe(0);
        expect(JSON.parse(showSchemaRes.stdout)).toMatchObject({
          schemaCid: noteSchemaCid,
          resolvedFrom: "schema",
          identity: "doc-helper",
          description: "Updated helper description",
        });

        // Local content .car
        const noteCar = join(dir, "note.car");
        const noteCid = await writeCarFile(noteCar, {
          ".bundle.yaml": stringify({
            title: "Sample Note",
            type: ".bundle-type.yaml",
            entry: "data.json",
          }),
          ".bundle-type.yaml": stringify(NOTE_TYPE),
          "data.json": JSON.stringify({ text: "hello" }),
        });
        const showLocalRes = captureIo();
        const showLocalCode = await runCli(
          ["--state-dir", stateDir, "skill", "resolve", noteCar, "--json"],
          showLocalRes.io,
          env,
        );
        expect(showLocalCode, showLocalRes.stderr).toBe(0);
        expect(JSON.parse(showLocalRes.stdout)).toMatchObject({
          schemaCid: noteSchemaCid,
          resolvedFrom: "local",
          contentCid: noteCid,
          identity: "doc-helper",
        });

        // Bind content Bundle directly to local Swarm and resolve by Swarm URI and by content CID
        const pubRes = captureIo();
        const pubCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "fs",
            "set",
            "docs/note",
            "--source",
            noteCar,
          ],
          pubRes.io,
          env,
        );
        expect(pubCode, pubRes.stderr).toBe(0);

        const showUriRes = captureIo();
        const showUriCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "resolve",
            "ipab://local/docs/note",
            "--json",
          ],
          showUriRes.io,
          env,
        );
        expect(showUriCode, showUriRes.stderr).toBe(0);
        expect(JSON.parse(showUriRes.stdout)).toMatchObject({
          schemaCid: noteSchemaCid,
          resolvedFrom: "uri",
          contentCid: noteCid,
          reference: "ipab://local/docs/note",
          identity: "doc-helper",
        });

        const showCidRes = captureIo();
        const showCidCode = await runCli(
          ["--state-dir", stateDir, "skill", "resolve", noteCid, "--json"],
          showCidRes.io,
          env,
        );
        expect(showCidCode, showCidRes.stderr).toBe(0);
        expect(JSON.parse(showCidRes.stdout)).toMatchObject({
          schemaCid: noteSchemaCid,
          resolvedFrom: "content",
          contentCid: noteCid,
          identity: "doc-helper",
        });

        // Unassociated schema returns exit code 1 (SKILL_NOT_FOUND)
        const unmappedRes = captureIo();
        const unmappedCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "resolve",
            unmappedSchemaCid,
            "--json",
          ],
          unmappedRes.io,
          env,
        );
        expect(unmappedCode).toBe(1);
        expect(unmappedRes.stderr).toContain(
          `No Skill associated with Schema ${unmappedSchemaCid}`,
        );

        // TC-L5: skill list shows dual tables & typeSkills + description in --json
        const listTextRes = captureIo();
        const listTextCode = await runCli(
          ["--state-dir", stateDir, "skill", "list"],
          listTextRes.io,
          env,
        );
        expect(listTextCode, listTextRes.stderr).toBe(0);
        expect(listTextRes.stdout).toContain("ipab/skills/global/doc-helper");
        expect(listTextRes.stdout).toContain("Type Skills:");
        expect(listTextRes.stdout).toContain(noteSchemaCid);

        const listJsonRes = captureIo();
        const listJsonCode = await runCli(
          ["--state-dir", stateDir, "skill", "list", "--json"],
          listJsonRes.io,
          env,
        );
        expect(listJsonCode, listJsonRes.stderr).toBe(0);
        const listJson = JSON.parse(listJsonRes.stdout) as {
          items: { name: string; description: string }[];
          typeSkills: {
            schemaCid: string;
            identity: string;
            description: string;
          }[];
        };
        expect(
          listJson.items.find((i) => i.name === "ipab/skills/global/doc-helper")
            ?.description,
        ).toBe("Helps with structured notes");
        expect(listJson.typeSkills).toEqual([
          expect.objectContaining({
            schemaCid: noteSchemaCid,
            identity: "doc-helper",
            description: "Updated helper description",
          }),
        ]);

        // TC-L3: skill rm removes both targets atomically and errors with SKILL_NOT_FOUND on repeat
        const remRes = captureIo();
        const remCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "rm",
            "doc-helper",
            "--schema",
            noteSchemaCid,
          ],
          remRes.io,
          env,
        );
        expect(remCode, remRes.stderr).toBe(0);
        expect(remRes.stdout).toContain("Removed 2 Skill association(s)");

        const remAgainRes = captureIo();
        const remAgainCode = await runCli(
          [
            "--state-dir",
            stateDir,
            "skill",
            "rm",
            "--schema",
            noteSchemaCid,
            "--json",
          ],
          remAgainRes.io,
          env,
        );
        expect(remAgainCode).toBe(1);
        expect(remAgainRes.stderr).toContain("Skill target(s) not found:");
      },
    );

    it("readBundleFiles streams validated Skill Bundle files in memory for expectedFilesFromEntries without disk writes", async () => {
      const work = await tempWork();
      const store = new IpfsStore({
        backend: "local",
        dataDir: join(work, "store"),
      });
      try {
        const bundleCid = await importFiles(store, {
          ".bundle.yaml": stringify({
            title: "Demo Skill",
            description: "Demo",
            entry: "SKILL.md",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": stringify(skillType),
          "SKILL.md": "---\nname: demo-skill\ndescription: Demo\n---\nBody\n",
          "references/USAGE.md": "# Usage\n",
          "metadata.json": '{"excluded":true}\n',
        });
        const files = await readBundleFiles(store, bundleCid);
        const fingerprint = await expectedFilesFromEntries(files);
        expect(Object.keys(fingerprint).sort()).toEqual([
          ".bundle-type.yaml",
          ".bundle.yaml",
          "SKILL.md",
          "references/",
          "references/USAGE.md",
        ]);
        expect(fingerprint["references/"]).toBe("directory");
        expect(fingerprint["SKILL.md"]).toMatch(/^[a-f0-9]{64}$/);
      } finally {
        await store.close();
      }
    });
  },
);

describe(
  "BUG-006: real daemon skill sync --dry-run HOME immutability",
  { tags: ["release-e2e"] },
  () => {
    const distMainPath = fileURLToPath(
      new URL("../dist/main.js", import.meta.url),
    );

    function runBuiltCli(
      args: string[],
      env: NodeJS.ProcessEnv,
      timeoutMs = 75_000,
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
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill("SIGKILL");
          reject(new Error(`Built CLI timed out: ${args.join(" ")}`));
        }, timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
        child.once("error", (cause) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(cause);
        });
        child.once("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          accept({
            code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          });
        });
      });
    }

    async function snapshotHome(
      base: string,
    ): Promise<Array<{ rel: string; kind: "dir" | "file"; b64?: string }>> {
      const entries: Array<{
        rel: string;
        kind: "dir" | "file";
        b64?: string;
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
              b64: (await readFile(full)).toString("base64"),
            });
          }
        }
      };
      await walk(base, "");
      return entries;
    }

    it(
      "keeps completely empty private HOME/USERPROFILE/APPDATA/LOCALAPPDATA untouched (zero entries including AppData) across cold seed, skill list, skill sync --dry-run, repeats, and preexisting ledger/lock",
      { timeout: 120_000 },
      async () => {
        const work = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-bug006-e2e-"),
        );
        const home = join(work, "home");
        const stateDir = join(work, "state");
        const storeDir = join(work, "store");
        await mkdir(home, { recursive: true, mode: 0o700 });
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          APPDATA: join(home, "AppData", "Roaming"),
          LOCALAPPDATA: join(home, "AppData", "Local"),
          IPAB_DAEMON_IDLE_TIMEOUT_MS: "60000",
        };
        delete env.VITEST;

        const baseArgs = [
          "--state-dir",
          stateDir,
          "--store-data-dir",
          storeDir,
        ];
        try {
          // Initialize local seeds first via swarm list (NOT skill list!).
          const initRes = await runBuiltCli(
            [...baseArgs, "swarm", "list", "--json"],
            env,
          );
          expect(initRes.code, initRes.stderr).toBe(0);

          // Strict empty-HOME check: zero entries (no AppData, no .ipab, no .agents).
          expect(await snapshotHome(home)).toEqual([]);

          // First skill command is skill sync --dry-run --json on completely empty HOME.
          const dry1 = await runBuiltCli(
            [...baseArgs, "skill", "sync", "--dry-run", "--json"],
            env,
          );
          expect(dry1.code, dry1.stderr).toBe(0);
          const dry1Json = JSON.parse(dry1.stdout) as {
            dryRun: boolean;
            results: unknown[];
            ok: boolean;
            items: Array<{ identity: string }>;
          };
          expect(dry1Json.dryRun).toBe(true);
          expect(dry1Json.results).toEqual([]);
          expect(dry1Json.ok).toBe(true);
          expect(dry1Json.items.some((item) => item.identity === "ipab")).toBe(
            true,
          );
          expect(dry1.stderr).toContain("Official installer:");
          expect(await snapshotHome(home)).toEqual([]);

          // skill list --json on completely empty HOME must also create zero entries.
          const list1 = await runBuiltCli(
            [...baseArgs, "skill", "list", "--json"],
            env,
          );
          expect(list1.code, list1.stderr).toBe(0);
          const list1Json = JSON.parse(list1.stdout) as {
            items: Array<{ identity: string }>;
          };
          expect(list1Json.items.some((item) => item.identity === "ipab")).toBe(
            true,
          );
          expect(await snapshotHome(home)).toEqual([]);

          // Repeat both dry-run and list: HOME must remain strictly empty [].
          const dry2 = await runBuiltCli(
            [...baseArgs, "skill", "sync", "--dry-run", "--json"],
            env,
          );
          expect(dry2.code, dry2.stderr).toBe(0);
          expect(await snapshotHome(home)).toEqual([]);

          const list2 = await runBuiltCli(
            [...baseArgs, "skill", "list", "--json"],
            env,
          );
          expect(list2.code, list2.stderr).toBe(0);
          expect(await snapshotHome(home)).toEqual([]);

          // With preexisting protected ledger & lock file bytes, dry-run and list must leave bytes identical.
          const dotIpab = await privateDirectory(home, ".ipab");
          const skillsDir = await privateDirectory(dotIpab, "skills");
          await writePrivate(skillsDir, "installations.json", {
            v: 1,
            installations: {},
          });
          await writeFile(join(skillsDir, "operation.sqlite"), "sentinel-lock");
          const beforeExisting = await snapshotHome(home);

          const dry3 = await runBuiltCli(
            [...baseArgs, "skill", "sync", "--dry-run", "--json"],
            env,
          );
          expect(dry3.code, dry3.stderr).toBe(0);
          expect(await snapshotHome(home)).toEqual(beforeExisting);

          const list3 = await runBuiltCli(
            [...baseArgs, "skill", "list", "--json"],
            env,
          );
          expect(list3.code, list3.stderr).toBe(0);
          expect(await snapshotHome(home)).toEqual(beforeExisting);

          const stopRes = await runBuiltCli(
            ["--state-dir", stateDir, "daemon", "stop", "--force", "--json"],
            env,
          );
          expect(stopRes.code, stopRes.stderr).toBe(0);
        } finally {
          const live = await daemonClientEndpoint(stateDir).catch(() => null);
          if (live) {
            await runBuiltCli(
              ["--state-dir", stateDir, "daemon", "stop", "--force", "--json"],
              env,
            ).catch(() => {});
            if (isProcessAlive(live.pid)) {
              try {
                process.kill(live.pid, "SIGTERM");
              } catch {
                // Best effort.
              }
            }
          }
          await rm(work, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "BUG-034: real unmocked local Swarm manageSkills preserves installer failure diagnostics and recovers on retry, and real official CLI skill sync installs/protects/replaces end-to-end",
      { timeout: 120_000 },
      async () => {
        const work = resolve(
          ".test-work",
          `bug034-official-cli-${randomUUID()}`,
        );
        const home = join(work, "home");
        const stateDir = join(work, "state");
        const storeDir = join(work, "store");
        await mkdir(home, { recursive: true, mode: 0o700 });

        // Part 1: Real unmocked State + IpfsStore + local Swarm manageSkills with injected 2-agent fault.
        const store = new IpfsStore({ backend: "local", dataDir: storeDir });
        try {
          const supportedAgents: AgentInfo[] = [
            {
              id: "qa-first",
              name: "QA First",
              projectSkillsDir: ".qa-first/skills",
              globalSkillsDir: join(home, ".qa-first", "skills"),
              universal: false,
            },
            {
              id: "qa-second",
              name: "QA Second",
              projectSkillsDir: ".qa-second/skills",
              globalSkillsDir: join(home, ".qa-second", "skills"),
              universal: false,
            },
          ];
          let failMode: "oauth" | "encoded-url" | null = "oauth";
          const calls: string[] = [];
          const faultPort: SkillsPort = {
            home,
            catalog: () =>
              Promise.resolve({
                supported: supportedAgents,
                detected: supportedAgents,
              }),
            install: async (src, identity, id) => {
              calls.push(id);
              if (id === "qa-second" && failMode === "oauth") {
                return {
                  code: 1,
                  stdout: "",
                  stderr:
                    "QA partial failure after first agent client_secret=QA_OAUTH_CLIENT_SECRET",
                };
              }
              if (id === "qa-second" && failMode === "encoded-url") {
                return {
                  code: 1,
                  stdout: "",
                  stderr:
                    "QA partial failure after first agent HTTPS://example.test/pkg?%74oken=QA_ENCODED_QUERY_SECRET&keep=ok#access%5Ftoken=QA_ENCODED_FRAGMENT_SECRET",
                };
              }
              const info = supportedAgents.find((a) => a.id === id)!;
              const dest = join(info.globalSkillsDir!, identity);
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
            },
          };
          const syncOpts = {
            sync: true,
            names: ["ipab"],
            agents: ["qa-first", "qa-second"],
            overrideExisting: false,
            dryRun: false,
            yes: true,
            tty: false,
            confirm: () => Promise.resolve(false),
            preview: () => {},
          };
          const first = await manageSkills(
            {
              stateDir,
              env: { ...process.env, HOME: home, USERPROFILE: home },
              store,
            },
            LOCAL_SWARM_URL,
            syncOpts,
            faultPort,
          );
          expect(first.ok).toBe(false);
          expect(
            first.results.map((entry) => [entry.agent, entry.status]),
          ).toEqual([
            ["qa-first", "installed"],
            ["qa-second", "failed"],
          ]);
          expect(first.results[1]?.error).toContain("exit 1");
          expect(first.results[1]?.error).toContain(
            "QA partial failure after first agent",
          );
          expect(first.results[1]?.error).not.toContain(
            "QA_OAUTH_CLIENT_SECRET",
          );
          expect(first.results[1]?.error).not.toContain(
            "Unexpected end of JSON input",
          );

          failMode = "encoded-url";
          const secondFail = await manageSkills(
            {
              stateDir,
              env: { ...process.env, HOME: home, USERPROFILE: home },
              store,
            },
            LOCAL_SWARM_URL,
            syncOpts,
            faultPort,
          );
          expect(secondFail.ok).toBe(false);
          expect(
            secondFail.results.map((entry) => [entry.agent, entry.status]),
          ).toEqual([["qa-second", "failed"]]);
          expect(secondFail.results[0]?.error).toContain("exit 1");
          expect(secondFail.results[0]?.error).toContain(
            "QA partial failure after first agent",
          );
          expect(secondFail.results[0]?.error).not.toContain(
            "QA_ENCODED_QUERY_SECRET",
          );
          expect(secondFail.results[0]?.error).not.toContain(
            "QA_ENCODED_FRAGMENT_SECRET",
          );

          failMode = null;
          const retry = await manageSkills(
            {
              stateDir,
              env: { ...process.env, HOME: home, USERPROFILE: home },
              store,
            },
            LOCAL_SWARM_URL,
            syncOpts,
            faultPort,
          );
          expect(retry.ok).toBe(true);
          expect(
            retry.results.map((entry) => [entry.agent, entry.status]),
          ).toEqual([["qa-second", "installed"]]);
          expect(calls).toEqual([
            "qa-first",
            "qa-second",
            "qa-second",
            "qa-second",
          ]);
        } finally {
          await store.close();
        }

        // Part 2: Real official skills@1.9.1 CLI invocation via built dist/main.js with isolated HOME & offline npm config.
        let runtimeSupported = true;
        try {
          requireSkillsNode();
        } catch {
          runtimeSupported = false;
        }
        if (!runtimeSupported) {
          await rm(work, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
          return;
        }

        const cliHome = join(work, "cli-home");
        const cliStateDir = join(work, "cli-state");
        const cliStoreDir = join(work, "cli-store");
        const tempDir = join(work, "temp");
        await mkdir(cliHome, { recursive: true, mode: 0o700 });
        await mkdir(tempDir, { recursive: true });
        await writeFile(join(work, "npm-userconfig"), "");
        await writeFile(join(work, "npm-globalconfig"), "");

        let mainEntry = distMainPath;
        if (process.platform === "win32") {
          const cli = fileURLToPath(import.meta.resolve("skills/bin/cli.mjs"));
          const bin = join(work, "node_modules", ".bin");
          await mkdir(bin, { recursive: true });
          await writeFile(
            join(work, "package.json"),
            JSON.stringify({ private: true, type: "module" }),
          );
          await symlink(
            dirname(dirname(cli)),
            join(work, "node_modules", "skills"),
            "junction",
          );
          const quote = (p: string): string => `"${p.replaceAll("%", "%%")}"`;
          await writeFile(
            join(bin, "skills.cmd"),
            `@echo off\r\n@${quote(process.execPath)} ${quote(cli)} %*\r\n`,
          );
          await cp(new URL("../dist", import.meta.url), join(work, "dist"), {
            recursive: true,
          });
          mainEntry = join(work, "dist", "main.js");
        }

        const cliEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: cliHome,
          USERPROFILE: cliHome,
          APPDATA: join(cliHome, "AppData", "Roaming"),
          LOCALAPPDATA: join(cliHome, "AppData", "Local"),
          XDG_CONFIG_HOME: join(cliHome, ".config"),
          XDG_DATA_HOME: join(cliHome, ".local", "share"),
          XDG_CACHE_HOME: join(cliHome, ".cache"),
          CLAUDE_CONFIG_DIR: join(cliHome, ".claude"),
          TEMP: tempDir,
          TMP: tempDir,
          TMPDIR: tempDir,
          DISABLE_TELEMETRY: "1",
          DO_NOT_TRACK: "1",
          IPAB_DAEMON_IDLE_TIMEOUT_MS: "60000",
        };
        delete cliEnv.VITEST;
        for (const [key, value] of Object.entries({
          cache: join(work, "npm-cache"),
          userconfig: join(work, "npm-userconfig"),
          globalconfig: join(work, "npm-globalconfig"),
          prefix: join(work, "npm-prefix"),
          offline: "true",
          ignore_scripts: "true",
          audit: "false",
          fund: "false",
        })) {
          cliEnv[`npm_config_${key}`] = value;
          cliEnv[`NPM_CONFIG_${key.toUpperCase()}`] = value;
        }

        const runIsolatedCli = (args: string[]) =>
          new Promise<{ code: number | null; stdout: string; stderr: string }>(
            (accept, reject) => {
              const child = spawn(process.execPath, [mainEntry, ...args], {
                env: cliEnv,
                shell: false,
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
              });
              const out: Buffer[] = [];
              const err: Buffer[] = [];
              let settled = false;
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                child.kill("SIGKILL");
                reject(new Error(`Isolated CLI timed out: ${args.join(" ")}`));
              }, 90_000);
              child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
              child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
              child.once("error", (cause) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(cause);
              });
              child.once("close", (code) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                accept({
                  code,
                  stdout: Buffer.concat(out).toString("utf8"),
                  stderr: Buffer.concat(err).toString("utf8"),
                });
              });
            },
          );

        const baseArgs = [
          "--state-dir",
          cliStateDir,
          "--store-data-dir",
          cliStoreDir,
        ];
        try {
          const syncRes = await runIsolatedCli([
            ...baseArgs,
            "skill",
            "sync",
            "ipab",
            "--agent",
            "github-copilot",
            "--yes",
            "--json",
          ]);
          expect(syncRes.code, syncRes.stderr).toBe(0);
          const syncJson = JSON.parse(syncRes.stdout) as {
            ok: boolean;
            results: Array<{ agent: string; status: string; path: string }>;
          };
          expect(syncJson.ok).toBe(true);
          expect(syncJson.results).toEqual([
            expect.objectContaining({
              agent: "github-copilot",
              status: "installed",
            }),
          ]);
          const installedSkillMd = join(
            cliHome,
            ".agents",
            "skills",
            "ipab",
            "SKILL.md",
          );
          const originalContent = await readFile(installedSkillMd, "utf8");
          expect(originalContent).toContain("name: ipab");

          // Verify ledger persisted cleanly with zero pending attribution.
          const persisted = parseSkillsLedger(
            JSON.parse(
              await readFile(
                join(cliHome, ".ipab", "skills", "installations.json"),
                "utf8",
              ),
            ) as unknown,
          );
          expect(Object.values(persisted.installations)).toHaveLength(1);
          expect(
            Object.values(persisted.installations)[0]?.pending,
          ).toBeUndefined();

          // Local edit is protected even with --yes, and restored only with explicit --replace --yes.
          await writeFile(installedSkillMd, "local edit", "utf8");
          const blockedRes = await runIsolatedCli([
            ...baseArgs,
            "skill",
            "sync",
            "ipab",
            "--agent",
            "github-copilot",
            "--yes",
            "--json",
          ]);
          expect(blockedRes.code).toBe(1);
          expect(await readFile(installedSkillMd, "utf8")).toBe("local edit");

          const replaceRes = await runIsolatedCli([
            ...baseArgs,
            "skill",
            "sync",
            "ipab",
            "--agent",
            "github-copilot",
            "--replace",
            "--yes",
            "--json",
          ]);
          expect(replaceRes.code, replaceRes.stderr).toBe(0);
          expect(await readFile(installedSkillMd, "utf8")).toBe(
            originalContent,
          );

          const stopRes = await runIsolatedCli([
            "--state-dir",
            cliStateDir,
            "daemon",
            "stop",
            "--force",
            "--json",
          ]);
          expect(stopRes.code, stopRes.stderr).toBe(0);
        } finally {
          const live = await daemonClientEndpoint(cliStateDir).catch(
            () => null,
          );
          if (live) {
            await runIsolatedCli([
              "--state-dir",
              cliStateDir,
              "daemon",
              "stop",
              "--force",
              "--json",
            ]).catch(() => {});
            if (isProcessAlive(live.pid)) {
              try {
                process.kill(live.pid, "SIGTERM");
              } catch {
                // Best effort.
              }
            }
          }
          await rm(work, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );
  },
);
