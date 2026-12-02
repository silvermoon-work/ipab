import { execFile } from "node:child_process";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gitEnvironment } from "./git-context.js";
import {
  SilvermoonError,
  invariant,
  maxBytes,
  projectConfig,
  repositoryIdentity,
  requiredText,
  safeRelative,
  text,
} from "./domain.js";
import type { Files, Repository, RepositoryObservation } from "./types.js";

const execute = promisify(execFile);

export type Snapshot = string;

async function executeGit(
  root: string,
  args: readonly string[],
  disableHooks: boolean,
  signal?: AbortSignal,
): Promise<string> {
  const { stdout } = await execute(
    "git",
    [
      "--no-pager",
      "-c",
      "core.quotepath=false",
      "-c",
      "core.fsmonitor=false",
      ...(disableHooks
        ? [
            "-c",
            `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
          ]
        : []),
      "-c",
      "diff.external=",
      "-c",
      "core.sshCommand=ssh",
      "-c",
      "credential.helper=",
      "-c",
      "core.askPass=",
      "-c",
      "protocol.ext.allow=never",
      ...args,
    ],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: maxBytes,
      timeout: 30_000,
      env: gitEnvironment(),
      ...(signal ? { signal } : {}),
    },
  );
  return stdout.trimEnd();
}

export function git(
  root: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  return executeGit(root, args, true, signal);
}

export async function preCommitHookPath(
  root: string,
  signal?: AbortSignal,
): Promise<string> {
  return join(
    await executeGit(
      root,
      ["rev-parse", "--path-format=absolute", "--git-path", "hooks"],
      false,
      signal,
    ),
    "pre-commit",
  );
}

export async function absent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export async function regular(path: string, directory = false): Promise<void> {
  const stat = await lstat(path);
  invariant(
    !stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile()),
    "path",
    `Expected a regular ${directory ? "directory" : "file"}: ${path}`,
  );
}

export async function protectedPath(
  root: string,
  path: string,
  allowMissing = false,
): Promise<void> {
  const target = resolve(path);
  const rel = relative(root, target);
  invariant(
    rel && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel),
    "path",
    "Path escapes the selected project.",
  );
  let current = root;
  const parts = rel.split(sep);
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    if (allowMissing && (await absent(current))) return;
    await regular(current, index < parts.length - 1);
  }
}

export async function readRegular(
  path: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  await regular(path);
  const handle = await open(path, "r");
  try {
    const before = await handle.stat({ bigint: true });
    invariant(
      before.isFile() && before.size <= BigInt(maxBytes),
      "capacity",
      "Invalid or oversized regular file.",
    );
    signal?.throwIfAborted();
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    invariant(
      before.ino === after.ino &&
        before.size === after.size &&
        before.mtimeNs === after.mtimeNs &&
        before.ctimeNs === after.ctimeNs,
      "concurrent-edit",
      `File changed while reading: ${path}`,
    );
    await regular(path);
    return bytes;
  } finally {
    await handle.close();
  }
}

async function objectFormat(
  root: string,
  signal?: AbortSignal,
): Promise<"sha1" | "sha256"> {
  const format = await git(root, ["rev-parse", "--show-object-format"], signal);
  invariant(
    format === "sha1" || format === "sha256",
    "snapshot",
    "Unsupported Git object format.",
  );
  return format;
}

async function gitConfigSnapshot(
  root: string,
  snapshot: string,
  signal?: AbortSignal,
): Promise<Files> {
  invariant(
    snapshot === "staged" ||
      snapshot === "HEAD" ||
      /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(snapshot),
    "snapshot",
    "Use HEAD, --staged, --worktree or an exact commit ID.",
  );
  const paths = [".silvermoon/config.yaml"];
  const args =
    snapshot === "staged"
      ? ["ls-files", "--stage", "-z", "--", ...paths]
      : ["ls-tree", "-r", "-z", snapshot, "--", ...paths];
  const entries = (await git(root, args, signal)).split("\0").filter(Boolean);
  const files = new Map<string, Uint8Array>();
  const format = await objectFormat(root, signal);
  for (const entry of entries) {
    const match = /^(100644|100755) (?:blob )?([a-f0-9]+)(?: 0)?\t(.+)$/.exec(
      entry,
    );
    invariant(
      match,
      "path",
      "Snapshot includes a link, conflict or nonregular path.",
    );
    const [, , object, path] = match;
    invariant(
      path && object && safeRelative(path),
      "path",
      "Invalid snapshot path.",
    );
    invariant(
      object.length === (format === "sha1" ? 40 : 64),
      "snapshot",
      "Git object ID does not match repository object format.",
    );
    const { stdout } = await execute("git", ["cat-file", "blob", object], {
      cwd: root,
      encoding: "buffer",
      maxBuffer: maxBytes,
      timeout: 30_000,
      env: gitEnvironment(),
      ...(signal ? { signal } : {}),
    });
    files.set(path, stdout);
  }
  return files;
}

export async function verifyRepositoryRoot(
  root: string,
  signal?: AbortSignal,
): Promise<void> {
  invariant(
    isAbsolute(root) && resolve(root) === root,
    "root",
    "Target root must be an absolute normalized path.",
  );
  await regular(root, true);
  invariant(
    (await realpath(root)).toLowerCase() === root.toLowerCase(),
    "path",
    "Project root cannot be redirected.",
  );
  const top = await git(root, ["rev-parse", "--show-toplevel"], signal);
  invariant(
    resolve(top).toLowerCase() === root.toLowerCase(),
    "root",
    "Select the repository root, not a subdirectory.",
  );
}

export async function readRepository(
  root: string,
  snapshot: Snapshot = "worktree",
  signal?: AbortSignal,
): Promise<Repository> {
  await verifyRepositoryRoot(root, signal);
  if (snapshot === "worktree") {
    const path = join(root, ".silvermoon", "config.yaml");
    await protectedPath(root, path);
    const source = await readRegular(path, signal);
    return { root, config: projectConfig(text(source)) };
  }
  const files = await gitConfigSnapshot(root, snapshot, signal);
  return {
    root,
    config: projectConfig(requiredText(files, ".silvermoon/config.yaml")),
  };
}

export interface PrimaryOptions {
  readonly fetch?: boolean;
  readonly signal?: AbortSignal;
  readonly localRemote?: string;
  readonly checkBranch?: boolean;
}

export async function observeRepository(
  project: Repository,
  options: PrimaryOptions = {},
): Promise<RepositoryObservation> {
  const { root, config } = project;
  const signal = options.signal;
  const head = await git(root, ["rev-parse", "--verify", "HEAD"], signal);
  const branch = await git(root, ["symbolic-ref", "--short", "HEAD"], signal);
  const remote = await git(
    root,
    ["config", "--get", `branch.${branch}.remote`],
    signal,
  );
  const merge = await git(
    root,
    ["config", "--get", `branch.${branch}.merge`],
    signal,
  );
  invariant(
    remote &&
      remote !== "." &&
      !remote.startsWith("-") &&
      merge === `refs/heads/${config.primaryBranch}`,
    "primary",
    "Branch upstream must identify the configured primary branch.",
  );
  const url = await git(root, ["remote", "get-url", remote], signal);
  invariant(
    repositoryIdentity(url) === config.primaryRepository ||
      (!!options.localRemote && resolve(url) === resolve(options.localRemote)),
    "primary",
    "Upstream remote does not identify configured primaryRepository.",
  );
  if (options.fetch && options.checkBranch) {
    try {
      await git(
        root,
        [
          "ls-remote",
          "--exit-code",
          "--heads",
          "--",
          remote,
          `refs/heads/${config.primaryBranch}`,
        ],
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && "code" in error && error.code === 2)
        throw new SilvermoonError(
          "primary-branch-missing",
          "The configured remote primary branch does not exist.",
        );
      throw error;
    }
  }
  if (options.fetch)
    await git(
      root,
      [
        "fetch",
        "--no-tags",
        "--",
        remote,
        `refs/heads/${config.primaryBranch}`,
      ],
      signal,
    );
  const tip = await git(
    root,
    [
      "rev-parse",
      "--verify",
      options.fetch ? "FETCH_HEAD" : `${remote}/${config.primaryBranch}`,
    ],
    signal,
  );
  const committed = await readRepository(root, tip, signal);
  invariant(
    project.config.primaryRepository === committed.config.primaryRepository &&
      project.config.primaryBranch === committed.config.primaryBranch,
    "primary",
    "Primary configuration changes require explicit review outside this protocol.",
  );
  const status = await git(
    root,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    signal,
  );
  const records = status.split("\0").filter(Boolean);
  invariant(
    records.every(
      (entry) =>
        !/^(?:.. )?$/.test(entry) &&
        !/[RU?]/.test(entry.slice(0, 2).replaceAll("?", "")),
    ),
    "git-status",
    "Renames, conflicts or unmerged paths require explicit repair.",
  );
  const changes = records.map((entry) => entry.slice(3).replaceAll("\\", "/"));
  return { head, tip, remote, repository: committed, changes };
}
