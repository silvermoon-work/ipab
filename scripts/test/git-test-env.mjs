import { execFileSync } from "node:child_process";
import { dirname } from "node:path";

export const GIT_ENV_VARS_TO_STRIP = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
];

const GIT_CONFIG_ENTRY_PATTERN = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

export function createCleanGitEnv(ceilingDir, baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of GIT_ENV_VARS_TO_STRIP) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (GIT_CONFIG_ENTRY_PATTERN.test(key)) {
      delete env[key];
    }
  }
  if (ceilingDir) {
    env.GIT_CEILING_DIRECTORIES = ceilingDir;
  } else {
    delete env.GIT_CEILING_DIRECTORIES;
  }
  return env;
}

export function createIsolatedGitRunner(ceilingDir, baseEnv = process.env) {
  const env = createCleanGitEnv(ceilingDir, baseEnv);
  return (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1_048_576,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
}

export function createBoundIsolatedGitRunner(
  cwd,
  ceilingDir = dirname(cwd),
  baseEnv = process.env,
) {
  const runner = createIsolatedGitRunner(ceilingDir, baseEnv);
  return (...args) => runner(cwd, ...args);
}
