import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);

if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
  console.log(
    "Usage: pnpm install-hooks\n\nInstall the repository pre-push check without replacing existing hooks.",
  );
} else if (args.length > 0) {
  console.error(
    "Unexpected arguments. Run pnpm install-hooks --help for usage.",
  );
  process.exitCode = 1;
} else {
  const git = (...gitArgs) =>
    execFileSync("git", gitArgs, { cwd: root, encoding: "utf8" }).trim();
  const hooksPath = git("config", "--get", "--default", "", "core.hooksPath");
  if (hooksPath) {
    throw new Error(
      `core.hooksPath is already configured as "${hooksPath}". Integrate .githooks/pre-push into your existing hooks instead.`,
    );
  }

  const destination = resolve(
    root,
    git("rev-parse", "--git-path", "hooks"),
    "pre-push",
  );
  const launcher =
    '#!/bin/sh\nexec sh "$(git rev-parse --show-toplevel)/.githooks/pre-push" "$@"\n';
  await mkdir(dirname(destination), { recursive: true });
  try {
    await writeFile(destination, launcher, { flag: "wx", mode: 0o755 });
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "EEXIST"
    ) {
      throw error;
    }
    if ((await readFile(destination, "utf8")) !== launcher) {
      throw new Error(
        `An existing pre-push hook was left unchanged at "${destination}". Integrate .githooks/pre-push into it manually.`,
        { cause: error },
      );
    }
  }
  await chmod(destination, 0o755);
  console.log(`Installed pre-push hook at ${destination}`);
}
