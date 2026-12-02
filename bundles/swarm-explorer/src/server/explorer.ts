import { defineWebAppMethod } from "@ipab/web-app";
import {
  legacySwarmStateType,
  parseSwarmRootState,
  parseSwarmState,
  previousSwarmStateType,
  swarmRootType,
  swarmStateType,
} from "@ipab/bundle/swarm-state/contract";
import { encodeSchema } from "@ipab/bundle/data";
import { ScopeClient } from "@ipab/bundle/pointer/scope";
import { isCanonicalPublicKey } from "@ipab/bundle/pointer/protocol";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { BundleInspection } from "../../../../apps/cli/src/context-types.js";
import {
  parseCurrent,
  parseInspection,
  record,
  text,
  type Current,
  type Snapshot,
} from "../shared/model.js";

export interface ExplorerContext {
  inspectBundle(
    reference: string,
    options?: { signal?: AbortSignal },
  ): Promise<BundleInspection>;
  readFile(
    cid: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
  readBlock?(
    cid: string,
    options?: { signal?: AbortSignal; maxBytes?: number },
  ): Promise<Uint8Array>;
}
const DAG_PB_CODE = 0x70;
const schemas = Promise.all(
  [
    swarmRootType,
    swarmStateType,
    previousSwarmStateType,
    legacySwarmStateType,
  ].map(async (type) => (await encodeSchema(type)).cid.toString()),
);

function readVarint(bytes: Uint8Array, pos: number): [number, number] {
  let value = 0;
  let shift = 0;
  let i = pos;
  while (i < bytes.length) {
    const byte = bytes[i++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, i];
    shift += 7;
    if (shift > 49) throw new Error("Varint overflow");
  }
  throw new Error("Truncated varint");
}

function decodeUnixfsDirLinks(bytes: Uint8Array): Map<string, CID> | undefined {
  let pos = 0;
  let data: Uint8Array | undefined;
  const links = new Map<string, CID>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  while (pos < bytes.length) {
    const [tag, nextPos] = readVarint(bytes, pos);
    pos = nextPos;
    const field = tag >> 3;
    const wire = tag & 0x07;
    if (wire === 2) {
      const [len, start] = readVarint(bytes, pos);
      const end = start + len;
      if (end > bytes.length) return undefined;
      const slice = bytes.subarray(start, end);
      pos = end;
      if (field === 1) {
        data = slice;
      } else if (field === 2) {
        let lp = 0;
        let hash: CID | undefined;
        let name: string | undefined;
        while (lp < slice.length) {
          const [ltag, lnext] = readVarint(slice, lp);
          lp = lnext;
          const lf = ltag >> 3;
          const lw = ltag & 0x07;
          if (lw === 2) {
            const [llen, lstart] = readVarint(slice, lp);
            const lend = lstart + llen;
            if (lend > slice.length) return undefined;
            const lslice = slice.subarray(lstart, lend);
            lp = lend;
            if (lf === 1) hash = CID.decode(lslice).toV1();
            else if (lf === 2) name = decoder.decode(lslice);
          } else if (lw === 0) {
            [, lp] = readVarint(slice, lp);
          } else {
            return undefined;
          }
        }
        if (hash && name !== undefined) links.set(name, hash);
      }
    } else if (wire === 0) {
      [, pos] = readVarint(bytes, pos);
    } else {
      return undefined;
    }
  }
  if (!data || data.length < 2) return undefined;
  // UnixFS Data field 1 (tag 0x08) is Type; 1 === Directory.
  let dp = 0;
  let isDir = false;
  while (dp < data.length) {
    const [dtag, dnext] = readVarint(data, dp);
    dp = dnext;
    const df = dtag >> 3;
    const dw = dtag & 0x07;
    if (dw === 0) {
      const [val, after] = readVarint(data, dp);
      dp = after;
      if (df === 1 && val === 1) isDir = true;
    } else if (dw === 2) {
      const [len, after] = readVarint(data, dp);
      dp = after + len;
    } else {
      break;
    }
  }
  return isDir ? links : undefined;
}

async function discoverV7Names(
  context: ExplorerContext,
  rootCid: string,
  skipRoot: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  if (!context.readBlock) return {};
  const names: Record<string, string> = {};
  let visited = 0;
  const maxNodes = 256;
  const maxDepth = 12;
  const readVerified = async (cid: CID): Promise<Uint8Array | undefined> => {
    try {
      const bytes = await context.readBlock!(cid.toString(), {
        signal,
        maxBytes: 65536,
      });
      if (bytes.byteLength > 65536) return undefined;
      const digest = await sha256.digest(bytes);
      if (!CID.createV1(cid.code, digest).equals(cid)) return undefined;
      return bytes;
    } catch {
      return undefined;
    }
  };
  const visit = async (
    dirCid: CID,
    currentPath: string,
    depth: number,
    insideBundle: boolean,
  ): Promise<void> => {
    if (depth > maxDepth || visited >= maxNodes) return;
    visited++;
    const bytes = await readVerified(dirCid);
    if (!bytes) return;
    const links = decodeUnixfsDirLinks(bytes);
    if (!links) return;
    const isRoot = currentPath === "";
    const hasManifest = !isRoot && links.has(".bundle.yaml");
    if (hasManifest) names[currentPath] = dirCid.toString();
    const nextInside = insideBundle || hasManifest;
    for (const [name, childCid] of [...links.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (isRoot && skipRoot.has(name)) continue;
      if (
        hasManifest &&
        (name === ".bundle.yaml" || name === ".bundle-type.yaml")
      )
        continue;
      const childPath = currentPath ? `${currentPath}/${name}` : name;
      if (childCid.code !== DAG_PB_CODE) {
        if (!nextInside) names[childPath] = childCid.toString();
        continue;
      }
      const childBytes = await readVerified(childCid);
      if (!childBytes) continue;
      if (decodeUnixfsDirLinks(childBytes))
        await visit(childCid, childPath, depth + 1, nextInside);
      else if (!nextInside) names[childPath] = childCid.toString();
    }
  };
  await visit(CID.parse(rootCid).toV1(), "", 0, false);
  return names;
}
export async function readText(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  maximum = 4 * 1024 * 1024,
): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let result = "";
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(bytes) {
        size += bytes.byteLength;
        if (size > maximum) throw new Error("State exceeds the read limit");
        result += decoder.decode(bytes, { stream: true });
      },
    }),
    { signal },
  );
  return result + decoder.decode();
}
export async function loadSnapshot(
  context: ExplorerContext,
  reference: string,
  signal: AbortSignal,
): Promise<Snapshot> {
  const requested = CID.parse(reference);
  if (requested.toV1().toString() !== reference)
    throw new Error("Expected an exact canonical State Bundle CID");
  const bundle = await context.inspectBundle(reference, { signal });
  if (bundle.cid !== reference || bundle.targetCid !== reference)
    throw new Error("State must be a direct Bundle, not an Artifact payload");
  const exactTypes = await schemas;
  if (!exactTypes.includes(bundle.schemaCid))
    throw new Error("Bundle is not a supported exact Swarm State type");
  const entryJson: unknown = JSON.parse(
    await readText(
      await context.readFile(bundle.cid, bundle.entry, { signal }),
      signal,
    ),
  );
  if (bundle.schemaCid === exactTypes[0]) {
    const rootState = parseSwarmRootState(entryJson);
    const names = await discoverV7Names(
      context,
      bundle.cid,
      new Set([".bundle.yaml", ".bundle-type.yaml", bundle.entry]),
      signal,
    );
    return {
      cid: bundle.cid,
      state: { ...rootState, names },
      canInspect: typeof context.inspectBundle === "function",
      canCheck:
        typeof context.readBlock === "function" && !!rootState.configUrl,
    };
  }
  const state = parseSwarmState(entryJson);
  const expected =
    state.v === 6
      ? exactTypes[1]
      : state.skillPath
        ? exactTypes[2]
        : exactTypes[3];
  if (bundle.schemaCid !== expected)
    throw new Error("State entry does not match its exact type");
  return {
    cid: bundle.cid,
    state,
    canInspect: typeof context.inspectBundle === "function",
    canCheck: typeof context.readBlock === "function" && !!state.configUrl,
  };
}
export async function checkCurrent(
  context: ExplorerContext,
  snapshot: Snapshot,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Current> {
  if (!snapshot.state.configUrl)
    throw new Error("Origin unavailable: this v5 State has no Config URL");
  if (!context.readBlock)
    throw new Error("Current-state checks require host readBlock support");
  const url = new URL(snapshot.state.configUrl);
  const [, , scopeId, configId] = url.pathname.split("/");
  const api = new ScopeClient({ service: url.origin, fetch: fetcher });
  const options = { signal };
  const [variable, scopeValue] = await Promise.all([
    api.read(scopeId!, configId!, options),
    api.send<unknown>("GET", scopeId, "", undefined, options),
  ]);
  const config = record(variable.value);
  const scope = record(scopeValue);
  if (
    (config.v !== 1 && config.v !== 2 && config.v !== 3) ||
    config.scopeId !== scopeId ||
    !isCanonicalPublicKey(config.owner) ||
    scope.owner !== config.owner ||
    typeof config.headId !== "string" ||
    !/^[a-f0-9]{16}$/u.test(config.headId) ||
    !Number.isSafeInteger(config.epoch) ||
    Number(config.epoch) < 1
  )
    throw new Error("Config does not match its immutable Scope owner");
  const head = record((await api.read(scopeId!, config.headId, options)).value);
  if (Object.keys(head).join() !== "root")
    throw new Error("Invalid HEAD value");
  const root = CID.parse(text(head.root, 256));
  if (root.toString() !== head.root || root.multihash.code !== sha256.code)
    throw new Error("HEAD must be a canonical SHA-256 CID");
  if (root.code === DAG_PB_CODE) {
    const current = await loadSnapshot(context, root.toString(), signal);
    signal.throwIfAborted();
    if (current.state.configUrl !== snapshot.state.configUrl)
      throw new Error("Current State does not bind the same Config URL");
    return {
      stateCid: current.cid,
      owner: config.owner,
    };
  }
  if (root.code !== dagCbor.code)
    throw new Error("Publication must be canonical SHA-256 DAG-CBOR");
  const bytes = await context.readBlock(root.toString(), {
    signal,
    maxBytes: 65536,
  });
  if (bytes.byteLength > 65536) throw new Error("Publication exceeds 64 KiB");
  const digest = await sha256.digest(bytes);
  if (!CID.createV1(dagCbor.code, digest).equals(root))
    throw new Error("Publication block does not match its CID");
  const publication = record(dagCbor.decode(bytes));
  const state = CID.asCID(publication.state);
  if (
    publication.v !== 1 ||
    !state ||
    Object.keys(publication).some(
      (key) => !["v", "state", "previous"].includes(key),
    ) ||
    (publication.previous !== undefined && !CID.asCID(publication.previous))
  )
    throw new Error("Invalid Publication record");
  // Inspect validates both the referenced Bundle and its exact State type.
  const current = await loadSnapshot(context, state.toString(), signal);
  signal.throwIfAborted();
  if (current.state.configUrl !== snapshot.state.configUrl)
    throw new Error("Current State does not bind the same Config URL");
  return {
    stateCid: current.cid,
    publicationCid: root.toString(),
    owner: config.owner,
  };
}
export function explorerMethods(
  context: ExplorerContext,
  initialSnapshot: Snapshot,
) {
  let snapshot = initialSnapshot;
  let verifiedCurrent: string | undefined;
  let checking = false;
  const empty = {
    parse(value: unknown) {
      if (value !== null) throw new Error("Expected null");
      return null;
    },
  };
  return {
    inspect: defineWebAppMethod({
      request: { parse: (value) => text(value, 256) },
      response: { parse: parseInspection },
      async handle(name, { signal }) {
        if (!Object.hasOwn(snapshot.state.names, name))
          throw new Error("Name does not exist in this State");
        const target = snapshot.state.names[name]!;
        const bundle = await context.inspectBundle(target, { signal });
        if (bundle.targetCid !== target)
          throw new Error("Host inspection did not preserve the Name target");
        return parseInspection(bundle);
      },
    }),
    check: defineWebAppMethod({
      request: empty,
      response: { parse: parseCurrent },
      async handle(_value, { signal }) {
        if (checking)
          throw new Error("Current-state check already in progress");
        checking = true;
        verifiedCurrent = undefined;
        const timeout = AbortSignal.timeout(20_000);
        try {
          const current = await checkCurrent(
            context,
            snapshot,
            AbortSignal.any([signal, timeout]),
          );
          signal.throwIfAborted();
          verifiedCurrent = current.stateCid;
          return current;
        } finally {
          checking = false;
        }
      },
    }),
    view: defineWebAppMethod({
      request: { parse: (value) => text(value, 256) },
      response: { parse: (value) => text(value, 4 * 1024 * 1024) },
      async handle(cid, { signal }) {
        if (!verifiedCurrent || cid !== verifiedCurrent)
          throw new Error("Check the current State before viewing it");
        const next = await loadSnapshot(context, cid, signal);
        if (next.state.configUrl !== snapshot.state.configUrl)
          throw new Error("State origin changed");
        const serialized = JSON.stringify(next);
        if (Buffer.byteLength(serialized) > 48 * 1024)
          throw new Error(
            "Current State is too large for navigation; open its CID with the CLI",
          );
        signal.throwIfAborted();
        snapshot = next;
        return serialized;
      },
    }),
  };
}
