import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeRawCidV1,
  trustedEventSchemas,
} from "@silvermoon-work/silvermoon-core";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const distDir = join(rootDir, "dist");
const builtinsDir = join(distDir, "builtins");
const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");
const ipabCliMain = join(
  dirname(require.resolve("@ipab/cli/package.json")),
  "dist",
  "main.js",
);

function runOrThrow(args, cwd = rootDir) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    shell: false,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Command failed (${result.status}): ${args.join(" ")}\n${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

runOrThrow([tscBin, "--project", "tsconfig.build.json"]);
mkdirSync(builtinsDir, { recursive: true });

const copiedCars = [
  {
    key: "checkRunner",
    source: join(repoRoot, "bundles", "check-viewer", "dist", "app.car"),
    file: "app.check-runner.car",
    localName: ".silvermoon/apps/check",
  },
  {
    key: "projectCheck",
    source: join(repoRoot, "silvermoon", "check-project", "dist", "bundle.car"),
    file: "check.project.car",
    localName: ".silvermoon/checks/project",
  },
  {
    key: "ideaCheck",
    source: join(repoRoot, "silvermoon", "check-idea", "dist", "bundle.car"),
    file: "check.idea.car",
    localName: ".silvermoon/checks/idea",
  },
  {
    key: "commitCheck",
    source: join(repoRoot, "silvermoon", "check-commit", "dist", "bundle.car"),
    file: "check.commit.car",
    localName: ".silvermoon/checks/commit",
  },
];

const builtDirs = [
  {
    key: "ideaTemplate",
    sourceDir: join(repoRoot, "silvermoon", "template-idea"),
    file: "template.idea.car",
    localName: ".silvermoon/templates/idea",
  },
  {
    key: "silvermoonSkill",
    sourceDir: join(repoRoot, "silvermoon", "skill"),
    file: "skill.silvermoon.car",
    localName: ".silvermoon/skills/silvermoon",
  },
];

const manifest = {};
const tempState = mkdtempSync(join(rootDir, ".silvermoon-cli-build-"));
try {
  const stateArgs = ["--state-dir", join(tempState, "state")];

  for (const item of copiedCars) {
    const dest = join(builtinsDir, item.file);
    copyFileSync(item.source, dest);
    const inspected = JSON.parse(
      runOrThrow([
        ipabCliMain,
        ...stateArgs,
        "--json",
        "bundle",
        "inspect",
        dest,
      ]),
    );
    manifest[item.key] = {
      file: item.file,
      cid: inspected.cid,
      localName: item.localName,
    };
  }

  for (const item of builtDirs) {
    const dest = join(builtinsDir, item.file);
    runOrThrow([
      ipabCliMain,
      ...stateArgs,
      "bundle",
      "build",
      item.sourceDir,
      "--output",
      dest,
      "--no-import",
      "--replace",
    ]);
    const inspected = JSON.parse(
      runOrThrow([
        ipabCliMain,
        ...stateArgs,
        "--json",
        "bundle",
        "inspect",
        dest,
      ]),
    );
    manifest[item.key] = {
      file: item.file,
      cid: inspected.cid,
      localName: item.localName,
    };
  }

  const eventSchemas = [];
  for (const entry of trustedEventSchemas()) {
    const computedCid = computeRawCidV1(entry.bytes);
    if (computedCid !== entry.cid) {
      throw new Error(
        `Event schema ${entry.version} CID mismatch: expected ${entry.cid}, computed ${computedCid}`,
      );
    }
    const file = `schema.events.${entry.version}.json`;
    writeFileSync(join(builtinsDir, file), entry.bytes);
    eventSchemas.push({
      version: entry.version,
      file,
      cid: entry.cid,
      localName: entry.localName,
    });
  }
  manifest.eventSchemas = eventSchemas;
  manifest.currentEventSchemaLocalName = ".silvermoon/schemas/events/current";

  writeFileSync(
    join(builtinsDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
} finally {
  rmSync(tempState, { recursive: true, force: true });
}
