import { execFile, spawn } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
} from "node:crypto";
import { lstat, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import {
  advertisedIps,
  BlockUnavailable,
  readWithPeers,
} from "./kubo-peers.js";
import { base58btc } from "multiformats/bases/base58";
import { boundedText, uniqueId } from "@ipab/bundle/pointer/scope";
import {
  protectedPath,
  protectedPaths,
  secureNew,
  type Identity,
} from "./identity.js";
import {
  privateDirectory,
  readPrivate,
  withPrivateLock,
  writePrivate,
} from "./swarm-files.js";
import { HostError, object } from "./errors.js";
import { nodeError } from "./authoring.js";
import { peerArguments, type PeeringPeer } from "./kubo-peering.js";
import {
  bootstrapAddresses,
  topologyConfig,
  withoutBootstrap,
} from "./kubo-topology.js";

import { kuboBinary, withKuboProgram } from "./kubo-install.js";
export { kuboBinary };
export { KUBO_VERSION } from "./kubo-release.js";
// Windows Firewall creates an inbound rule for every program that listens on a
// non-loopback address, so each new managed binary location prompts for
// authorization. Binding only 127.0.0.1 creates no rule at all, which keeps
// same-host private networks (and automated tests) unattended. A LAN swarms
// still advertises private IPv4 addresses as peers dial *in* to that listener.
export type ListenMode = "lan" | "loopback";
function swarmAddress(listen: ListenMode, port: number): string {
  return `/ip4/${listen === "loopback" ? "127.0.0.1" : "0.0.0.0"}/tcp/${port}`;
}
const run = promisify(execFile);
export interface NodeRecord {
  scope: string;
  peerId: string;
  api: number;
  gateway: number;
  swarm: number;
  auth: string;
  epoch?: number;
  pid?: number;
  listen?: ListenMode;
  topology?: string;
}
export interface KuboNode {
  repo: string;
  peerId: string;
  api: string;
  gateway: string;
  addresses: string[];
  auth: string;
  pid?: number;
  topology?: string;
}
export function nodeRecord(value: unknown, scope: string): NodeRecord {
  const record = object(value, "protected managed-node record");
  const { peerId, api, gateway, swarm, auth, pid, epoch, listen, topology } =
    record;
  if (
    Object.keys(record).some(
      (key) =>
        ![
          "scope",
          "peerId",
          "api",
          "gateway",
          "swarm",
          "auth",
          "pid",
          "epoch",
          "listen",
          "topology",
        ].includes(key),
    ) ||
    record.scope !== scope ||
    typeof peerId !== "string" ||
    !/^[A-Za-z0-9]{32,128}$/.test(peerId) ||
    typeof api !== "number" ||
    typeof gateway !== "number" ||
    typeof swarm !== "number" ||
    ![api, gateway, swarm].every(
      (port) => Number.isSafeInteger(port) && port > 0 && port <= 65535,
    ) ||
    new Set([record.api, record.gateway, record.swarm]).size !== 3 ||
    typeof auth !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(auth) ||
    (pid !== undefined &&
      (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)) ||
    (epoch !== undefined &&
      (typeof epoch !== "number" ||
        !Number.isSafeInteger(epoch) ||
        epoch < 1)) ||
    (listen !== undefined && listen !== "lan" && listen !== "loopback") ||
    (topology !== undefined &&
      (typeof topology !== "string" || !/^[a-f0-9]{64}$/.test(topology)))
  )
    throw new HostError(
      "Invalid protected managed-node record; old node formats are unsupported.",
    );
  return {
    scope,
    peerId,
    api,
    gateway,
    swarm,
    auth,
    ...(pid !== undefined ? { pid } : {}),
    ...(epoch !== undefined ? { epoch } : {}),
    ...(listen !== undefined ? { listen } : {}),
    ...(topology !== undefined ? { topology } : {}),
  };
}
async function freePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new HostError("No free port."));
        return;
      }
      server.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}
export function kuboEd25519Identity(identity: Identity): {
  peerId: string;
  privKey: string;
} {
  const privateKey = createPrivateKey({
    key: Buffer.from(identity.privateKey, "base64url"),
    type: "pkcs8",
    format: "der",
  });
  if (privateKey.asymmetricKeyType !== "ed25519")
    throw new HostError("Managed Kubo node requires an Ed25519 account key.");
  const rawPub = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  if (
    rawPub.length !== 32 ||
    rawPub.toString("base64url") !== identity.publicKey
  )
    throw new HostError("Stored account identity is inconsistent.");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const seed = pkcs8.subarray(-32);
  if (seed.length !== 32)
    throw new HostError("Invalid Ed25519 private key encoding.");
  return {
    peerId: peerId(identity.publicKey),
    privKey: Buffer.concat([
      Buffer.from([8, 1, 18, 64]),
      seed,
      rawPub,
    ]).toString("base64"),
  };
}
export async function prepareNode(
  stateDir: string,
  scope: string,
  listen: ListenMode = "lan",
  identity?: Identity,
): Promise<KuboNode> {
  if (!/^[a-f0-9]{64}$/.test(scope))
    throw new HostError("Invalid service-bound local Scope identity.");
  return withKuboProgram(stateDir, (binary) =>
    prepareWithBinary(stateDir, scope, binary, listen, undefined, identity),
  );
}
export async function checkCachedNode(
  stateDir: string,
  scope: string,
  epoch: number,
  peer: string,
) {
  if (!/^[a-f0-9]{64}$/.test(scope))
    throw new HostError("Invalid service-bound local Scope identity.");
  const saved = await readPrivate<unknown>(
    join(stateDir, "swarm-nodes", scope),
    "node.json",
  );
  if (saved === undefined) return;
  const node = nodeRecord(saved, scope);
  if (node.peerId !== peer || (node.epoch !== undefined && node.epoch > epoch))
    throw new HostError(
      "Cached membership does not match the recorded node identity or epoch; retry with --refresh.",
    );
}
async function prepareWithBinary(
  stateDir: string,
  scope: string,
  binary: string,
  listen: ListenMode,
  signal?: AbortSignal,
  identity?: Identity,
): Promise<KuboNode> {
  const parent = join(stateDir, "swarm-nodes");
  const directory = join(parent, scope);
  const repo = join(directory, "repo");
  try {
    await protectedPaths(
      [parent, directory, repo].map((path) => ({ path, directory: true })),
    );
  } catch (cause) {
    if (!nodeError(cause, "ENOENT")) throw cause;
    await privateDirectory(stateDir, "swarm-nodes");
    await privateDirectory(parent, scope);
    await privateDirectory(directory, "repo");
  }
  const prepare = async () => {
    let record = await readPrivate<NodeRecord>(directory, "node.json", [
      { path: join(repo, "config") },
    ]);
    if (record === undefined) {
      try {
        await lstat(join(repo, "swarm.key"));
        throw new HostError(
          "Managed node record is missing; restore it before using the existing protected repo.",
        );
      } catch (cause) {
        if (!nodeError(cause, "ENOENT")) throw cause;
      }
      const env = { ...process.env, IPFS_PATH: repo, LIBP2P_FORCE_PNET: "1" };
      try {
        await lstat(join(repo, "config"));
      } catch (cause) {
        if (!nodeError(cause, "ENOENT")) throw cause;
        await run(binary, ["init", "--profile=server"], {
          env,
          signal,
          timeout: 30_000,
          windowsHide: true,
        });
      }
      const config = JSON.parse(
        await readFile(join(repo, "config"), "utf8"),
      ) as {
        Identity: { PeerID: string; PrivKey: string };
        Addresses: Record<string, unknown>;
        Bootstrap: string[];
        Discovery: { MDNS: { Enabled: boolean } };
        Routing: { Type: string };
        AutoTLS?: { Enabled: boolean };
        AutoConf?: { Enabled: boolean };
        API?: {
          Authorizations?: Record<
            string,
            { AuthSecret: string; AllowedPaths: string[] }
          >;
        };
        AutoNAT?: { ServiceMode: string };
        Swarm: {
          AddrFilters: string[];
          DisableNatPortMap: boolean;
          EnableHolePunching: boolean;
          RelayClient: { Enabled: boolean };
          RelayService: { Enabled: boolean };
        };
      };
      if (identity) {
        const kuboId = kuboEd25519Identity(identity);
        config.Identity.PeerID = kuboId.peerId;
        config.Identity.PrivKey = kuboId.privKey;
      }
      record = {
        scope,
        peerId: config.Identity.PeerID,
        api: await freePort(),
        gateway: await freePort(),
        swarm: await freePort(),
        auth: uniqueId(),
        listen,
      };
      config.Addresses = {
        API: `/ip4/127.0.0.1/tcp/${record.api}`,
        Gateway: `/ip4/127.0.0.1/tcp/${record.gateway}`,
        Swarm: [swarmAddress(listen, record.swarm)],
      };
      config.Bootstrap = [];
      config.Swarm.AddrFilters = [];
      config.Swarm.DisableNatPortMap = true;
      config.Swarm.EnableHolePunching = false;
      config.Swarm.RelayClient.Enabled = false;
      config.Swarm.RelayService.Enabled = false;
      config.API = {
        ...config.API,
        Authorizations: {
          IPAB: {
            AuthSecret: `bearer:${record.auth}`,
            AllowedPaths: ["/api/v0"],
          },
        },
      };
      if (config.AutoNAT) config.AutoNAT.ServiceMode = "disabled";
      config.Discovery.MDNS.Enabled = false;
      config.Routing.Type = "none";
      if (config.AutoTLS) config.AutoTLS.Enabled = false;
      if (config.AutoConf) config.AutoConf.Enabled = false;
      await writeFile(join(repo, "config"), JSON.stringify(config), {
        mode: 0o600,
      });
      await secureNew(join(repo, "config"));
      await writePrivate(directory, "node.json", record);
      await protectedPath(join(repo, "config"));
    }
    record = nodeRecord(record, scope);
    // A repo created before listen modes existed binds 0.0.0.0, so it is LAN.
    record.listen ??= "lan";
    if (record.listen !== listen)
      throw new HostError(
        "Managed node already listens in a different mode; existing repos are not rebound.",
      );
    return {
      repo,
      peerId: record.peerId,
      api: `http://127.0.0.1:${record.api}`,
      gateway: `http://127.0.0.1:${record.gateway}`,
      auth: record.auth,
      ...(record.pid !== undefined ? { pid: record.pid } : {}),
      addresses: advertisedIps(record.listen).map(
        (ip) => `/ip4/${ip}/tcp/${record.swarm}/p2p/${record.peerId}`,
      ),
    };
  };
  return withPrivateLock(directory, prepare, signal);
}
export async function peerProof(
  node: KuboNode,
  message: string,
): Promise<{ publicKey: string; signature: string }> {
  await protectedPath(join(node.repo, "config"));
  const config = JSON.parse(
    await readFile(join(node.repo, "config"), "utf8"),
  ) as { Identity: { PrivKey: string } };
  const protobuf = Buffer.from(config.Identity.PrivKey, "base64");
  if (
    protobuf.length !== 68 ||
    !protobuf.subarray(0, 4).equals(Buffer.from([8, 1, 18, 64]))
  )
    throw new HostError("Only new Ed25519 Kubo identities are supported.");
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      protobuf.subarray(4, 36),
    ]),
    type: "pkcs8",
    format: "der",
  });
  const raw = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  if (peerId(raw.toString("base64url")) !== node.peerId)
    throw new HostError("Kubo identity mismatch.");
  return {
    publicKey: raw.toString("base64url"),
    signature: sign(null, Buffer.from(message), privateKey).toString(
      "base64url",
    ),
  };
}
export function peerId(raw: string): string {
  return base58btc
    .encode(
      Buffer.concat([
        Buffer.from([0, 36, 8, 1, 18, 32]),
        Buffer.from(raw, "base64url"),
      ]),
    )
    .slice(1);
}
async function rpc(
  node: KuboNode,
  command: string,
  signal?: AbortSignal,
  timeout = 5000,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  return fetcher(`${node.api}/api/v0/${command}`, {
    method: "POST",
    headers: { authorization: `Bearer ${node.auth}` },
    redirect: "error",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
      : AbortSignal.timeout(timeout),
  });
}
async function ready(
  node: KuboNode,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await rpc(node, "id", signal, 5000, fetcher);
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new HostError(
        "Owned Kubo API authorization failed; refusing control.",
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const identity = JSON.parse(await boundedText(response)) as { ID: string };
    if (identity.ID !== node.peerId)
      throw new HostError(
        "Selected Kubo port belongs to another node; refusing control.",
      );
    return true;
  } catch (cause) {
    signal?.throwIfAborted();
    if (cause instanceof HostError) throw cause;
    return false;
  }
}
export async function nodeReady(
  node: KuboNode,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  return ready(node, signal, fetcher);
}
function normalizeAddresses(value: unknown): string[] | null {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const items = value as unknown[];
  if (!items.every((item) => typeof item === "string")) return null;
  return [...new Set(items)].sort();
}
async function reconcileBootstrap(
  node: KuboNode,
  desired: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const listResponse = await rpc(node, "bootstrap/list", signal, 5_000);
  if (!listResponse.ok) {
    await listResponse.body?.cancel();
    throw new HostError(
      `Owned Kubo bootstrap reconciliation failed (HTTP ${listResponse.status}); retry Swarm activation.`,
    );
  }
  const listed = object(
    JSON.parse(await boundedText(listResponse)) as unknown,
    "owned Kubo bootstrap response",
  );
  const actual = normalizeAddresses(listed.Peers);
  if (actual === null)
    throw new HostError("Invalid owned Kubo bootstrap response.");
  const actualSet = new Set(actual);
  const desiredSet = new Set(desired);
  const toRemove = actual.filter((address) => !desiredSet.has(address));
  const toAdd = desired.filter((address) => !actualSet.has(address));
  if (toRemove.length) {
    const query = toRemove
      .map((address) => `arg=${encodeURIComponent(address)}`)
      .join("&");
    const response = await rpc(node, `bootstrap/rm?${query}`, signal, 5_000);
    await response.body?.cancel();
    if (!response.ok)
      throw new HostError(
        `Owned Kubo bootstrap reconciliation failed (HTTP ${response.status}); retry Swarm activation.`,
      );
  }
  if (toAdd.length) {
    const query = toAdd
      .map((address) => `arg=${encodeURIComponent(address)}`)
      .join("&");
    const response = await rpc(node, `bootstrap/add?${query}`, signal, 5_000);
    await response.body?.cancel();
    if (!response.ok)
      throw new HostError(
        `Owned Kubo bootstrap reconciliation failed (HTTP ${response.status}); retry Swarm activation.`,
      );
  }
}
export async function stopNode(node: KuboNode): Promise<void> {
  if (!(await ready(node))) return;
  await (await rpc(node, "shutdown")).body?.cancel();
  for (let i = 0; i < 100; i++) {
    const responsive = await ready(node);
    let alive = false;
    if (node.pid !== undefined) {
      try {
        process.kill(node.pid, 0);
        alive = true;
      } catch (cause) {
        if (!nodeError(cause, "ESRCH")) throw cause;
      }
    }
    if (!responsive && !alive) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new HostError("Owned Kubo node did not stop.");
}
export async function startNode(
  stateDir: string,
  scope: string,
  key: string,
  epoch: number,
  listen: ListenMode = "lan",
  membership?: {
    self: string;
    peers: readonly PeeringPeer[];
    pivot?: boolean;
    signal?: AbortSignal;
    identity?: Identity;
  },
): Promise<KuboNode> {
  if (!/^[a-f0-9]{64}$/.test(scope))
    throw new HostError("Invalid service-bound local Scope identity.");
  if (!/^[a-f0-9]{64}$/.test(key)) throw new HostError("Invalid Swarm key.");
  const signal = membership?.signal;
  signal?.throwIfAborted();
  return withKuboProgram(
    stateDir,
    async (binary) => {
      signal?.throwIfAborted();
      const node = await prepareWithBinary(
        stateDir,
        scope,
        binary,
        listen,
        signal,
        membership?.identity,
      );
      if (membership && node.peerId !== membership.self)
        throw new HostError(
          "Approved PeerID differs from this local Request's Kubo identity.",
        );
      const directory = join(stateDir, "swarm-nodes", scope);
      const start = async () => {
        signal?.throwIfAborted();
        const record = (await readPrivate<NodeRecord>(directory, "node.json"))!;
        if (record.epoch !== undefined && record.epoch > epoch)
          throw new HostError(
            "Refusing to restore an older Swarm epoch; refresh membership.",
          );
        const invalidateTopology = async () => {
          if (record.topology !== undefined) {
            delete record.topology;
            await writePrivate(directory, "node.json", record);
          }
        };
        if (record.epoch !== undefined && record.epoch !== epoch) {
          await invalidateTopology();
          await stopNode(node);
        }
        let online = await ready(node, signal);
        if (!online && record.pid !== undefined) {
          try {
            process.kill(record.pid, 0);
            throw new HostError(
              "Owned node process is still running but not ready; retry before changing its configuration.",
            );
          } catch (cause) {
            if (!nodeError(cause, "ESRCH")) throw cause;
          }
        }
        const desired = membership?.peers ?? [];
        const config = await readPrivate<Record<string, unknown>>(
          node.repo,
          "config",
        );
        if (!config)
          throw new HostError("Missing protected Kubo configuration.");
        const nextConfig = topologyConfig(
          config,
          membership?.pivot ?? false,
          desired,
          listen === "loopback",
        );
        const staticChanged = !isDeepStrictEqual(
          withoutBootstrap(config),
          withoutBootstrap(nextConfig),
        );
        const desiredBootstrap = bootstrapAddresses(desired);
        const currentBootstrap = normalizeAddresses(config.Bootstrap);
        const bootstrapChanged =
          currentBootstrap === null ||
          !isDeepStrictEqual(currentBootstrap, desiredBootstrap);
        if (staticChanged) {
          await invalidateTopology();
          if (online) {
            await stopNode(node);
            online = false;
          }
          await writePrivate(node.repo, "config", nextConfig);
        } else if (bootstrapChanged) {
          await invalidateTopology();
          if (online) {
            await reconcileBootstrap(node, desiredBootstrap, signal);
          } else {
            await writePrivate(node.repo, "config", nextConfig);
          }
        }
        const keyPath = join(node.repo, "swarm.key");
        if (record.epoch === epoch) {
          await protectedPath(keyPath);
          if (
            (await readFile(keyPath, "utf8")) !==
            `/key/swarm/psk/1.0.0/\n/base16/\n${key}\n`
          )
            throw new HostError(
              "Swarm key file does not match approved epoch.",
            );
        } else {
          await writeFile(
            keyPath,
            `/key/swarm/psk/1.0.0/\n/base16/\n${key}\n`,
            {
              mode: 0o600,
            },
          );
          await secureNew(keyPath);
        }
        if (!online) {
          signal?.throwIfAborted();
          // Kubo's bootstrap fallback is persisted independently of config.
          // Clear only its version-pinned backup key while the owned repo is
          // offline, so removed candidates cannot reappear after a restart.
          await run(
            binary,
            ["diag", "datastore", "put", "/local/temp_bootstrap_peers", "[]"],
            {
              env: {
                ...process.env,
                IPFS_PATH: node.repo,
                LIBP2P_FORCE_PNET: "1",
              },
              signal,
              timeout: 30_000,
              windowsHide: true,
            },
          );
          const logfile = join(directory, "daemon.log");
          const log = await open(logfile, "a", 0o600);
          await secureNew(logfile);
          const child = spawn(
            binary,
            ["daemon", "--enable-gc=false", "--migrate=false"],
            {
              env: {
                ...process.env,
                IPFS_PATH: node.repo,
                LIBP2P_FORCE_PNET: "1",
              },
              detached: true,
              windowsHide: true,
              stdio: ["ignore", log.fd, log.fd],
            },
          );
          let failure: Error | undefined;
          child.once("error", (error) => {
            failure = error;
          });
          const closed = new Promise<void>((resolve) => {
            child.once("close", () => {
              resolve();
            });
          });
          child.unref();
          await log.close();
          try {
            if (child.pid !== undefined) {
              record.pid = child.pid;
              node.pid = child.pid;
              record.epoch = epoch;
              await writePrivate(directory, "node.json", record);
            }
            for (let i = 0; ; i++) {
              signal?.throwIfAborted();
              if (failure) throw failure;
              if (await ready(node, signal)) break;
              if (i >= 150 || child.exitCode !== null)
                throw new HostError(
                  "Owned Kubo startup failed; inspect protected daemon.log.",
                );
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          } catch (cause) {
            child.kill();
            await Promise.race([
              closed,
              new Promise<void>((resolve) => setTimeout(resolve, 5000)),
            ]);
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGKILL");
            await closed;
            throw cause;
          }
        }
        const topology = membership
          ? createHash("sha256")
              .update(
                JSON.stringify({
                  self: membership.self,
                  pivot: membership.pivot ?? false,
                  peers: membership.peers,
                }),
              )
              .digest("hex")
          : undefined;
        if (record.epoch !== epoch || record.topology !== topology) {
          record.epoch = epoch;
          if (topology) record.topology = topology;
          else delete record.topology;
          await writePrivate(directory, "node.json", record);
        }
        if (topology) node.topology = topology;
        return node;
      };
      return withPrivateLock(directory, start, signal);
    },
    signal,
  );
}
export function validateAddress(address: string, expectedPeer?: string): void {
  const match =
    /^\/ip4\/(\d+\.\d+\.\d+\.\d+)\/tcp\/([1-9]\d{0,4})\/p2p\/([A-Za-z0-9]+)$/.exec(
      address,
    );
  if (
    !match ||
    Number(match[2]) > 65535 ||
    match[1]!.split(".").some((n) => Number(n) > 255) ||
    (expectedPeer && match[3] !== expectedPeer)
  )
    throw new HostError(
      "Pivot profile requires IPv4 TCP multiaddr bound to its PeerID.",
    );
}
export async function probePeer(
  node: KuboNode,
  id: string,
  addresses: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  for (const address of addresses) validateAddress(address, id);
  if (!addresses.length) return false;
  const response = await rpc(
    node,
    `swarm/connect?${addresses.map((address) => `arg=${encodeURIComponent(address)}`).join("&")}`,
    signal,
    8_000,
  );
  const body = await boundedText(response);
  return response.ok && !body.includes('"Error"');
}
export interface PeerConnection {
  peerId: string;
  address: string;
  transport: "direct" | "relay";
}
export async function nodeConnections(
  node: KuboNode,
  signal?: AbortSignal,
): Promise<PeerConnection[]> {
  if (!(await ready(node, signal)))
    throw new HostError("Owned Kubo API is unavailable.");
  const response = await rpc(node, "swarm/peers", signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw new HostError(`Owned Kubo connections: HTTP ${response.status}`);
  }
  const data = object(
    JSON.parse(await boundedText(response)) as unknown,
    "owned Kubo connections",
  );
  if (data.Peers === null) return [];
  if (!Array.isArray(data.Peers) || data.Peers.length > 4096)
    throw new HostError("Invalid owned Kubo connections.");
  return data.Peers.map((entry: unknown) => {
    const { Peer, Addr } = object(entry, "owned Kubo connection");
    if (typeof Peer !== "string" || typeof Addr !== "string")
      throw new HostError("Invalid owned Kubo connection.");
    return {
      peerId: Peer,
      address: Addr,
      transport: Addr.includes("/p2p-circuit") ? "relay" : "direct",
    };
  });
}
export function kuboSource(
  node: KuboNode,
  addresses: readonly string[] = [],
  diagnostic?: (line: string) => void,
  detailed = false,
) {
  const groups = new Map<string, string[]>();
  for (const address of new Set(addresses)) {
    validateAddress(address);
    const target = address.split("/").at(-1)!;
    if (target === node.peerId) continue;
    const group = groups.get(target) ?? [];
    if (group.length < 16)
      group.push(address.slice(0, -`/p2p/${target}`.length));
    groups.set(target, group);
  }
  let fallbackUsed = false;
  const connected = async (signal: AbortSignal) => {
    const response = await rpc(node, "swarm/peers", signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new HostError(`HTTP ${response.status}`);
    }
    const data = object(
      JSON.parse(await boundedText(response)) as unknown,
      "owned Kubo connections",
    );
    if (data.Peers === null) return new Set<string>();
    if (!Array.isArray(data.Peers))
      throw new HostError("Invalid owned Kubo connections.");
    return new Set(
      data.Peers.map((entry: unknown) => {
        const { Peer } = object(entry, "owned Kubo connection");
        if (typeof Peer !== "string")
          throw new HostError("Invalid owned Kubo connection.");
        return Peer;
      }),
    );
  };
  const connect = async (
    id: string,
    addrs: readonly string[],
    signal: AbortSignal,
  ) => {
    const response = await rpc(
      node,
      `swarm/connect?${peerArguments(id, addrs)}`,
      signal,
    );
    try {
      if (!response.ok) throw new HostError(`HTTP ${response.status}`);
      // swarm/connect may stream the result. Do not treat headers alone as success.
      await boundedText(response);
    } finally {
      await response.body?.cancel();
    }
  };
  return {
    block: {
      async get(
        cid: string,
        options: { signal?: AbortSignal } = {},
      ): Promise<Uint8Array> {
        return readWithPeers(
          groups,
          async (signal, offline) => {
            const response = await rpc(
              node,
              `block/get?arg=${encodeURIComponent(cid)}${offline ? "&offline=true" : ""}`,
              signal,
              30_000,
            );
            if (!response.ok || !response.body) {
              const error = `Swarm block unavailable (HTTP ${response.status}).`;
              if (offline && [404, 500].includes(response.status)) {
                const detail = object(
                  JSON.parse(await boundedText(response)) as unknown,
                  "owned Kubo block error",
                ).Message;
                if (
                  typeof detail === "string" &&
                  detail.startsWith("block was not found locally (offline):")
                )
                  throw new BlockUnavailable(error);
              }
              await response.body?.cancel();
              if (!offline && [404, 500].includes(response.status))
                throw new BlockUnavailable(error);
              throw new HostError(error);
            }
            const stream: ReadableStream<Uint8Array> = response.body;
            const reader = stream.getReader();
            const chunks: Uint8Array[] = [];
            let size = 0;
            try {
              for (;;) {
                const part = await reader.read();
                if (part.done) break;
                size += part.value.length;
                if (size > 2 * 1024 * 1024) {
                  await reader.cancel();
                  throw new HostError("Kubo block exceeds limit.");
                }
                chunks.push(part.value);
              }
            } finally {
              reader.releaseLock();
            }
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.length;
            }
            return bytes;
          },
          connected,
          connect,
          () => {
            if (fallbackUsed) return false;
            fallbackUsed = true;
            return true;
          },
          options.signal,
          diagnostic,
          detailed,
        );
      },
    },
  };
}

export interface KuboP2pListener {
  protocol: string;
  listenAddress: string;
  targetAddress: string;
}

export async function p2pList(
  node: KuboNode,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<KuboP2pListener[]> {
  const response = await rpc(node, "p2p/ls", signal, 10_000, fetcher);
  if (!response.ok) {
    await response.body?.cancel();
    throw new HostError(`Owned Kubo p2p/ls failed (HTTP ${response.status}).`);
  }
  const data = object(
    JSON.parse(await boundedText(response)) as unknown,
    "owned Kubo p2p/ls response",
  );
  if (data.Listeners === null || data.Listeners === undefined) return [];
  if (!Array.isArray(data.Listeners) || data.Listeners.length > 4096)
    throw new HostError("Invalid owned Kubo p2p/ls response.");
  return data.Listeners.map((entry: unknown) => {
    const item = object(entry, "owned Kubo p2p listener");
    if (
      typeof item.Protocol !== "string" ||
      typeof item.ListenAddress !== "string" ||
      typeof item.TargetAddress !== "string"
    )
      throw new HostError("Invalid owned Kubo p2p listener entry.");
    return {
      protocol: item.Protocol,
      listenAddress: item.ListenAddress,
      targetAddress: item.TargetAddress,
    };
  });
}

export async function p2pClose(
  node: KuboNode,
  options: {
    protocol?: string;
    listenAddress?: string;
    targetAddress?: string;
  },
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const query = new URLSearchParams();
  if (options.protocol !== undefined) query.set("protocol", options.protocol);
  if (options.listenAddress !== undefined)
    query.set("listen-address", options.listenAddress);
  if (options.targetAddress !== undefined)
    query.set("target-address", options.targetAddress);
  const qs = query.toString();
  const response = await rpc(
    node,
    qs ? `p2p/close?${qs}` : "p2p/close",
    signal,
    10_000,
    fetcher,
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new HostError(
      `Owned Kubo p2p/close failed (HTTP ${response.status}).`,
    );
  }
  await response.body?.cancel();
}

export async function p2pListen(
  node: KuboNode,
  protocol: string,
  targetAddress: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const selfListen = `/p2p/${node.peerId}`;
  const existing = await p2pList(node, signal, fetcher);
  const matching = existing.filter(
    (entry) =>
      entry.protocol === protocol && entry.listenAddress === selfListen,
  );
  if (matching.length === 1 && matching[0]!.targetAddress === targetAddress)
    return false;
  if (matching.length > 0) {
    await p2pClose(
      node,
      { protocol, listenAddress: selfListen },
      signal,
      fetcher,
    );
  }
  const response = await rpc(
    node,
    `p2p/listen?arg=${encodeURIComponent(protocol)}&arg=${encodeURIComponent(targetAddress)}`,
    signal,
    10_000,
    fetcher,
  );
  if (!response.ok) {
    const detail = await boundedText(response).catch(() => "");
    throw new HostError(
      `Owned Kubo p2p/listen failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 256)}` : ""}.`,
    );
  }
  await response.body?.cancel();
  return true;
}

function parseLoopbackMultiaddr(address: string): {
  host: string;
  port: number;
} {
  const match = /^\/ip4\/127\.0\.0\.1\/tcp\/([1-9]\d{0,4})$/.exec(address);
  if (!match)
    throw new HostError(
      `Unexpected Kubo p2p/forward listen address: ${address}`,
    );
  const port = Number(match[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new HostError(`Invalid Kubo p2p/forward port in ${address}`);
  return { host: "127.0.0.1", port };
}

export interface KuboP2pForward {
  listenAddress: string;
  host: string;
  port: number;
  close: () => Promise<void>;
}

export async function p2pForward(
  node: KuboNode,
  protocol: string,
  targetPeerId: string,
  signal?: AbortSignal,
): Promise<KuboP2pForward> {
  const targetAddress = `/p2p/${targetPeerId}`;
  const before = new Set(
    (await p2pList(node, signal))
      .filter(
        (entry) =>
          entry.protocol === protocol && entry.targetAddress === targetAddress,
      )
      .map((entry) => entry.listenAddress),
  );
  const response = await rpc(
    node,
    `p2p/forward?arg=${encodeURIComponent(protocol)}&arg=${encodeURIComponent("/ip4/127.0.0.1/tcp/0")}&arg=${encodeURIComponent(targetAddress)}`,
    signal,
    10_000,
  );
  if (!response.ok) {
    const detail = await boundedText(response).catch(() => "");
    throw new HostError(
      `Owned Kubo p2p/forward failed (HTTP ${response.status})${detail ? `: ${detail.slice(0, 256)}` : ""}.`,
    );
  }
  const body = (await boundedText(response)).trim();
  let listenAddress: string | undefined;
  if (body) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (typeof parsed.ListenAddress === "string")
        listenAddress = parsed.ListenAddress;
    } catch {
      // Kubo p2p/forward normally returns an empty body.
    }
  }
  if (!listenAddress) {
    const after = (await p2pList(node, signal)).filter(
      (entry) =>
        entry.protocol === protocol && entry.targetAddress === targetAddress,
    );
    const created = after.find((entry) => !before.has(entry.listenAddress));
    listenAddress = created?.listenAddress ?? after.at(-1)?.listenAddress;
  }
  if (!listenAddress)
    throw new HostError(
      `Owned Kubo p2p/forward did not report a local listener for ${protocol} -> ${targetAddress}.`,
    );
  const { host, port } = parseLoopbackMultiaddr(listenAddress);
  let closed = false;
  return {
    listenAddress,
    host,
    port,
    close: async () => {
      if (closed) return;
      closed = true;
      await p2pClose(node, {
        protocol,
        listenAddress,
        targetAddress,
      });
    },
  };
}

export async function isRecursivelyPinned(
  node: KuboNode,
  cid: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const response = await rpc(
    node,
    "pin/ls?type=recursive",
    signal,
    15_000,
    fetcher,
  );
  if (!response.ok)
    throw new HostError(`Owned Kubo pin/ls failed (HTTP ${response.status}).`);
  const data = object(JSON.parse(await boundedText(response)), "Kubo pins");
  const keys = object(data.Keys, "Kubo pin keys");
  return (
    Object.hasOwn(keys, cid) &&
    object(keys[cid], "Kubo pin").Type === "recursive"
  );
}

export async function pinAdd(
  node: KuboNode,
  cid: string,
  recursive: boolean,
  signal?: AbortSignal,
  timeout = 120_000,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const response = await rpc(
    node,
    `pin/add?arg=${encodeURIComponent(cid)}&recursive=${recursive ? "true" : "false"}`,
    signal,
    timeout,
    fetcher,
  );
  if (!response.ok) {
    const detail = await boundedText(response).catch(() => "");
    throw new HostError(
      `Owned Kubo pin/add failed for ${cid} (HTTP ${response.status})${detail ? `: ${detail.slice(0, 256)}` : ""}.`,
    );
  }
  await boundedText(response);
}

export async function pinRm(
  node: KuboNode,
  cid: string,
  recursive: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const response = await rpc(
    node,
    `pin/rm?arg=${encodeURIComponent(cid)}&recursive=${recursive ? "true" : "false"}`,
    signal,
    30_000,
  );
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  await boundedText(response);
}
