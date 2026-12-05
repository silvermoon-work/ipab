import { randomUUID } from "node:crypto";
import { CID } from "multiformats/cid";
import { IpfsStore } from "@ipab/ipfs-store";
import { openBundle } from "@ipab/bundle";
import { HostError, message } from "./errors.js";
import { alive, type StoreFactory } from "./history.js";
import {
  bundlePinMetadata,
  exactCid,
  type ContentPin,
  type NamedPin,
  type State,
} from "./state.js";

export function pinDetails(pin: NamedPin) {
  return {
    name: pin.name,
    cid: pin.cid,
    ...bundlePinMetadata(pin),
    ...(pin.builtin ? { builtin: true as const } : {}),
  };
}

function claim(state: State, pin: ContentPin) {
  const hold = state.hold(pin.owner);
  if (!hold)
    throw new HostError(
      "Pin retention metadata is missing; recovery is blocked.",
    );
  if (hold.pid !== null && alive(hold.pid))
    throw new HostError(
      `Pin ${pin.reference} has an active operation; retry after it finishes.`,
    );
  state.saveHold({ ...hold, pid: process.pid });
}
export function refreshPinClaim(
  state: State,
  saved: ContentPin,
): ContentPin | undefined {
  return state.transaction(() => {
    const current = state.contentPin(saved.reference);
    if (
      !current ||
      current.owner !== saved.owner ||
      current.status === "deleting"
    )
      return undefined;
    claim(state, current);
    return current;
  });
}

function persistentStoreBackend(
  configuration: IpfsStore["configuration"],
): IpfsStore["configuration"] {
  return {
    backend: configuration.backend,
    dataDir: configuration.dataDir,
    ...(configuration.coordinationDir !== undefined
      ? { coordinationDir: configuration.coordinationDir }
      : {}),
    ...(configuration.gateway !== undefined
      ? { gateway: configuration.gateway }
      : {}),
    ...(configuration.limits !== undefined
      ? { limits: configuration.limits }
      : {}),
  };
}

export function reservePin(
  state: State,
  reference: string,
  configuration: IpfsStore["configuration"],
  shared?: { swarm: string; name: string },
): ContentPin {
  return state.transaction(() => {
    const old = state.contentPin(reference);
    if (old) {
      if (old.status === "deleting")
        throw new HostError("Pin deletion is incomplete; retry unpin first.");
      claim(state, old);
      return old;
    }
    const pin: ContentPin = {
      reference,
      owner: `ipab:${state.identity}:pin:${randomUUID()}`,
      cid: null,
      targetCid: null,
      swarm: shared?.swarm ?? null,
      name: shared?.name ?? null,
      status: "pending",
      freshness: "stale",
      error: null,
    };
    state.saveContentPin(pin);
    state.saveHold({
      owner: pin.owner,
      backend: persistentStoreBackend(configuration),
      roots: [],
      pid: process.pid,
      session: null,
      recordId: null,
    });
    return pin;
  });
}

/** Confirm the complete new version before reducing this owner's saved roots. */
export async function retainPin(
  state: State,
  pin: ContentPin,
  store: IpfsStore,
  version: { cid: string; targetCid: string; roots: readonly string[] },
): Promise<ContentPin> {
  const backend = state.hold(pin.owner)!.backend;
  let base: IpfsStore | undefined;
  let original: IpfsStore | undefined;
  try {
    if (
      JSON.stringify(persistentStoreBackend(backend)) !==
      JSON.stringify(persistentStoreBackend(store.configuration))
    ) {
      base = new IpfsStore(backend);
      original = base.withLocalSource({
        block: { get: (cid, options) => store.block.get(cid, options) },
      });
    }
    const retainedStore = original ?? store;
    await retainedStore.recoverOwner(
      pin.owner,
      () => state.hold(pin.owner)!.roots,
    );
    await openBundle(CID.parse(version.cid), {
      resolveCid: (cid) => retainedStore.block.get(cid.toString()),
    });
    const roots = [...new Set(version.roots.map((root) => exactCid(root)))];
    if (
      !roots.includes(exactCid(version.cid)) ||
      !roots.includes(exactCid(version.targetCid))
    )
      throw new HostError(
        "Pin roots must include its exact payload and target version.",
      );
    await retainedStore.retain(pin.owner, roots);
    const hold = state.hold(pin.owner)!;
    state.saveHold({ ...hold, roots: [...new Set([...hold.roots, ...roots])] });
    await retainedStore.confirmRetained(pin.owner, roots);
    const ready: ContentPin = {
      ...pin,
      cid: version.cid,
      targetCid: version.targetCid,
      status: "ready",
      freshness: "current",
      error: null,
    };
    state.transaction(() => {
      state.saveContentPin(ready);
      state.saveHold({ ...state.hold(pin.owner)!, roots });
    });
    await retainedStore.reconcile(
      pin.owner,
      () => state.hold(pin.owner)!.roots,
    );
    return ready;
  } catch (cause) {
    const current = state.contentPin(pin.reference)!;
    state.saveContentPin({
      ...current,
      freshness: "stale",
      error: message(cause),
    });
    throw new HostError(
      `Pin ${pin.reference} is stale: ${message(cause)}. Its last verified version and durable recovery data are preserved; retry pin or unpin.`,
      1,
      "PIN_INCOMPLETE",
    );
  } finally {
    try {
      await original?.close();
      await base?.close();
    } finally {
      const hold = state.hold(pin.owner);
      if (hold) state.saveHold({ ...hold, pid: null });
    }
  }
}

export async function pinCid(
  state: State,
  input: string,
  store: IpfsStore,
  roots: readonly string[] = [input],
) {
  const cid = exactCid(input);
  const pin = reservePin(state, cid, store.configuration);
  return retainPin(state, pin, store, { cid, targetCid: cid, roots });
}

export function failedPin(
  state: State,
  reference: string,
  cause: unknown,
  missing = false,
) {
  const pin = state.contentPin(reference);
  if (!pin) return;
  state.saveContentPin({
    ...pin,
    freshness: missing ? "missing" : "stale",
    error: message(cause),
  });
  const hold = state.hold(pin.owner);
  if (hold && !missing) state.saveHold({ ...hold, pid: null });
}

export async function unpin(
  state: State,
  reference: string,
  factory: StoreFactory = (config) => new IpfsStore(config),
) {
  const pin = state.contentPin(reference);
  const archived = state.archivedPins().filter((pin) => pin.cid === reference);
  const owners = [...(pin ? [pin] : []), ...archived];
  for (const record of owners) {
    state.transaction(() => {
      if ("reference" in record) claim(state, record);
      else {
        const hold = state.hold(record.owner);
        if (!hold)
          throw new HostError(
            "Archived pin retention metadata is missing; recovery is blocked.",
          );
        if (hold.pid !== null && alive(hold.pid))
          throw new HostError("Archived pin has an active operation.");
        state.saveHold({ ...hold, pid: process.pid });
      }
      if ("reference" in record)
        state.saveContentPin({ ...record, status: "deleting" });
      state.saveHold({ ...state.hold(record.owner)!, roots: [] });
    });
    let store: IpfsStore | undefined;
    try {
      store = factory(state.hold(record.owner)!.backend);
      await store.recoverOwner(
        record.owner,
        () => state.hold(record.owner)!.roots,
      );
      await store.reconcile(
        record.owner,
        () => state.hold(record.owner)!.roots,
      );
      await store.close();
      store = undefined;
      state.transaction(() => {
        if ("reference" in record) state.deleteContentPin(record.reference);
        else state.deletePin(record.name);
        state.deleteHold(record.owner);
      });
    } catch (cause) {
      throw new HostError(
        `Unpin incomplete for ${reference}: ${message(cause)}. Retry the same unpin; original Store ownership and recovery data are preserved. No GC requested.`,
        1,
        "RELEASE_FAILED",
        "cleanup",
      );
    } finally {
      try {
        await store?.close();
      } finally {
        const hold = state.hold(record.owner);
        if (hold) state.saveHold({ ...hold, pid: null });
      }
    }
  }
  return {
    reference,
    releasedOwners: owners.map((record) => record.owner),
    retentionClaimsReleased: true,
    garbageCollectionGuaranteed: false,
  };
}
