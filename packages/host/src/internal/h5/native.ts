import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { resolveKernelBinaryPath } from "@ipab/kernel";
import type {
  CallOptions,
  KernelClient,
  RootSnapshot,
} from "@ipab/kernel-client";
import { createKernelClient, stopKernelProcess } from "../../kernel-host.js";
import { inspectKernel, isKernelIdleError } from "../../kernel-abi.js";
import { parseCursor } from "../../l1-reconciler.js";
import { attachStderrCollector } from "../kernel-stderr.js";
import { checkPath, readSmall, secureDir } from "./io.js";
import { demand, MigrationError, strictJson } from "./protocol.js";

const LEGACY_VERSION = "0.3.1-rc.1";
const NEW_VERSION = "0.4.0-rc.1";

interface LegacyInfo {
  abiVersion: string;
  implementation: { name: string; version: string };
  headCid: string;
  deviceId: string;
}

interface LegacyClient {
  kernel: { inspect(options: CallOptions): Promise<LegacyInfo> };
  downloadCar(options: {
    target: { root: string | null; path: string };
    signal: AbortSignal;
  }): Promise<{ nodeCid: string; rootCid: string; stream: Readable }>;
}

function isClientModule(value: unknown): value is {
  KernelClient: new (options: { stateDir: string }) => LegacyClient;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "KernelClient" in value &&
    typeof value.KernelClient === "function"
  );
}

function isLocator(value: unknown): value is {
  resolveKernelBinaryPath(options: { env: NodeJS.ProcessEnv }): unknown;
} {
  return (
    typeof value === "object" &&
    value !== null &&
    "resolveKernelBinaryPath" in value &&
    typeof value.resolveKernelBinaryPath === "function"
  );
}

function isRunning(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

function startupDiagnostic(child: ChildProcess, stderr: string): string {
  // Native stderr can include source paths and must not reach CLI output.
  const categories: [RegExp, string][] = [
    [/access (?:is )?denied|permission|owner|ACL|os error 5\b/i, "permission"],
    [/address already in use|EADDRINUSE|already running/i, "occupied"],
    [
      /path too long|filename or extension is too long|os error 206\b/i,
      "path-length",
    ],
    [/named pipe|named-pipe|socket|listen|bind/i, "endpoint"],
    [/sqlite|database/i, "database"],
    [
      /bad option|unknown (?:argument|option)|invalid argument/i,
      "invalid-argument",
    ],
    [/trust/i, "trust"],
    [/not found|cannot find|no such file|os error [23]\b/i, "missing-file"],
    [/panic|backtrace/i, "panic"],
  ];
  const details = categories
    .filter(([pattern]) => pattern.test(stderr))
    .map(([, category]) => category)
    .join(",");
  return `startup (exit=${child.exitCode ?? child.signalCode ?? "unknown"}; stderr=${details || (stderr ? "unclassified" : "empty")})`;
}

function verifyBinary(file: string, version: string) {
  const actual = execFileSync(file, ["--version"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  }).trim();
  demand(actual === `ipab-kernel ${version}`, "KERNEL_VERSION", "native tool");
}

export async function legacyTools(directory: string) {
  const load = async (name: "kernel" | "kernel-client"): Promise<unknown> => {
    const root = await realpath(
      path.join(directory, "node_modules", "@ipab", name),
    );
    const manifest = strictJson(
      // pnpm can hard-link installed metadata to its content-addressed store.
      await readSmall(path.join(root, "package.json"), name, {
        allowHardLinks: true,
      }),
      name,
    );
    demand(
      typeof manifest === "object" &&
        manifest !== null &&
        "version" in manifest &&
        manifest.version === LEGACY_VERSION &&
        "name" in manifest &&
        manifest.name === `@ipab/${name}`,
      "KERNEL_VERSION",
      name,
    );
    return (await import(
      pathToFileURL(path.join(root, "dist", "index.js")).href
    )) as unknown;
  };
  const client = await load("kernel-client");
  demand(isClientModule(client), "KERNEL_VERSION", "legacy client");
  const locator = await load("kernel");
  demand(isLocator(locator), "KERNEL_VERSION", "legacy tool");
  const binary: unknown = locator.resolveKernelBinaryPath({ env: {} });
  demand(
    typeof binary === "string" && path.isAbsolute(binary),
    "KERNEL_VERSION",
    "legacy tool",
  );
  verifyBinary(binary, LEGACY_VERSION);
  return {
    binary,
    client: (stateDir: string) => new client.KernelClient({ stateDir }),
  };
}

export async function withNative<T, I>(
  directory: string,
  binary: string,
  inspect: (signal: AbortSignal) => Promise<I>,
  signal: AbortSignal,
  run: (info: I) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  try {
    await inspect(AbortSignal.any([signal, AbortSignal.timeout(1000)]));
    throw new MigrationError("BUSY_OR_UNKNOWN", "native endpoint");
  } catch (error) {
    if (!isKernelIdleError(error)) throw error;
  }
  const child = spawn(
    binary,
    ["--state-dir", directory, "--node-bin", process.execPath],
    {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const readStderr = attachStderrCollector(child);
  const closed = new Promise<void>((resolve) => child.once("close", resolve));
  const started = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  await started;
  try {
    const startup = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    let info: I;
    for (;;) {
      startup.throwIfAborted();
      if (!isRunning(child)) {
        await Promise.race([closed, sleep(250, undefined, { ref: false })]);
        throw new MigrationError(
          "KERNEL_EXIT",
          startupDiagnostic(child, readStderr()),
        );
      }
      try {
        info = await inspect(startup);
        break;
      } catch (error) {
        if (!isKernelIdleError(error)) throw error;
        await sleep(50, undefined, { signal: startup });
      }
    }
    const result = await run(info);
    signal.throwIfAborted();
    demand(isRunning(child), "KERNEL_EXIT", "shutdown");
    return result;
  } finally {
    await stopKernelProcess(child);
    demand(
      child.signalCode !== "SIGKILL",
      "KERNEL_STOP_FAILED",
      "native child",
    );
  }
}

export async function withLegacy<T>(
  tools: Awaited<ReturnType<typeof legacyTools>>,
  directory: string,
  expected: { sourceCid: string; sourceDeviceId: string },
  signal: AbortSignal,
  run: (client: LegacyClient) => Promise<T>,
): Promise<T> {
  const client = tools.client(directory);
  return await withNative(
    directory,
    tools.binary,
    (signal) => client.kernel.inspect({ signal }),
    signal,
    async (info) => {
      demand(
        info.abiVersion === "1.0.0" &&
          info.implementation.name === "ipab-kernel" &&
          info.implementation.version === LEGACY_VERSION,
        "KERNEL_VERSION",
        "legacy ABI",
      );
      demand(
        info.deviceId === expected.sourceDeviceId &&
          info.headCid === expected.sourceCid,
        "OLD_SOURCE_DRIFT",
        "legacy inspect",
      );
      return await run(client);
    },
  );
}

export async function checkLegacyLayout(
  directory: string,
  expected: {
    sourceId: string;
    sourceCid: string;
    sourceDeviceId: string;
  },
) {
  const file = path.join(directory, "content", "metadata.db");
  demand(
    (await checkPath(file, expected.sourceId))?.isFile(),
    "INVALID_OLD_STORE",
    expected.sourceId,
  );
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map((row) => row.name);
    demand(
      tables.includes("meta") &&
        tables.includes("blocks") &&
        tables.includes("block_links") &&
        !tables.includes("roots") &&
        !tables.includes("issued_root_ids"),
      "INVALID_OLD_STORE",
      expected.sourceId,
    );
    const head = db
      .prepare("SELECT value FROM meta WHERE key='head_cid'")
      .get()?.value;
    demand(
      db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() ===
        undefined &&
        db.prepare("PRAGMA quick_check").get()?.quick_check === "ok",
      "INVALID_OLD_STORE",
      expected.sourceId,
    );
    demand(head === expected.sourceCid, "OLD_HEAD_DRIFT", expected.sourceId);
    const device = (
      await readSmall(path.join(directory, "device_id"), expected.sourceId)
    )
      .toString("utf8")
      .trim();
    demand(
      device === expected.sourceDeviceId,
      "OLD_DEVICE_DRIFT",
      expected.sourceId,
    );
  } finally {
    db.close();
  }
}

export async function withNew<T>(
  directory: string,
  signal: AbortSignal,
  run: (client: KernelClient, deviceId: string, boot: string) => Promise<T>,
): Promise<T> {
  const binary = resolveKernelBinaryPath({ env: {} });
  verifyBinary(binary, NEW_VERSION);
  // Match L1Host: elevated Windows accounts may default new directories to the Administrators owner.
  await secureDir(path.join(directory, "runtime"), "kernel runtime");
  const client = createKernelClient(directory);
  return await withNative(
    directory,
    binary,
    (signal) => inspectKernel(client, { signal }),
    signal,
    (info) => run(client, info.deviceId, parseCursor(info.cursor).boot),
  );
}

export async function upload(
  client: Pick<KernelClient, "uploadCar">,
  carFile: string,
  expected: { sha256: string; sourceCid: string; bytes: string },
  signal: AbortSignal,
) {
  const hash = createHash("sha256");
  let bytes = 0;
  const stream = Readable.from(
    (async function* () {
      for await (const chunk of createReadStream(carFile, {
        signal,
      }) as AsyncIterable<Buffer>) {
        hash.update(chunk);
        bytes += chunk.length;
        yield chunk;
      }
    })(),
  );
  const receipt = await client.uploadCar(stream, { signal });
  demand(
    String(bytes) === expected.bytes &&
      hash.digest("hex") === expected.sha256 &&
      receipt.cid === expected.sourceCid,
    "UPLOAD_MISMATCH",
    "CAR receipt",
  );
  const deadline = Date.parse(receipt.protectedUntil);
  demand(deadline > Date.now(), "UPLOAD_EXPIRED", "CAR receipt");
  return deadline;
}

export async function checkRoot(
  client: { root: Pick<KernelClient["root"], "inspect"> },
  expected: { rootId: string; sourceCid: string },
  boot: string,
  signal: AbortSignal,
): Promise<RootSnapshot> {
  const root = await client.root.inspect(
    { rootId: expected.rootId },
    { signal },
  );
  if (
    root.rootId !== expected.rootId ||
    root.headCid !== expected.sourceCid ||
    root.expiresAt !== null ||
    parseCursor(root.cursor).boot !== boot
  ) {
    throw new MigrationError(
      "ROOT_DRIFT",
      expected.rootId === "main" ? "main" : "private root",
    );
  }
  return root;
}
