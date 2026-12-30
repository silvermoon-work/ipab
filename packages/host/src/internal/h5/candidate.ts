import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PRIVATE_ROOT_RECEIPT } from "@ipab/host-client";
import type { Change, KernelClient } from "@ipab/kernel-client";
import { inspectKernel, inspectMainRoot } from "../../kernel-abi.js";
import { getL1StorePath, L1Store } from "../../l1-store.js";
import { parseCursor } from "../../l1-reconciler.js";
import type { HomeOwner } from "../../managed-home-store.js";
import { inspectCar } from "./car.js";
import {
  holdKernels,
  inventory,
  publish,
  readSmall,
  saveStream,
  statMaybe,
} from "./io.js";
import { checkRoot, upload, withNew } from "./native.js";
import {
  contentCid,
  demand,
  equal,
  json,
  rootIdPattern,
  sha256,
  strictJson,
} from "./protocol.js";

const EMPTY_ROOT =
  "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354";
const MAIN = "main";

export interface Validated {
  sourceId: string;
  sourceCid: string;
  carFile: string;
  car: { ref: string; bytes: string; sha256: string };
  changes: Change[];
}

export interface Owned extends Validated {
  owner: HomeOwner;
  homeId: string;
}

interface Mapping {
  sourceId: string;
  sourceCid: string;
  targetCid: string;
  rootId: string;
  car: Validated["car"];
}

interface OwnedMapping extends Mapping {
  owner: HomeOwner;
  homeId: string;
}

function map(source: Validated, rootId: string): Mapping {
  const { sourceId, sourceCid, car } = source;
  return { sourceId, sourceCid, targetCid: sourceCid, rootId, car };
}

function batches(changes: Change[]) {
  const result: Change[][] = [];
  let batch: Change[] = [];
  let size = 0;
  for (const change of changes) {
    const bytes = Buffer.byteLength(JSON.stringify(change)) + 1;
    if (batch.length === 1024 || size + bytes > 2 * 1024 * 1024 - 4096) {
      result.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(change);
    size += bytes;
  }
  if (batch.length > 0) result.push(batch);
  return result;
}

interface Write {
  phase: "public" | "private";
  op: "uploadCar" | "commit" | "root.create";
  sourceId: string;
  rootId: string | null;
  before: string;
  after: string;
  changes: string | null;
}

function uploadWrite(
  source: { sourceId: string },
  phase: Write["phase"],
  head: string,
): Write {
  return {
    phase,
    op: "uploadCar",
    sourceId: source.sourceId,
    rootId: null,
    before: head,
    after: head,
    changes: null,
  };
}

function rootWrite(source: OwnedMapping): Write {
  return {
    phase: "private",
    op: "root.create",
    sourceId: source.sourceId,
    rootId: source.rootId,
    before: EMPTY_ROOT,
    after: source.sourceCid,
    changes: null,
  };
}

function commitWrite(
  sourceId: string,
  before: string,
  after: string,
  changes: Change[],
): Write {
  return {
    phase: "public",
    op: "commit",
    sourceId,
    rootId: MAIN,
    before,
    after,
    changes: sha256(json(changes)),
  };
}

function mapping(
  publicSource: Validated,
  privateSources: Owned[],
  stored: {
    rootId: string;
    owner: unknown;
    homeId: unknown;
  }[],
) {
  demand(
    privateSources.length === stored.length,
    "OWNER_MISMATCH",
    "home_root.length",
  );
  return {
    public: map(publicSource, MAIN),
    private: privateSources.map((source) => {
      const owner = stored.find(
        (item) => item.owner === source.owner && item.homeId === source.homeId,
      );
      demand(owner, "OWNER_MISMATCH", source.sourceId);
      return {
        ...map(source, owner.rootId),
        owner: source.owner,
        homeId: source.homeId,
      };
    }),
  };
}

export function verifyTrace(
  trace: unknown,
  source: Validated,
  privateRoots: OwnedMapping[],
) {
  const expectedBatches = batches(source.changes);
  demand(
    Array.isArray(trace) &&
      trace.length === 1 + expectedBatches.length + 2 * privateRoots.length,
    "WRITE_TRACE",
    "trace.length",
  );
  equal(trace[0], uploadWrite(source, "public", EMPTY_ROOT), "trace[0]");
  const seen = new Set([EMPTY_ROOT]);
  let head = EMPTY_ROOT;
  for (const [i, batch] of expectedBatches.entries()) {
    const step: unknown = trace[i + 1];
    demand(
      typeof step === "object" && step !== null && "after" in step,
      "WRITE_TRACE",
      `trace[${i + 1}]`,
    );
    const after = contentCid(step.after, `trace[${i + 1}].after`);
    demand(!seen.has(after), "WRITE_TRACE_REWIND", `trace[${i + 1}]`);
    seen.add(after);
    equal(
      step,
      commitWrite(source.sourceId, head, after, batch),
      `trace[${i + 1}]`,
    );
    head = after;
  }
  equal(head, source.sourceCid, "trace.main.final");
  for (const [i, item] of privateRoots.entries()) {
    const at = 1 + expectedBatches.length + 2 * i;
    equal(trace[at], uploadWrite(item, "private", head), `trace[${at}]`);
    equal(trace[at + 1], rootWrite(item), `trace[${at + 1}]`);
  }
}

type PrivatePort = Pick<KernelClient, "uploadCar" | "kernel"> & {
  root: Pick<KernelClient["root"], "create" | "inspect">;
};

async function privateRoots(
  client: PrivatePort,
  deviceId: string,
  boot: string,
  mainCid: string,
  target: string,
  sources: Owned[],
  signal: AbortSignal,
  writes: Write[],
) {
  const store = new L1Store(getL1StorePath(target));
  const roots = new Set<string>();
  const rows: OwnedMapping[] = [];
  try {
    for (const source of sources) {
      const before = await inspectKernel(client, { signal });
      demand(
        before.deviceId === deviceId &&
          parseCursor(before.cursor).boot === boot,
        "KERNEL_GENERATION",
        source.sourceId,
      );
      await checkRoot(
        client,
        { rootId: MAIN, sourceCid: mainCid },
        boot,
        signal,
      );
      const deadline = await upload(
        client,
        source.carFile,
        { ...source.car, sourceCid: source.sourceCid },
        signal,
      );
      writes.push(uploadWrite(source, "private", mainCid));
      const { owner, homeId } = source;
      const initId = randomUUID();
      store.homes.begin(owner, homeId, deviceId, initId);
      demand(Date.now() < deadline, "UPLOAD_EXPIRED", source.sourceId);
      const root = await client.root.create(
        { initialCid: source.sourceCid, ttlMs: null },
        { signal },
      );
      const { rootId } = root;
      demand(
        rootIdPattern.test(rootId) &&
          !roots.has(rootId) &&
          root.expiresAt === null &&
          root.headCid === source.sourceCid &&
          parseCursor(root.cursor).boot === boot,
        "ROOT_CREATE",
        source.sourceId,
      );
      const mapped = { ...map(source, rootId), owner, homeId };
      writes.push(rootWrite(mapped));
      await checkRoot(client, mapped, boot, signal);
      if (owner === "local") {
        await publish(path.join(target, PRIVATE_ROOT_RECEIPT), {
          version: 1,
          initId,
          deviceId,
          rootId,
        });
      }
      demand(
        store.homes.complete({ owner, homeId, deviceId, rootId }, initId),
        "OWNER_MISMATCH",
        source.sourceId,
      );
      await checkRoot(
        client,
        { rootId: MAIN, sourceCid: mainCid },
        boot,
        signal,
      );
      roots.add(rootId);
      rows.push(mapped);
    }
    return rows;
  } finally {
    store.close();
  }
}

export async function buildCandidate(
  target: string,
  source: Validated,
  owned: Owned[],
  signal: AbortSignal,
) {
  return await withNew(target, signal, async (client, deviceId, boot) => {
    const first = await inspectMainRoot(client, { signal });
    demand(
      first.headCid === EMPTY_ROOT && parseCursor(first.cursor).boot === boot,
      "TARGET_NOT_EMPTY",
      "main",
    );
    const writes: Write[] = [];
    const deadline = await upload(
      client,
      source.carFile,
      { ...source.car, sourceCid: source.sourceCid },
      signal,
    );
    writes.push(uploadWrite(source, "public", EMPTY_ROOT));
    let head = EMPTY_ROOT;
    for (const changes of batches(source.changes)) {
      demand(Date.now() < deadline, "UPLOAD_EXPIRED", source.sourceId);
      const next = await client.content.commit(
        { rootId: MAIN, expectedHead: head, changes },
        { signal },
      );
      demand(
        next.rootId === MAIN &&
          next.previousHead === head &&
          next.headCid !== head &&
          parseCursor(next.cursor).boot === boot,
        "MAIN_COMMIT",
        source.sourceId,
      );
      writes.push(commitWrite(source.sourceId, head, next.headCid, changes));
      head = next.headCid;
    }
    demand(head === source.sourceCid, "MAIN_CID_DRIFT", source.sourceId);
    const port: PrivatePort = {
      root: { create: client.root.create, inspect: client.root.inspect },
      kernel: client.kernel,
      uploadCar: client.uploadCar.bind(client),
    };
    const roots = await privateRoots(
      port,
      deviceId,
      boot,
      head,
      target,
      owned,
      signal,
      writes,
    );
    verifyTrace(writes, source, roots);
    return { writes, deviceId, public: map(source, MAIN), private: roots };
  });
}

async function inspectOwnership(copy: string, deviceId: string) {
  const db = new DatabaseSync(getL1StorePath(copy), {
    readOnly: true,
    allowExtension: false,
  });
  try {
    demand(
      db.prepare("SELECT 1 FROM home_pending_write LIMIT 1").get() ===
        undefined,
      "PENDING_WRITE",
      "home_pending_write",
    );
    const rows = db
      .prepare(
        `
      SELECT owner, home_id homeId, root_id rootId, device_id deviceId, init_id initId, phase
      FROM home_root ORDER BY owner, home_id
    `,
      )
      .all()
      .map((row) => {
        const { rootId, owner, homeId, phase, initId } = row;
        demand(
          phase === "ready" &&
            row.deviceId === deviceId &&
            typeof rootId === "string" &&
            rootIdPattern.test(rootId) &&
            typeof initId === "string",
          "OWNER_MISMATCH",
          "home_root",
        );
        return { rootId, owner, homeId, initId };
      });
    const local = rows.find((row) => row.owner === "local");
    const receipt = path.join(copy, PRIVATE_ROOT_RECEIPT);
    if (local) {
      const raw = strictJson(
        await readSmall(receipt, "default receipt"),
        "default receipt",
      );
      equal(
        raw,
        { version: 1, initId: local.initId, deviceId, rootId: local.rootId },
        "default receipt",
      );
    } else {
      demand(
        !(await statMaybe(receipt)),
        "OWNER_MISMATCH",
        "unexpected default receipt",
      );
    }
    return rows;
  } finally {
    db.close();
  }
}

function inspectOnDiskRoots(copy: string, entries: Mapping[]) {
  const db = new DatabaseSync(path.join(copy, "content", "metadata.db"), {
    readOnly: true,
    allowExtension: false,
  });
  try {
    const disk = db
      .prepare(
        "SELECT root_id, head_cid, expires_utc_ms FROM roots ORDER BY root_id",
      )
      .all();
    equal(
      disk,
      entries
        .map((entry) => ({
          root_id: entry.rootId,
          head_cid: entry.sourceCid,
          expires_utc_ms: null,
        }))
        .sort((a, b) => (a.root_id < b.root_id ? -1 : 1)),
      "roots on disk",
    );
    const issued = db
      .prepare("SELECT root_id FROM issued_root_ids ORDER BY root_id")
      .all()
      .map((row) => row.root_id);
    equal(
      issued,
      entries
        .filter((entry) => entry.rootId !== MAIN)
        .map((entry) => entry.rootId)
        .sort(),
      "issued root IDs",
    );
  } finally {
    db.close();
  }
}

export async function verifyCandidate(
  target: string,
  tempParent: string,
  pub: Validated,
  owned: Owned[],
  signal: AbortSignal,
) {
  const temp = await mkdtemp(path.join(tempParent, "h5-verify-"));
  const copy = path.join(temp, "kernel");
  try {
    await mkdir(copy, { mode: 0o700 });
    const frozen = await holdKernels([target], async () => {
      const origin = await inventory(target, signal, copy);
      equal(
        (await inventory(copy, signal)).digest,
        origin.digest,
        "target copy",
      );
      equal(
        (await inventory(target, signal)).digest,
        origin.digest,
        "target unchanged",
      );
      return origin.digest;
    });
    const deviceId = (
      await readSmall(path.join(copy, "device_id"), "target device")
    )
      .toString("utf8")
      .trim();
    const owners = await inspectOwnership(copy, deviceId);
    const maps = mapping(pub, owned, owners);
    const entries = [maps.public, ...maps.private];
    inspectOnDiskRoots(copy, entries);
    await withNew(copy, signal, async (client, runningDevice, boot) => {
      equal(runningDevice, deviceId, "target.deviceId");
      const listed = await client.root.list({ signal });
      demand(
        parseCursor(listed.cursor).boot === boot &&
          listed.roots.length === entries.length,
        "ROOT_DRIFT",
        "target.roots",
      );
      for (const entry of entries) {
        await checkRoot(client, entry, boot, signal);
        const downloaded = await client.downloadCar({
          target: { rootId: entry.rootId, path: "/" },
          signal,
        });
        await holdKernels([target], async () => {
          equal(
            (await inventory(target, signal)).digest,
            frozen,
            "target changed during verification",
          );
        });
        const car = path.join(temp, "verify.car");
        const index = path.join(temp, "index.sqlite");
        await saveStream(downloaded.stream, car, signal);
        demand(
          downloaded.nodeCid === entry.sourceCid &&
            downloaded.rootCid === entry.sourceCid,
          "ROOT_DRIFT",
          entry.sourceId,
        );
        await inspectCar(car, index, entry.sourceCid, signal);
        await rm(car);
        await rm(index);
      }
    });
    return { deviceId, ...maps };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
