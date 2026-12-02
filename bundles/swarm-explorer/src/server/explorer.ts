import { defineWebAppMethod } from "@ipab/web-app";
import {
  legacySwarmStateType,
  parseSwarmState,
  previousSwarmStateType,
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
const schemas = Promise.all(
  [swarmStateType, previousSwarmStateType, legacySwarmStateType].map(
    async (type) => (await encodeSchema(type)).cid.toString(),
  ),
);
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
  const state = parseSwarmState(
    JSON.parse(
      await readText(
        await context.readFile(bundle.cid, bundle.entry, { signal }),
        signal,
      ),
    ),
  );
  const expected =
    state.v === 6
      ? exactTypes[0]
      : state.skillPath
        ? exactTypes[1]
        : exactTypes[2];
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
  if (
    root.toString() !== head.root ||
    root.code !== dagCbor.code ||
    root.multihash.code !== sha256.code
  )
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
