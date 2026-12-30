import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  resolveKernelBinaryPath,
  resolvePlatformPackageName,
} from "@ipab/kernel";
import { KernelClient } from "@ipab/kernel-client";
import {
  createL1WorkbenchClient,
  ensureSecureDirectory,
  L1IpcClient,
  type RootClient,
} from "@ipab/host-client";
import { CarBlockIterator } from "@ipld/car";
import { expect } from "vitest";
import { deriveKernelEndpoint } from "../../src/kernel-host.js";
import { L1Host } from "../../src/l1-host.js";

export const minute = 60_000;
export const target = (path: string) => ({ root: null, path });
export const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const bind = (path: string, cid: string) =>
  ({ kind: "bind", path, cid, expect: { kind: "absent" } }) as const;
export const remove = (path: string, cid: string) =>
  ({ kind: "remove", path, expect: { kind: "equal", cid } }) as const;

export async function commit(
  root: Pick<RootClient, "content">,
  ...changes: Parameters<RootClient["content"]["commit"]>[0]["changes"]
) {
  const { headCid } = await root.content.snapshot();
  return root.content.commit({ expectedHead: headCid, changes });
}

export async function carBlocks(
  root: RootClient,
  pathname: string,
  cid: string,
) {
  const { stream, nodeCid } = await root.downloadCar({
    target: target(pathname),
  });
  try {
    expect(nodeCid).toBe(cid);
    const car = await CarBlockIterator.fromIterable(stream);
    expect((await car.getRoots()).map(String)).toEqual([cid]);
    const blocks = new Map<
      string,
      { size: number; digest: string; codec: number }
    >();
    for await (const { cid, bytes } of car) {
      expect(blocks.has(String(cid))).toBe(false);
      blocks.set(String(cid), {
        size: bytes.length,
        digest: sha256(bytes),
        codec: cid.code,
      });
    }
    expect(blocks.has(cid)).toBe(true);
    return blocks;
  } finally {
    stream.destroy();
  }
}

export async function physicalBlocks(dir: string, cid: string) {
  if (!/^[a-z0-9]+$/.test(cid)) throw new Error(`Unexpected CID: ${cid}`);
  const bucket = cid.slice(-2);
  let names: string[];
  try {
    names = await readdir(path.join(dir, bucket));
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error;
    }
    await readdir(dir);
    return [];
  }
  const versions = names
    .filter((name) => new RegExp(`^${cid}_[0-9]+\\.blk$`).test(name))
    .sort();
  return Promise.all(
    versions.map(async (name) => {
      const relative = `${bucket}/${name}`;
      const bytes = await readFile(path.join(dir, relative));
      return { relative, size: bytes.length, digest: sha256(bytes) };
    }),
  );
}

export async function assertPhysical(
  dir: string,
  blocks: Awaited<ReturnType<typeof carBlocks>>,
  phase: string,
  present: boolean,
) {
  for (const [cid, { size, digest }] of blocks) {
    const versions = await physicalBlocks(dir, cid);
    console.log("H6 block", JSON.stringify({ phase, cid, versions }));
    if (present) {
      expect(versions, cid).not.toHaveLength(0);
      for (const version of versions) {
        expect(version, cid).toMatchObject({ size, digest });
      }
    } else {
      expect(versions, cid).toEqual([]);
    }
  }
}

export async function withNativeHost(
  mode: string,
  manual: boolean,
  run: (fixture: {
    host: L1Host;
    ipc: L1IpcClient;
    wb: ReturnType<typeof createL1WorkbenchClient>;
    kernel: KernelClient;
    blocksDir: string;
    boot: number;
    rounds: { at: number; line: string }[];
    live: () => void;
  }) => Promise<void>,
) {
  const parent = await mkdtemp(path.join(tmpdir(), "h6-"));
  const stateDir = path.join(parent, "state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUST_LOG: "warn,ipab_kernel::gc=info",
  };
  delete env["IPAB_KERNEL_BIN"];
  const children: ChildProcess[] = [];
  const rounds: { at: number; line: string }[] = [];
  let boot = 0;
  const host = new L1Host({
    stateDir,
    watchdogOptions: {
      env,
      supervised: true,
      deps: {
        spawnProcess(binary, args, opts) {
          expect(binary).toBe(resolveKernelBinaryPath({ env }));
          expect(args).not.toContain("--allow-manual-gc");
          boot = performance.now();
          const child = spawn(
            binary,
            manual ? [...args, "--allow-manual-gc"] : args,
            { ...opts, stdio: ["ignore", "ignore", "pipe"] },
          );
          children.push(child);
          createInterface({ input: child.stderr }).on("line", (raw: string) => {
            const line = raw.replace(
              new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"),
              "",
            );
            if (!line.includes("GC round")) return;
            rounds.push({ at: performance.now(), line });
            console.log(
              "H6 round",
              JSON.stringify({
                mode,
                pid: child.pid,
                ms: Math.round(performance.now() - boot),
                line,
              }),
            );
          });
          return child;
        },
      },
    },
  });
  const live = () => {
    expect(children).toHaveLength(1);
    expect(children[0]?.exitCode).toBeNull();
    expect(children[0]?.signalCode).toBeNull();
  };
  try {
    await ensureSecureDirectory(stateDir);
    await host.start();
    const kernel = new KernelClient({
      endpoint: deriveKernelEndpoint(stateDir),
    });
    const { abiVersion, cursor, implementation } =
      await kernel.kernel.inspect();
    expect(abiVersion).toBe("2.0.0");
    const hash = createHash("sha256");
    const binary = resolveKernelBinaryPath({ env });
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    const platformPackage = resolvePlatformPackageName();
    const version = (file: string): string => {
      const json: unknown = createRequire(import.meta.url)(file);
      if (
        typeof json !== "object" ||
        json === null ||
        !("version" in json) ||
        json.version !== "0.4.0-rc.1"
      ) {
        throw new Error(`Unexpected H6 package version: ${file}`);
      }
      return json.version;
    };
    const kernelEntry = fileURLToPath(import.meta.resolve("@ipab/kernel"));
    const kernelClientEntry = fileURLToPath(
      import.meta.resolve("@ipab/kernel-client"),
    );
    const launcher = version(
      path.resolve(path.dirname(kernelEntry), "..", "package.json"),
    );
    const client = version(
      path.resolve(path.dirname(kernelClientEntry), "..", "package.json"),
    );
    const native = version(
      path.resolve(path.dirname(binary), "..", "package.json"),
    );
    console.log(
      "H6 kernel",
      JSON.stringify({
        mode,
        manual,
        platformPackage,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        binary,
        sha256: hash.digest("hex"),
        launcher,
        client,
        native,
        abiVersion,
        implementation,
        bootCursor: cursor,
        pid: children[0]?.pid,
        utc: new Date().toISOString(),
      }),
    );
    live();
    const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
    await run({
      host,
      ipc,
      wb: createL1WorkbenchClient(ipc),
      kernel,
      blocksDir: path.join(stateDir, "content", "blocks"),
      boot,
      rounds,
      live,
    });
    live();
  } finally {
    await host.stop();
    await rm(parent, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}
