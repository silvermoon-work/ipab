import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { stringify } from "yaml";
import { help, parse, runCli } from "../src/cli.js";
import { skillType } from "../src/skill-definition.js";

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
  },
);
