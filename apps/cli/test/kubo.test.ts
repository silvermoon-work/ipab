import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
  lstat,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { generateKeyPair, type KeyPair } from "@ipab/bundle/pointer/crypto";
import { uniqueId } from "@ipab/bundle/pointer/scope";
import {
  advertisedIps,
  BlockUnavailable,
  readWithPeers,
} from "../src/kubo-peers.js";
import {
  memberPeers,
  reconcilePeers,
  persistPeers,
  type PeeringPeer,
} from "../src/kubo-peering.js";
import type * as IdentityModule from "../src/identity.js";
import type * as ChildModule from "node:child_process";
import type * as OsModule from "node:os";
import type * as FilesModule from "node:fs/promises";
import type * as ProtectedFilesModule from "@ipab/bundle/pointer/protected-files";
import {
  assetName,
  officialDownloadUrl,
  releaseDigests,
} from "../src/kubo-release.js";
import {
  setupFailure,
  digest as fileDigest,
  inspectKubo,
  recoverableInstallation,
  runningManagedNodes,
  verifyExistingKuboArchive,
} from "../src/kubo-install.js";
import {
  checkCachedNode,
  kuboBinary,
  kuboEd25519Identity,
  kuboSource,
  peerId,
  peerProof,
  prepareNode,
  startNode,
  stopNode,
  KUBO_VERSION,
  type KuboNode,
  nodeRecord,
  nodeConnections,
  nodeReady,
  p2pClose,
  p2pForward,
  p2pList,
  p2pListen,
  pinAdd,
  pinRm,
} from "../src/kubo.js";

const ports = vi.hoisted(() => ({
  run: vi.fn<
    (
      file: string,
      args: readonly string[],
      options?: unknown,
    ) => Promise<{ stdout: string | Buffer; stderr: string }>
  >(),
  fetch: vi.fn<typeof fetch>(),
  spawn: vi.fn(),
  protect: vi.fn<(path: string, directory?: boolean) => Promise<void>>(),
  batch:
    vi.fn<(paths: readonly IdentityModule.ProtectedPath[]) => Promise<void>>(),
  secure: vi.fn<(path: string, directory?: boolean) => Promise<void>>(),
  platform: "win32",
  architecture: "x64",
  alive: false,
  killError: "",
  started: false,
  spawnError: false,
  portMode: "normal",
  nextPort: 61000,
  failArchiveWrite: false,
  programVersion: "0.43.2",
  repoVersion: "18",
}));
vi.mock("../src/identity.js", async () => ({
  ...(await vi.importActual<typeof IdentityModule>("../src/identity.js")),
  protectedPath: ports.protect,
  protectedPaths: ports.batch,
  secureNew: ports.secure,
}));
vi.mock("@ipab/bundle/pointer/protected-files", async (original) => ({
  ...(await original<typeof ProtectedFilesModule>()),
  requireAccountOnlyMany: () => Promise.resolve(),
}));
vi.mock("node:sqlite", () => ({
  DatabaseSync: class {
    exec() {}
    close() {}
  },
}));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof OsModule>()),
  networkInterfaces: () => ({
    vpn: [{ address: "100.64.0.10", family: "IPv4", internal: false }],
  }),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FilesModule>();
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args);
    if (
      ports.failArchiveWrite &&
      args[1] === "wx" &&
      typeof args[0] === "string" &&
      args[0].endsWith(".zip")
    )
      vi.spyOn(handle, "writeFile").mockRejectedValue(
        Object.assign(new Error("sensitive path"), { code: "ENOSPC" }),
      );
    return handle;
  };
  return { ...actual, open };
});
vi.mock("node:child_process", async () => {
  const actual =
      await vi.importActual<typeof ChildModule>("node:child_process"),
    { promisify } = await import("node:util");
  return {
    ...actual,
    execFile: Object.assign(() => {}, { [promisify.custom]: ports.run }),
    spawn: ports.spawn,
  };
});
vi.mock("node:net", async () => {
  const { EventEmitter: ServerEvents } = await import("node:events");
  return {
    createServer: () => {
      class Server extends ServerEvents {
        listen(_port: number, _ip: string, listener: () => void) {
          queueMicrotask(() => {
            if (ports.portMode === "error")
              this.emit("error", new Error("EADDRINUSE"));
            else listener();
          });
        }
        address() {
          return ports.portMode === "missing"
            ? null
            : ports.portMode === "string"
              ? "pipe"
              : { port: ports.nextPort++ };
        }
        close(listener?: (error?: Error) => void) {
          listener?.(
            ports.portMode === "close-error"
              ? new Error("port close failed")
              : undefined,
          );
        }
      }
      return new Server();
    },
  };
});
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const reviewedDigests = { ...releaseDigests };
function baselineRelease() {
  const filename = assetName(KUBO_VERSION);
  const archive = Buffer.from(`archive:${filename}`);
  return {
    version: KUBO_VERSION,
    filename,
    digest: digest(archive),
    size: archive.length,
    url: officialDownloadUrl(KUBO_VERSION, filename),
  };
}
const metadataUrl =
  "https://api.github.com/repos/ipfs/kubo/releases?per_page=100&page=1";
const urlOf = (input: string | URL | Request) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
describe(
  "managed Kubo failure and isolation boundaries",
  { tags: ["mock"] },
  () => {
    let root: string, scope: string, key: KeyPair;
    let originalProcess: NodeJS.Process;
    let executable: string;
    beforeEach(async () => {
      vi.resetAllMocks();
      ports.platform = "win32";
      ports.architecture = "x64";
      ports.alive = false;
      ports.started = false;
      ports.spawnError = false;
      ports.portMode = "normal";
      ports.nextPort = 61000;
      ports.failArchiveWrite = false;
      ports.programVersion = KUBO_VERSION;
      ports.repoVersion = "18";
      for (const name of Object.keys(reviewedDigests))
        Reflect.set(
          releaseDigests,
          name,
          digest(Buffer.from(`archive:${name}`)),
        );
      originalProcess = process;
      vi.stubGlobal(
        "process",
        new Proxy(originalProcess, {
          get(target, property, receiver) {
            if (property === "platform") return ports.platform;
            if (property === "arch") return ports.architecture;
            if (property === "kill")
              return () => {
                if (ports.killError)
                  throw Object.assign(new Error(ports.killError), {
                    code: ports.killError,
                  });
                if (!ports.alive)
                  throw Object.assign(new Error("not running"), {
                    code: "ESRCH",
                  });
                return true;
              };
            const value: unknown = Reflect.get(target, property, receiver);
            return value;
          },
        }),
      );
      const base = resolve(".test-work");
      await mkdir(base, { recursive: true });
      root = await mkdtemp(join(base, "kubo-mock-"));
      scope = "a".repeat(64);
      key = await generateKeyPair();
      ports.protect.mockImplementation(async (path) => {
        await lstat(path);
      });
      ports.batch.mockImplementation(async (paths) => {
        for (const entry of paths)
          await ports.protect(entry.path, entry.directory);
      });
      ports.secure.mockResolvedValue();
      ports.run.mockImplementation(async (_file, args, options) => {
        if (args[0] === "version" && args[1] === "--repo")
          return { stdout: ports.repoVersion + "\n", stderr: "" };
        if (args[0] === "commands")
          return {
            stdout: [
              "id",
              "swarm connect",
              "diag datastore put",
              "dag import",
              "dag export",
              "pin add",
              "block get",
              "config",
            ]
              .map((name) => `ipfs ${name}`)
              .join("\n"),
            stderr: "",
          };
        if (args[0] === "init") {
          const env = (options as { env: NodeJS.ProcessEnv }).env;
          await writeFile(
            join(env.IPFS_PATH!, "config"),
            JSON.stringify({
              Identity: { PeerID: peerId(key.publicRaw), PrivKey: "" },
              Addresses: {},
              Bootstrap: ["public"],
              Discovery: { MDNS: { Enabled: true } },
              Routing: { Type: "dht" },
              AutoTLS: { Enabled: true },
              AutoConf: { Enabled: true },
              AutoNAT: { ServiceMode: "enabled" },
              Swarm: {
                AddrFilters: [],
                DisableNatPortMap: false,
                EnableHolePunching: true,
                RelayClient: { Enabled: true },
                RelayService: { Enabled: true },
              },
            }),
          );
        }
        if (args[0] === "-xf") {
          const folder = join(args[3]!, "kubo");
          await mkdir(folder);
          await writeFile(
            join(folder, ports.platform === "win32" ? "ipfs.exe" : "ipfs"),
            "verified executable",
          );
        }
        return {
          stdout: ports.programVersion + "\n",
          stderr: "",
        };
      });
      ports.fetch.mockImplementation((input) => {
        const url = urlOf(input);
        if (url.includes("/id")) {
          if (!ports.started) throw new TypeError("connection refused");
          return Promise.resolve(Response.json({ ID: peerId(key.publicRaw) }));
        }
        if (url.includes("/shutdown")) {
          ports.started = false;
          ports.alive = false;
          ports.killError = "";
          return Promise.resolve(Response.json({}));
        }
        if (url.includes("/swarm/connect"))
          return Promise.resolve(Response.json({}));
        if (url.includes("/swarm/peering/ls"))
          return Promise.resolve(Response.json({ Peers: [] }));
        const filename = `kubo_v${KUBO_VERSION}_${ports.platform === "win32" ? "windows" : ports.platform}-${ports.architecture === "x64" ? "amd64" : "arm64"}.${ports.platform === "win32" ? "zip" : "tar.gz"}`;
        const archive = new TextEncoder().encode(`archive:${filename}`);
        return Promise.resolve(
          url === metadataUrl
            ? Response.json([
                {
                  tag_name: `v${KUBO_VERSION}`,
                  draft: false,
                  prerelease: false,
                  assets: [
                    {
                      name: filename,
                      digest: `sha256:${digest(archive)}`,
                      size: archive.length,
                      browser_download_url: `https://github.com/ipfs/kubo/releases/download/v${KUBO_VERSION}/${filename}`,
                    },
                  ],
                },
              ])
            : new Response(archive),
        );
      });
      vi.stubGlobal("fetch", ports.fetch);
      ports.spawn.mockImplementation(() => {
        class Child extends EventEmitter {
          pid = 10001;
          exitCode: number | null = null;
          signalCode: string | null = null;
          unref() {}
          kill() {
            ports.alive = false;
            ports.started = false;
            this.exitCode = 1;
            this.emit("close", 1);
            return true;
          }
        }
        const child = new Child();
        ports.alive = true;
        ports.started = !ports.spawnError;
        if (ports.spawnError)
          queueMicrotask(() => {
            child.emit("error", new Error("spawn failed"));
          });
        return child;
      });
      executable = await cachedProgram();
    });
    afterEach(async () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      for (const [name, hash] of Object.entries(reviewedDigests))
        Reflect.set(releaseDigests, name, hash);
      await rm(root, { recursive: true, force: true });
    });
    async function cachedProgram() {
      const directory = join(root, "kubo-bin");
      await mkdir(directory);
      const binary = join(
          directory,
          ports.platform === "win32" ? "ipfs.exe" : "ipfs",
        ),
        bytes = new TextEncoder().encode("verified executable");
      await writeFile(binary, bytes);
      await writeFile(
        join(directory, "installation.json"),
        JSON.stringify({ version: KUBO_VERSION, hash: digest(bytes) }),
      );
      return binary;
    }
    it("rejects invalid protected node fields instead of adopting ambiguous process or port bindings", () => {
      const base = {
        scope,
        peerId: peerId(key.publicRaw),
        api: 51001,
        gateway: 51002,
        swarm: 51003,
        auth: "a".repeat(43),
      };
      expect(
        nodeRecord({ ...base, pid: 1, epoch: 1, listen: "loopback" }, scope),
      ).toEqual({ ...base, pid: 1, epoch: 1, listen: "loopback" });
      expect(nodeRecord({ ...base, listen: "lan" }, scope).listen).toBe("lan");
      for (const changes of [
        { extra: true },
        { scope: "wrong" },
        { peerId: 1 },
        { peerId: "invalid" },
        { api: "51001" },
        { gateway: "51002" },
        { swarm: "51003" },
        { api: 0 },
        { gateway: 65536 },
        { swarm: 1.5 },
        { gateway: 51001 },
        { auth: 1 },
        { auth: "invalid" },
        { pid: "1" },
        { pid: 0 },
        { pid: 1.5 },
        { epoch: "1" },
        { epoch: 0 },
        { epoch: 1.5 },
        { listen: "public" },
      ])
        expect(() => nodeRecord({ ...base, ...changes }, scope)).toThrow(
          "managed-node record",
        );
    });
    it("inspects interrupted installation receipts without adopting missing or inconsistent programs", async () => {
      const directory = join(root, "kubo-bin");
      const stageName = "install-11111111-2222-3333-4444-555555555555";
      const stage = join(directory, stageName);
      const journal = join(directory, "installing.json");
      expect(await recoverableInstallation(root)).toBe(false);
      await writeFile(journal, JSON.stringify({ stage: "../outside" }));
      expect(await recoverableInstallation(root)).toBe(false);
      await mkdir(stage);
      await writeFile(journal, JSON.stringify({ stage: stageName }));
      const original = JSON.parse(
        await readFile(join(directory, "installation.json"), "utf8"),
      ) as unknown;
      expect(await recoverableInstallation(root)).toBe(true);
      await writeFile(join(stage, "original"), await readFile(executable));
      await writeFile(join(stage, "original.json"), JSON.stringify(original));
      expect(await recoverableInstallation(root)).toBe(true);
      await rm(join(directory, "installation.json"));
      expect(await recoverableInstallation(root)).toBe(false);
      await rm(join(stage, "original.json"));
      expect(await recoverableInstallation(root)).toBe(false);
      await writeFile(
        join(stage, "installation.json"),
        JSON.stringify(original),
      );
      expect(await recoverableInstallation(root)).toBe(true);
      await rm(executable);
      expect(await recoverableInstallation(root)).toBe(true);
      await rm(directory, { recursive: true });
      expect(await recoverableInstallation(root)).toBe(false);
    });
    it("treats live, uncertain and locked managed nodes as upgrade blockers, but not dead recorded processes", async () => {
      expect(await runningManagedNodes(root)).toBe(false);
      const directory = join(root, "swarm-nodes", scope);
      await mkdir(join(directory, "repo"), { recursive: true });
      const file = join(directory, "node.json");
      for (const pid of [0, -1, 1.5, "1", null]) {
        await writeFile(file, JSON.stringify({ pid }));
        await expect(runningManagedNodes(root)).rejects.toThrow(
          "process record",
        );
      }
      await writeFile(file, JSON.stringify({ pid: 10001 }));
      expect(await runningManagedNodes(root)).toBe(false);
      ports.alive = true;
      expect(await runningManagedNodes(root)).toBe(true);
      ports.alive = false;
      ports.killError = "EPERM";
      expect(await runningManagedNodes(root)).toBe(true);
      ports.killError = "";
      await writeFile(file, "{}");
      expect(await runningManagedNodes(root)).toBe(false);
      await writeFile(join(directory, "repo", "repo.lock"), "locked");
      expect(await runningManagedNodes(root)).toBe(true);
    });
    it("refuses non-files and oversized inputs before hashing or adopting an installation", async () => {
      await expect(fileDigest(join(root, "kubo-bin"), 100)).rejects.toThrow(
        "regular file",
      );
      await expect(fileDigest(executable, 1)).rejects.toThrow("exceeds limit");
      const directory = join(root, "kubo-bin");
      await rm(join(directory, "installation.json"));
      await expect(inspectKubo(root)).rejects.toThrow("Unrecorded");
      await rm(executable);
      expect(await inspectKubo(root)).toBeUndefined();
      await writeFile(join(directory, "operation.sqlite"), "");
      expect(await inspectKubo(root)).toBeUndefined();
      await writeFile(join(directory, "installing.json"), "{}");
      await expect(inspectKubo(root)).rejects.toThrow("interrupted");
    });
    it("requires official same-version verification metadata before acquiring a lock or downloading", async () => {
      const source = baselineRelease();
      const variants = [
        { ...source, version: "0.44.0" },
        { ...source, filename: "other.zip" },
        { ...source, url: "https://untrusted.example/program.zip" },
        { ...source, digest: "invalid" },
        { ...source, size: 0 },
        { ...source, size: 1.5 },
        { ...source, size: 151 * 1024 * 1024 },
        { ...source, digest: "a".repeat(64) },
        {
          version: "0.43.3",
          filename: assetName("0.43.3"),
          url: officialDownloadUrl("0.43.3", assetName("0.43.3")),
          digest: source.digest,
        },
      ];
      for (const variant of variants) {
        await expect(
          verifyExistingKuboArchive(root, variant),
        ).rejects.toMatchObject({
          code: "KUBO_SETUP_FAILED",
          phase: "same-version archive verification",
        });
      }
      expect(ports.fetch).not.toHaveBeenCalled();
      expect(await readdir(join(root, "kubo-bin"))).not.toContain(
        "operation.sqlite",
      );
    });
    it("verifies receipt provenance against the official archive member without executing an installed binary", async () => {
      const directory = join(root, "kubo-bin");
      const receipt = join(directory, "installation.json");
      const saved = JSON.parse(await readFile(receipt, "utf8")) as {
        version: string;
        hash: string;
      };
      await writeFile(
        receipt,
        JSON.stringify({ ...saved, archiveDigest: "a".repeat(64) }),
      );
      await expect(inspectKubo(root)).rejects.toThrow("conflicts");
      await writeFile(receipt, JSON.stringify(saved));
      const cache = join(root, "kubo-cache");
      await mkdir(cache);
      await writeFile(
        join(cache, assetName(KUBO_VERSION)),
        Buffer.from(`archive:${assetName(KUBO_VERSION)}`),
      );
      const run = ports.run.getMockImplementation()!;
      for (const [member, error] of [
        [Buffer.alloc(0), "nonempty"],
        [Buffer.from("different executable"), "does not match"],
      ] as const) {
        ports.run.mockImplementation((file, args, options) =>
          file === "tar" && args[0] === "-xOf"
            ? Promise.resolve({ stdout: member, stderr: "" })
            : run(file, args, options),
        );
        await expect(inspectKubo(root)).rejects.toThrow(error);
      }
      const member = await readFile(executable);
      ports.run.mockImplementation((file, args, options) =>
        file === "tar" && args[0] === "-xOf"
          ? Promise.resolve({ stdout: member, stderr: "" })
          : run(file, args, options),
      );
      expect(await inspectKubo(root)).toMatchObject({ provenance: true });
      expect(ports.run.mock.calls.every(([file]) => file === "tar")).toBe(true);
      const controller = new AbortController();
      controller.abort(new Error("cancel provenance inspection"));
      await expect(
        inspectKubo(root, undefined, controller.signal),
      ).rejects.toThrow("cancel provenance");
    });
    it("validates a changed installation as well as its original backup when diagnosing recovery", async () => {
      const directory = join(root, "kubo-bin");
      const stageName = "install-11111111-2222-3333-4444-555555555555";
      const stage = join(directory, stageName);
      await writeFile(
        join(directory, "installing.json"),
        JSON.stringify({ stage: 1 }),
      );
      expect(await recoverableInstallation(root)).toBe(false);
      await mkdir(stage);
      await writeFile(
        join(directory, "installing.json"),
        JSON.stringify({ stage: stageName }),
      );
      const receipt = join(directory, "installation.json");
      const original = JSON.parse(await readFile(receipt, "utf8")) as {
        version: string;
        hash: string;
      };
      await writeFile(join(stage, "original"), await readFile(executable));
      await writeFile(join(stage, "original.json"), JSON.stringify(original));
      await writeFile(executable, "verified replacement");
      await writeFile(
        receipt,
        JSON.stringify({
          ...original,
          hash: digest(Buffer.from("verified replacement")),
        }),
      );
      expect(await recoverableInstallation(root)).toBe(true);
      await writeFile(
        receipt,
        JSON.stringify({
          ...original,
          version: "0.43.3",
          hash: digest(Buffer.from("verified replacement")),
        }),
      );
      expect(await recoverableInstallation(root)).toBe(true);
      await writeFile(executable, "corrupt replacement");
      await expect(recoverableInstallation(root)).rejects.toThrow(
        "integrity mismatch",
      );
      expect(await readFile(join(stage, "original"), "utf8")).toBe(
        "verified executable",
      );
    });
    it.each([
      "http",
      "empty",
      "size",
      "journal-null",
      "journal-extra",
      "journal-stage",
      "journal-path",
      "recover-stage",
      "recover-absent",
    ] as const)(
      "retains installed bytes when same-version archive verification encounters %s",
      async (scenario) => {
        const before = await readFile(executable);
        const source = baselineRelease();
        const cache = join(root, "kubo-cache");
        await mkdir(cache);
        const journal = join(cache, "verification.json");
        const stageName = "verify-11111111-2222-3333-4444-555555555555";
        const values: Record<string, unknown> = {
          "journal-null": null,
          "journal-extra": { stage: stageName, extra: true },
          "journal-stage": { stage: 1 },
          "journal-path": { stage: "../outside" },
          "recover-stage": { stage: stageName },
          "recover-absent": { stage: stageName },
        };
        if (scenario in values)
          await writeFile(journal, JSON.stringify(values[scenario]));
        if (scenario === "recover-stage") {
          await mkdir(join(cache, stageName));
          await writeFile(join(cache, stageName, "temporary"), "incomplete");
        }
        await mkdir(join(cache, "preserve-untracked"));
        ports.fetch.mockResolvedValue(
          scenario === "http"
            ? new Response("denied", { status: 403 })
            : scenario === "empty"
              ? new Response(null, { status: 204 })
              : new Response(
                  scenario === "size"
                    ? Buffer.from("short")
                    : Buffer.from(`archive:${source.filename}`),
                ),
        );
        if (scenario.startsWith("recover")) {
          const run = ports.run.getMockImplementation()!;
          ports.run.mockImplementation((file, args, options) =>
            file === "tar" && args[0] === "-xOf"
              ? Promise.resolve({ stdout: before, stderr: "" })
              : run(file, args, options),
          );
          expect(await verifyExistingKuboArchive(root, source)).toBe(
            executable,
          );
          expect(await inspectKubo(root)).toMatchObject({ provenance: true });
          expect(await readdir(cache)).not.toContain(stageName);
          expect(await readdir(cache)).not.toContain("verification.json");
        } else {
          await expect(
            verifyExistingKuboArchive(root, source),
          ).rejects.toMatchObject({ code: "KUBO_SETUP_FAILED" });
          expect(await readdir(cache)).not.toContain(source.filename);
        }
        expect(await readdir(cache)).toContain("preserve-untracked");
        expect(await readFile(executable)).toEqual(before);
      },
    );
    it.each([
      "original",
      "candidate",
      "missing-receipt",
      "pending",
      "unrecorded",
      "null",
      "no-stage",
      "invalid-stage",
    ] as const)(
      "recovers only verified bytes from an interrupted installation with %s state",
      async (scenario) => {
        const directory = join(root, "kubo-bin");
        const receipt = join(directory, "installation.json");
        const stageName = "install-11111111-2222-3333-4444-555555555555";
        const stage = join(directory, stageName);
        const original = JSON.parse(await readFile(receipt, "utf8")) as {
          version: string;
          hash: string;
        };
        const bytes = await readFile(executable);
        await mkdir(stage);
        const intent =
          scenario === "null"
            ? null
            : scenario === "no-stage"
              ? {}
              : scenario === "invalid-stage"
                ? { stage: 1 }
                : { stage: stageName };
        await writeFile(
          join(directory, "installing.json"),
          JSON.stringify(intent),
        );
        if (["original", "candidate", "missing-receipt"].includes(scenario)) {
          await writeFile(join(stage, "original"), bytes);
          await writeFile(
            join(stage, "original.json"),
            JSON.stringify(original),
          );
          if (scenario === "candidate") {
            const replacement = Buffer.from("verified replacement");
            await writeFile(executable, replacement);
            await writeFile(
              receipt,
              JSON.stringify({ ...original, hash: digest(replacement) }),
            );
          } else if (scenario === "missing-receipt") await rm(receipt);
          else await writeFile(executable, "partially switched executable");
        } else if (["pending", "unrecorded"].includes(scenario)) {
          await rm(receipt);
          if (scenario === "pending")
            await writeFile(
              join(stage, "installation.json"),
              JSON.stringify(original),
            );
        }
        if (["original", "candidate", "pending"].includes(scenario)) {
          expect(await kuboBinary(root)).toBe(executable);
          expect(await readFile(executable)).toEqual(
            scenario === "candidate"
              ? Buffer.from("verified replacement")
              : bytes,
          );
          expect(await readdir(directory)).not.toContain("installing.json");
          expect(await readdir(directory)).not.toContain(stageName);
          expect(await inspectKubo(root)).toMatchObject({
            version: KUBO_VERSION,
          });
        } else {
          await expect(kuboBinary(root)).rejects.toMatchObject({
            code: "KUBO_SETUP_FAILED",
            phase: "installation",
          });
          expect(await readdir(directory)).toContain("installing.json");
          expect(await readFile(executable)).toEqual(bytes);
        }
        expect(ports.fetch).not.toHaveBeenCalled();
        expect(ports.run).not.toHaveBeenCalled();
      },
    );
    it("does not verify a stale authorization against a changed or removed installed version", async () => {
      const source = baselineRelease();
      const receipt = join(root, "kubo-bin", "installation.json");
      const saved = JSON.parse(await readFile(receipt, "utf8")) as {
        hash: string;
      };
      await writeFile(receipt, JSON.stringify({ ...saved, version: "0.43.3" }));
      await expect(verifyExistingKuboArchive(root, source)).rejects.toThrow(
        "changed since authorization",
      );
      await rm(receipt);
      await rm(executable);
      expect(await readdir(join(root, "kubo-bin"))).toEqual([
        "operation.sqlite",
      ]);
      await expect(verifyExistingKuboArchive(root, source)).rejects.toThrow(
        "changed since authorization",
      );
      expect(ports.fetch).not.toHaveBeenCalled();
    });
    async function fresh() {
      await rm(join(root, "kubo-bin"), { recursive: true, force: true });
    }
    async function node(): Promise<KuboNode> {
      return prepareNode(root, scope);
    }
    async function mutateRecord(change: Record<string, unknown>) {
      const path = join(root, "swarm-nodes", scope, "node.json"),
        record = JSON.parse(await readFile(path, "utf8")) as Record<
          string,
          unknown
        >;
      await writeFile(path, JSON.stringify({ ...record, ...change }));
    }
    it("rejects changed or inaccessible cached executables without replacing them", async () => {
      const diagnostic = vi.fn();
      expect(await kuboBinary(root, { diagnostic })).toBe(executable);
      expect(diagnostic).toHaveBeenCalledWith(
        expect.stringContaining(
          "reusing the existing installation. No download or reinstall needed.",
        ),
      );
      diagnostic.mockClear();
      await writeFile(executable, "tampered");
      await expect(kuboBinary(root, { diagnostic })).rejects.toThrow(
        "integrity mismatch",
      );
      expect(diagnostic).not.toHaveBeenCalledWith(
        expect.stringContaining("reusing the existing installation"),
      );
      ports.protect.mockRejectedValueOnce(
        new Error("account permission denied"),
      );
      await expect(kuboBinary(root)).rejects.toThrow("permission denied");
      expect(ports.fetch).not.toHaveBeenCalled();
    });
    it("batches existing repo directories and related credential files while still checking each required path", async () => {
      await node();
      ports.batch.mockClear();
      await node();
      const parent = join(root, "swarm-nodes");
      const directory = join(parent, scope);
      const repo = join(directory, "repo");
      expect(ports.batch).toHaveBeenCalledWith([
        { path: join(root, "kubo-bin", "installation.json") },
        { path: executable },
      ]);
      expect(ports.batch).toHaveBeenCalledWith(
        [parent, directory, repo].map((path) => ({ path, directory: true })),
      );
      expect(ports.batch).toHaveBeenCalledWith([
        { path: join(directory, "node.json") },
        { path: join(repo, "config") },
      ]);
      await rm(join(repo, "config"));
      await expect(node()).rejects.toMatchObject({ code: "ENOENT" });
      expect(ports.fetch).not.toHaveBeenCalled();
    });
    it("extracts a digest-verified official release without a separate archive layout whitelist", async () => {
      await fresh();
      const runner = ports.run.getMockImplementation()!;
      ports.run.mockImplementation((file, args, options) => {
        if (args[0] === "-tf")
          throw new Error("Archive layout inspection is not required.");
        return runner(file, args, options);
      });
      expect(await kuboBinary(root)).toBe(executable);
      expect(ports.secure).toHaveBeenCalledWith(
        expect.stringMatching(/install-.*\.zip$/),
        false,
        { inherit: true },
      );
      expect(
        (await readdir(join(root, "kubo-bin"))).some((name) =>
          name.startsWith("install-"),
        ),
      ).toBe(false);
      ports.platform = "linux";
      await fresh();
      expect(await kuboBinary(root)).toBe(join(root, "kubo-bin", "ipfs"));
    });
    it("persists verified archives and reuses cache offline with a known verified release target", async () => {
      await fresh();
      await kuboBinary(root);
      const filename = `kubo_v${KUBO_VERSION}_windows-amd64.zip`;
      expect(await readFile(join(root, "kubo-cache", filename), "utf8")).toBe(
        `archive:${filename}`,
      );
      await fresh();
      ports.fetch.mockClear();
      ports.fetch.mockRejectedValue(new Error("network unavailable"));
      expect(await kuboBinary(root, { release: baselineRelease() })).toBe(
        executable,
      );
      expect(ports.fetch).not.toHaveBeenCalled();
    });
    it("does not treat a cached archive as proof of the latest compatible release", async () => {
      await fresh();
      await kuboBinary(root);
      await fresh();
      ports.fetch.mockClear();
      ports.run.mockClear();
      ports.fetch.mockRejectedValue(new Error("metadata unavailable"));
      await expect(kuboBinary(root)).rejects.toMatchObject({
        code: "KUBO_SETUP_FAILED",
        phase: "release metadata",
      });
      expect(ports.fetch).toHaveBeenCalledOnce();
      expect(ports.fetch).toHaveBeenCalledWith(
        metadataUrl,
        expect.objectContaining({ redirect: "error" }),
      );
      expect(ports.run).not.toHaveBeenCalled();
    });
    it("healthy installation wins without cache checks; invalid cache blocks installation rather than redownload", async () => {
      const cache = join(root, "kubo-cache");
      await mkdir(cache);
      await writeFile(
        join(cache, `kubo_v${KUBO_VERSION}_windows-amd64.zip`),
        "damaged",
      );
      expect(await kuboBinary(root)).toBe(executable);
      await fresh();
      await expect(
        kuboBinary(root, { release: baselineRelease() }),
      ).rejects.toThrow("cache checksum mismatch");
      expect(ports.fetch).not.toHaveBeenCalled();
      expect(await readdir(join(root, "kubo-bin"))).not.toContain(
        "installation.json",
      );
    });
    it.each(["version", "repo", "commands"] as const)(
      "retains a healthy installation when candidate %s runtime verification fails",
      async (fault) => {
        const filename = "kubo_v0.43.3_windows-amd64.zip";
        const archive = join(root, "candidate.zip"),
          bytes = Buffer.from(`archive:${filename}`);
        await writeFile(archive, bytes);
        const before = await readFile(
          join(root, "kubo-bin", "installation.json"),
          "utf8",
        );
        ports.programVersion = fault === "version" ? "0.44.0" : "0.43.3";
        ports.repoVersion = fault === "repo" ? "19" : "18";
        const runner = ports.run.getMockImplementation()!;
        if (fault === "commands")
          ports.run.mockImplementation((file, args, options) =>
            args[0] === "commands"
              ? Promise.resolve({ stdout: "ipfs version\n", stderr: "" })
              : runner(file, args, options),
          );
        await expect(
          kuboBinary(root, {
            archive,
            upgrade: true,
            release: {
              version: "0.43.3",
              filename,
              digest: digest(bytes),
              size: bytes.length,
              url: `https://github.com/ipfs/kubo/releases/download/v0.43.3/${filename}`,
            },
          }),
        ).rejects.toThrow(/version mismatch|unsupported repo|required IPAB/);
        expect(await readFile(executable, "utf8")).toBe("verified executable");
        expect(
          await readFile(join(root, "kubo-bin", "installation.json"), "utf8"),
        ).toBe(before);
        expect(await readdir(join(root, "kubo-bin"))).not.toContain(
          "installing.json",
        );
      },
    );
    it("upgrades only after candidate verification and refuses a running-node switch", async () => {
      const filename = "kubo_v0.43.3_windows-amd64.zip";
      const archive = join(root, "candidate.zip"),
        bytes = Buffer.from(`archive:${filename}`);
      await writeFile(archive, bytes);
      const options = {
        archive,
        upgrade: true,
        release: {
          version: "0.43.3",
          filename,
          digest: digest(bytes),
          size: bytes.length,
          url: `https://github.com/ipfs/kubo/releases/download/v0.43.3/${filename}`,
        },
      };
      ports.programVersion = "0.43.3";
      const scopeDir = join(root, "swarm-nodes", scope);
      await mkdir(scopeDir, { recursive: true });
      await writeFile(
        join(scopeDir, "node.json"),
        JSON.stringify({ pid: 10001 }),
      );
      ports.alive = true;
      await expect(kuboBinary(root, options)).rejects.toThrow(
        "upgrade is blocked",
      );
      ports.alive = false;
      expect(await kuboBinary(root, options)).toBe(executable);
      expect(
        JSON.parse(
          await readFile(join(root, "kubo-bin", "installation.json"), "utf8"),
        ),
      ).toMatchObject({ version: "0.43.3", archiveDigest: digest(bytes) });
      expect(await readFile(join(root, "kubo-cache", filename))).toEqual(bytes);
    });
    it("reports stalled download progress every five seconds without a total deadline and verifies before extracting", async () => {
      await fresh();
      const original = ports.fetch.getMockImplementation()!;
      const chunk = new Uint8Array(1024 * 1024);
      const archive = Buffer.concat([chunk, chunk]);
      const filename = `kubo_v${KUBO_VERSION}_windows-amd64.zip`;
      const originalDigest = releaseDigests[filename]!;
      Reflect.set(releaseDigests, filename, digest(archive));
      let resume: ((response: Response) => void) | undefined;
      let announce: () => void;
      const ready = new Promise<void>((resolveReady) => {
        announce = resolveReady;
      });
      ports.fetch.mockImplementation(async (input, init) => {
        if (urlOf(input) === metadataUrl) {
          const response = await original(input, init);
          const metadata = (await response.json()) as {
            assets: { digest: string; size: number }[];
          }[];
          metadata[0]!.assets[0]!.digest = `sha256:${digest(archive)}`;
          metadata[0]!.assets[0]!.size = archive.length;
          return Response.json(metadata);
        }
        return new Promise<Response>((resolveResponse) => {
          resume = resolveResponse;
          announce();
        });
      });
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const messages: string[] = [];
      const installing = kuboBinary(root, {
        diagnostic: (text) => {
          messages.push(text);
        },
      });
      await ready;
      await vi.advanceTimersByTimeAsync(4_999);
      expect(messages.filter((text) => text.startsWith("Kubo:"))).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(messages.filter((text) => text.startsWith("Kubo:"))).toEqual([
        "Kubo: 0.0/2.0 MiB (0.0%); ETA unavailable; waiting for data (5s without new data)",
      ]);
      await vi.advanceTimersByTimeAsync(180_000);
      const downloadSignal = ports.fetch.mock.calls[1]?.[1]?.signal;
      expect(downloadSignal?.aborted).toBe(false);
      expect(messages.at(-1)).toContain("185s without new data");
      await vi.advanceTimersByTimeAsync(4_000);
      let transfer: ReadableStreamDefaultController<Uint8Array>;
      resume!(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              transfer = controller;
              controller.enqueue(chunk);
            },
          }),
        ),
      );
      await vi.waitFor(async () => {
        const directory = join(root, "kubo-bin");
        const stage = (await readdir(directory)).find((name) =>
          name.startsWith("install-"),
        );
        expect(stage).toBeDefined();
        expect((await lstat(join(directory, stage!, filename))).size).toBe(
          chunk.length,
        );
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(messages.at(-1)).toBe("Kubo: 1.0/2.0 MiB (50.0%); ETA ~1s");
      transfer!.enqueue(chunk);
      transfer!.close();
      expect(await installing).toBe(executable);
      Reflect.set(releaseDigests, filename, originalDigest);
      expect(messages.join()).not.toContain("Ctrl+C");
      expect(messages.join()).not.toContain("No total download timeout");
      const download = messages.findIndex((text) =>
        text.startsWith("Downloading "),
      );
      const checksum = messages.findIndex((text) =>
        text.includes("Verifying checksum"),
      );
      const extraction = messages.indexOf(
        "Extracting and verifying the Kubo executable...",
      );
      expect(download).toBeGreaterThanOrEqual(0);
      expect(checksum).toBeGreaterThan(download);
      expect(extraction).toBeGreaterThan(checksum);
      expect(messages[checksum]).toContain("2.0 MiB");
      const count = messages.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(messages).toHaveLength(count);
      expect(vi.getTimerCount()).toBe(0);
    });
    it("aborts and cleans a stalled download when the progress diagnostic fails", async () => {
      await fresh();
      const original = ports.fetch.getMockImplementation()!;
      let announce: () => void;
      const ready = new Promise<void>((resolveReady) => {
        announce = resolveReady;
      });
      ports.fetch.mockImplementation((input, init) => {
        if (urlOf(input) === metadataUrl) return original(input, init);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              const reason: unknown = init.signal?.reason;
              reject(
                reason instanceof Error
                  ? reason
                  : new Error("Unexpected cancellation reason", {
                      cause: reason,
                    }),
              );
            },
            { once: true },
          );
          announce();
        });
      });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const failure = new Error("Diagnostic output failed");
      const installing = kuboBinary(root, {
        diagnostic: (text) => {
          if (text.startsWith("Kubo:")) throw failure;
        },
      }).catch((cause: unknown) => cause);
      await ready;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await installing).toBeInstanceOf(Error);
      expect(String(await installing)).toContain("archive transfer");
      expect(await readdir(join(root, "kubo-bin"))).toEqual([
        "operation.sqlite",
      ]);
      expect(vi.getTimerCount()).toBe(0);
    });
    it.each(["headers", "body"])(
      "cancels during %s, removes partial files and allows retry",
      async (phase) => {
        await fresh();
        const original = ports.fetch.getMockImplementation()!;
        const controller = new AbortController();
        ports.fetch.mockImplementation((input, init) => {
          if (urlOf(input) === metadataUrl) return original(input, init);
          const failure = new Error("User cancelled setup");
          if (phase === "headers") {
            controller.abort(failure);
            return Promise.reject(failure);
          }
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(stream) {
                  queueMicrotask(() => {
                    controller.abort(failure);
                    stream.error(failure);
                  });
                },
              }),
            ),
          );
        });
        await expect(
          kuboBinary(root, { signal: controller.signal }),
        ).rejects.toThrow("User cancelled setup");
        expect(await readdir(join(root, "kubo-bin"))).toEqual([
          "operation.sqlite",
        ]);
        expect(ports.run).not.toHaveBeenCalled();
        ports.fetch.mockImplementation(original);
        expect(await kuboBinary(root)).toBe(executable);
      },
    );
    it("rejects unsupported platforms and release metadata failures before downloading", async () => {
      await fresh();
      ports.platform = "aix";
      await expect(kuboBinary(root)).rejects.toThrow("Unsupported");
      ports.platform = "win32";
      ports.architecture = "ia32";
      await expect(kuboBinary(root)).rejects.toThrow("Unsupported");
      ports.architecture = "x64";
      ports.fetch.mockResolvedValueOnce(
        new Response("unavailable", { status: 503 }),
      );
      await expect(kuboBinary(root)).rejects.toThrow(
        "release metadata (api.github.com/ipfs/kubo): operation failed",
      );
      for (const data of [
        { draft: true, prerelease: false, assets: [] },
        { draft: false, prerelease: true, assets: [] },
        { draft: false, prerelease: false, assets: [] },
        {
          draft: false,
          prerelease: false,
          assets: [
            {
              name: `kubo_v${KUBO_VERSION}_windows-amd64.zip`,
              digest: "bad",
              browser_download_url: "https://foreign.example",
            },
          ],
        },
        {
          draft: false,
          prerelease: false,
          assets: [
            {
              name: `kubo_v${KUBO_VERSION}_windows-amd64.zip`,
              digest: `sha256:${"a".repeat(64)}`,
              browser_download_url: "https://foreign.example",
            },
          ],
        },
      ]) {
        ports.fetch.mockResolvedValueOnce(
          Response.json([{ tag_name: `v${KUBO_VERSION}`, ...data }]),
        );
        await expect(kuboBinary(root)).rejects.toThrow(
          "release metadata (api.github.com/ipfs/kubo): operation failed",
        );
      }
    });
    it.each([undefined, -1, 1.5, 151 * 1024 * 1024])(
      "rejects invalid official archive size %s before downloading",
      async (size) => {
        await fresh();
        const original = ports.fetch.getMockImplementation()!;
        const metadata = (await (await original(metadataUrl)).json()) as {
          assets: { size?: number }[];
        }[];
        if (size === undefined) delete metadata[0]!.assets[0]!.size;
        else metadata[0]!.assets[0]!.size = size;
        ports.fetch.mockResolvedValueOnce(Response.json(metadata));
        await expect(kuboBinary(root)).rejects.toThrow(
          "release metadata (api.github.com/ipfs/kubo): operation failed",
        );
        expect(ports.fetch).toHaveBeenCalledOnce();
        expect(ports.run).not.toHaveBeenCalled();
      },
    );
    it("rejects download failure, checksum mismatch and wrong executable version", async () => {
      await fresh();
      const original = ports.fetch.getMockImplementation()!;
      ports.fetch.mockImplementation((input, init) =>
        urlOf(input) === metadataUrl
          ? original(input, init)
          : Promise.resolve(new Response("failed", { status: 500 })),
      );
      await expect(kuboBinary(root)).rejects.toThrow(
        "archive transfer (github.com/ipfs/kubo): Kubo download failed (HTTP 500)",
      );
      ports.fetch.mockImplementation((input, init) =>
        urlOf(input) === metadataUrl
          ? original(input, init)
          : Promise.resolve(
              new Response(
                new Uint8Array(
                  new TextEncoder().encode(
                    `archive:kubo_v${KUBO_VERSION}_windows-amd64.zip`,
                  ).length,
                ),
              ),
            ),
      );
      await expect(kuboBinary(root)).rejects.toThrow("checksum mismatch");
      ports.fetch.mockImplementation(original);
      const runner = ports.run.getMockImplementation()!;
      ports.run.mockImplementation((file, args, opts) =>
        args[0] === "version"
          ? Promise.resolve({ stdout: "0.0.0", stderr: "" })
          : runner(file, args, opts),
      );
      await expect(kuboBinary(root)).rejects.toThrow("version mismatch");
      expect(
        (await readdir(join(root, "kubo-bin"))).filter((name) =>
          name.startsWith("install-"),
        ),
      ).toEqual([]);
    });
    const archiveName = `kubo_v${KUBO_VERSION}_windows-amd64.zip`;
    it("installs a verified local archive offline, rejects a different platform before execution, and preserves the verified install", async () => {
      await fresh();
      const archive = join(root, "copied.zip");
      await writeFile(
        archive,
        `archive:${archiveName.replace("amd64", "arm64")}`,
      );
      await expect(kuboBinary(root, { archive })).rejects.toThrow(
        "archive verification (local archive): Kubo archive checksum mismatch",
      );
      expect(ports.run).not.toHaveBeenCalled();
      await writeFile(archive, `archive:${archiveName}`);
      await expect(kuboBinary(root, { archive })).resolves.toBe(executable);
      const record = join(root, "kubo-bin", "installation.json");
      const before = await readFile(record);
      await expect(kuboBinary(root, { archive })).resolves.toBe(executable);
      await writeFile(archive, "modified");
      await expect(kuboBinary(root, { archive })).rejects.toThrow(
        "checksum mismatch",
      );
      expect(await readFile(record)).toEqual(before);
      expect(ports.fetch).not.toHaveBeenCalled();
      expect(ports.spawn).not.toHaveBeenCalled();
    });
    it("distinguishes metadata failure, a truncated/timed out transfer, and a disk write failure; removes only its own staging", async () => {
      await fresh();
      const base = join(root, "kubo-bin"),
        legacy = `${"x".repeat(43)}.zip`;
      await mkdir(base);
      await writeFile(join(base, legacy), "unknown archive");
      const diagnostic = vi.fn();
      const original = ports.fetch.getMockImplementation()!;
      ports.fetch.mockRejectedValueOnce(
        new TypeError("secret url", {
          cause: Object.assign(new Error(), { code: "ECONNRESET" }),
        }),
      );
      await expect(kuboBinary(root, { diagnostic })).rejects.toThrow(
        "release metadata (api.github.com/ipfs/kubo): ECONNRESET",
      );
      expect(
        diagnostic.mock.calls.filter(
          ([line]) =>
            typeof line === "string" &&
            line.startsWith("Untracked Kubo staging files"),
        ),
      ).toHaveLength(1);
      for (const reason of [
        Object.assign(new Error("secret path"), { code: "ECONNRESET" }),
        new DOMException("secret path", "TimeoutError"),
      ]) {
        ports.fetch.mockImplementation((url, init) =>
          urlOf(url) === metadataUrl
            ? original(url, init)
            : Promise.resolve(
                new Response(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(new Uint8Array([1, 2, 3]));
                    },
                    pull(controller) {
                      controller.error(reason);
                    },
                  }),
                ),
              ),
        );
        await expect(kuboBinary(root)).rejects.toThrow(
          `archive transfer (github.com/ipfs/kubo): ${reason.name === "TimeoutError" ? "TimeoutError" : "ECONNRESET"}`,
        );
      }
      ports.fetch.mockImplementation(original);
      ports.failArchiveWrite = true;
      await expect(kuboBinary(root)).rejects.toThrow(
        "archive transfer (github.com/ipfs/kubo): ENOSPC",
      );
      expect((await readdir(base)).sort()).toEqual(
        [legacy, "operation.sqlite"].sort(),
      );
    });
    it("finishes a verified published binary after interruption but never adopts unrecorded or changed programs", async () => {
      const dir = join(root, "kubo-bin"),
        record = "installation.json",
        stage = "install-12345678-1234-1234-a234-123456789012";
      await mkdir(join(dir, stage));
      const verified = await readFile(join(dir, record));
      await rm(join(dir, record));
      await expect(kuboBinary(root)).rejects.toThrow("not adopted");
      await writeFile(join(dir, stage, record), verified);
      await writeFile(join(dir, "installing.json"), JSON.stringify({ stage }));
      await writeFile(executable, "manual replacement");
      await expect(kuboBinary(root)).rejects.toThrow("integrity mismatch");
      await expect(lstat(join(dir, record))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await writeFile(executable, "verified executable");
      await expect(kuboBinary(root)).resolves.toBe(executable);
      expect(await readFile(join(dir, record))).toEqual(verified);
      expect(await readdir(dir)).not.toContain(stage);
      expect(ports.run).not.toHaveBeenCalled();
      expect(ports.fetch).not.toHaveBeenCalled();
    });
    it("never creates a new node identity over a missing managed record or accepts malformed ports/tokens", async () => {
      const prepared = await node();
      await expect(prepareNode(root, "bad")).rejects.toThrow("Scope identity");
      for (const data of [
        { peerId: 1 },
        { api: "80@foreign.example" },
        { api: 0 },
        { gateway: 61000 },
        { swarm: 70000 },
        { auth: "bad" },
        { pid: -1 },
        { epoch: 0 },
        { listen: "public" },
        { unexpected: true },
      ]) {
        const path = join(root, "swarm-nodes", scope, "node.json"),
          original = await readFile(path, "utf8");
        await mutateRecord(data);
        await expect(node()).rejects.toThrow("managed-node record");
        await writeFile(path, original);
      }
      await writeFile(join(prepared.repo, "swarm.key"), "old private key");
      await rm(join(root, "swarm-nodes", scope, "node.json"));
      await expect(node()).rejects.toThrow("record is missing");
    });
    it("binds a new loopback repo to loopback, advertises only loopback and refuses to rebind an existing repo", async () => {
      await fresh();
      const loopback = await prepareNode(root, scope, "loopback");
      const config = JSON.parse(
        await readFile(join(loopback.repo, "config"), "utf8"),
      ) as { Addresses: { Swarm: string[] } };
      const listening = config.Addresses.Swarm[0]!;
      expect(listening.startsWith("/ip4/127.0.0.1/tcp/")).toBe(true);
      // A loopback-only listener is unreachable from other devices, so no
      // private LAN address may be advertised for it.
      expect(loopback.addresses).toEqual([
        `${listening}/p2p/${loopback.peerId}`,
      ]);
      await expect(prepareNode(root, scope, "lan")).rejects.toThrow(
        "different mode",
      );
      await expect(prepareNode(root, scope, "loopback")).resolves.toBeDefined();
    });
    it("reports port allocation failures without starting a daemon or touching a different repo", async () => {
      for (const mode of [
        "error",
        "missing",
        "string",
        "close-error",
      ] as const) {
        ports.portMode = mode;
        await expect(node()).rejects.toThrow();
        expect(ports.spawn).not.toHaveBeenCalled();
      }
    });
    it("cancels a lazy private-node activation even when its verified program needs reinstalling", async () => {
      await fresh();
      const controller = new AbortController();
      let notify!: () => void;
      const fetching = new Promise<void>((resolve) => {
        notify = resolve;
      });
      ports.fetch.mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            notify();
            init!.signal!.addEventListener(
              "abort",
              () => {
                reject(new Error("cancelled transport"));
              },
              { once: true },
            );
          }),
      );
      const result = expect(
        startNode(root, scope, "a".repeat(64), 1, "loopback", {
          self: peerId(key.publicRaw),
          peers: [],
          signal: controller.signal,
        }),
      ).rejects.toThrow("export cancelled");
      await fetching;
      controller.abort(new Error("export cancelled"));
      await result;
      expect(ports.spawn).not.toHaveBeenCalled();
      expect(await readdir(join(root, "kubo-bin"))).not.toContain(
        "installation.json",
      );
    });
    it("checks a cached membership against the protected node identity and epoch without contacting the daemon", async () => {
      const prepared = await node();
      await mutateRecord({ epoch: 3 });
      await expect(
        checkCachedNode(root, scope, 2, prepared.peerId),
      ).rejects.toThrow("retry with --refresh");
      await expect(
        checkCachedNode(root, scope, 3, "different"),
      ).rejects.toThrow("identity or epoch");
      await expect(
        checkCachedNode(root, scope, 3, prepared.peerId),
      ).resolves.toBeUndefined();
      expect(ports.fetch).not.toHaveBeenCalled();
      expect(ports.spawn).not.toHaveBeenCalled();
    });
    it("validates PeerID possession and rejects unsupported or mismatched stored node keys", async () => {
      const prepared = await node(),
        path = join(prepared.repo, "config");
      await expect(peerProof(prepared, "proof")).rejects.toThrow("Ed25519");
      const config = JSON.parse(await readFile(path, "utf8")) as Record<
        string,
        unknown
      >;
      const seed = Buffer.from(key.privatePkcs8, "base64url").subarray(-32);
      const privateKey = Buffer.concat([
        Buffer.from([8, 1, 18, 64]),
        seed,
        Buffer.from(key.publicRaw, "base64url"),
      ]).toString("base64");
      await writeFile(
        path,
        JSON.stringify({ ...config, Identity: { PrivKey: privateKey } }),
      );
      expect((await peerProof(prepared, "proof")).publicKey).toBe(
        key.publicRaw,
      );
      await expect(
        peerProof({ ...prepared, peerId: "foreign" }, "proof"),
      ).rejects.toThrow("mismatch");
    });
    it("reuses the account Ed25519 key for managed Kubo repo identity and derives PeerID deterministically", async () => {
      const accountScope = "d".repeat(64);
      const account = {
        publicKey: key.publicRaw,
        privateKey: key.privatePkcs8,
      };
      const expected = kuboEd25519Identity(account);
      expect(expected.peerId).toBe(peerId(key.publicRaw));
      const prepared = await prepareNode(root, accountScope, "lan", account);
      expect(prepared.peerId).toBe(expected.peerId);
      const savedConfig = JSON.parse(
        await readFile(join(prepared.repo, "config"), "utf8"),
      ) as { Identity: { PeerID: string; PrivKey: string } };
      expect(savedConfig.Identity.PeerID).toBe(expected.peerId);
      expect(savedConfig.Identity.PrivKey).toBe(expected.privKey);
      expect((await peerProof(prepared, "account-proof")).publicKey).toBe(
        key.publicRaw,
      );
    });
    it("observes direct and relay connections with authenticated ownership checks and never dials or reconfigures", async () => {
      const node: KuboNode = {
        repo: root,
        peerId: peerId(key.publicRaw),
        api: "http://127.0.0.1:61000",
        gateway: "http://127.0.0.1:61001",
        auth: "local-secret",
        addresses: [],
      };
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ ID: node.peerId }));
      ports.fetch.mockResolvedValueOnce(
        Response.json({
          Peers: [
            { Peer: "direct-peer", Addr: "/ip4/127.0.0.1/tcp/4001" },
            {
              Peer: "relayed-peer",
              Addr: "/ip4/127.0.0.1/tcp/4002/p2p/relay/p2p-circuit",
            },
          ],
        }),
      );
      expect(await nodeConnections(node)).toEqual([
        {
          peerId: "direct-peer",
          address: "/ip4/127.0.0.1/tcp/4001",
          transport: "direct",
        },
        {
          peerId: "relayed-peer",
          address: "/ip4/127.0.0.1/tcp/4002/p2p/relay/p2p-circuit",
          transport: "relay",
        },
      ]);
      expect(ports.fetch.mock.calls.map(([url]) => urlOf(url))).toEqual([
        `${node.api}/api/v0/id`,
        `${node.api}/api/v0/swarm/peers`,
      ]);
      for (const [, init] of ports.fetch.mock.calls)
        expect(init).toMatchObject({
          method: "POST",
          headers: { authorization: "Bearer local-secret" },
          redirect: "error",
        });
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ ID: "foreign-peer" }));
      await expect(nodeConnections(node)).rejects.toThrow("another node");
      expect(ports.fetch).toHaveBeenCalledOnce();
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
      await expect(nodeConnections(node)).rejects.toThrow(
        "authorization failed",
      );
      expect(ports.fetch).toHaveBeenCalledOnce();
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ ID: node.peerId }));
      ports.fetch.mockResolvedValueOnce(Response.json({ Peers: null }));
      expect(await nodeConnections(node)).toEqual([]);
    });

    it("rejects invalid PSKs, foreign API identities and authorization failures before controlling a node", async () => {
      await expect(startNode(root, scope, "bad", 1)).rejects.toThrow(
        "Swarm key",
      );
      ports.started = true;
      for (const response of [
        Response.json({ ID: "foreign" }),
        new Response("unauthorized", { status: 401 }),
        new Response("forbidden", { status: 403 }),
      ]) {
        ports.fetch.mockResolvedValueOnce(response);
        await expect(
          startNode(root, scope, "a".repeat(64), 1),
        ).rejects.toThrow();
        expect(ports.spawn).not.toHaveBeenCalled();
      }
    });
    it("starts only its owned repo, reuses an approved epoch and rejects changed PSK files", async () => {
      const started = await startNode(root, scope, "a".repeat(64), 1);
      expect(ports.spawn).toHaveBeenCalledOnce();
      expect((ports.spawn.mock.calls[0] as unknown[])[1]).toEqual([
        "daemon",
        "--enable-gc=false",
        "--migrate=false",
      ]);
      ports.secure.mockClear();
      await startNode(root, scope, "a".repeat(64), 1);
      expect(ports.spawn).toHaveBeenCalledOnce();
      expect(ports.secure).not.toHaveBeenCalled();
      await writeFile(join(started.repo, "swarm.key"), "tampered");
      await expect(startNode(root, scope, "a".repeat(64), 1)).rejects.toThrow(
        "approved epoch",
      );
    });
    it("stops and waits for its old owned PID before switching epochs, and reports a node that refuses to stop", async () => {
      const started = await startNode(root, scope, "a".repeat(64), 1);
      await startNode(root, scope, "b".repeat(64), 2);
      expect(ports.spawn).toHaveBeenCalledTimes(2);
      await stopNode(started);
      expect(ports.alive).toBe(false);
      ports.started = true;
      ports.alive = true;
      const original = ports.fetch.getMockImplementation()!;
      ports.fetch.mockImplementation((input, init) =>
        urlOf(input).includes("/shutdown")
          ? Promise.resolve(Response.json({}))
          : original(input, init),
      );
      vi.useFakeTimers();
      const stopping = stopNode({ ...started, pid: 10001 }).catch(
        (cause: unknown) => cause,
      );
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await stopping).toBeInstanceOf(Error);
    });
    it("cleans a spawned process if readiness or spawn fails instead of leaving an untracked background daemon", async () => {
      ports.spawnError = true;
      const result = startNode(root, scope, "a".repeat(64), 1).catch(
        (cause: unknown) => cause,
      );
      expect(await result).toBeInstanceOf(Error);
      expect(ports.alive).toBe(false);
    });
    it("advertises routed LAN/VPN interfaces, never an internal or known bridge, and deduplicates before capping", () => {
      const item = (address: string, internal = false) => ({
        family: "IPv4",
        address,
        internal,
      });
      const interfaces = {
        docker0: [item("172.17.0.1")],
        "br-deadbeef": [item("172.18.0.1")],
        "vEthernet (WSL)": [item("172.19.0.1")],
        lo: [item("10.0.0.5", true), item("127.0.0.1")],
        eth0: Array.from({ length: 17 }, () => item("172.17.1.1")),
        tailscale0: [item("100.64.1.2")],
      };
      expect(advertisedIps("lan", interfaces)).toEqual([
        "172.17.1.1",
        "100.64.1.2",
      ]);
      expect(advertisedIps("lan", { lo: interfaces.lo })).toEqual([]);
      expect(advertisedIps("loopback", interfaces)).toEqual(["127.0.0.1"]);
    });
    const address = (peer: string, ip = "10.0.0.1") =>
      `/ip4/${ip}/tcp/4001/p2p/${peer}`;
    const miss = () =>
      Response.json(
        {
          Message:
            "block was not found locally (offline): ipld: could not find test",
        },
        { status: 500 },
      );
    it("uses only approved other members, prefers explicit profile routes to stale bootstrap and preserves loopback", () => {
      expect(
        memberPeers(
          "Self",
          new Map([
            ["Self", [address("Self")]],
            [
              "Member",
              [
                address("Member", "127.0.0.1"),
                address("Member", "10.0.0.2"),
                address("Member", "10.0.0.2"),
              ],
            ],
            ["Other", []],
          ]),
          [
            address("Unapproved"),
            address("Member", "10.0.0.3"),
            address("Other"),
          ],
        ),
      ).toEqual([
        {
          ID: "Member",
          Addrs: ["/ip4/10.0.0.2/tcp/4001", "/ip4/127.0.0.1/tcp/4001"],
        },
        { ID: "Other", Addrs: ["/ip4/10.0.0.1/tcp/4001"] },
      ]);
    });
    it("rejects malformed owned peering responses before making mutations", async () => {
      const rpc =
        vi.fn<(command: string, signal: AbortSignal) => Promise<Response>>();
      for (const value of [
        {},
        { Peers: {} },
        { Peers: [{ ID: 5, Addrs: [] }] },
        { Peers: [{ ID: "invalid peer", Addrs: [] }] },
        { Peers: [{ ID: "Other", Addrs: "route" }] },
        { Peers: [{ ID: "Other", Addrs: [5] }] },
      ]) {
        rpc.mockClear();
        rpc.mockResolvedValue(Response.json(value));
        await expect(reconcilePeers(rpc, [])).rejects.toThrow("peering");
        expect(rpc).toHaveBeenCalledTimes(1);
      }
      rpc.mockResolvedValue(
        Response.json({ Peers: [{ ID: "Other", Addrs: null }] }),
      );
      await reconcilePeers(rpc, [{ ID: "Other", Addrs: [] }]);
      expect(rpc.mock.lastCall?.[0]).toBe("swarm/peering/ls");
      expect(() =>
        memberPeers("Self", new Map([["Other", [address("Wrong")]]]), []),
      ).toThrow("binding changed");
      expect(memberPeers("Self", new Map([["Other", []]]), [])).toEqual([]);
      await expect(persistPeers(join(root, "missing"), [])).rejects.toThrow(
        "Missing",
      );
      // Exercise online/offline persistPeers and reconcilePeers rm + add + RPC failure
      const repoDir = join(root, "peering-repo");
      await mkdir(repoDir, { recursive: true });
      await writeFile(
        join(repoDir, "config"),
        JSON.stringify({ Peering: { Peers: [] } }),
      );
      await persistPeers(repoDir, []);
      await persistPeers(repoDir, [
        { ID: "PeerA", Addrs: ["/ip4/10.0.0.1/tcp/4001"] },
      ]);
      const savedAfterOffline = JSON.parse(
        await readFile(join(repoDir, "config"), "utf8"),
      ) as {
        Peering: { Peers: PeeringPeer[] };
      };
      expect(savedAfterOffline.Peering.Peers).toEqual([
        { ID: "PeerA", Addrs: ["/ip4/10.0.0.1/tcp/4001"] },
      ]);
      const onlineRpc = vi.fn<(c: string, s: AbortSignal) => Promise<Response>>(
        () => Promise.resolve(Response.json({})),
      );
      await persistPeers(
        repoDir,
        [{ ID: "PeerB", Addrs: ["/ip4/10.0.0.2/tcp/4001"] }],
        onlineRpc,
      );
      expect(onlineRpc).toHaveBeenCalledWith(
        expect.stringContaining("config?arg=Peering.Peers"),
        expect.anything(),
      );
      const mutRpc = vi.fn<(c: string, s: AbortSignal) => Promise<Response>>();
      mutRpc
        .mockResolvedValueOnce(
          Response.json({
            Peers: [{ ID: "OldPeer", Addrs: ["/ip4/10.0.0.9/tcp/4001"] }],
          }),
        )
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(Response.json({}));
      await reconcilePeers(mutRpc, [
        { ID: "NewPeer", Addrs: ["/ip4/10.0.0.2/tcp/4001"] },
      ]);
      expect(mutRpc.mock.calls.map(([c]) => c)).toEqual([
        "swarm/peering/ls",
        "swarm/peering/rm?arg=OldPeer",
        expect.stringContaining("swarm/peering/add?"),
      ]);
      mutRpc.mockReset();
      mutRpc.mockResolvedValueOnce(new Response("err", { status: 500 }));
      await expect(reconcilePeers(mutRpc, [])).rejects.toThrow("HTTP 500");
    });
    it("handles Kubo p2p listen/forward/list/close and pinAdd/pinRm success and error paths", async () => {
      const fakeNode: KuboNode = {
        repo: root,
        peerId: peerId(key.publicRaw),
        api: "http://127.0.0.1:61000",
        gateway: "http://127.0.0.1:61001",
        auth: "local-secret",
        addresses: [],
      };
      // p2pList empty / non-ok
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: null }));
      expect(await p2pList(fakeNode)).toEqual([]);
      ports.fetch.mockResolvedValueOnce(new Response("boom", { status: 500 }));
      await expect(p2pList(fakeNode)).rejects.toThrow("p2p/ls failed");

      // p2pListen closes existing stale listener then opens new one; also handles listen failure
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(
        Response.json({
          Listeners: [
            {
              Protocol: "/x/test",
              ListenAddress: `/p2p/${fakeNode.peerId}`,
              TargetAddress: "/ip4/127.0.0.1/tcp/1111",
            },
          ],
        }),
      );
      ports.fetch.mockResolvedValueOnce(Response.json({})); // p2p/close
      ports.fetch.mockResolvedValueOnce(Response.json({})); // p2p/listen
      expect(
        await p2pListen(fakeNode, "/x/test", "/ip4/127.0.0.1/tcp/2222"),
      ).toBe(true);

      // p2pListen idempotent match returns false and ignores outbound p2p/forward entries
      const customCalls: string[] = [];
      const customFetcher: typeof fetch = (input) => {
        const url = input instanceof Request ? input.url : input.toString();
        customCalls.push(url);
        if (url.includes("p2p/ls")) {
          return Promise.resolve(
            Response.json({
              Listeners: [
                {
                  Protocol: "/x/ipab-pivot/1.0.0",
                  ListenAddress: `/p2p/${fakeNode.peerId}`,
                  TargetAddress: "/ip4/127.0.0.1/tcp/2222",
                },
                {
                  Protocol: "/x/ipab-pivot/1.0.0",
                  ListenAddress: "/ip4/127.0.0.1/tcp/43210",
                  TargetAddress: "/p2p/RemotePeer",
                },
              ],
            }),
          );
        }
        return Promise.resolve(Response.json({}));
      };
      expect(
        await p2pListen(
          fakeNode,
          "/x/ipab-pivot/1.0.0",
          "/ip4/127.0.0.1/tcp/2222",
          undefined,
          customFetcher,
        ),
      ).toBe(false);
      expect(customCalls).toHaveLength(1);
      expect(customCalls[0]).toContain("p2p/ls");

      // p2pListen with null Listeners mounts directly without redundant p2p/close
      const emptyCalls: string[] = [];
      const emptyFetcher: typeof fetch = (input) => {
        const url = input instanceof Request ? input.url : input.toString();
        emptyCalls.push(url);
        if (url.includes("p2p/ls"))
          return Promise.resolve(Response.json({ Listeners: null }));
        return Promise.resolve(Response.json({}));
      };
      expect(
        await p2pListen(
          fakeNode,
          "/x/ipab-pivot/1.0.0",
          "/ip4/127.0.0.1/tcp/2222",
          undefined,
          emptyFetcher,
        ),
      ).toBe(true);
      expect(emptyCalls.some((u) => u.includes("p2p/close"))).toBe(false);
      expect(emptyCalls.some((u) => u.includes("p2p/listen"))).toBe(true);

      // p2pListen with duplicate/mismatched inbound entries closes only self listen-address
      const dupCalls: string[] = [];
      const dupFetcher: typeof fetch = (input) => {
        const url = input instanceof Request ? input.url : input.toString();
        dupCalls.push(url);
        if (url.includes("p2p/ls")) {
          return Promise.resolve(
            Response.json({
              Listeners: [
                {
                  Protocol: "/x/ipab-pivot/1.0.0",
                  ListenAddress: `/p2p/${fakeNode.peerId}`,
                  TargetAddress: "/ip4/127.0.0.1/tcp/1111",
                },
                {
                  Protocol: "/x/ipab-pivot/1.0.0",
                  ListenAddress: `/p2p/${fakeNode.peerId}`,
                  TargetAddress: "/ip4/127.0.0.1/tcp/2222",
                },
                {
                  Protocol: "/x/ipab-pivot/1.0.0",
                  ListenAddress: "/ip4/127.0.0.1/tcp/43210",
                  TargetAddress: "/p2p/RemotePeer",
                },
              ],
            }),
          );
        }
        return Promise.resolve(Response.json({}));
      };
      expect(
        await p2pListen(
          fakeNode,
          "/x/ipab-pivot/1.0.0",
          "/ip4/127.0.0.1/tcp/2222",
          undefined,
          dupFetcher,
        ),
      ).toBe(true);
      const closeCall = dupCalls.find((u) => u.includes("p2p/close"));
      expect(closeCall).toContain(
        `listen-address=${encodeURIComponent(`/p2p/${fakeNode.peerId}`)}`,
      );
      expect(dupCalls.some((u) => u.includes("p2p/listen"))).toBe(true);

      // nodeReady probe semantics with custom fetcher
      const readyFetcher = vi.fn<typeof fetch>();
      readyFetcher.mockResolvedValueOnce(
        Response.json({ ID: fakeNode.peerId }),
      );
      expect(await nodeReady(fakeNode, undefined, readyFetcher)).toBe(true);
      readyFetcher.mockResolvedValueOnce(new Response("err", { status: 500 }));
      expect(await nodeReady(fakeNode, undefined, readyFetcher)).toBe(false);
      readyFetcher.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
      expect(await nodeReady(fakeNode, undefined, readyFetcher)).toBe(false);
      readyFetcher.mockResolvedValueOnce(
        new Response("denied", { status: 401 }),
      );
      await expect(
        nodeReady(fakeNode, undefined, readyFetcher),
      ).rejects.toThrow("authorization failed");
      readyFetcher.mockResolvedValueOnce(Response.json({ ID: "OtherPeer" }));
      await expect(
        nodeReady(fakeNode, undefined, readyFetcher),
      ).rejects.toThrow("another node");
      const aborted = new AbortController();
      aborted.abort(new DOMException("aborted", "AbortError"));
      readyFetcher.mockRejectedValueOnce(aborted.signal.reason);
      await expect(
        nodeReady(fakeNode, aborted.signal, readyFetcher),
      ).rejects.toMatchObject({ name: "AbortError" });

      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      ports.fetch.mockResolvedValueOnce(new Response("bad", { status: 500 }));
      await expect(
        p2pListen(fakeNode, "/x/test", "/ip4/127.0.0.1/tcp/2222"),
      ).rejects.toThrow("p2p/listen failed");

      // p2pForward with JSON ListenAddress, idempotent close, and empty body fallback via p2p/ls
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] })); // before
      ports.fetch.mockResolvedValueOnce(
        Response.json({ ListenAddress: "/ip4/127.0.0.1/tcp/43210" }),
      );
      ports.fetch.mockResolvedValueOnce(Response.json({})); // close
      const fwd = await p2pForward(fakeNode, "/x/test", "PeerTarget");
      expect(fwd.port).toBe(43210);
      await fwd.close();
      await fwd.close(); // second close is no-op

      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] })); // before
      ports.fetch.mockResolvedValueOnce(new Response("", { status: 200 })); // empty body
      ports.fetch.mockResolvedValueOnce(
        Response.json({
          Listeners: [
            {
              Protocol: "/x/test",
              ListenAddress: "/ip4/127.0.0.1/tcp/43211",
              TargetAddress: "/p2p/PeerTarget",
            },
          ],
        }),
      );
      const fwd2 = await p2pForward(fakeNode, "/x/test", "PeerTarget");
      expect(fwd2.port).toBe(43211);

      // p2pForward errors: HTTP 500, missing listener, invalid multiaddr, invalid port
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      ports.fetch.mockResolvedValueOnce(new Response("no", { status: 500 }));
      await expect(
        p2pForward(fakeNode, "/x/test", "PeerTarget"),
      ).rejects.toThrow("p2p/forward failed");

      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      ports.fetch.mockResolvedValueOnce(
        new Response("not-json", { status: 200 }),
      );
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      await expect(
        p2pForward(fakeNode, "/x/test", "PeerTarget"),
      ).rejects.toThrow("did not report a local listener");

      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      ports.fetch.mockResolvedValueOnce(
        Response.json({ ListenAddress: "/ip4/10.0.0.1/tcp/43210" }),
      );
      await expect(
        p2pForward(fakeNode, "/x/test", "PeerTarget"),
      ).rejects.toThrow("Unexpected Kubo p2p/forward listen address");

      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      ports.fetch.mockResolvedValueOnce(
        Response.json({ ListenAddress: "/ip4/127.0.0.1/tcp/70000" }),
      );
      await expect(
        p2pForward(fakeNode, "/x/test", "PeerTarget"),
      ).rejects.toThrow("Invalid Kubo p2p/forward port");

      // p2pClose non-ok throws HostError
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(new Response("gone", { status: 500 }));
      await expect(p2pClose(fakeNode, { protocol: "/x/test" })).rejects.toThrow(
        "p2p/close failed",
      );

      // pinAdd and pinRm
      const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      await expect(
        pinAdd(fakeNode, cid, false, undefined, 5_000, () =>
          Promise.resolve(new Response("pin err", { status: 500 })),
        ),
      ).rejects.toThrow("pin/add failed");
      await expect(
        pinAdd(fakeNode, cid, false, undefined, 5_000, () =>
          Promise.resolve(new Response("", { status: 500 })),
        ),
      ).rejects.toThrow("pin/add failed");
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Pins: [cid] }));
      ports.fetch.mockResolvedValueOnce(
        new Response("not pinned", { status: 500 }),
      );
      await pinRm(fakeNode, cid, true);
      await pinRm(fakeNode, cid, false);

      // Additional kubo.ts validation branches: probePeer empty, nodeConnections errors, p2pList/p2pClose/empty details
      const { probePeer } = await import("../src/kubo.js");
      expect(await probePeer(fakeNode, "PeerTarget", [])).toBe(false);
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
      await expect(nodeConnections(fakeNode)).rejects.toThrow();
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ ID: fakeNode.peerId }));
      ports.fetch.mockResolvedValueOnce(new Response("err", { status: 500 }));
      await expect(nodeConnections(fakeNode)).rejects.toThrow();
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ ID: fakeNode.peerId }));
      ports.fetch.mockResolvedValueOnce(Response.json({ Peers: "bad" }));
      await expect(nodeConnections(fakeNode)).rejects.toThrow();
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ ID: fakeNode.peerId }));
      ports.fetch.mockResolvedValueOnce(
        Response.json({ Peers: [{ Peer: 123, Addr: 456 }] }),
      );
      await expect(nodeConnections(fakeNode)).rejects.toThrow();

      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: "bad" }));
      await expect(p2pList(fakeNode)).rejects.toThrow();
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(
        Response.json({ Listeners: [{ Protocol: 1 }] }),
      );
      await expect(p2pList(fakeNode)).rejects.toThrow();
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({}));
      await p2pClose(fakeNode, {});
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      ports.fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
      await expect(
        p2pListen(fakeNode, "/x/test", "/ip4/127.0.0.1/tcp/2222"),
      ).rejects.toThrow("p2p/listen failed");
      ports.fetch.mockReset();
      ports.fetch.mockResolvedValueOnce(Response.json({ Listeners: [] }));
      ports.fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
      await expect(
        p2pForward(fakeNode, "/x/test", "PeerTarget"),
      ).rejects.toThrow("p2p/forward failed");

      expect(() => nodeRecord(root, "bad-scope")).toThrow();
    });
    it("keeps optional dial failures distinct from block failures and diagnoses only when requested", async () => {
      const groups = new Map([["Other", ["/ip4/10.0.0.1/tcp/4001"]]]);
      const diagnostic = vi.fn<(line: string) => void>();
      for (const failure of [
        new Error("private network details"),
        new BlockUnavailable("owned RPC unavailable"),
      ]) {
        await expect(
          readWithPeers(
            groups,
            () => Promise.reject(new BlockUnavailable("missing block")),
            () => Promise.reject(failure),
            async () => {},
            () => true,
            undefined,
            diagnostic,
            true,
          ),
        ).rejects.toThrow("missing block");
        expect(diagnostic.mock.calls.flat().join("\n")).not.toContain(
          "private network details",
        );
        await expect(
          readWithPeers(
            groups,
            () => Promise.reject(new BlockUnavailable("missing block")),
            () => Promise.resolve(new Set<string>()),
            () => Promise.reject(failure),
            () => true,
            undefined,
            diagnostic,
            true,
          ),
        ).rejects.toThrow("missing block");
        expect(diagnostic.mock.calls.flat().join("\n")).not.toContain(
          "private network details",
        );
      }
      expect(diagnostic.mock.calls.flat().join("\n")).toContain(
        "owned RPC unavailable",
      );
      diagnostic.mockClear();
      await expect(
        readWithPeers(
          groups,
          () => Promise.reject(new Error("invalid block")),
          () => Promise.resolve(new Set<string>()),
          async () => {},
          () => true,
        ),
      ).rejects.toThrow("invalid block");
      expect(diagnostic).not.toHaveBeenCalled();
    });
    it("reports actionable installer failures without leaking nested paths or process commands", () => {
      const secret = "private-path-and-command";
      const failure = new AggregateError(
        [
          secret,
          Object.assign(new Error(secret), { code: "ENOSPC" }),
          Object.assign(new Error(secret), { code: 7, cmd: secret }),
          new Error(secret, {
            cause: Object.assign(new Error(secret), { code: "EACCES" }),
          }),
          Object.assign(new Error(secret), { name: "TimeoutError" }),
        ],
        secret,
      );
      const result = setupFailure(
        "extraction",
        "verified release archive",
        failure,
      );
      expect(result.message).toContain("ENOSPC");
      expect(result.message).toContain("process exit 7");
      expect(result.message).toContain("EACCES");
      expect(result.message).not.toContain(secret);
      expect(
        setupFailure("metadata", "official source", new SyntaxError(secret))
          .message,
      ).toContain("invalid data");
      expect(
        setupFailure(
          "installation",
          "local",
          new Error("permission denied at " + secret),
        ).message,
      ).toContain("unsafe ownership");
      expect(
        setupFailure(
          "installation",
          "local",
          Object.assign(new Error(secret), { code: "INVALID CODE" }),
        ).message,
      ).toContain("operation failed");
    });
    it("reconciles Bootstrap live via RPC without restarting Kubo, and restarts only on role, epoch or static config change", async () => {
      const prepared = await node(),
        file = join(prepared.repo, "config"),
        self = prepared.peerId;
      const peer = { ID: "Other", Addrs: ["/ip4/10.0.0.1/tcp/4001"] },
        changed = {
          ...peer,
          Addrs: [...peer.Addrs, "/ip4/127.0.0.1/tcp/4002"],
        };
      const baseFetch = ports.fetch.getMockImplementation()!;
      const rpcCalls: string[] = [];
      let failBootstrap: "list" | "invalid" | "rm" | "add" | null = null;
      ports.fetch.mockImplementation(async (input, init) => {
        const url = urlOf(input);
        if (url.includes("/bootstrap/")) {
          rpcCalls.push(url);
          const parsed = new URL(url);
          const args = parsed.searchParams.getAll("arg");
          const current = JSON.parse(await readFile(file, "utf8")) as {
            Bootstrap?: string[] | null;
          };
          const list = Array.isArray(current.Bootstrap)
            ? [...current.Bootstrap]
            : [];
          if (url.includes("/bootstrap/list")) {
            if (failBootstrap === "list")
              return new Response("boom", { status: 500 });
            if (failBootstrap === "invalid")
              return Response.json({ Peers: [123] });
            return Response.json({ Peers: current.Bootstrap ?? [] });
          }
          if (url.includes("/bootstrap/rm")) {
            if (failBootstrap === "rm")
              return new Response("boom", { status: 500 });
            expect(parsed.searchParams.get("all")).toBeNull();
            const removed = list.filter((addr) => args.includes(addr));
            current.Bootstrap = list.filter((addr) => !args.includes(addr));
            await writeFile(file, JSON.stringify(current));
            return Response.json({ Peers: removed });
          }
          if (url.includes("/bootstrap/add")) {
            if (failBootstrap === "add")
              return new Response("boom", { status: 500 });
            current.Bootstrap = [...new Set([...list, ...args])];
            await writeFile(file, JSON.stringify(current));
            return Response.json({ Peers: args });
          }
        }
        return baseFetch(input, init);
      });
      const start = (peers: PeeringPeer[], epoch = 1, pivot = false) =>
        startNode(root, scope, "c".repeat(64), epoch, "lan", {
          self,
          peers,
          pivot,
        });
      const applied = await start([peer]);
      const recordFile = join(root, "swarm-nodes", scope, "node.json");
      const appliedRecord = JSON.parse(await readFile(recordFile, "utf8")) as {
        topology?: string;
      };
      expect(appliedRecord.topology).toMatch(/^[a-f0-9]{64}$/);
      expect(applied.topology).toBe(appliedRecord.topology);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        Peering: { Peers: [] },
        Bootstrap: ["/ip4/10.0.0.1/tcp/4001/p2p/Other"],
        Swarm: {
          EnableHolePunching: false,
          RelayClient: { Enabled: false, StaticRelays: [] },
          RelayService: { Enabled: false },
        },
      });
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      await start([peer]);
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      expect(rpcCalls).toEqual([]);
      const reordered = JSON.parse(await readFile(file, "utf8")) as {
        Routing: Record<string, unknown>;
      };
      reordered.Routing = Object.fromEntries(
        Object.entries(reordered.Routing).reverse(),
      );
      await writeFile(file, JSON.stringify(reordered));
      await start([peer]);
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      expect(rpcCalls).toEqual([]);

      // Live Bootstrap update (add address) keeps Kubo running without restart.
      await start([changed]);
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        Bootstrap: [
          "/ip4/10.0.0.1/tcp/4001/p2p/Other",
          "/ip4/127.0.0.1/tcp/4002/p2p/Other",
        ],
      });
      // Cooldown removal clears Bootstrap via diff rm without all=true or restart.
      await start([]);
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        Bootstrap: [],
      });
      // Null Bootstrap in persisted config is equivalent to [] and avoids RPC/restart.
      const nullBootstrap = JSON.parse(await readFile(file, "utf8")) as {
        Bootstrap: string[] | null;
      };
      nullBootstrap.Bootstrap = null;
      await writeFile(file, JSON.stringify(nullBootstrap));
      const beforeNullCalls = rpcCalls.length;
      await start([]);
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      expect(rpcCalls.length).toBe(beforeNullCalls);

      // Recovery from cooldown adds Bootstrap back live without restart.
      await start([peer]);
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        Bootstrap: ["/ip4/10.0.0.1/tcp/4001/p2p/Other"],
      });

      // RPC failures invalidate topology and fail closed without restarting Kubo.
      failBootstrap = "add";
      await expect(start([changed])).rejects.toThrow(
        "Owned Kubo bootstrap reconciliation failed",
      );
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await readFile(recordFile, "utf8"))).not.toHaveProperty(
        "topology",
      );
      failBootstrap = "rm";
      await expect(start([])).rejects.toThrow(
        "Owned Kubo bootstrap reconciliation failed",
      );
      failBootstrap = "list";
      await expect(start([])).rejects.toThrow(
        "Owned Kubo bootstrap reconciliation failed",
      );
      failBootstrap = "invalid";
      await expect(start([])).rejects.toThrow(
        "Invalid owned Kubo bootstrap response",
      );
      expect(ports.spawn).toHaveBeenCalledTimes(1);
      failBootstrap = null;

      // Role change mutates static config (Routing.Type) and triggers controlled restart.
      await start([], 1, true);
      expect(ports.spawn).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        Routing: { Type: "dhtserver" },
        Peering: { Peers: [] },
        Swarm: { RelayService: { Enabled: false } },
      });
      // Epoch change triggers controlled restart and rejects rollback.
      await start([peer], 2);
      expect(ports.spawn).toHaveBeenCalledTimes(3);
      await expect(start([peer], 1)).rejects.toThrow("older Swarm epoch");
      expect(
        ports.fetch.mock.calls.some(([url]) =>
          urlOf(url).includes("swarm/connect"),
        ),
      ).toBe(false);
      const run = ports.run.getMockImplementation()!;
      ports.run.mockImplementation((file, args, options) =>
        args[0] === "diag"
          ? Promise.reject(new Error("offline datastore failure"))
          : run(file, args, options),
      );
      await expect(start([changed], 2, true)).rejects.toThrow(
        "offline datastore failure",
      );
      expect(JSON.parse(await readFile(recordFile, "utf8"))).not.toHaveProperty(
        "topology",
      );
    });
    it("completes local hits without dialing and a remote miss in 100ms despite dead addresses and a connected non-provider", async () => {
      const source = kuboSource(await node(), [
        address("Offline"),
        address("AlreadyConnected"),
        address("Empty"),
        address("Provider"),
        address("Provider", "10.0.0.2"),
      ]);
      vi.useFakeTimers();
      ports.fetch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve(new Response("local"));
            }, 250);
          }),
      );
      const local = source.block.get("local");
      await vi.advanceTimersByTimeAsync(250);
      await expect(local).resolves.toEqual(new TextEncoder().encode("local"));
      expect(
        ports.fetch.mock.calls.filter(([url]) =>
          urlOf(url).includes("swarm/connect"),
        ),
      ).toHaveLength(0);
      expect(
        ports.fetch.mock.calls
          .map(([url]) => urlOf(url))
          .filter((url) => url.includes("swarm/peers")),
      ).toEqual([]);
      const aborted: string[] = [];
      let provider = false,
        reads = 0;
      ports.fetch.mockImplementation((url, init) => {
        const u = new URL(urlOf(url)),
          target = u.searchParams.get("arg")!;
        if (u.searchParams.has("offline")) return Promise.resolve(miss());
        if (u.pathname.endsWith("/peers"))
          return Promise.resolve(
            Response.json({ Peers: [{ Peer: "AlreadyConnected" }] }),
          );
        if (target === "missing") {
          reads++;
          return Promise.resolve(
            provider
              ? new Response("block")
              : new Response(null, { status: 500 }),
          );
        }
        return new Promise((resolve, reject) => {
          if (target === address("Provider") || target === address("Empty"))
            setTimeout(
              () => {
                provider ||= target === address("Provider");
                resolve(Response.json({}));
              },
              target === address("Empty") ? 10 : 100,
            );
          else
            init!.signal!.addEventListener(
              "abort",
              () => {
                aborted.push(target);
                reject(new Error("cancelled"));
              },
              { once: true },
            );
        });
      });
      const result = source.block.get("missing");
      await vi.advanceTimersByTimeAsync(100);
      expect(await result).toEqual(new TextEncoder().encode("block"));
      expect(reads).toBe(3);
      expect(aborted).toEqual([address("Offline")]);
      expect(
        ports.fetch.mock.calls.filter(
          ([url]) =>
            new URL(urlOf(url)).searchParams.get("arg") ===
            address("AlreadyConnected"),
        ),
      ).toHaveLength(0);
      const request = ports.fetch.mock.calls
        .map(([url]) => new URL(urlOf(url)))
        .find((url) => url.searchParams.get("arg") === address("Provider"));
      expect(request?.searchParams.getAll("arg")).toEqual([
        address("Provider"),
        address("Provider", "10.0.0.2"),
      ]);
    });
    it("summarizes repeated offline peers once, with per-address output only on request", async () => {
      const prepared = await node(),
        diagnostic = vi.fn();
      ports.fetch.mockImplementation((url) =>
        Promise.resolve(
          urlOf(url).includes("offline=true")
            ? miss()
            : urlOf(url).endsWith("/peers")
              ? Response.json({ Peers: [] })
              : new Response(null, { status: 500 }),
        ),
      );
      const candidates = [
        address("Offline"),
        address("Offline"),
        address("Offline", "10.0.0.2"),
      ];
      const source = kuboSource(prepared, candidates, diagnostic);
      await expect(source.block.get("missing")).rejects.toThrow("unavailable");
      expect(diagnostic).toHaveBeenCalledOnce();
      expect(diagnostic.mock.calls[0]?.[0]).toContain("0/1");
      expect(
        ports.fetch.mock.calls.filter(([url]) =>
          urlOf(url).includes("swarm/connect"),
        ),
      ).toHaveLength(1);
      await expect(source.block.get("another")).rejects.toThrow("unavailable");
      expect(
        ports.fetch.mock.calls.filter(([url]) =>
          urlOf(url).includes("swarm/connect"),
        ),
      ).toHaveLength(1);
      diagnostic.mockClear();
      await expect(
        kuboSource(prepared, candidates, diagnostic, true).block.get("missing"),
      ).rejects.toThrow("unavailable");
      expect(diagnostic).toHaveBeenCalledTimes(2);
    });
    it("cancels the pending block and every active peer when the caller leaves or the read expires", async () => {
      const prepared = await node();
      vi.useFakeTimers();
      for (const cancel of [true, false]) {
        const source = kuboSource(prepared, [address("Offline")]);
        const controller = new AbortController();
        let pending = 0;
        ports.fetch.mockImplementation((url, init) =>
          urlOf(url).includes("offline=true")
            ? Promise.resolve(miss())
            : urlOf(url).endsWith("/peers")
              ? Promise.resolve(Response.json({ Peers: null }))
              : new Promise((_resolve, reject) => {
                  pending++;
                  init!.signal!.addEventListener(
                    "abort",
                    () => {
                      pending--;
                      reject(new Error("cancelled"));
                    },
                    { once: true },
                  );
                }),
        );
        const result = source.block
          .get("block", { signal: controller.signal })
          .catch((cause: unknown) => cause);
        await vi.advanceTimersByTimeAsync(100);
        expect(pending).toBe(2);
        if (cancel) controller.abort(new Error("caller stopped"));
        else await vi.advanceTimersByTimeAsync(30_000);
        const cause = await result;
        expect(cause).toBeInstanceOf(Error);
        expect((cause as Error).message).toContain(
          cancel ? "caller stopped" : "timed out",
        );
        expect(pending).toBe(0);
      }
    });
    it("provides a bounded cancellable block port and reports unavailable or oversized block responses", async () => {
      const prepared = await node(),
        source = kuboSource(prepared);
      ports.fetch.mockResolvedValueOnce(
        new Response("failed", { status: 500 }),
      );
      await expect(source.block.get(uniqueId())).rejects.toThrow("unavailable");
      ports.fetch.mockResolvedValueOnce(new Response(null));
      await expect(source.block.get(uniqueId())).rejects.toThrow("unavailable");
      ports.fetch.mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3])),
      );
      expect(await source.block.get(uniqueId())).toEqual(
        new Uint8Array([1, 2, 3]),
      );
      ports.fetch.mockResolvedValueOnce(
        new Response(new Uint8Array(2 * 1024 * 1024 + 1)),
      );
      await expect(
        source.block.get(uniqueId(), { signal: new AbortController().signal }),
      ).rejects.toThrow("limit");
    });
    it("rejects an extracted directory in place of the executable before caching an installation", async () => {
      await fresh();
      const runner = ports.run.getMockImplementation()!;
      ports.run.mockImplementation(async (file, args, options) => {
        if (args[0] === "-xf") {
          await mkdir(join(args[3]!, "kubo", "ipfs.exe"), { recursive: true });
          return { stdout: "", stderr: "" };
        }
        return runner(file, args, options);
      });
      await expect(kuboBinary(root)).rejects.toThrow("Invalid Kubo executable");
    });
    it("can restore an initialized but unrecorded repo without rerunning init, yet refuses invalid protected config files", async () => {
      const prepared = await node();
      await rm(join(root, "swarm-nodes", scope, "node.json"));
      ports.run.mockClear();
      expect((await node()).peerId).toBe(prepared.peerId);
      expect(ports.run).not.toHaveBeenCalled();
      ports.protect.mockImplementation(async (path) => {
        await lstat(path);
        if (path.endsWith("config"))
          throw new Error("repo config not account owned");
      });
      await expect(node()).rejects.toThrow("account owned");
    });
    it("handles a stopped node or a successful shutdown without a known PID, and treats an unhealthy API as unavailable", async () => {
      const prepared = await node();
      await stopNode(prepared);
      ports.started = true;
      await stopNode(prepared);
      expect(ports.started).toBe(false);
      ports.fetch.mockResolvedValueOnce(
        new Response("unhealthy", { status: 500 }),
      );
      await stopNode(prepared);
      ports.fetch.mockResolvedValueOnce(new Response("invalid JSON"));
      await stopNode(prepared);
    });
    it("uses the supported ARM64 release asset rather than silently installing another architecture", async () => {
      await fresh();
      ports.architecture = "arm64";
      expect(await kuboBinary(root)).toBe(executable);
      const metadataRequest = ports.fetch.mock.calls.find(
        ([input]) => urlOf(input) === metadataUrl,
      );
      expect(metadataRequest).toBeDefined();
    });
  },
);
