import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CarWriter } from "@ipld/car";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";

const distMainPath = fileURLToPath(new URL("../dist/main.js", import.meta.url));

interface LoggingGateway {
  readonly url: string;
  readonly requests: Array<{ method: string; url: string; accept: string }>;
  close(): Promise<void>;
}

async function encodeCar(cid: CID, bytes: Uint8Array): Promise<Buffer> {
  const { writer, out } = CarWriter.create([cid]);
  const chunks: Buffer[] = [];
  const collect = (async () => {
    for await (const chunk of out) chunks.push(Buffer.from(chunk));
  })();
  await writer.put({ cid, bytes });
  await writer.close();
  await collect;
  return Buffer.concat(chunks);
}

async function startLoggingGateway(
  entries: ReadonlyMap<
    string,
    {
      raw: Uint8Array;
      car?: Uint8Array;
      corrupt?: boolean;
    }
  >,
): Promise<LoggingGateway> {
  const requests: Array<{ method: string; url: string; accept: string }> = [];
  const server: Server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "";
    const accept = String(req.headers.accept ?? "");
    requests.push({ method, url, accept });
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    const parsed = new URL(url, "http://127.0.0.1");
    const cidKey = parsed.pathname.split("/").at(-1) ?? "";
    const entry = entries.get(cidKey);
    if (!entry) {
      res.writeHead(404).end();
      return;
    }
    const wantsCar =
      parsed.searchParams.get("format") === "car" ||
      accept.includes("application/vnd.ipld.car");
    if (entry.corrupt) {
      const bad = Buffer.from("corrupted-gateway-bytes");
      res.writeHead(200, { "content-type": "application/vnd.ipld.raw" });
      res.end(method === "HEAD" ? undefined : bad);
      return;
    }
    if (wantsCar && entry.car) {
      res.writeHead(200, {
        "content-type": "application/vnd.ipld.car; version=1",
      });
      res.end(method === "HEAD" ? undefined : Buffer.from(entry.car));
      return;
    }
    res.writeHead(200, { "content-type": "application/vnd.ipld.raw" });
    res.end(method === "HEAD" ? undefined : Buffer.from(entry.raw));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address for logging gateway.");
  }
  let closed = false;
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => {
          done();
        });
      });
    },
  };
}

function buildIsolatedEnv(
  homeDir: string,
  storeDir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.VITEST;
  delete env.VITEST_POOL_ID;
  delete env.VITEST_WORKER_ID;
  delete env.IPAB_STORE_GATEWAY;
  delete env.TASK_CONTENT_CONFIG;
  delete env.IPAB_STATE_DIR;
  delete env.IPAB_STORE_DIR;
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.APPDATA = join(homeDir, "AppData", "Roaming");
  env.LOCALAPPDATA = join(homeDir, "AppData", "Local");
  env.IPAB_STORE_DIR = storeDir;
  env.IPAB_DAEMON_AUTOSTART = "1";
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runBuiltCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 75_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [distMainPath, ...args], {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(
        new Error(
          `Built CLI timed out after ${String(timeoutMs)}ms: ${args.join(" ")}`,
        ),
      );
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", (cause) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(cause);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      accept({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function makeIsolatedWorkspace(prefix: string) {
  mkdirSync(resolve(".test-work"), { recursive: true });
  const root = await mkdtemp(join(resolve(".test-work"), `${prefix}-`));
  const homeDir = join(root, "home");
  const stateDir = join(root, "state");
  const storeDir = join(root, "store");
  const outDir = join(root, "out");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return { root, homeDir, stateDir, storeDir, outDir };
}

describe(
  "live Gateway reconfiguration (BUG-009) and cold restart acquisition (BUG-013)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "applies store.gateway set, A->B rotation, invalid-bytes refusal, reset, offline cache, and retention/GC without restarting the daemon",
      { timeout: 120_000 },
      async () => {
        const ws = await makeIsolatedWorkspace("gw-live");
        const bytesA = Buffer.from("live-gateway-raw-payload-A");
        const cidA = CID.createV1(0x55, await sha256.digest(bytesA));
        const bytesB = Buffer.from("live-gateway-car-payload-B");
        const cidB = CID.createV1(0x55, await sha256.digest(bytesB));
        const carB = await encodeCar(cidB, bytesB);
        const bytesCorrupt = Buffer.from(
          "expected-valid-bytes-for-corrupt-cid",
        );
        const cidCorrupt = CID.createV1(
          0x55,
          await sha256.digest(bytesCorrupt),
        );
        const bytesCold = Buffer.from("never-fetched-cold-payload-C");
        const cidCold = CID.createV1(0x55, await sha256.digest(bytesCold));

        const gwA = await startLoggingGateway(
          new Map([[cidA.toString(), { raw: bytesA }]]),
        );
        cleanups.push(() => gwA.close());

        const gwB = await startLoggingGateway(
          new Map([
            [cidB.toString(), { raw: bytesB, car: carB }],
            [cidCorrupt.toString(), { raw: bytesCorrupt, corrupt: true }],
          ]),
        );
        cleanups.push(() => gwB.close());

        const env = buildIsolatedEnv(ws.homeDir, ws.storeDir);
        const cli = (args: string[]) =>
          runBuiltCli(["--state-dir", ws.stateDir, ...args], env);

        cleanups.push(async () => {
          await cli(["daemon", "stop"]).catch(() => {});
        });

        // 1. Unconfigured miss fails cleanly with zero gateway traffic and no output file.
        const missOut = join(ws.outDir, "miss-a.bin");
        const firstMiss = await cli([
          "fs",
          "get",
          `ipfs://${cidA.toString()}`,
          "-o",
          missOut,
        ]);
        expect(firstMiss.code).toBe(1);
        expect(existsSync(missOut)).toBe(false);
        expect(gwA.requests).toHaveLength(0);
        expect(gwB.requests).toHaveLength(0);

        const status0 = await cli(["daemon", "status", "--json"]);
        expect(status0.code, status0.stderr).toBe(0);
        const daemonPid = (JSON.parse(status0.stdout) as { pid: number }).pid;
        expect(daemonPid).toBeGreaterThan(0);

        // 2. Live config set store.gateway A: exit 0, zero probe requests, same daemon PID.
        const setA = await cli([
          "config",
          "set",
          "store.gateway",
          gwA.url,
          "--json",
        ]);
        expect(setA.code, setA.stderr).toBe(0);
        expect(gwA.requests).toHaveLength(0);

        // 3. Immediately export cidA WITHOUT restarting daemon: exit 0, exact bytes, positive request delta, same PID.
        const outA1 = join(ws.outDir, "a1.bin");
        const getA1 = await cli([
          "fs",
          "get",
          `ipfs://${cidA.toString()}`,
          "-o",
          outA1,
        ]);
        expect(getA1.code, getA1.stderr).toBe(0);
        expect(await readFile(outA1)).toEqual(bytesA);
        const gwAReqsAfterA1 = gwA.requests.length;
        expect(gwAReqsAfterA1).toBeGreaterThan(0);
        expect(
          gwA.requests.every((r) => r.method === "GET" || r.method === "HEAD"),
        ).toBe(true);

        const status1 = await cli(["daemon", "status", "--json"]);
        expect((JSON.parse(status1.stdout) as { pid: number }).pid).toBe(
          daemonPid,
        );

        // 4. Repeat immediately: cached locally with zero new gateway requests.
        const outA2 = join(ws.outDir, "a2.bin");
        const getA2 = await cli([
          "fs",
          "get",
          `ipfs://${cidA.toString()}`,
          "-o",
          outA2,
        ]);
        expect(getA2.code, getA2.stderr).toBe(0);
        expect(await readFile(outA2)).toEqual(bytesA);
        expect(gwA.requests.length).toBe(gwAReqsAfterA1);

        // 5. Live rotation A -> B on the same daemon PID; fetch distinct cold cidB (trustless CAR/raw).
        const setB = await cli([
          "config",
          "set",
          "store.gateway",
          gwB.url,
          "--json",
        ]);
        expect(setB.code, setB.stderr).toBe(0);
        expect(gwB.requests).toHaveLength(0);

        const outB = join(ws.outDir, "b.bin");
        const getB = await cli([
          "fs",
          "get",
          `ipfs://${cidB.toString()}`,
          "-o",
          outB,
        ]);
        expect(getB.code, getB.stderr).toBe(0);
        expect(await readFile(outB)).toEqual(bytesB);
        expect(gwA.requests.length).toBe(gwAReqsAfterA1);
        expect(gwB.requests.length).toBeGreaterThan(0);

        // 6. Corrupt CID bytes from Gateway B fail verification and are NOT cached on disk.
        const outCorrupt = join(ws.outDir, "corrupt.bin");
        const getCorrupt = await cli([
          "fs",
          "get",
          `ipfs://${cidCorrupt.toString()}`,
          "-o",
          outCorrupt,
        ]);
        expect(getCorrupt.code).toBe(1);
        expect(existsSync(outCorrupt)).toBe(false);
        expect(
          existsSync(join(ws.storeDir, "blocks", cidCorrupt.toString())),
        ).toBe(false);

        // 7. Live reset + stop both Gateways: cached A & B stay offline-available, cold C misses cleanly.
        const resetRes = await cli([
          "config",
          "reset",
          "store.gateway",
          "--json",
        ]);
        expect(resetRes.code, resetRes.stderr).toBe(0);
        await gwA.close();
        await gwB.close();

        const outAOffline = join(ws.outDir, "a-offline.bin");
        const getAOffline = await cli([
          "fs",
          "get",
          `ipfs://${cidA.toString()}`,
          "-o",
          outAOffline,
        ]);
        expect(getAOffline.code, getAOffline.stderr).toBe(0);
        expect(await readFile(outAOffline)).toEqual(bytesA);

        const outCold = join(ws.outDir, "cold-c.bin");
        const getCold = await cli([
          "fs",
          "get",
          `ipfs://${cidCold.toString()}`,
          "-o",
          outCold,
        ]);
        expect(getCold.code).toBe(1);
        expect(existsSync(outCold)).toBe(false);

        // 8. Post-change store usage & GC work cleanly on the exact same daemon PID.
        const usageRes = await cli(["store", "usage", "--json"]);
        expect(usageRes.code, usageRes.stderr).toBe(0);
        const gcRes = await cli(["store", "gc", "--json"]);
        expect(gcRes.code, gcRes.stderr).toBe(0);
        const statusFinal = await cli(["daemon", "status", "--json"]);
        expect((JSON.parse(statusFinal.stdout) as { pid: number }).pid).toBe(
          daemonPid,
        );
      },
    );

    it(
      "acquires a never-requested cold CID after daemon restart from saved config and preserves env/public precedence (BUG-013)",
      { timeout: 120_000 },
      async () => {
        const ws = await makeIsolatedWorkspace("gw-cold-restart");
        const bytesRestart = Buffer.from("cold-restart-first-fetch-bytes");
        const cidRestart = CID.createV1(
          0x55,
          await sha256.digest(bytesRestart),
        );
        const carRestart = await encodeCar(cidRestart, bytesRestart);

        const bytesPublic = Buffer.from("public-config-fallback-bytes");
        const cidPublic = CID.createV1(0x55, await sha256.digest(bytesPublic));

        const gwSaved = await startLoggingGateway(
          new Map([
            [cidRestart.toString(), { raw: bytesRestart, car: carRestart }],
          ]),
        );
        cleanups.push(() => gwSaved.close());

        const gwPublic = await startLoggingGateway(
          new Map([[cidPublic.toString(), { raw: bytesPublic }]]),
        );
        cleanups.push(() => gwPublic.close());

        const publicCfgPath = join(ws.root, "public-content.json");
        await writeFile(
          publicCfgPath,
          JSON.stringify({
            backend: "local",
            dataDir: ws.storeDir,
            gateway: gwPublic.url,
          }),
        );

        const env = buildIsolatedEnv(ws.homeDir, ws.storeDir, {
          TASK_CONTENT_CONFIG: publicCfgPath,
        });
        const cli = (args: string[], customEnv = env) =>
          runBuiltCli(["--state-dir", ws.stateDir, ...args], customEnv);

        cleanups.push(async () => {
          await cli(["daemon", "stop"]).catch(() => {});
        });

        // Save user store.gateway and restart daemon to exercise cold bootstrap + cold Helia acquisition.
        const setRes = await cli([
          "config",
          "set",
          "store.gateway",
          gwSaved.url,
          "--json",
        ]);
        expect(setRes.code, setRes.stderr).toBe(0);
        const pidBefore = (
          JSON.parse((await cli(["daemon", "status", "--json"])).stdout) as {
            pid: number;
          }
        ).pid;

        const restartRes = await cli(["daemon", "restart", "--json"]);
        expect(restartRes.code, restartRes.stderr).toBe(0);
        const pidAfter = (
          JSON.parse((await cli(["daemon", "status", "--json"])).stdout) as {
            pid: number;
          }
        ).pid;
        expect(pidAfter).not.toBe(pidBefore);

        // First cold fetch of never-requested cidRestart must succeed on first attempt with real HTTP traffic.
        expect(gwSaved.requests).toHaveLength(0);
        const outRestart1 = join(ws.outDir, "restart-1.bin");
        const getRestart1 = await cli([
          "fs",
          "get",
          `ipfs://${cidRestart.toString()}`,
          "-o",
          outRestart1,
        ]);
        expect(getRestart1.code, getRestart1.stderr).toBe(0);
        expect(await readFile(outRestart1)).toEqual(bytesRestart);
        const savedReqs = gwSaved.requests.length;
        expect(savedReqs).toBeGreaterThan(0);

        // Second fetch uses local cache with zero new requests.
        const outRestart2 = join(ws.outDir, "restart-2.bin");
        const getRestart2 = await cli([
          "fs",
          "get",
          `ipfs://${cidRestart.toString()}`,
          "-o",
          outRestart2,
        ]);
        expect(getRestart2.code, getRestart2.stderr).toBe(0);
        expect(await readFile(outRestart2)).toEqual(bytesRestart);
        expect(gwSaved.requests.length).toBe(savedReqs);

        // Reset falls back live to TASK_CONTENT_CONFIG public gateway (gwPublic) without restart.
        const resetRes = await cli([
          "config",
          "reset",
          "store.gateway",
          "--json",
        ]);
        expect(resetRes.code, resetRes.stderr).toBe(0);
        const outPub = join(ws.outDir, "public-fallback.bin");
        const getPub = await cli([
          "fs",
          "get",
          `ipfs://${cidPublic.toString()}`,
          "-o",
          outPub,
        ]);
        expect(getPub.code, getPub.stderr).toBe(0);
        expect(await readFile(outPub)).toEqual(bytesPublic);
        expect(gwPublic.requests.length).toBeGreaterThan(0);
        expect(
          JSON.parse((await cli(["daemon", "status", "--json"])).stdout) as {
            pid: number;
          },
        ).toMatchObject({ pid: pidAfter });
      },
    );
  },
);
