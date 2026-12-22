import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));
export const PRE_PUSH_LAUNCHER =
  '#!/bin/sh\nexec sh "$(git rev-parse --show-toplevel)/.githooks/pre-push" "$@"\n';

function createGitRunner(cwd) {
  return (...gitArgs) =>
    execFileSync("git", gitArgs, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
}

function handleSoftOrThrow(soft, logger, message, cause) {
  if (soft) {
    logger.warn(message);
    return;
  }
  throw cause ? new Error(message, { cause }) : new Error(message);
}

export async function installPrePushHook(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const soft = Boolean(options.soft);
  const logger = options.logger ?? console;
  const git = options.gitRunner ?? createGitRunner(root);

  let isWorkTree;
  try {
    isWorkTree = git("rev-parse", "--is-inside-work-tree") === "true";
  } catch (error) {
    handleSoftOrThrow(
      soft,
      logger,
      `Skipping Git hook installation: "${root}" is not a Git working tree or git is unavailable.`,
      error,
    );
    return { status: "skipped", reason: "not-a-git-repo" };
  }

  if (!isWorkTree) {
    handleSoftOrThrow(
      soft,
      logger,
      `Skipping Git hook installation: "${root}" is not a Git working tree.`,
    );
    return { status: "skipped", reason: "not-a-git-repo" };
  }

  let hooksPath;
  try {
    hooksPath = git("config", "--get", "--default", "", "core.hooksPath");
  } catch (error) {
    handleSoftOrThrow(
      soft,
      logger,
      "Skipping Git hook installation: unable to read git core.hooksPath.",
      error,
    );
    return { status: "skipped", reason: "git-config-error" };
  }

  if (hooksPath) {
    handleSoftOrThrow(
      soft,
      logger,
      `core.hooksPath is already configured as "${hooksPath}". Leaving hooks unchanged; integrate .githooks/pre-push into your existing hooks manually.`,
    );
    return { status: "skipped", reason: "custom-hooks-path", hooksPath };
  }

  let hooksDir;
  try {
    hooksDir = git("rev-parse", "--git-path", "hooks");
  } catch (error) {
    handleSoftOrThrow(
      soft,
      logger,
      "Skipping Git hook installation: unable to locate git hooks directory.",
      error,
    );
    return { status: "skipped", reason: "not-a-git-repo" };
  }

  const destination = resolve(root, hooksDir, "pre-push");
  await mkdir(dirname(destination), { recursive: true });
  try {
    await writeFile(destination, PRE_PUSH_LAUNCHER, {
      flag: "wx",
      mode: 0o755,
    });
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "EEXIST"
    ) {
      throw error;
    }
    if ((await readFile(destination, "utf8")) !== PRE_PUSH_LAUNCHER) {
      handleSoftOrThrow(
        soft,
        logger,
        `An existing pre-push hook was left unchanged at "${destination}". Integrate .githooks/pre-push into it manually.`,
        error,
      );
      return { status: "skipped", reason: "existing-hook", destination };
    }
  }
  await chmod(destination, 0o755);
  logger.log(`Installed pre-push hook at ${destination}`);
  return { status: "installed", destination };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(
      "Usage: pnpm install-hooks [--soft]\n\nInstall the repository pre-push check without replacing existing hooks.\nPass --soft to warn and exit 0 when hooks conflict or Git is unavailable.",
    );
    return;
  }
  if (args.length === 1 && args[0] === "--soft") {
    await installPrePushHook({ soft: true });
    return;
  }
  if (args.length > 0) {
    console.error(
      "Unexpected arguments. Run pnpm install-hooks --help for usage.",
    );
    process.exitCode = 1;
    return;
  }
  await installPrePushHook({ soft: false });
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  await main();
}
