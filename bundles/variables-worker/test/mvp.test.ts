import { test, expect, vi } from "vitest";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import {
  copyFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  lstat,
  rm,
  writeFile,
} from "node:fs/promises";
import { protectAccountOnly } from "@ipab/bundle/pointer/protected-files";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { runCli } from "@ipab/cli";
import { appSchema } from "@ipab/cli/devtools";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { CID } from "multiformats/cid";
import { ContentError, IpfsStore } from "@ipab/ipfs-store";
import {
  ownedNodes,
  shutdownOwned,
  nodeRuntime,
  waitOwnedPid,
  terminateOwnedPid,
  type OwnedNode,
} from "./owned-nodes.ts";
import { createScopeService, API_KEY } from "./helpers.ts";
import { doctorDevice } from "../../../apps/cli/dist/doctor.js";
import { accountIdentity } from "../../../apps/cli/dist/identity.js";
import {
  daemonEndpoint,
  daemonResponsive,
} from "../../../apps/cli/dist/daemon.js";
import type { DaemonStatusSnapshot } from "../../../apps/cli/dist/daemon-ui.js";
import { readPrivate } from "../../../apps/cli/dist/swarm-files.js";
import {
  artifactType,
  jsonBundle,
  swarmHeader,
  type SwarmContext,
} from "../../../apps/cli/dist/swarm.js";
import {
  assetName,
  KUBO_VERSION,
  releaseDigests,
} from "../../../apps/cli/dist/kubo-release.js";
import { keyId } from "@ipab/bundle/pointer/crypto";

interface Result {
  code: number;
  out: string;
  err: string;
}
const runtime = { process: nodeRuntime() };
test(
  "real isolated Kubo onboarding, uncached two-way content, multi-private-net isolation and resumable removal",
  { tags: ["release-e2e"], timeout: 360_000 },
  async ({ signal, onTestFinished }) => {
    const base = await realpath(tmpdir());
    const work = await mkdtemp(join(base, "ipab-onboarding-"));
    const states: string[] = [];
    let rejectHeadAllocation = false;
    let forbidScope = false,
      scopeCalls = 0;
    const server = createServer((incoming, outgoing) => {
      scopeCalls++;
      if (forbidScope) {
        outgoing.writeHead(403);
        outgoing.end();
        return;
      }
      void (async () => {
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of incoming) {
          const bytes = Uint8Array.from(chunk as Uint8Array);
          size += bytes.length;
          if (size > 131072) throw new Error("oversized test request");
          chunks.push(bytes);
        }
        const body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.length;
        }
        const headers = new Headers();
        for (const [k, value] of Object.entries(incoming.headers))
          if (typeof value === "string") headers.set(k, value);
        const url = `${origin}${incoming.url}`;
        const reject =
          rejectHeadAllocation &&
          incoming.method === "POST" &&
          /^\/v1\/[a-f0-9]{16}$/.test(incoming.url ?? "") &&
          new TextDecoder().decode(body).includes('"root"');
        const response = reject
          ? Response.json(
              {
                error: {
                  code: "injected",
                  message: "interrupted after freeze",
                },
              },
              { status: 503 },
            )
          : await service.fetch(url, {
              method: incoming.method ?? "GET",
              headers,
              ...(size ? { body } : {}),
            });
        outgoing.writeHead(
          response.status,
          Object.fromEntries(response.headers),
        );
        outgoing.end(new Uint8Array(await response.arrayBuffer()));
      })().catch((cause: unknown) => {
        outgoing.writeHead(500);
        outgoing.end(String(cause));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("no test port");
    const origin = `http://127.0.0.1:${address.port}`;
    const service = await createScopeService({ service: origin });
    const homes = {
      a: join(work, "a"),
      b: join(work, "b"),
      c: join(work, "c"),
      pivot: join(work, "pivot"),
    };
    for (const home of Object.values(homes)) {
      await mkdir(home);
      const state = join(home, "state");
      states.push(state);
      await writeFile(
        join(home, "content.json"),
        JSON.stringify({ backend: "local", dataDir: join(home, "content") }),
      );
    }
    let activeOperation: Promise<number> | undefined;
    const stopManager = async (state: string) => {
      if (!(await daemonResponsive(state))) return;
      const endpoint = await readPrivate<{ pid: number }>(
        join(state, "swarm-daemon"),
        "endpoint.json",
      );
      if (!endpoint)
        throw new Error("Owned daemon disappeared before shutdown.");
      terminateOwnedPid(endpoint.pid);
      await waitOwnedPid(endpoint.pid);
    };
    const stopManagers = async () => {
      for (const state of states) await stopManager(state);
    };
    const cli = async (
      who: keyof typeof homes,
      args: string[],
      expected = 0,
    ): Promise<Result> => {
      signal.throwIfAborted();
      vi.stubEnv("TASK_CONTENT_CONFIG", join(homes[who], "content.json"));
      let out = "",
        err = "";
      activeOperation = runCli(
        ["--json", ...args],
        {
          tty: false,
          out: (text) => {
            out += text + "\n";
          },
          err: (text) => {
            err += text + "\n";
          },
          confirm: () => Promise.resolve(true),
          readSecret: () => Promise.resolve(API_KEY),
        },
        {
          ...runtime.process.env,
          TASK_CONTENT_CONFIG: join(homes[who], "content.json"),
          HOME: homes[who],
          USERPROFILE: homes[who],
          IPAB_STATE_DIR: join(homes[who], "state"),
          TASK_CONTENT_CONFIG: join(homes[who], "content.json"),
          // Windows Firewall creates an inbound rule for every program that
          // listens off-loopback, so a real LAN listener in each fresh
          // kubo-bin path would prompt for authorization and stall automated
          // runs. Every node here is on this machine and reaches the others
          // over a loopback-only listener.
          IPAB_SWARM_LISTEN: "loopback",
          IPAB_SWARM_PIVOT: who === "pivot" ? "true" : "false",
        },
      );
      const code = await activeOperation;
      activeOperation = undefined;
      signal.throwIfAborted();
      if (code !== expected) {
        const logOwners: Array<keyof typeof homes> =
          who === "pivot" ? [who] : [who, "pivot"];
        for (const owner of logOwners) {
          try {
            const log = await readFile(
              join(homes[owner], "state", "swarm-daemon", "daemon.log"),
              "utf8",
            );
            err += `\n--- ${owner} daemon.log ---\n${log}`;
          } catch (cause) {
            if (!(
              cause instanceof Error &&
              "code" in cause &&
              cause.code === "ENOENT"
            ))
              throw cause;
          }
        }
      }
      expect(code, `${who}: ${args.join(" ")}\n${out}\n${err}`).toBe(expected);
      return { code, out, err };
    };
    const json = <T>(result: Result): T =>
      JSON.parse(result.out.trim().split("\n").at(-1)!) as T;
    const activatePivot = async (url: string, epoch: number) => {
      await cli("pivot", [
        "--swarm",
        "work",
        "swarm",
        "profile",
        "--pivot",
        "true",
      ]);
      await expect
        .poll(
          async () => {
            const endpoint = await daemonEndpoint(states[3]!);
            if (!endpoint) return false;
            const response = await fetch(`${endpoint.url}api/status`);
            expect(response.ok).toBe(true);
            const status = await response.json<DaemonStatusSnapshot>();
            return status.swarms.some(
              (swarm) =>
                swarm.url === url &&
                swarm.receiptRpc.active &&
                swarm.receiptRpc.epoch === epoch,
            );
          },
          { timeout: 15_000 },
        )
        .toBe(true);
    };
    // Inspection is public and never activates membership or a private source.
    const activateSwarm = async (who: keyof typeof homes, url: string) => {
      const context: SwarmContext = {
        store: new IpfsStore({
          backend: "local",
          dataDir: join(homes[who], "content"),
        }),
        env: {
          ...runtime.process.env,
          TASK_CONTENT_CONFIG: join(homes[who], "content.json"),
          HOME: homes[who],
          USERPROFILE: homes[who],
          IPAB_STATE_DIR: join(homes[who], "state"),
        },
        stateDir: join(homes[who], "state"),
        listen: "loopback",
        pivot: who === "pivot",
      };
      try {
        return await swarmHeader(context, url, true);
      } finally {
        await context.store.close();
      }
    };
    const apiSecrets = new Map<number, string>();
    const discoveredStates = new Set<string>(),
      trackedNodes = new Map<string, OwnedNode>();
    const childCli = (
      who: keyof typeof homes,
      args: string[],
      jsonMode = true,
    ): Promise<Result> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          runtime.process.execPath,
          [
            resolvePath("apps", "cli", "dist", "main.js"),
            ...(jsonMode ? ["--json"] : []),
            ...args,
          ],
          {
            env: {
              ...runtime.process.env,
              HOME: homes[who],
              USERPROFILE: homes[who],
              IPAB_STATE_DIR: join(homes[who], "state"),
              TASK_CONTENT_CONFIG: join(homes[who], "content.json"),
              IPAB_SWARM_LISTEN: "loopback",
              IPAB_SWARM_PIVOT: who === "pivot" ? "true" : "false",
            },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
          },
        );
        let out = "",
          err = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (text: string) => {
          out += text;
        });
        child.stderr.on("data", (text: string) => {
          err += text;
        });
        child.once("error", reject);
        child.once("close", (code) => {
          resolve({ code: code ?? 1, out, err });
        });
      });
    const nodeRecords = async (state: string) => {
      const records = await ownedNodes(state, !discoveredStates.has(state));
      if (records.length) discoveredStates.add(state);
      for (const record of records) {
        apiSecrets.set(record.api, record.auth);
        trackedNodes.set(record.repo, record);
      }
      return records;
    };
    const rpc = (port: number, command: string) =>
      fetch(`http://127.0.0.1:${port}/api/v0/${command}`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiSecrets.get(port) ?? ""}` },
        signal: AbortSignal.timeout(15_000),
      });
    const hasLocalBlock = async (
      port: number,
      cid: string,
    ): Promise<boolean> => {
      const response = await rpc(port, "refs/local");
      if (!response.ok)
        throw new Error(
          "Could not inspect this test node's local block inventory.",
        );
      // Blockstore inventory may reconstruct raw CIDs; codec is not part of its storage key.
      const expected = CID.parse(cid).multihash.bytes;
      return (await response.text())
        .split(/\r?\n/)
        .filter(Boolean)
        .some((line) => {
          const value = JSON.parse(line) as { Ref: string };
          const actual = CID.parse(value.Ref).multihash.bytes;
          return (
            actual.length === expected.length &&
            actual.every((byte, index) => byte === expected[index])
          );
        });
    };
    const makeContent = async (who: "a" | "b" | "c", label: string) => {
      const data = `${label}-${crypto.randomUUID()}`;
      const car = await encodeBundleCar(
        memoryTree(
          new Map([
            [
              ".bundle.yaml",
              new TextEncoder().encode(
                "title: Test\nentry: data.txt\ntype: .bundle-type.yaml\n",
              ),
            ],
            [
              ".bundle-type.yaml",
              new TextEncoder().encode("contentType: text/plain\n"),
            ],
            ["data.txt", new TextEncoder().encode(data)],
          ]),
        ),
      );
      const path = join(homes[who], `${label}.car`);
      try {
        await writeFile(path, car.stream);
      } finally {
        await car.close();
      }
      const result = await cli(who, ["bundle", "import", path]);
      return { cid: json<{ cid: string }>(result).cid, data };
    };
    const storeHasBlock = async (
      who: "a" | "b" | "c",
      cid: string,
    ): Promise<boolean> => {
      try {
        const file = await lstat(
          join(
            homes[who],
            "content",
            "blocks",
            CID.parse(cid).toV1().toString(),
          ),
        );
        if (!file.isFile() || file.isSymbolicLink())
          throw new Error("Invalid local Store block file.");
      } catch (cause) {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "ENOENT"
        )
          return false;
        throw cause;
      }
      const store = new IpfsStore({
        backend: "local",
        dataDir: join(homes[who], "content"),
      });
      try {
        await store.block.get(cid);
        return true;
      } catch (cause) {
        if (cause instanceof ContentError && cause.code === "missing_block")
          return false;
        throw cause;
      } finally {
        await store.close();
      }
    };
    const makeApp = async (label: string) => {
      const source = await makeContent("b", `${label}-source`);
      const marker = `${label}-${crypto.randomUUID()}`;
      const car = await encodeBundleCar(
        memoryTree(
          new Map([
            [
              ".bundle.yaml",
              new TextEncoder().encode(
                "title: Rotation App\nentry: app.json\ntype: .bundle-type.yaml\n",
              ),
            ],
            [
              ".bundle-type.yaml",
              new TextEncoder().encode(JSON.stringify(appSchema)),
            ],
            [
              "app.json",
              new TextEncoder().encode(
                JSON.stringify({
                  name: label,
                  version: "1.0.0",
                  entry: "resources/app.cjs",
                  source: { cid: source.cid },
                }),
              ),
            ],
            [
              "resources/app.cjs",
              new TextEncoder().encode(
                `process.stdout.write(${JSON.stringify(marker + "\n")});\n`,
              ),
            ],
          ]),
        ),
      );
      const path = join(homes.b, `${label}.car`);
      try {
        await writeFile(path, car.stream);
      } finally {
        await car.close();
      }
      const result = await cli("b", ["bundle", "import", path]);
      const cid = json<{ cid: string }>(result).cid;
      const store = new IpfsStore({
        dataDir: join(homes.b, "content"),
      });
      try {
        const artifactCid = await jsonBundle(store, artifactType, {
          value: cid,
          timestamp: new Date().toISOString(),
        });
        return { cid, artifactCid, source, marker };
      } finally {
        await store.close();
      }
    };
    let primaryFailure: Error | undefined;
    const cleanupErrors: unknown[] = [];
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () =>
      (cleanupPromise ??= (async () => {
        rejectHeadAllocation = false;
        vi.unstubAllEnvs();
        for (const state of states) {
          try {
            await stopManager(state);
            await nodeRecords(state);
          } catch (cause) {
            cleanupErrors.push(cause);
          }
        }
        for (const node of trackedNodes.values()) {
          try {
            await shutdownOwned(node);
            console.log(
              `Owned PID ${node.pid ?? "(not started)"} stopped: ${node.peerId}`,
            );
          } catch (cause) {
            cleanupErrors.push(cause);
          }
        }
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
        if (!cleanupErrors.length) {
          try {
            await rm(work, { recursive: true, force: true });
          } catch (cause) {
            cleanupErrors.push(cause);
          }
        }
      })());
    onTestFinished(async () => {
      if (activeOperation) await activeOperation;
      await cleanup();
      if (cleanupErrors.length)
        throw new AggregateError(
          cleanupErrors,
          `Owned-node cleanup failed: ${work}`,
        );
    }, 60_000);
    try {
      // Installing Kubo costs one GitHub API request plus a ~43MB archive. A
      // fresh state directory per run would repeat that every time, and the
      // unauthenticated API allows only 60 requests per hour, so repeated runs
      // fail with HTTP 403 or a download timeout and the test cannot be
      // automated. Reuse the checksum-installed program instead; doctor still
      // re-verifies the executable hash. No identity, repo, PSK, Store block,
      // port or daemon state is reused.
      for (const who of ["a", "b", "c", "pivot"] as const)
        await cli(who, ["config", "get", "state-dir"]);
      const executable =
        runtime.process.platform === "win32" ? "ipfs.exe" : "ipfs";
      const programFiles = [executable, "installation.json"];
      // Both @ipab/variables-worker and @ipab/cli run this journey, so a cache
      // inside one package's test tree would still install twice per release
      // run. Key it by pinned version, platform and architecture in the OS
      // temporary directory instead.
      const programCache =
        runtime.process.env.IPAB_TEST_KUBO_PROGRAM_CACHE ??
        join(
          tmpdir(),
          "ipab-test-kubo-program",
          `${runtime.process.platform}-${runtime.process.arch}`,
        );
      let cached = (
        await Promise.all(
          programFiles.map((file) =>
            lstat(join(programCache, file)).then(
              () => true,
              () => false,
            ),
          ),
        )
      ).every(Boolean);
      const seed = async () => {
        const directory = join(states[0]!, "kubo-bin");
        await mkdir(directory);
        await protectAccountOnly(directory);
        for (const file of programFiles) {
          await copyFile(join(programCache, file), join(directory, file));
          await protectAccountOnly(join(directory, file));
        }
        try {
          for (const file of await readdir(join(programCache, "archives"))) {
            const cache = join(states[0]!, "kubo-cache");
            await mkdir(cache, { recursive: true });
            await protectAccountOnly(cache);
            await copyFile(
              join(programCache, "archives", file),
              join(cache, file),
            );
            await protectAccountOnly(join(cache, file));
          }
        } catch (cause) {
          if (!(
            cause instanceof Error &&
            "code" in cause &&
            cause.code === "ENOENT"
          ))
            throw cause;
        }
        if (runtime.process.platform !== "win32")
          await chmod(join(directory, executable), 0o700);
      };
      if (cached) {
        await seed();
        console.log(
          "Reusing only the prior checksum-installed program; doctor verifies its executable hash. New identities, stores and repos remain isolated.",
        );
      }
      const runSetup = async () => {
        const env = {
          ...runtime.process.env,
          HOME: homes.a,
          USERPROFILE: homes.a,
        };
        const filename = assetName(KUBO_VERSION);
        const report = await doctorDevice(states[0]!, env, {
          fix: true,
          yes: true,
          tty: false,
          confirm: () => Promise.resolve(false),
          diagnostic: console.log,
          signal,
          skillsPort: {
            home: homes.a,
            catalog: () => Promise.resolve({ supported: [], detected: [] }),
            install: () =>
              Promise.reject(
                new Error("No Agents exist in this isolated Kubo fixture."),
              ),
          },
          ...(runtime.process.env.IPAB_TEST_KUBO_ARCHIVE
            ? {
                archive: runtime.process.env.IPAB_TEST_KUBO_ARCHIVE,
                release: {
                  version: KUBO_VERSION,
                  filename,
                  digest: releaseDigests[filename]!,
                  url: `https://github.com/ipfs/kubo/releases/download/v${KUBO_VERSION}/${filename}`,
                  size: 1,
                },
              }
            : {}),
        });
        expect(report.ready, JSON.stringify(report)).toBe(true);
        const identity = await accountIdentity(env);
        const installation = JSON.parse(
          await readFile(
            join(states[0]!, "kubo-bin", "installation.json"),
            "utf8",
          ),
        ) as { version: string };
        return {
          fingerprint: await keyId(identity.publicKey),
          kuboVersion: installation.version,
        };
      };
      let setup;
      try {
        setup = await runSetup();
      } catch (cause) {
        // A cached program from an earlier Kubo version fails the integrity
        // check; discard it once and install the pinned release instead.
        if (!cached) throw cause;
        await rm(programCache, { recursive: true, force: true });
        await rm(join(states[0]!, "kubo-bin"), {
          recursive: true,
          force: true,
        });
        await rm(join(states[0]!, "kubo-cache"), {
          recursive: true,
          force: true,
        });
        cached = false;
        setup = await runSetup();
      }
      if (!cached) {
        await mkdir(programCache, { recursive: true });
        for (const file of programFiles)
          await copyFile(
            join(states[0]!, "kubo-bin", file),
            join(programCache, file),
          );
        const archiveName = assetName(setup.kuboVersion);
        const cache = join(states[0]!, "kubo-cache", archiveName);
        try {
          await lstat(cache);
          await mkdir(join(programCache, "archives"), { recursive: true });
          await copyFile(cache, join(programCache, "archives", archiveName));
        } catch (cause) {
          if (!(
            cause instanceof Error &&
            "code" in cause &&
            cause.code === "ENOENT"
          ))
            throw cause;
        }
      }
      await cli("a", ["config", "set", "pointers.service", origin]);
      await cli("a", ["config", "set", "pointers.apiKey", "-"]);
      const creation = await childCli("a", [
        "swarm",
        "create",
        "--alias",
        "work",
        "--name",
        "Team",
      ]);
      expect(creation.code, creation.err).toBe(0);
      const url = json<{ configUrl: string }>(creation).configUrl;
      const ownerStatus = json<{
        ownerFingerprint: string;
        owner: string;
      }>(await cli("a", ["--swarm", "work", "swarm", "status", "--refresh"]));
      expect(ownerStatus.ownerFingerprint).toBe(setup.fingerprint);
      console.log("Device setup and CLI-owned detached node ready.");
      // Reuse only the installed executable on this physical test device, not
      // identity, repo, PSK, Store blocks, ports or daemon state.
      for (const state of states.slice(1)) {
        const binary = join(state, "kubo-bin");
        await mkdir(binary);
        await protectAccountOnly(binary);
        for (const filename of [executable, "installation.json"]) {
          await copyFile(
            join(states[0]!, "kubo-bin", filename),
            join(binary, filename),
          );
          await protectAccountOnly(join(binary, filename));
        }
        if (runtime.process.platform !== "win32")
          await chmod(join(binary, executable), 0o700);
      }
      const requestFile = join(work, "request.json");
      await cli("b", ["profile", "--name", "B"]);
      await cli("b", ["swarm", "set", "work", url]);
      await cli("b", ["swarm", "request", "work", "--output", requestFile]);
      const exactRequest = await readFile(requestFile, "utf8");
      await cli("b", [
        "--swarm",
        "work",
        "swarm",
        "export",
        "--output",
        join(work, "request-again.json"),
      ]);
      expect(await readFile(join(work, "request-again.json"), "utf8")).toBe(
        exactRequest,
      );
      await expect(activateSwarm("b", url)).rejects.toThrow(
        "No approved package yet",
      );
      const approval = await cli("a", [
        "swarm",
        "approve",
        requestFile,
        "--yes",
      ]);
      const summaryRequest = JSON.parse(exactRequest) as {
        v: number;
        member: string;
        requestedAt: string;
      };
      expect(summaryRequest.v).toBe(2);
      for (const value of [summaryRequest.member, summaryRequest.requestedAt])
        expect(approval.err).toContain(value);
      const pivotRequest = join(work, "request-pivot.json");
      await cli("pivot", ["swarm", "set", "work", url]);
      await cli("pivot", [
        "swarm",
        "request",
        "work",
        "--pivot",
        "--output",
        pivotRequest,
      ]);
      await cli("a", ["swarm", "approve", pivotRequest, "--pivot", "--yes"]);
      await activatePivot(url, 1);
      const repeated = await cli("a", [
        "swarm",
        "approve",
        requestFile,
        "--yes",
      ]);
      expect(repeated.err).toContain("Previously approved Request");
      const first = await makeContent("a", "a-fresh");
      await cli("a", [
        "--swarm",
        "work",
        "fs",
        "set",
        "notes/a",
        "--source",
        first.cid,
      ]);
      await activateSwarm("b", url);
      await cli("b", ["--swarm", "work", "swarm", "status", "--refresh"]);
      await cli(
        "b",
        ["--swarm", "work", "swarm", "update", "--name", "NotOwner"],
        1,
      );
      await cli("a", [
        "--swarm",
        "work",
        "swarm",
        "update",
        "--name",
        "Renamed",
      ]);
      await cli("b", ["profile", "--name", "Team"]);
      const nodesA = await nodeRecords(states[0]!),
        nodesB = await nodeRecords(states[1]!);
      const a = nodesA[0]!,
        b = nodesB[0]!;
      expect(b.peerId).not.toBe(a.peerId);
      expect(
        (await fetch(`http://127.0.0.1:${a.api}/api/v0/id`, { method: "POST" }))
          .ok,
      ).toBe(false);
      expect(await hasLocalBlock(b.api, first.cid)).toBe(false);
      expect(await storeHasBlock("b", first.cid)).toBe(false);
      const outputA = join(homes.b, "from-a");
      await cli("b", [
        "get",
        "--force",
        "ipab://work/notes/a",
        "--output",
        outputA,
      ]);
      expect(await readFile(join(outputA, "data.txt"), "utf8")).toBe(
        first.data,
      );
      expect(await hasLocalBlock(b.api, first.cid)).toBe(true);
      expect(await storeHasBlock("b", first.cid)).toBe(true);
      console.log(`A->B uncached Store/Kubo transfer PASS: ${first.cid}`);
      // Separate real CLI processes, with the verified test daemon stopped
      // and the Scope server rejecting every request during both commands.
      await stopManagers();
      await shutdownOwned(b);
      const beforeWarm = scopeCalls;
      forbidScope = true;
      try {
        const warmOutput = join(homes.b, "warm-local");
        const warm = await childCli("b", [
          "get",
          "ipab://work/notes/a",
          "--output",
          warmOutput,
        ]);
        expect(warm.code, warm.err).toBe(0);
        expect(await readFile(join(warmOutput, "data.txt"), "utf8")).toBe(
          first.data,
        );
        expect(scopeCalls).toBe(beforeWarm);
        expect((await nodeRecords(states[1]!))[0]!.pid).toBe(b.pid);
        await expect(rpc(b.api, "id")).rejects.toThrow();
      } finally {
        forbidScope = false;
      }
      await activatePivot(url, 1);
      // Only remove this fixture's local Store copy. The same warm Name must
      // now reauthorize, restart its private source and verify/cache the block.
      await rm(
        join(
          homes.b,
          "content",
          "blocks",
          CID.parse(first.cid).toV1().toString(),
        ),
      );
      const recoveredOutput = join(homes.b, "warm-miss");
      const recovered = await childCli("b", [
        "get",
        "ipab://work/notes/a",
        "--output",
        recoveredOutput,
      ]);
      expect(recovered.code, recovered.err).toBe(0);
      expect(await readFile(join(recoveredOutput, "data.txt"), "utf8")).toBe(
        first.data,
      );
      expect(scopeCalls).toBeGreaterThan(beforeWarm);
      expect(await storeHasBlock("b", first.cid)).toBe(true);
      expect((await nodeRecords(states[1]!))[0]!.peerId).toBe(b.peerId);
      const search = await childCli("b", [
        "--swarm",
        "work",
        "search",
        "notes/a",
      ]);
      expect(search.code, search.err).toBe(0);
      expect(search.out).toContain("notes/a");
      const second = await makeContent("b", "b-fresh");
      await cli("b", [
        "--swarm",
        "work",
        "fs",
        "set",
        "notes/b",
        "--source",
        second.cid,
      ]);
      expect(await hasLocalBlock(a.api, second.cid)).toBe(false);
      expect(await storeHasBlock("a", second.cid)).toBe(false);
      const outputB = join(homes.a, "from-b");
      await cli("a", [
        "get",
        "--force",
        "ipab://work/notes/b",
        "--output",
        outputB,
      ]);
      expect(await readFile(join(outputB, "data.txt"), "utf8")).toBe(
        second.data,
      );
      expect(await hasLocalBlock(a.api, second.cid)).toBe(true);
      expect(await storeHasBlock("a", second.cid)).toBe(true);
      console.log(`B->A uncached Store/Kubo transfer PASS: ${second.cid}`);
      // A real CLI child exits while its already-owned daemon remains responsive.
      const childResult = await new Promise<number | null>(
        (resolve, reject) => {
          const child = spawn(
            runtime.process.execPath,
            [
              resolvePath("apps", "cli", "dist", "main.js"),
              "--json",
              "--swarm",
              "work",
              "swarm",
              "status",
              "--local",
            ],
            {
              env: {
                ...runtime.process.env,
                HOME: homes.a,
                USERPROFILE: homes.a,
                IPAB_STATE_DIR: states[0]!,
                TASK_CONTENT_CONFIG: join(homes.a, "content.json"),
                IPAB_SWARM_LISTEN: "loopback",
              },
              stdio: "ignore",
              windowsHide: true,
            },
          );
          child.once("error", reject);
          child.once("close", resolve);
        },
      );
      expect(childResult).toBe(0);
      expect((await rpc(a.api, "id")).ok).toBe(true);
      const requestC = join(work, "request-c.json");
      await cli("c", ["profile", "--name", "C"]);
      await cli("c", ["swarm", "set", "work", url]);
      await cli("c", ["swarm", "request", "work", "--output", requestC]);
      await cli("a", ["swarm", "approve", requestC, "--yes"]);
      await activateSwarm("c", url);
      await cli("c", ["--swarm", "work", "swarm", "status", "--refresh"]);
      const c = (await nodeRecords(states[2]!))[0]!;
      await stopManager(states[2]!);
      await shutdownOwned(c);
      const secondUrl = json<{ configUrl: string }>(
        await cli("a", ["swarm", "create", "--alias", "other"]),
      ).configUrl;
      expect(secondUrl).not.toBe(url);
      const all = await nodeRecords(states[0]!);
      expect(all).toHaveLength(2);
      expect(new Set(all.map((n) => n.api)).size).toBe(2);
      expect(new Set(all.map((n) => n.peerId)).size).toBe(1);
      const other = all.find((n) => n.repo !== a.repo)!;
      const keyA = await readFile(join(a.repo, "swarm.key"), "utf8"),
        keyOther = await readFile(join(other.repo, "swarm.key"), "utf8");
      expect(keyA).not.toBe(keyOther);
      expect(
        await readFile(
          join(states[0]!, "kubo-bin", "installation.json"),
          "utf8",
        ),
      ).toContain(setup.kuboVersion);
      const connect = await rpc(
        other.api,
        `swarm/connect?arg=${encodeURIComponent(`/ip4/127.0.0.1/tcp/${a.swarm}/p2p/${a.peerId}`)}`,
      ).then(
        (response) => response.ok,
        () => false,
      );
      expect(connect).toBe(false);
      const last = await makeContent("b", "last-before-freeze");
      await cli("b", [
        "--swarm",
        "work",
        "fs",
        "set",
        "notes/final",
        "--source",
        last.cid,
      ]);
      expect(await hasLocalBlock(a.api, last.cid)).toBe(false);
      const appOld = await makeApp("app-old");
      const oldArtifact = json<{ cid: string }>(
        await cli("b", [
          "--swarm",
          "work",
          "publish",
          "apps/final",
          appOld.artifactCid,
        ]),
      ).cid;
      const appLast = await makeApp("app-final");
      await cli("b", [
        "--swarm",
        "work",
        "publish",
        "apps/final",
        appLast.artifactCid,
        "--expect",
        oldArtifact,
      ]);
      for (const cid of [
        appOld.cid,
        appOld.source.cid,
        appLast.cid,
        appLast.source.cid,
      ]) {
        expect(await hasLocalBlock(a.api, cid)).toBe(false);
        expect(await storeHasBlock("a", cid)).toBe(false);
      }
      const before = JSON.parse(await (await fetch(url)).text()) as {
        v: number;
        headId: string;
        scopeId: string;
        members: {
          publicKey: string;
          profileId: string;
          approvalId: string | null;
        }[];
      };
      expect(before.v).toBe(3);
      rejectHeadAllocation = true;
      const request = JSON.parse(exactRequest) as { member: string };
      const departedMember = before.members.find(
        (member) => member.publicKey === request.member,
      )!;
      await cli(
        "a",
        ["--swarm", "work", "swarm", "exclude", request.member, "--yes"],
        1,
      );
      const oldHeadUrl = `${origin}/v1/${before.scopeId}/${before.headId}`;
      const frozen = JSON.parse(await (await fetch(oldHeadUrl)).text()) as {
        root: string;
      };
      expect(frozen).not.toHaveProperty("status");
      console.log("Old HEAD frozen; allocation interruption persisted.");
      rejectHeadAllocation = false;
      await cli("a", ["--swarm", "work", "swarm", "resume"]);
      expect((await fetch(oldHeadUrl)).status).toBe(410);
      const final = json<{ epoch: number; root: string }>(
        await cli("a", ["--swarm", "work", "swarm", "status", "--refresh"]),
      );
      expect(final.epoch).toBe(2);
      expect(final.root).toBe(frozen.root);
      console.log(
        "Owner resume reached epoch 2 with identical final publication.",
      );
      expect(
        (
          await fetch(
            `${origin}/v1/${before.scopeId}/${departedMember.approvalId!}`,
          )
        ).status,
      ).toBe(410);
      expect(
        (
          await fetch(
            `${origin}/v1/${before.scopeId}/${departedMember.profileId}`,
          )
        ).status,
      ).toBe(410);
      const finalDirectory = join(homes.a, "final-before-freeze");
      await cli("a", [
        "get",
        "--force",
        "ipab://work/notes/final",
        "--output",
        finalDirectory,
      ]);
      expect(await readFile(join(finalDirectory, "data.txt"), "utf8")).toBe(
        last.data,
      );
      const appDirectory = join(homes.a, "app-after-rotation");
      await cli("a", [
        "get",
        "--force",
        "ipab://work/apps/final",
        "--output",
        appDirectory,
      ]);
      const execution = await childCli(
        "a",
        ["--swarm", "work", "exec", "--force", "ipab://work/apps/final"],
        false,
      );
      expect(execution.code, execution.err).toBe(0);
      expect(execution.out).toContain(appLast.marker);
      console.log(
        "Non-snapshot Artifact/App executable recovered after old network retirement.",
      );
      for (const item of [appOld, appLast]) {
        const directory = join(homes.a, `${item.marker}-source`);
        await cli("a", [
          "--swarm",
          "work",
          "get",
          item.source.cid,
          "--output",
          directory,
        ]);
        expect(await readFile(join(directory, "data.txt"), "utf8")).toBe(
          item.source.data,
        );
      }
      await stopManager(states[3]!);
      await activatePivot(url, 2);
      const third = await makeContent("a", "after-rotation");
      await cli("a", [
        "--swarm",
        "work",
        "fs",
        "set",
        "notes/new",
        "--source",
        third.cid,
      ]);
      await cli("b", ["--swarm", "work", "search", "new", "--force"], 1);
      await activateSwarm("c", url);
      const returnedC = json<{ epoch: number }>(
        await cli("c", ["--swarm", "work", "swarm", "status", "--refresh"]),
      );
      expect(returnedC.epoch).toBe(2);
      expect((await nodeRecords(states[2]!))[0]!.peerId).toBe(c.peerId);
      const remainingExecution = await childCli(
        "c",
        ["--swarm", "work", "exec", "--force", "ipab://work/apps/final"],
        false,
      );
      expect(remainingExecution.code, remainingExecution.err).toBe(0);
      expect(remainingExecution.out).toContain(appLast.marker);
      console.log(
        "Offline remaining member resumed with new package, key and App execution.",
      );
      const fromC = await makeContent("c", "remaining-member");
      await cli("c", [
        "--swarm",
        "work",
        "fs",
        "set",
        "notes/c",
        "--source",
        fromC.cid,
      ]);
      // Explicit reapproval of the same old non-expiring Request is allowed.
      await cli("a", ["swarm", "approve", requestFile, "--yes", "--again"]);
      await activateSwarm("b", url);
      await cli("b", ["--swarm", "work", "swarm", "status", "--refresh"]);
      expect((await nodeRecords(states[1]!))[0]!.epoch).toBe(2);
      console.log(
        `Kubo ${setup.kuboVersion}: A->B ${first.cid}, B->A ${second.cid}; both receiver refs/local inventory misses verified before fetch through an independent Pivot; separate 2 Scope repos/keys/ports with account-derived PeerID; CLI child exit retained daemon; uncached last pre-freeze publication preserved; interruption resumed to epoch 2, old HEAD/profile 410, old Request reapproved.`,
      );
    } catch (cause) {
      primaryFailure =
        cause instanceof Error
          ? cause
          : new Error("Onboarding test failed", { cause });
    } finally {
      await cleanup();
    }
    if (cleanupErrors.length)
      throw new AggregateError(
        primaryFailure === undefined
          ? cleanupErrors
          : [primaryFailure, ...cleanupErrors],
        `Owned-node cleanup failed; preserving isolated evidence at ${work}`,
      );
    if (primaryFailure !== undefined) throw primaryFailure;
  },
);
function resolvePath(...parts: string[]): string {
  return resolve("..", "..", ...parts);
}
