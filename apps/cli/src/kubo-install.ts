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
import { nodeError } from "./authoring.js";
import { HostError } from "./errors.js";
import { protectedPath, secureNew } from "./identity.js";
import {
  assetName,
  compatibleVersion,
  compareKuboVersions,
  enumeratedRelease,
  latestKuboRelease,
  officialDownloadUrl,
  KUBO_REPO_VERSION,
  KUBO_VERSION,
  releaseDigests,
  type KuboArchive,
  type KuboRelease,
} from "./kubo-release.js";
import { requireAccountOnlyMany } from "@ipab/bundle/pointer/protected-files";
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
  archiveDigest?: string;
  provenance?: boolean;
}
export interface InstallOptions {
  archive?: string;
  diagnostic?: (line: string, progress?: boolean) => void;
  signal?: AbortSignal;
  release?: KuboRelease;
  upgrade?: boolean;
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
  version = KUBO_VERSION,
): HostError {
  return new HostError(
    `Kubo ${version} ${process.platform}-${process.arch}, ${phase} (${source}): ${failure(cause)}. Check the indicated source or account permissions and retry ipab doctor --fix.`,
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
export async function digest(path: string, limit: number) {
  const hash = createHash("sha256");
  for await (const chunk of fileBytes(path, limit)) hash.update(chunk);
  return hash.digest("hex");
}
async function verifyProgram(executable: string, installed: Installation) {
  if (
    !compatibleVersion(installed.version) ||
    installed.hash !== (await digest(executable, 512 * 1024 * 1024))
  )
    throw new HostError(
      "Kubo installation integrity mismatch; do not use this binary.",
    );
  if (process.platform !== "win32") await access(executable, constants.X_OK);
}
export async function inspectKubo(
  stateDir: string,
  release?: KuboRelease,
  signal?: AbortSignal,
  verification?: KuboArchive,
): Promise<Installation | undefined> {
  signal?.throwIfAborted();
  if (await exists(stateDir)) await protectedPath(stateDir, true);
  const directory = join(stateDir, "kubo-bin");
  if (!(await exists(directory))) return;
  await protectedPath(directory, true);
  const names = await readdir(directory);
  if (!names.length || names.every((name) => name === "operation.sqlite"))
    return;
  if (names.includes(journal))
    throw new HostError(
      "Kubo installation is interrupted; inspect the installation journal before repair.",
    );
  const executable = join(
    directory,
    process.platform === "win32" ? "ipfs.exe" : "ipfs",
  );
  const installed = await readPrivate<Installation>(directory, record, [
    { path: executable },
  ]);
  if (!installed)
    throw new HostError("Unrecorded Kubo installation; it was not adopted.");
  await requireAccountOnlyMany([
    directory,
    executable,
    join(directory, record),
  ]);
  await verifyProgram(executable, installed);
  const filename = assetName(installed.version);
  const source =
    verification?.version === installed.version
      ? verification
      : enumeratedRelease(release, installed.version);
  const expected =
    installed.version === KUBO_VERSION
      ? releaseDigests[filename]
      : source?.digest;
  if (!expected) {
    return { ...installed, provenance: false };
  }
  if (
    installed.archiveDigest !== undefined &&
    installed.archiveDigest !== expected
  )
    throw new HostError(
      "Installed Kubo receipt conflicts with the trusted official archive digest.",
    );
  const cache = join(stateDir, "kubo-cache", filename);
  if (!(await exists(cache))) return { ...installed, provenance: false };
  await verifyCache(cache, expected);
  {
    // Stream an existing verified archive member to memory, never unpack files
    // or fetch an archive while inspecting the installation.
    const extracted = await run(
      "tar",
      [
        "-xOf",
        cache,
        `kubo/${process.platform === "win32" ? "ipfs.exe" : "ipfs"}`,
      ],
      {
        encoding: "buffer",
        signal,
        maxBuffer: 512 * 1024 * 1024,
        timeout: 30_000,
        windowsHide: true,
      },
    );
    if (!extracted.stdout.length)
      throw new HostError(
        "The official archive did not provide a nonempty Kubo executable member.",
      );
    if (
      createHash("sha256").update(extracted.stdout).digest("hex") !==
      installed.hash
    )
      throw new HostError(
        "Installed Kubo does not match the verified official archive.",
      );
  }
  signal?.throwIfAborted();
  return { ...installed, provenance: true };
}
async function verifyCache(path: string, expected: string): Promise<void> {
  try {
    await requireAccountOnlyMany([join(path, ".."), path]);
    if ((await digest(path, MAX_ARCHIVE)) !== expected)
      throw new HostError(
        "Kubo archive cache checksum mismatch; inspect the cache manually.",
        1,
        "KUBO_CACHE_INVALID",
      );
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "KUBO_CACHE_INVALID")
      throw cause;
    throw new HostError(
      "Kubo archive cache is invalid or unprotected; inspect it manually.",
      1,
      "KUBO_CACHE_INVALID",
    );
  }
}
export async function inspectKuboCache(
  stateDir: string,
  release: KuboArchive,
): Promise<boolean> {
  const directory = join(stateDir, "kubo-cache");
  if (!(await exists(directory))) return false;
  await protectedPath(directory, true);
  await requireAccountOnlyMany([directory]);
  const cache = join(directory, assetName(release.version));
  if (!(await exists(cache))) return false;
  await verifyCache(cache, release.digest);
  return true;
}
export async function recoverableInstallation(
  stateDir: string,
): Promise<boolean> {
  const directory = join(stateDir, "kubo-bin");
  if (!(await exists(directory))) return false;
  const intent = await readPrivate<{ stage?: unknown }>(directory, journal);
  if (!intent) return false;
  if (
    typeof intent.stage !== "string" ||
    !/^install-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(intent.stage)
  )
    return false;
  await requireAccountOnlyMany([directory, join(directory, journal)]);
  const stage = join(directory, intent.stage);
  if (await exists(stage)) {
    await protectedPath(stage, true);
    await requireAccountOnlyMany([stage]);
  }
  const executable = join(
    directory,
    process.platform === "win32" ? "ipfs.exe" : "ipfs",
  );
  const installed = await readPrivate<Installation>(directory, record);
  const original = await readPrivate<Installation>(stage, "original.json");
  if (original) {
    await requireAccountOnlyMany([
      join(stage, "original"),
      join(stage, "original.json"),
    ]);
    await verifyProgram(join(stage, "original"), original);
    if (!installed) return false;
    if (
      installed.hash !== original.hash ||
      installed.version !== original.version
    )
      await verifyProgram(executable, installed);
  } else if (installed) {
    await requireAccountOnlyMany([executable, join(directory, record)]);
    await verifyProgram(executable, installed);
  } else if (await exists(executable)) {
    const pending = await readPrivate<Installation>(stage, record);
    if (!pending) return false;
    await requireAccountOnlyMany([executable, join(stage, record)]);
    await verifyProgram(executable, pending);
  }
  return true;
}
export async function runningManagedNodes(stateDir: string): Promise<boolean> {
  const directory = join(stateDir, "swarm-nodes");
  if (!(await exists(directory))) return false;
  await protectedPath(directory, true);
  for (const name of await readdir(directory)) {
    const root = join(directory, name);
    await protectedPath(root, true);
    const record = await readPrivate<{ pid?: unknown }>(root, "node.json");
    if (record?.pid !== undefined) {
      if (!Number.isSafeInteger(record.pid) || Number(record.pid) <= 0)
        throw new HostError(
          "Invalid managed node process record; upgrade is blocked.",
        );
      try {
        process.kill(Number(record.pid), 0);
        return true;
      } catch (cause) {
        if (!nodeError(cause, "ESRCH")) return true;
      }
    }
    // A repo lock without a trustworthy process record is not proof of a stopped node.
    if (await exists(join(root, "repo", "repo.lock"))) return true;
  }
  return false;
}
async function transfer(
  target: string,
  source: { archive: string } | { url: string; size?: number },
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
    await secureNew(target, false, { inherit: true });
    let stream: AsyncIterable<Uint8Array>;
    if ("archive" in source) stream = fileBytes(source.archive, MAX_ARCHIVE);
    else {
      const totalMiB =
        source.size === undefined
          ? undefined
          : (source.size / (1024 * 1024)).toFixed(1);
      options.diagnostic?.(
        `Downloading ${source.url.split("/").at(-1)} from GitHub (${totalMiB ? `${totalMiB} MiB` : "total size unavailable; bounded to 150 MiB"})...`,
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
            if (
              source.size !== undefined &&
              total > 0 &&
              elapsed > 0 &&
              idle < 5
            ) {
              const seconds = Math.ceil(
                (Math.max(0, source.size - total) * elapsed) / total,
              );
              eta = `~${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}`;
            }
            options.diagnostic?.(
              source.size === undefined
                ? `Kubo: ${(total / (1024 * 1024)).toFixed(1)} MiB received; total size unavailable${waiting}`
                : `Kubo: ${(total / (1024 * 1024)).toFixed(1)}/${totalMiB} MiB (${((total * 100) / source.size).toFixed(1)}%); ETA ${eta}${waiting}`,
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
    if ("url" in source && source.size !== undefined && total !== source.size)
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
const verificationJournal = "verification.json";
async function recoverVerification(directory: string): Promise<void> {
  const intent = await readPrivate<unknown>(directory, verificationJournal);
  if (intent === undefined) return;
  if (
    typeof intent !== "object" ||
    intent === null ||
    Object.keys(intent).length !== 1 ||
    !("stage" in intent) ||
    typeof intent.stage !== "string" ||
    !/^verify-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(intent.stage)
  )
    throw new HostError(
      "Unrecognized archive verification journal; inspect it manually.",
    );
  await requireAccountOnlyMany([
    directory,
    join(directory, verificationJournal),
  ]);
  const stage = join(directory, intent.stage);
  if (await exists(stage)) {
    await protectedPath(stage, true);
    await requireAccountOnlyMany([stage]);
    await rm(stage, { recursive: true });
  }
  await rm(join(directory, verificationJournal));
}
async function cacheVerificationArchive(
  stateDir: string,
  source: KuboArchive,
  options: InstallOptions,
): Promise<void> {
  const directory = await privateDirectory(stateDir, "kubo-cache");
  await requireAccountOnlyMany([directory]);
  await recoverVerification(directory);
  const target = join(directory, source.filename);
  if (await exists(target)) {
    await verifyCache(target, source.digest);
    return;
  }
  const name = `verify-${randomUUID()}`,
    stage = join(directory, name);
  if (await exists(stage))
    throw new HostError("Verification staging path exists; retry later.");
  await writePrivate(directory, verificationJournal, { stage: name });
  let created = false;
  try {
    await mkdir(stage, { mode: 0o700 });
    created = true;
    await secureNew(stage, true);
    const temporary = join(stage, source.filename);
    await transfer(
      temporary,
      options.archive
        ? { archive: options.archive }
        : {
            url: source.url,
            ...(source.size === undefined ? {} : { size: source.size }),
          },
      options,
    );
    if ((await digest(temporary, MAX_ARCHIVE)) !== source.digest)
      throw new HostError(
        "Official verification archive checksum mismatch; no cache or executable was replaced.",
      );
    options.signal?.throwIfAborted();
    try {
      await link(temporary, target);
    } catch (cause) {
      if (!nodeError(cause, "EEXIST")) throw cause;
      await verifyCache(target, source.digest);
    }
  } finally {
    if (created) await rm(stage, { recursive: true, force: true });
    await rm(join(directory, verificationJournal));
  }
}
export async function verifyExistingKuboArchive(
  stateDir: string,
  source: KuboArchive,
  options: InstallOptions = {},
): Promise<string> {
  try {
    options.signal?.throwIfAborted();
    if (
      !compatibleVersion(source.version) ||
      source.filename !== assetName(source.version) ||
      source.url !== officialDownloadUrl(source.version, source.filename) ||
      !/^[a-f0-9]{64}$/.test(source.digest) ||
      (source.size !== undefined &&
        (!Number.isSafeInteger(source.size) ||
          source.size <= 0 ||
          source.size > MAX_ARCHIVE)) ||
      (source.version === KUBO_VERSION
        ? source.digest !== releaseDigests[source.filename]
        : source.size === undefined)
    )
      throw new HostError(
        "A trusted official same-version archive is required for verification.",
      );
    const directory = join(stateDir, "kubo-bin");
    await protectedPath(stateDir, true);
    await protectedPath(directory, true);
    await requireAccountOnlyMany([stateDir, directory]);
    return await withPrivateLock(
      directory,
      async () => {
        const installed = await inspectKubo(
          stateDir,
          options.release,
          options.signal,
          source,
        );
        if (!installed || installed.version !== source.version)
          throw new HostError(
            "Installed Kubo changed since authorization; no program was replaced.",
          );
        const executable = join(
          directory,
          process.platform === "win32" ? "ipfs.exe" : "ipfs",
        );
        if (installed.provenance) return executable;
        options.diagnostic?.(
          `Caching the official Kubo ${source.version} archive for byte verification only; no reinstall or node stopping.`,
        );
        await cacheVerificationArchive(stateDir, source, options);
        const verified = await inspectKubo(
          stateDir,
          options.release,
          options.signal,
          source,
        );
        if (!verified?.provenance || verified.version !== source.version)
          throw new HostError(
            "Official archive verification did not establish provenance; no program was replaced.",
          );
        options.signal?.throwIfAborted();
        options.diagnostic?.(
          `Existing Kubo ${source.version} matches the official archive; reused without reinstall or node stopping.`,
        );
        return executable;
      },
      options.signal,
    );
  } catch (cause) {
    options.signal?.throwIfAborted();
    throw setupFailure(
      "same-version archive verification",
      "official archive cache and existing program",
      cause,
      source.version,
    );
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
  const original = await readPrivate<Installation>(stage, "original.json");
  if (original) {
    const backup = join(stage, "original");
    await verifyProgram(backup, original);
    if (
      installed?.hash === original.hash &&
      installed.version === original.version
    ) {
      await rename(backup, executable);
      await rename(join(stage, "original.json"), join(directory, record));
      installed = original;
    } else if (installed) await verifyProgram(executable, installed);
    else
      throw new HostError(
        "Interrupted Kubo upgrade has an inconsistent receipt; inspect it manually.",
      );
  }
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
  let targetVersion = options.release?.version ?? KUBO_VERSION;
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
    const program = platform === "windows" ? "ipfs.exe" : "ipfs";
    const executable = join(directory, program);
    const install = async () => {
      let installed = await readPrivate<Installation>(directory, record, [
        { path: executable },
      ]);
      installed = await recover(directory, executable, installed);
      if (installed !== undefined) {
        options.diagnostic?.(
          `Verifying installed Kubo ${installed.version}...`,
        );
        await verifyProgram(executable, installed);
      }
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
      if (
        installed &&
        (!options.upgrade ||
          (options.release &&
            compareKuboVersions(options.release.version, installed.version) <=
              0))
      ) {
        if (options.archive !== undefined) {
          phase = "archive verification";
          source = "local archive";
          const expected =
            options.release?.digest ?? releaseDigests[assetName(KUBO_VERSION)];
          if ((await digest(options.archive, MAX_ARCHIVE)) !== expected)
            throw new HostError("Kubo archive checksum mismatch.");
        }
        options.diagnostic?.(
          `Kubo ${installed.version} bytes match the protected installation receipt; reusing the existing installation. No download or reinstall needed. Cryptographic archive provenance requires doctor verification.`,
        );
        return executable;
      }
      if (!installed && (await exists(executable)))
        throw new HostError(
          "Unrecorded Kubo executable; move it aside manually. It was not adopted.",
        );
      let selected = options.release;
      if (!selected && options.archive === undefined) {
        phase = "release metadata";
        source = "api.github.com/ipfs/kubo";
        options.diagnostic?.(
          "Selecting the latest verified compatible official Kubo release...",
        );
        selected = await latestKuboRelease(options.signal);
      }
      const version = selected?.version ?? KUBO_VERSION;
      targetVersion = version;
      if (!compatibleVersion(version))
        throw new HostError("Unsupported Kubo version.");
      const filename = assetName(version);
      const expected = selected?.digest ?? releaseDigests[filename];
      if (!expected || !/^[a-f0-9]{64}$/.test(expected))
        throw new HostError(
          "No trusted archive digest for this release/platform.",
        );
      let input: { archive: string } | { url: string; size: number };
      if (
        installed &&
        (compareKuboVersions(version, installed.version) <= 0 ||
          (await runningManagedNodes(stateDir)))
      )
        throw new HostError(
          "Kubo upgrade is blocked; managed nodes must be stopped by their operator before switching.",
        );
      const cacheDirectory = await privateDirectory(stateDir, "kubo-cache");
      await requireAccountOnlyMany([cacheDirectory]);
      const cached = join(cacheDirectory, filename);
      if (await exists(cached)) {
        phase = "cache verification";
        await verifyCache(cached, expected);
        options.diagnostic?.(
          "Reusing the verified official Kubo archive cache.",
        );
        input = { archive: cached };
      } else if (options.archive !== undefined)
        input = { archive: options.archive };
      else if (selected) input = selected;
      else
        throw new HostError(
          "A verified latest compatible Kubo target is required.",
        );
      phase = "installation";
      source = "protected local staging";
      const name = `install-${randomUUID()}`,
        stage = join(directory, name);
      if (await exists(stage))
        throw new HostError(
          "Staging path already exists; retry ipab doctor --fix.",
        );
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
        if (!(await exists(cached))) {
          await link(archive, cached);
        } else await verifyCache(cached, expected);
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
        const reportedVersion = version.stdout.trim();
        if (
          !compatibleVersion(reportedVersion) ||
          compareKuboVersions(
            reportedVersion,
            selected?.version ?? KUBO_VERSION,
          ) !== 0
        )
          throw new HostError("Kubo executable version mismatch.");
        const runtimeOptions = {
          signal: options.signal,
          env: {
            ...process.env,
            HOME: stage,
            USERPROFILE: stage,
            IPFS_PATH: join(stage, "version-repo"),
          },
          timeout: 10_000,
          windowsHide: true,
        };
        const repoVersion = await run(
          extracted,
          ["version", "--repo"],
          runtimeOptions,
        );
        if (repoVersion.stdout.trim() !== KUBO_REPO_VERSION)
          throw new HostError(
            "Kubo candidate requires an unsupported repo version; no migration or upgrade was performed.",
          );
        const commands = await run(extracted, ["commands"], runtimeOptions);
        const available = new Set(
          commands.stdout
            .trim()
            .split(/\r?\n/)
            .map((line) => line.trim()),
        );
        if (
          [
            "id",
            "swarm connect",
            "diag datastore put",
            "dag import",
            "dag export",
            "pin add",
            "block get",
            "config",
          ].some((name) => !available.has(`ipfs ${name}`))
        )
          throw new HostError(
            "Kubo candidate lacks required IPAB runtime commands; the existing installation was retained.",
          );
        const verified = {
          version: selected?.version ?? KUBO_VERSION,
          hash: await digest(extracted, 512 * 1024 * 1024),
          archiveDigest: expected,
        };
        phase = "installation";
        source = "protected local installation";
        await writePrivate(stage, record, verified);
        if (installed) {
          // Keep the original executable and receipt until the candidate is fully verified.
          if (await runningManagedNodes(stateDir))
            throw new HostError(
              "Managed node started during inspection; upgrade is blocked.",
            );
          await link(executable, join(stage, "original"));
          await writePrivate(stage, "original.json", installed);
          await rename(extracted, executable);
        } else await link(extracted, executable);
        placed = true;
        try {
          await rename(join(stage, record), join(directory, record));
        } catch (cause) {
          if (installed) {
            await rename(join(stage, "original"), executable);
            await rename(join(stage, "original.json"), join(directory, record));
            placed = false;
          }
          throw cause;
        }
        placed = false;
        return executable;
      } finally {
        // If rollback itself fails, retain the journal and verified candidate record for recovery.
        if (placed) {
          if (installed) {
            await rename(join(stage, "original"), executable);
            await rename(join(stage, "original.json"), join(directory, record));
          } else await rm(executable);
        }
        if (created) await clean(directory, stage);
        else await rm(join(directory, journal));
      }
    };
    return await withPrivateLock(directory, install, options.signal);
  } catch (cause) {
    options.signal?.throwIfAborted();
    throw setupFailure(phase, source, cause, targetVersion);
  }
}

export async function withKuboProgram<T>(
  stateDir: string,
  operation: (binary: string) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const binary = await kuboBinary(stateDir, signal ? { signal } : {});
  // Node preparation/startup shares the install lock through PID persistence,
  // preventing a node launch racing the final upgrade/switch check.
  return withPrivateLock(
    join(stateDir, "kubo-bin"),
    async () => {
      const installed = await readPrivate<Installation>(
        join(stateDir, "kubo-bin"),
        record,
        [{ path: binary }],
      );
      if (!installed)
        throw new HostError(
          "Managed Kubo installation disappeared before node startup.",
        );
      await verifyProgram(binary, installed);
      return operation(binary);
    },
    signal,
  );
}
