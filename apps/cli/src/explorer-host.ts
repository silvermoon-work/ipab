import { join } from "node:path";
import { CID } from "multiformats/cid";
import { isCanonicalPublicKey } from "@ipab/bundle/pointer/protocol";
import { openBundle } from "@ipab/bundle";
import {
  parseSwarmRootState,
  parseSwarmState,
} from "@ipab/bundle/swarm-state/contract";
import { ContentError, IpfsStore, prepareContent } from "@ipab/ipfs-store";
import { HubClient } from "./hub-client.js";
import { normalizeHubUrl } from "@ipab/hub-protocol";
import { listHubSwarms } from "./hub-store.js";
import { accountIdentity } from "./identity.js";
import { HostError, object } from "./errors.js";
import { bytes } from "./space.js";
import { relativePath } from "./space-path.js";
import type { State } from "./state.js";
import type { builtinContent } from "./builtins.js";
import { listUnixfsDirectoryLinks } from "./unixfs-tree.js";

type Builtins = Awaited<ReturnType<typeof builtinContent>>;
interface Source {
  url: string;
  owner: string;
  swarmId?: string;
}
interface Observation extends Source {
  swarmId: string;
  headCid: string;
  snapshotCid: string;
  fsRootCid: string;
  seq: number;
  authorityEpoch: number;
  checkedAt: string;
}
function source(value: unknown): Source {
  const data = object(value, "Explorer Hub source");
  if (
    typeof data.url !== "string" ||
    data.url.length > 2048 ||
    !isCanonicalPublicKey(data.owner) ||
    (data.swarmId !== undefined &&
      (typeof data.swarmId !== "string" ||
        !/^[0-9a-f]{16}$/.test(data.swarmId))) ||
    Object.keys(data).some((key) => !["url", "owner", "swarmId"].includes(key))
  )
    throw new HostError(
      "Hub source requires a valid URL, Owner and optional Swarm ID.",
    );
  return {
    url: normalizeHubUrl(data.url),
    owner: data.owner,
    ...(typeof data.swarmId === "string" ? { swarmId: data.swarmId } : {}),
  };
}
function key(value: Source) {
  return `${value.url}\n${value.owner}`;
}
function exact(value: unknown): string {
  if (typeof value !== "string" || CID.parse(value).toV1().toString() !== value)
    throw new HostError("Explorer reads require an exact canonical CID.");
  return value;
}

/** Separate local readers never inherit the execution Store's network sources. */
export class ExplorerHost {
  private readonly observations = new Map<string, Observation>();
  private checking = false;
  constructor(
    private readonly state: State,
    private readonly store: IpfsStore,
    private readonly builtins: Builtins,
    private readonly env: NodeJS.ProcessEnv,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async handle(request: unknown, signal: AbortSignal): Promise<unknown> {
    signal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const data = object(request, "Explorer read request");
    const operation = data.operation;
    if (
      ![
        "sources",
        "check",
        "block",
        "inspect",
        "file",
        "status",
        "association",
      ].includes(String(operation))
    )
      throw new HostError("Unsupported Explorer read operation.");
    if (
      Object.keys(data).some(
        (field) =>
          !["operation", "cid", "path", "source", "allowNetwork"].includes(
            field,
          ),
      )
    )
      throw new HostError("Unknown Explorer read field.");
    signal.throwIfAborted();
    if (
      operation === "association" &&
      (data.allowNetwork !== undefined || data.source !== undefined)
    )
      throw new HostError("Default App selection is local-only.");
    if (operation === "sources") {
      if (data.allowNetwork !== undefined || data.source !== undefined)
        throw new HostError("Source discovery is local-only.");
      return listHubSwarms(this.state.directory);
    }
    if (operation === "check") {
      if (data.allowNetwork !== true)
        throw new HostError(
          "HEAD checks require explicit per-operation network authorization.",
        );
      if (this.checking)
        throw new HostError("A Hub HEAD check is already in progress.");
      this.checking = true;
      try {
        const selected = source(data.source);
        const registered = (await listHubSwarms(this.state.directory)).find(
          (entry) => key(entry) === key(selected),
        );
        const previous = this.observations.get(key(selected));
        const knownSwarm = previous?.swarmId ?? registered?.swarmId;
        if (selected.swarmId && knownSwarm && selected.swarmId !== knownSwarm)
          throw new HostError("Hub source Swarm ID changed.");
        const client = new HubClient({
          ...selected,
          ...(knownSwarm ? { swarmId: knownSwarm } : {}),
          identity: await accountIdentity(this.env),
          cacheDir: join(this.state.directory, "hub-cache"),
          knownAuthorityEpoch: Math.max(
            previous?.authorityEpoch ?? 1,
            registered?.knownAuthorityEpoch ?? 1,
          ),
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });
        const verified = await client.fetchVerifiedInfo({ signal });
        const observation: Observation = {
          ...selected,
          swarmId: verified.info.swarmId,
          headCid: verified.info.headCid,
          snapshotCid: verified.head.current.toV1().toString(),
          fsRootCid: verified.snapshot.fsRootCid.toV1().toString(),
          seq: verified.snapshot.seq,
          authorityEpoch: verified.authority.authorityEpoch,
          checkedAt: new Date().toISOString(),
        };
        for (const known of [
          previous,
          registered && {
            seq: registered.lastSeq,
            headCid: registered.lastHeadCid,
          },
        ]) {
          if (
            known?.seq !== undefined &&
            (observation.seq < known.seq ||
              (observation.seq === known.seq &&
                known.headCid &&
                observation.headCid !== known.headCid))
          )
            throw new HostError(
              "Hub HEAD sequence rollback or conflicting same-sequence HEAD.",
            );
        }
        signal.throwIfAborted();
        this.observations.set(key(selected), observation);
        return observation;
      } finally {
        this.checking = false;
      }
    }
    const cid = exact(data.cid);
    const local = new IpfsStore({ dataDir: this.store.configuration.dataDir });
    const cache = new IpfsStore({
      dataDir: join(this.state.directory, "hub-cache"),
    });
    let remote: IpfsStore | undefined;
    try {
      const readLocal = async (
        target: string,
        options: { signal?: AbortSignal } = {},
      ) => {
        options.signal?.throwIfAborted();
        const builtin = this.builtins.blocks.get(target);
        if (builtin) return builtin;
        try {
          return await local.block.get(target, options);
        } catch (error) {
          if (
            !(error instanceof ContentError) ||
            error.code !== "missing_block"
          )
            throw error;
          return cache.block.get(target, options);
        }
      };
      if (data.allowNetwork !== undefined && data.allowNetwork !== true)
        throw new HostError("Invalid Explorer network authorization.");
      if (data.allowNetwork === true) {
        if (operation === "status")
          throw new HostError("Availability queries are local-only.");
        const selected = source(data.source);
        const observed = this.observations.get(key(selected));
        if (
          !observed ||
          (selected.swarmId && selected.swarmId !== observed.swarmId)
        )
          throw new HostError(
            "Verify the selected Hub source before fetching content.",
          );
        remote = new HubClient({
          ...selected,
          swarmId: observed.swarmId,
          knownAuthorityEpoch: observed.authorityEpoch,
          identity: await accountIdentity(this.env),
          cacheDir: join(this.state.directory, "hub-cache"),
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        }).createHubStore().store;
      } else if (data.source !== undefined) {
        throw new HostError("Local-only reads do not accept a network source.");
      }
      let total = 0;
      const resolveCid = async (
        target: CID,
        options: { signal?: AbortSignal } = {},
      ) => {
        signal.throwIfAborted();
        const readSignal = options.signal
          ? AbortSignal.any([signal, options.signal])
          : signal;
        const targetCid = target.toV1().toString();
        let value: Uint8Array;
        try {
          value = await readLocal(targetCid, { signal: readSignal });
        } catch (error) {
          if (
            !remote ||
            !(error instanceof ContentError) ||
            error.code !== "missing_block"
          )
            throw error;
          value = await remote.block.get(targetCid, { signal: readSignal });
        }
        total += value.byteLength;
        if (value.byteLength > 65536 || total > 4 * 1024 * 1024)
          throw new HostError("Explorer block-read capacity exceeded.");
        return value;
      };
      if (operation === "block")
        return await resolveCid(CID.parse(cid), { signal });
      if (operation === "status") {
        let availability: "complete" | "partial" | "missing" | "unknown" =
          "complete";
        let reason: string | null = null;
        let rootPresent = false;
        try {
          await resolveCid(CID.parse(cid), { signal });
          rootPresent = true;
          await prepareContent(
            {
              block: {
                get: (target, options) =>
                  resolveCid(CID.parse(target), options),
              },
            },
            cid,
            {
              signal,
              cacheBlocks: false,
              retainedBlocks: new Map(),
              retentionBudget: { bytes: 0, limit: 4 * 1024 * 1024 },
              maxBlockBytes: 65536,
              maxDagBlocks: 1000,
              depth: 64,
            },
          );
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ContentError && error.code === "missing_block") {
            availability = rootPresent ? "partial" : "missing";
            reason = error.message;
          } else if (
            error instanceof ContentError &&
            ["capacity_exceeded", "unsupported_content"].includes(error.code)
          ) {
            availability = "unknown";
            reason = error.message;
          } else if (
            error instanceof Error &&
            /capacity exceeded|budget exceeded|read capacity exceeded/.test(
              error.message,
            )
          ) {
            availability = "unknown";
            reason = error.message;
          } else throw error;
        }
        return {
          cid,
          availability,
          reason,
          closure:
            "IPLD links only; Artifact value and previous are separate objects",
          builtin: this.builtins.pins.some((pin) => pin.cid === cid),
          pins: this.state
            .contentPins()
            .filter((pin) => pin.cid === cid || pin.targetCid === cid)
            .map((pin) => ({
              owner: pin.owner,
              status: pin.status,
              backend: "local-store",
              lifecycle: "persistent-record",
            })),
          holds: this.state
            .holds()
            .filter((hold) => hold.roots.includes(cid))
            .map((hold) => ({
              owner: hold.owner,
              backend: "local-store",
              lifecycle: hold.recordId ? "history-record" : "execution",
              pid: hold.pid,
            })),
          retentionConfirmation: "recorded-only",
        };
      }
      const bundle = await openBundle(CID.parse(cid), {
        shallow: true,
        signal,
        resolveCid,
      });
      if (operation === "association") {
        const fallback = this.builtins.defaults.get(bundle.schemaKey);
        if (!fallback) return null;
        const entry: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            await bytes(
              await bundle.readFile(bundle.manifest.entry, { signal }),
              4 * 1024 * 1024,
            ),
          ),
        );
        let custom: string | undefined;
        if (object(entry, "Swarm State").v === 7) {
          const state = parseSwarmRootState(entry);
          let current: CID | undefined = CID.parse(cid);
          const reader = IpfsStore.fromClient({
            block: {
              get: (target, options) => resolveCid(CID.parse(target), options),
            },
          });
          try {
            for (const part of `${state.registryPath}/${bundle.schemaKey}`.split(
              "/",
            )) {
              const links = await listUnixfsDirectoryLinks(reader, current);
              current = links.get(part)?.cid;
              if (!current) break;
            }
            custom = current?.toV1().toString();
          } finally {
            await reader.close();
          }
        } else {
          const state = parseSwarmState(entry);
          custom = state.names[`${state.registryPath}/${bundle.schemaKey}`];
          if (custom !== undefined) custom = exact(custom);
        }
        return {
          inputSchema: bundle.schemaKey,
          appCid: custom ?? fallback,
          custom: custom !== undefined,
        };
      }
      if (operation === "file") {
        if (typeof data.path !== "string")
          throw new HostError("Explorer file path is required.");
        return await bytes(
          await bundle.readFile(relativePath(data.path), { signal }),
          4 * 1024 * 1024,
        );
      }
      return {
        targetCid: cid,
        cid,
        title: bundle.manifest.title,
        description: bundle.manifest.description,
        entry: bundle.manifest.entry,
        contentType: bundle.schema.type.contentType,
        schemaCid: bundle.schemaKey,
        files: bundle.files,
      };
    } finally {
      await remote?.close();
      await cache.close();
      await local.close();
    }
  }
}
