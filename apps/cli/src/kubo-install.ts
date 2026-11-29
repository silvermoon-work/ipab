import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { boundedText } from "@ipab/bundle/pointer/scope";
import { nodeError } from "./authoring.js";
import { HostError } from "./errors.js";
import { protectedPath, secureNew } from "./identity.js";
import { KUBO_VERSION, releaseDigests } from "./kubo-release.js";
import {
  privateDirectory,
  readPrivate,
  withPrivateLock,
  writePrivate,
} from "./swarm-files.js";

const run = promisify(execFile);
const MAX_ARCHIVE = 150 * 1024 * 1024;
const journal = "installing.json";
const record = "installation.json";
interface Installation {
  version: string;
  hash: string;
}
export interface InstallOptions {
  archive?: string;
  diagnostic?: (line: string) => void;
  signal?: AbortSignal;
}

function failure(cause: unknown): string {
  if (cause instanceof HostError) return cause.message;
  const queue = [cause];
  const codes = new Set<string>();
  for (let i = 0; i < queue.length && i < 8; i++) {
    const error = queue[i];
    if (!(error instanceof Error)) continue;
    if (
      "code" in error &&
      typeof error.code === "string" &&
      /^[A-Z][A-Z0-9_]{1,39}$/.test(error.code)
    )
      codes.add(error.code);
    if (
      "cmd" in error &&
      "code" in error &&
      typeof error.code === "number" &&
      Number.isSafeInteger(error.code)
    )
      codes.add(`process exit ${error.code}`);
    if (error.name === "TimeoutError" || error.name === "AbortError")
      codes.add(error.name);
    if (error.cause) queue.push(error.cause);
    if (error instanceof AggregateError)
      queue.push(...(error.errors as unknown[]).slice(0, 4));
  }
  if (codes.size) return [...codes].join(", ");
  if (cause instanceof SyntaxError) return "invalid data";
  if (
    cause instanceof Error &&
    /permission|account.only|current (?:OS )?account/i.test(cause.message)
  )
    return "permission denied or unsafe ownership";
  return "operation failed";
}
export function setupFailure(
  phase: string,
  source: string,
  cause: unknown,
): HostError {
  return new HostError(
    `Kubo ${KUBO_VERSION} ${process.platform}-${process.arch}, ${phase} (${source}): ${failure(cause)}. Check the indicated source or account permissions and retry setup.`,
    1,
    "KUBO_SETUP_FAILED",
    phase,
  );
}
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return false;
    throw cause;
  }
}
async function* fileBytes(path: string, limit: number) {
  const stat = await lstat(path);
  if (!stat.isFile())
    throw new HostError("Expected a regular file, not a link or directory.");
  if (stat.size > limit) throw new HostError("Kubo file exceeds limit.");
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(128 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) return;
      total += bytesRead;
      if (total > limit) throw new HostError("Kubo file exceeds limit.");
      yield buffer.subarray(0, bytesRead);
    }
  } finally {
    await handle.close();
  }
}
async function digest(path: string, limit: number) {
  const hash = createHash("sha256");
  for await (const chunk of fileBytes(path, limit)) hash.update(chunk);
  return hash.digest("hex");
}
async function verifyProgram(executable: string, installed: Installation) {
  if (
    installed.version !== KUBO_VERSION ||
    installed.hash !== (await digest(executable, 512 * 1024 * 1024))
  )
    throw new HostError(
      "Kubo installation integrity mismatch; do not use this binary.",
    );
  if (process.platform !== "win32") await access(executable, constants.X_OK);
}
function deadline(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
async function officialAsset(
  filename: string,
  expected: string,
  signal?: AbortSignal,
) {
  const release = await fetch(
    `https://api.github.com/repos/ipfs/kubo/releases/tags/v${KUBO_VERSION}`,
    {
      redirect: "error",
      signal: deadline(30_000, signal),
      headers: { accept: "application/vnd.github+json" },
    },
  );
  if (!release.ok) {
    await release.body?.cancel();
    throw new HostError(
      `Could not verify official Kubo release (HTTP ${release.status}).`,
    );
  }
  const metadata = JSON.parse(await boundedText(release)) as {
    tag_name: string;
    draft: boolean;
    prerelease: boolean;
    assets: { name: string; digest: string; browser_download_url: string }[];
  };
  const url = `https://github.com/ipfs/kubo/releases/download/v${KUBO_VERSION}/${filename}`;
  const assets = metadata.assets.filter((item) => item.name === filename);
  if (
    metadata.tag_name !== `v${KUBO_VERSION}` ||
    metadata.draft !== false ||
    metadata.prerelease !== false ||
    assets.length !== 1 ||
    assets[0]?.digest !== `sha256:${expected}` ||
    assets[0].browser_download_url !== url
  )
    throw new HostError(
      "Official stable Kubo archive/digest unavailable or inconsistent with the bundled release.",
    );
  return url;
}
async function transfer(
  target: string,
  source: { archive: string } | { url: string },
  signal?: AbortSignal,
) {
  const handle = await open(target, "wx", 0o600);
  try {
    await secureNew(target);
    let stream: AsyncIterable<Uint8Array>;
    if ("archive" in source) stream = fileBytes(source.archive, MAX_ARCHIVE);
    else {
      const response = await fetch(source.url, {
        signal: deadline(180_000, signal),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new HostError(`Kubo download failed (HTTP ${response.status}).`);
      }
      stream = response.body as ReadableStream<Uint8Array>;
    }
    let total = 0;
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      total += chunk.byteLength;
      if (total > MAX_ARCHIVE)
        throw new HostError("Kubo archive exceeds limit.");
      await handle.writeFile(chunk);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function clean(directory: string, stage: string) {
  await rm(stage, { recursive: true, force: true });
  await rm(join(directory, journal));
}
async function recover(
  directory: string,
  executable: string,
  installed: Installation | undefined,
) {
  const intent = await readPrivate<unknown>(directory, journal);
  if (intent === undefined) return installed;
  if (
    typeof intent !== "object" ||
    intent === null ||
    !("stage" in intent) ||
    typeof intent.stage !== "string" ||
    !/^install-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(intent.stage)
  )
    throw new HostError(
      "Unrecognized Kubo installation journal; inspect it manually.",
    );
  const stage = join(directory, intent.stage);
  if (await exists(stage)) await protectedPath(stage, true);
  if (!installed && (await exists(executable))) {
    const pending = await readPrivate<Installation>(stage, record, [
      { path: executable },
    ]);
    if (!pending)
      throw new HostError(
        "Unrecorded Kubo executable; move it aside manually. It was not adopted.",
      );
    await verifyProgram(executable, pending);
    await rename(join(stage, record), join(directory, record));
    installed = pending;
  }
  await clean(directory, stage);
  return installed;
}
export async function kuboBinary(
  stateDir: string,
  options: InstallOptions = {},
): Promise<string> {
  let phase = "installation",
    source = "protected local installation";
  try {
    const directory = await privateDirectory(stateDir, "kubo-bin");
    const platform =
      process.platform === "win32" ? "windows" : process.platform;
    if (
      !["windows", "darwin", "linux"].includes(platform) ||
      !["x64", "arm64"].includes(process.arch)
    )
      throw new HostError("Unsupported Kubo platform.");
    const arch = process.arch === "x64" ? "amd64" : "arm64";
    const filename = `kubo_v${KUBO_VERSION}_${platform}-${arch}.${platform === "windows" ? "zip" : "tar.gz"}`;
    const expected = releaseDigests[filename];
    if (!expected || !/^[a-f0-9]{64}$/.test(expected))
      throw new HostError(
        "No trusted archive digest for this release/platform.",
      );
    const program = platform === "windows" ? "ipfs.exe" : "ipfs";
    const executable = join(directory, program);
    const install = async () => {
      let installed = await readPrivate<Installation>(directory, record, [
        { path: executable },
      ]);
      if (installed !== undefined) await verifyProgram(executable, installed);
      installed = await recover(directory, executable, installed);
      if (
        options.diagnostic &&
        (await readdir(directory)).some((name) =>
          /^(?:extract-[\w-]{43}|[\w-]{43}\.(?:zip|tar\.gz)|(?:install-|\.write-)[a-f0-9-]{36})$/.test(
            name,
          ),
        )
      )
        options.diagnostic(
          "Untracked Kubo staging files were left untouched. Inspect kubo-bin manually; do not delete the verified installation.",
        );
      if (installed) {
        if (options.archive !== undefined) {
          phase = "archive verification";
          source = "local archive";
          if ((await digest(options.archive, MAX_ARCHIVE)) !== expected)
            throw new HostError("Kubo archive checksum mismatch.");
        }
        return executable;
      }
      if (await exists(executable))
        throw new HostError(
          "Unrecorded Kubo executable; move it aside manually. It was not adopted.",
        );
      let input: { archive: string } | { url: string };
      if (options.archive !== undefined) input = { archive: options.archive };
      else {
        phase = "release metadata";
        source = "api.github.com/ipfs/kubo";
        input = {
          url: await officialAsset(filename, expected, options.signal),
        };
      }
      phase = "installation";
      source = "protected local staging";
      const name = `install-${randomUUID()}`,
        stage = join(directory, name);
      if (await exists(stage))
        throw new HostError("Staging path already exists; retry setup.");
      await writePrivate(directory, journal, { stage: name });
      let placed = false,
        created = false;
      try {
        await mkdir(stage, { mode: 0o700 });
        created = true;
        await secureNew(stage, true);
        const archive = join(stage, filename);
        phase = "archive transfer";
        source = "archive" in input ? "local archive" : "github.com/ipfs/kubo";
        await transfer(archive, input, options.signal);
        phase = "archive verification";
        if ((await digest(archive, MAX_ARCHIVE)) !== expected)
          throw new HostError("Kubo archive checksum mismatch.");
        phase = "extraction";
        source = "verified release archive";
        const listing = await run("tar", ["-tf", archive], {
          signal: options.signal,
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        });
        const paths = listing.stdout.split(/\r?\n/).filter(Boolean);
        const member = `kubo/${program}`;
        if (
          !paths.includes(member) ||
          paths.some(
            (path) =>
              path !== "kubo/" &&
              (!/^kubo\/[A-Za-z0-9._/-]+$/.test(path) ||
                path.split("/").includes("..")),
          )
        )
          throw new HostError(
            "Unsafe Kubo archive layout or missing platform executable.",
          );
        await run("tar", ["-xf", archive, "-C", stage, member], {
          signal: options.signal,
          timeout: 30_000,
          windowsHide: true,
        });
        const extracted = join(stage, "kubo", program);
        if (!(await lstat(extracted)).isFile())
          throw new HostError("Invalid Kubo executable.");
        await secureNew(extracted);
        if (platform !== "windows") await chmod(extracted, 0o700);
        phase = "executable verification";
        source = "staged Kubo program";
        const version = await run(extracted, ["version", "--number"], {
          signal: options.signal,
          env: {
            ...process.env,
            HOME: stage,
            USERPROFILE: stage,
            IPFS_PATH: join(stage, "version-repo"),
          },
          timeout: 10_000,
          windowsHide: true,
        });
        if (version.stdout.trim() !== KUBO_VERSION)
          throw new HostError("Kubo executable version mismatch.");
        const verified = {
          version: KUBO_VERSION,
          hash: await digest(extracted, 512 * 1024 * 1024),
        };
        phase = "installation";
        source = "protected local installation";
        await writePrivate(stage, record, verified);
        // Atomic and exclusive: never overwrite a binary placed by another actor.
        await link(extracted, executable);
        placed = true;
        await rename(join(stage, record), join(directory, record));
        placed = false;
        return executable;
      } finally {
        // If rollback itself fails, retain the journal and verified candidate record for recovery.
        if (placed) await rm(executable);
        if (created) await clean(directory, stage);
        else await rm(join(directory, journal));
      }
    };
    return await withPrivateLock(directory, install, options.signal);
  } catch (cause) {
    options.signal?.throwIfAborted();
    throw setupFailure(phase, source, cause);
  }
}
