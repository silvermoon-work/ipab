import { execFile } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CarReader } from "@ipld/car";
import { openBundle } from "@ipab/bundle";
import { loadCase } from "@ipab/testlab";
import { parseTestCase, testcaseType } from "@ipab/testlab/case";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { stageTemplate } from "../src/template.js";
import { prepareCase } from "../../testcase-viewer/src/server/prepare.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(root, "apps", "cli", "dist", "main.js");
const canonicalType = join(root, "templates", "node", ".bundle-type.yaml");

async function workdir() {
  await mkdir(join(root, ".test-work"), { recursive: true });
  return mkdtemp(join(root, ".test-work", "testcase-template-"));
}

describe("Template staging", { tags: ["unit"] }, () => {
  test("preserves dotfiles and Liquid sources and reuses the standard Template type", async () => {
    const work = await workdir();
    try {
      await stageTemplate(resolve("template"), canonicalType, work);
      expect(await readFile(join(work, ".bundle-type.yaml"))).toEqual(
        await readFile(canonicalType),
      );
      expect(
        await readFile(join(work, "project", ".gitignore"), "utf8"),
      ).toContain("dist/");
      expect(
        await readFile(join(work, "project", "package.json.liquid"), "utf8"),
      ).toContain("{{ name");
      expect(await readdir(work)).not.toContain("node_modules");
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe(
  "Template CAR to Test Case Content Bundle",
  { tags: ["release-e2e"] },
  () => {
    test("renders without installation, builds and loads the same case for parser, viewer and runner", async () => {
      const work = await workdir();
      // Two-level layout intentionally matches test/<name> for shared tooling.
      const project = `${work}-project`;
      try {
        const storeConfig = join(work, "store.json");
        await writeFile(
          storeConfig,
          JSON.stringify({ backend: "local", dataDir: join(work, "blocks") }),
        );
        await promisify(execFile)(
          process.execPath,
          [
            cli,
            "--state-dir",
            join(work, "state"),
            "templates",
            "render",
            resolve("dist", "template.car"),
            "rendered-smoke",
            project,
            "--param",
            'description=Quoted "value" and 中文',
          ],
          {
            cwd: root,
            env: {
              ...process.env,
              TASK_CONTENT_CONFIG: storeConfig,
            },
          },
        );
        const pkg: unknown = JSON.parse(
          await readFile(join(project, "package.json"), "utf8"),
        );
        expect(pkg).toMatchObject({
          name: "@ipab/test-rendered-smoke",
          private: true,
          description: 'Quoted "value" and 中文',
          devDependencies: { "@ipab/testlab": "workspace:*" },
        });
        await expect(access(join(project, "node_modules"))).rejects.toThrow();
        await expect(access(join(project, "dist"))).rejects.toThrow();
        await symlink(
          resolve("node_modules"),
          join(project, "node_modules"),
          "junction",
        );
        await promisify(execFile)(process.execPath, ["scripts/build.mjs"], {
          cwd: project,
        });
        const loaded = await loadCase(join(project, "dist", "case"));
        expect(await parseTestCase(loaded.testcase)).toEqual(loaded.testcase);
        expect(loaded.testcase.title).toBe("rendered-smoke");
        const car = await CarReader.fromBytes(
          await readFile(join(project, "dist", "testcase.car")),
        );
        const [cid] = await car.getRoots();
        if (!cid) throw new Error("Missing CAR root");
        const bundle = await openBundle(cid, {
          resolveCid: async (key) => {
            const block = await car.get(key);
            if (!block) throw new Error(`Missing block ${key.toString()}`);
            return block.bytes;
          },
        });
        expect(bundle.schema.type).toEqual(testcaseType);
        const value: unknown = parse(
          await new Response(
            await bundle.readFile(bundle.manifest.entry),
          ).text(),
        );
        expect(value).toEqual(loaded.testcase);
        const view = await prepareCase(value, {
          signal: new AbortController().signal,
          readFile: (path) => bundle.readFile(path),
        });
        expect(view).toMatchObject({
          testcase: loaded.testcase,
          assertionSource: await readFile(loaded.module, "utf8"),
        });
      } finally {
        await rm(project, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
      }
    }, 30000);
  },
);
