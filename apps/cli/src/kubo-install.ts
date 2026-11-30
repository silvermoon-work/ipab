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
  diagnostic?: (line: string, progress?: boolean) => void;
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
    assets: {
      name: string;
      digest: string;
      size: number;
      browser_download_url: string;
    }[];
  };
  const url = `https://github.com/ipfs/kubo/releases/download/v${KUBO_VERSION}/${filename}`;
  const assets = metadata.assets.filter((item) => item.name === filename);
  if (
    metadata.tag_name !== `v${KUBO_VERSION}` ||
    metadata.draft !== false ||
    metadata.prerelease !== false ||
    assets.length !== 1 ||
    assets[0]?.digest !== `sha256:${expected}` ||
    !Number.isSafeInteger(assets[0].size) ||
    assets[0].size <= 0 ||
    assets[0].size > MAX_ARCHIVE ||
    assets[0].browser_download_url !== url
  )
    throw new HostError(
      "Official stable Kubo archive/digest/size unavailable or inconsistent with the bundled release.",
    );
  return { url, size: assets[0].size };
}
async function transfer(
  target: string,
  source: { archive: string } | { url: string; size: number },
  options: InstallOptions,
) {
  const handle = await open(target, "wx", 0o600);
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let progress: ReturnType<typeof setInterval> | undefined;
  let total = 0;
  let receivedAt = Date.now();
  let startedAt: number | undefined;
  try {
    await secureNew(target);
    let stream: AsyncIterable<Uint8Array>;
    if ("archive" in source) stream = fileBytes(source.archive, MAX_ARCHIVE);
    else {
      const totalMiB = (source.size / (1024 * 1024)).toFixed(1);
      options.diagnostic?.(
        `Downloading ${source.url.split("/").at(-1)} from GitHub (${totalMiB} MiB)...`,
      );
      if (options.diagnostic)
        progress = setInterval(() => {
          try {
            const now = Date.now();
            const idle = Math.floor((now - receivedAt) / 1000);
            const waiting =
              idle >= 5 ? `; waiting for data (${idle}s without new data)` : "";
            const elapsed =
              startedAt === undefined ? 0 : (now - startedAt) / 1000;
            let eta = idle >= 5 ? "unavailable" : "estimating";
            if (total > 0 && elapsed > 0 && idle < 5) {
              const seconds = Math.ceil(
                (Math.max(0, source.size - total) * elapsed) / total,
              );
              eta = `~${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}`;
            }
            options.diagnostic?.(
              `Kubo: ${(total / (1024 * 1024)).toFixed(1)}/${totalMiB} MiB (${((total * 100) / source.size).toFixed(1)}%); ETA ${eta}${waiting}`,
              true,
            );
          } catch (cause) {
            controller.abort(cause);
          }
        }, 5_000);
      const response = await fetch(source.url, {
        signal,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new HostError(`Kubo download failed (HTTP ${response.status}).`);
      }
      startedAt = Date.now();
      stream = response.body as ReadableStream<Uint8Array>;
    }
    for await (const chunk of stream) {
      signal.throwIfAborted();
      total += chunk.byteLength;
      if (total > MAX_ARCHIVE)
        throw new HostError("Kubo archive exceeds limit.");
      await handle.writeFile(chunk);
      receivedAt = Date.now();
    }
    signal.throwIfAborted();
    if ("url" in source && total !== source.size)
      throw new HostError("Kubo archive size mismatch.");
    await handle.sync();
  } catch (cause) {
    signal.throwIfAborted();
    throw cause;
  } finally {
    clearInterval(progress);
    await handle.close();
  }
  return total;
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
    options.signal?.throwIfAborted();
    const directory = await privateDirectory(stateDir, "kubo-bin");
    options.diagnostic?.(
      "Checking the Kubo installation (local lock wait: up to 30s)...",
    );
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
      if (installed !== undefined) {
        options.diagnostic?.(`Verifying installed Kubo ${KUBO_VERSION}...`);
        await verifyProgram(executable, installed);
      }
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
        options.diagnostic?.(
          `Kubo ${KUBO_VERSION} verified; reusing the existing installation. No download or reinstall needed.`,
        );
        return executable;
      }
      if (await exists(executable))
        throw new HostError(
          "Unrecorded Kubo executable; move it aside manually. It was not adopted.",
        );
      let input: { archive: string } | { url: string; size: number };
      if (options.archive !== undefined) input = { archive: options.archive };
      else {
        phase = "release metadata";
        source = "api.github.com/ipfs/kubo";
        options.diagnostic?.(
          `Checking official Kubo ${KUBO_VERSION} release (timeout: 30s)...`,
        );
        input = await officialAsset(filename, expected, options.signal);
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
        if ("archive" in input)
          options.diagnostic?.("Copying the local Kubo archive...");
        const total = await transfer(archive, input, options);
        phase = "archive verification";
        options.diagnostic?.(
          `Kubo download complete: ${(total / (1024 * 1024)).toFixed(1)} MiB. Verifying checksum...`,
        );
        if ((await digest(archive, MAX_ARCHIVE)) !== expected)
          throw new HostError("Kubo archive checksum mismatch.");
        phase = "extraction";
        source = "verified release archive";
        options.diagnostic?.("Extracting and verifying the Kubo executable...");
        const member = `kubo/${program}`;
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
