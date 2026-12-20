import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function parseArgs(argv) {
  let suite = "";
  let scenario = "";
  const passthrough = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--suite") {
      suite = argv[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--suite=")) {
      suite = arg.slice("--suite=".length);
    } else if (arg === "--scenario") {
      scenario = argv[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--scenario=")) {
      scenario = arg.slice("--scenario=".length);
    } else {
      passthrough.push(arg);
    }
  }

  return { suite, scenario, passthrough };
}

const { suite, scenario, passthrough } = parseArgs(process.argv.slice(2));

const env = { ...process.env };
if (suite) {
  env.IPAB_SCENARIO_SUITE = suite;
} else {
  delete env.IPAB_SCENARIO_SUITE;
}
if (scenario) {
  env.IPAB_SCENARIO_ID = scenario;
} else {
  delete env.IPAB_SCENARIO_ID;
}

const vitestBin = path.join(REPO_ROOT, "node_modules/vitest/vitest.mjs");
const configPath = path.join(REPO_ROOT, "scenarios/vitest.scenarios.config.ts");

const result = spawnSync(
  process.execPath,
  [vitestBin, "run", "--config", configPath, ...passthrough],
  {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
    windowsHide: true,
  },
);

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
