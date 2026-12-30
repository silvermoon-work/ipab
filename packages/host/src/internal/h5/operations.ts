import { createReadStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  canonicalizeStateDir,
  computeStateHash,
  PRIVATE_STATE_DIRECTORY,
  PRIVATE_STATE_PAIR_MARKER,
  PRIVATE_STATE_STORE_MARKER,
} from "@ipab/host-client";
import { inspectCar } from "./car.js";
import {
  buildCandidate,
  verifyCandidate,
  verifyTrace,
  type Owned,
  type Validated,
} from "./candidate.js";
import {
  checkPath,
  disjoint,
  holdKernels,
  holdOperation,
  inventory,
  newDir,
  protectedDir,
  publish,
  readSmall,
  saveStream,
  statMaybe,
} from "./io.js";
import {
  checkLegacyLayout,
  legacyTools,
  upload,
  withLegacy,
  withNew,
} from "./native.js";
import {
  checksum,
  demand,
  equal,
  MigrationError,
  object,
  parsePlan,
  sha256,
  strictJson,
  type Plan,
  type Workbench,
} from "./protocol.js";

type Operation = "export" | "migrate" | "verify" | "restore";
export type Request =
  | { operation: "export"; planFile: string; out: string }
  | { operation: "restore"; planFile: string; evidence: string; out: string }
  | { operation: "migrate"; planFile: string; evidence: string; target: string }
  | {
      operation: "verify";
      planFile: string;
      evidence: string;
      target: string;
      manifest: string;
    };

type Tools = Awaited<ReturnType<typeof legacyTools>>;
type Source = Workbench["public"] | NonNullable<Workbench["private"]>;

const privateDir = (root: string) => path.join(root, PRIVATE_STATE_DIRECTORY);
const children = (root: string, row: Workbench) =>
  row.private ? [root, privateDir(root)] : [root];
const readDocument = async (file: string, field: string) => {
  const bytes = await readSmall(file, field);
  return { value: strictJson(bytes, field), digest: sha256(bytes) };
};

async function usingTemp<T>(
  directory: string,
  run: (temp: string) => Promise<T>,
): Promise<T> {
  const temp = path.join(directory, `h5-work-${randomUUID()}`);
  await newDir(temp, "scratch");
  try {
    return await run(temp);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function readPlan(file: string, request: Request) {
  const doc = await readDocument(file, "plan");
  const plan = parsePlan(doc.value);
  const evidence =
    request.operation === "export" ? request.out : request.evidence;
  const paths = [
    file,
    plan.anchors,
    plan.window,
    plan.ownership.path,
    evidence,
    plan.target,
    plan.legacyTools,
    ...plan.workbenches.flatMap((row) => [
      row.source,
      row.backup,
      ...[row.public.car, row.private?.car].flatMap((car) =>
        car ? [car.path] : [],
      ),
    ]),
  ];
  if ("target" in request) equal(request.target, plan.target, "target");
  if (request.operation === "verify")
    equal(
      request.manifest,
      path.join(evidence, "manifest.json"),
      "manifest location",
    );
  if (request.operation === "restore") paths.push(request.out);
  disjoint(paths);
  for (const candidate of paths) {
    if (
      request.operation !== "restore" ||
      !plan.workbenches.some(
        (row) =>
          candidate === row.source ||
          candidate === row.public.car?.path ||
          candidate === row.private?.car?.path,
      )
    ) {
      await checkPath(candidate, "plan paths");
    }
  }
  if (request.operation !== "export") await protectedDir(evidence, "evidence");
  return { plan, planDigest: doc.digest, evidence };
}

async function frozenOwnership(plan: Plan, file: string) {
  const bytes = await readSmall(file, "old ownership");
  equal(sha256(bytes), plan.ownership.sha256, "old ownership digest");
  const claims = plan.workbenches.flatMap(({ private: source }) =>
    source
      ? [
          {
            sourceId: source.sourceId,
            sourceDeviceId: source.sourceDeviceId,
            owner: source.owner,
            homeId: source.homeId,
          },
        ]
      : [],
  );
  claims.sort((a, b) => (a.sourceId < b.sourceId ? -1 : 1));
  equal(
    strictJson(bytes, "old ownership"),
    { version: 1, claims },
    "old ownership",
  );
  return bytes;
}

async function originalStateHash(source: string, id: string): Promise<string> {
  let existing = source;
  for (;;) {
    const stat = await checkPath(existing, id);
    if (stat) {
      demand(stat.isDirectory(), "WORKSPACE_MISMATCH", id);
      // When the source is gone, retain its original path on the canonical volume.
      const canonical = canonicalizeStateDir(existing);
      return computeStateHash(
        existing === source
          ? canonical
          : path.join(canonical, path.relative(existing, source)),
      );
    }
    existing = path.dirname(existing);
  }
}

async function sourceRole(root: string, row: Workbench, signal: AbortSignal) {
  const id = row.public.sourceId;
  demand(
    !(await statMaybe(path.join(root, PRIVATE_STATE_STORE_MARKER))),
    "PRIVATE_AS_PUBLIC",
    id,
  );
  await checkLegacyLayout(root, row.public);
  const workspace = path.join(root, "l1-host.sqlite");
  demand((await checkPath(workspace, id))?.isFile(), "WORKSPACE_MISMATCH", id);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(workspace, {
    readOnly: true,
    allowExtension: false,
  });
  try {
    demand(
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace'",
        )
        .get(),
      "WORKSPACE_MISMATCH",
      id,
    );
    const binding = db.prepare("SELECT * FROM workspace WHERE id=1").get();
    demand(
      binding &&
        binding.state_hash === (await originalStateHash(row.source, id)),
      "WORKSPACE_MISMATCH",
      id,
    );
    demand(
      binding.device_id === row.public.sourceDeviceId,
      "PUBLIC_ROLE_UNKNOWN",
      id,
    );
  } finally {
    db.close();
  }
  const trust = path.join(root, "trust");
  const trustDigest = (await statMaybe(trust))
    ? (await inventory(trust, signal)).digest
    : null;
  equal(trustDigest, row.public.trustDigest, `${id}.trustDigest`);
  const pair = path.join(root, PRIVATE_STATE_PAIR_MARKER);
  const privateRoot = privateDir(root);
  if (!row.private) {
    demand(
      !(await statMaybe(pair)) && !(await statMaybe(privateRoot)),
      "MISSING_OWNER",
      id,
    );
    return;
  }
  equal(
    (await readSmall(pair, id)).toString("utf8"),
    "private-v1\n",
    `${id}.pair`,
  );
  const { sourceId } = row.private;
  equal(
    (
      await readSmall(
        path.join(privateRoot, PRIVATE_STATE_STORE_MARKER),
        sourceId,
      )
    ).toString("utf8"),
    `${row.source}\n`,
    `${sourceId}.paired workbench`,
  );
  equal(
    (
      await readSmall(path.join(privateRoot, "ipab-private-device"), sourceId)
    ).toString("utf8"),
    `${row.private.sourceDeviceId}\n`,
    `${sourceId}.private device`,
  );
  await checkLegacyLayout(privateRoot, row.private);
}

async function restoreOccupants(plan: Plan) {
  const dirs: string[] = [];
  demand(
    !(await statMaybe(`${plan.target}.h5.lock`)),
    "BUSY_OR_UNKNOWN",
    "target operation",
  );
  const target = await checkPath(plan.target, "target occupancy");
  if (target) {
    demand(target.isDirectory(), "BUSY_OR_UNKNOWN", "target");
    const entries = await readdir(plan.target);
    // withNew prepares runtime before a kernel lock can exist.
    const runtime = path.join(plan.target, "runtime");
    const uninitialized =
      entries.length === 0 ||
      (entries.length === 1 &&
        entries[0] === "runtime" &&
        (await checkPath(runtime, "target runtime"))?.isDirectory() &&
        (await readdir(runtime)).length === 0);
    if (uninitialized) await protectedDir(plan.target, "target occupancy");
    else dirs.push(plan.target);
  }
  for (const row of plan.workbenches) {
    const id = row.public.sourceId;
    if (!(await checkPath(row.source, id))) continue;
    dirs.push(row.source);
    if (await checkPath(privateDir(row.source), id))
      dirs.push(privateDir(row.source));
  }
  return dirs;
}

async function holdRestoreOccupants<T>(plan: Plan, run: () => Promise<T>) {
  const dirs = await restoreOccupants(plan);
  return await holdKernels(dirs, async () => {
    const result = await run();
    const after = await restoreOccupants(plan);
    demand(
      after.length === dirs.length && after.every((dir, i) => dir === dirs[i]),
      "BUSY_OR_UNKNOWN",
      "restore occupancy changed",
    );
    return result;
  });
}

type Baseline = Awaited<ReturnType<typeof baseline>>;

async function baseline(
  plan: Plan,
  planDigest: string,
  evidence: string,
  work: string,
  tools: Tools,
  signal: AbortSignal,
  operation: Operation,
) {
  const sources: {
    sourceId: string;
    role: "public" | "private";
    sourceDeviceId: string;
    sourceCid: string;
    trustDigest: string | null;
    backupRef: string;
    backupDigest: string;
  }[] = [];
  const cars: {
    sourceId: string;
    ref: string;
    bytes: string;
    sha256: string;
  }[] = [];
  let publicSource: Validated | undefined;
  const owned: Owned[] = [];
  for (const row of plan.workbenches) {
    signal.throwIfAborted();
    const id = row.public.sourceId;
    if (operation !== "restore") {
      demand(
        !(await statMaybe(path.join(row.source, PRIVATE_STATE_STORE_MARKER))),
        "PRIVATE_AS_PUBLIC",
        id,
      );
    }
    const backupRef = `backup:${id}`;
    const copy = path.join(work, id);
    await mkdir(copy, { mode: 0o700 });
    const existing = await statMaybe(row.backup);
    if (!existing) {
      demand(operation === "export", "BACKUP_MISSING", id);
    }
    const frozen =
      operation === "restore"
        ? await holdKernels(children(row.backup, row), async () => {
            const before = await inventory(row.backup, signal, copy);
            equal(
              (await inventory(copy, signal)).digest,
              before.digest,
              `${id}.copy`,
            );
            equal(
              (await inventory(row.backup, signal)).digest,
              before.digest,
              `${id}.backup`,
            );
            return before;
          })
        : await holdKernels(children(row.source, row), async () => {
            const sourceDisk = await inventory(row.source, signal);
            if (!existing) {
              await newDir(row.backup, "backup");
              await inventory(row.source, signal, row.backup);
            }
            return await holdKernels(children(row.backup, row), async () => {
              equal(
                (await inventory(row.backup, signal, copy)).digest,
                sourceDisk.digest,
                `${id}.backup`,
              );
              equal(
                (await inventory(copy, signal)).digest,
                sourceDisk.digest,
                `${id}.copy`,
              );
              equal(
                (await inventory(row.source, signal)).digest,
                sourceDisk.digest,
                `${id}.source`,
              );
              return sourceDisk;
            });
          });
    const backupDigest = frozen.digest;
    const indexFile = path.join(evidence, `${id}.backup-index.json`);
    if (operation !== "export") {
      equal(
        sha256(await readSmall(indexFile, `${id}.backup index`)),
        backupDigest,
        `${id}.backup index digest`,
      );
    }
    await sourceRole(copy, row, signal);
    if (operation === "export") await publish(indexFile, frozen.entries);
    const entries: {
      source: Source;
      role: "public" | "private";
      root: string;
    }[] = [{ source: row.public, role: "public", root: copy }];
    if (row.private)
      entries.push({
        source: row.private,
        role: "private",
        root: privateDir(copy),
      });
    for (const { source, role, root } of entries) {
      const { sourceId, sourceCid, sourceDeviceId } = source;
      sources.push({
        sourceId,
        role,
        sourceCid,
        sourceDeviceId,
        trustDigest: role === "public" ? row.public.trustDigest : null,
        backupRef,
        backupDigest,
      });
      const ref = `${sourceId}.car`;
      const original = path.join(work, `${sourceId}.old.car`);
      await withLegacy(tools, root, source, signal, async (client) => {
        try {
          const downloaded = await client.downloadCar({
            target: { root: sourceCid, path: "/" },
            signal,
          });
          demand(
            downloaded.rootCid === sourceCid &&
              downloaded.nodeCid === sourceCid,
            "OLD_EXPORT_DRIFT",
            sourceId,
          );
          await saveStream(downloaded.stream, original, signal);
        } catch (error) {
          signal.throwIfAborted();
          // ABI 1 may only signal an incomplete closure by terminating the CAR stream.
          if (
            error instanceof Error &&
            "code" in error &&
            (error.code === "content.incomplete" ||
              error.code === "content.notFound" ||
              error.code === "ECONNRESET" ||
              error.code === "ERR_STREAM_PREMATURE_CLOSE")
          )
            throw new MigrationError("OLD_EXPORT_FAILED", sourceId, {
              cause: error,
            });
          throw error;
        }
      });
      const old = await inspectCar(
        original,
        path.join(work, `${sourceId}.old.sqlite`),
        sourceCid,
        signal,
      );
      if (role === "public" && sourceId !== plan.selectedPublicId) continue;
      if (operation === "restore") continue;
      const stored = path.join(evidence, ref);
      if (operation === "export") {
        if (source.car) {
          await saveStream(
            createReadStream(source.car.path, { signal }),
            stored,
            signal,
          );
        } else {
          await saveStream(
            createReadStream(original, { signal }),
            stored,
            signal,
          );
        }
      }
      const copyOfCar = path.join(work, ref);
      await saveStream(createReadStream(stored, { signal }), copyOfCar, signal);
      const inspected = await inspectCar(
        copyOfCar,
        path.join(work, `${sourceId}.sqlite`),
        sourceCid,
        signal,
      );
      if (source.car)
        equal(inspected.sha256, source.car.sha256, `${sourceId}.car.sha256`);
      equal(inspected.changes, old.changes, `${sourceId}.car.root entries`);
      cars.push({
        sourceId,
        ref,
        bytes: inspected.bytes,
        sha256: inspected.sha256,
      });
      const result = {
        sourceId,
        sourceCid,
        carFile: copyOfCar,
        changes: inspected.changes,
        car: { ref, bytes: inspected.bytes, sha256: inspected.sha256 },
      };
      if ("owner" in source)
        owned.push({ ...result, owner: source.owner, homeId: source.homeId });
      else publicSource = result;
    }
    if (operation !== "restore")
      await holdKernels(
        [...children(row.source, row), ...children(row.backup, row)],
        async () => {
          equal(
            (await inventory(row.source, signal)).digest,
            backupDigest,
            `${id}.source after export`,
          );
          equal(
            (await inventory(row.backup, signal)).digest,
            backupDigest,
            `${id}.backup after export`,
          );
        },
      );
  }
  const compare = (a: { sourceId: string }, b: { sourceId: string }) =>
    a.sourceId < b.sourceId ? -1 : 1;
  return {
    document: {
      version: 1,
      planDigest,
      sources: sources.sort(compare),
      cars: cars.sort(compare),
    },
    publicSource,
    owned: owned.sort((a, b) =>
      a.owner === b.owner
        ? a.homeId < b.homeId
          ? -1
          : 1
        : a.owner < b.owner
          ? -1
          : 1,
    ),
  };
}

function checkBaseline(saved: unknown, observed: Baseline, restore: boolean) {
  const expected = observed.document;
  if (!restore) {
    equal(saved, expected, "baseline");
    return;
  }
  const stored = object(
    saved,
    ["version", "planDigest", "sources", "cars"],
    "baseline",
  );
  equal(stored.version, expected.version, "baseline.version");
  equal(stored.planDigest, expected.planDigest, "baseline.planDigest");
  equal(stored.sources, expected.sources, "baseline.sources");
}

async function recheckFrozen(
  plan: Plan,
  observed: Baseline,
  signal: AbortSignal,
) {
  for (const row of plan.workbenches) {
    const id = row.public.sourceId;
    const item = observed.document.sources.find(
      (source) => source.sourceId === id,
    );
    demand(item, "BACKUP_MISSING", id);
    await holdKernels(
      [...children(row.source, row), ...children(row.backup, row)],
      async () => {
        equal(
          (await inventory(row.source, signal)).digest,
          item.backupDigest,
          `${id}.source`,
        );
        equal(
          (await inventory(row.backup, signal)).digest,
          item.backupDigest,
          `${id}.backup`,
        );
      },
    );
  }
}

async function checkCarNative(
  directory: string,
  source: Validated,
  signal: AbortSignal,
) {
  await usingTemp(directory, async (scratch) => {
    await withNew(scratch, signal, async (client) => {
      await upload(
        client,
        source.carFile,
        { ...source.car, sourceCid: source.sourceCid },
        signal,
      );
    });
  });
}

export async function execute(request: Request, signal: AbortSignal) {
  const { operation } = request;
  const { plan, evidence, planDigest } = await readPlan(
    request.planFile,
    request,
  );
  const tools = await legacyTools(plan.legacyTools);
  const lockParent = path.dirname(evidence);
  await protectedDir(lockParent, "evidence parent");
  return await holdOperation(evidence, async () => {
    const baselineFile = path.join(evidence, "baseline.json");
    const ownerFile = path.join(evidence, "ownership.json");
    const traceFile = path.join(evidence, "trace.json");
    const manifestFile = path.join(evidence, "manifest.json");
    if (operation === "export") {
      const ownerBytes = await frozenOwnership(plan, plan.ownership.path);
      await newDir(evidence, "evidence", true);
      return await usingTemp(evidence, async (work) => {
        const observed = await baseline(
          plan,
          planDigest,
          evidence,
          work,
          tools,
          signal,
          operation,
        );
        demand(observed.publicSource, "AMBIGUOUS_PUBLIC", "public source");
        for (const item of [observed.publicSource, ...observed.owned])
          await checkCarNative(work, item, signal);
        await recheckFrozen(plan, observed, signal);
        signal.throwIfAborted();
        await saveStream(Readable.from([ownerBytes]), ownerFile, signal);
        await publish(baselineFile, observed.document);
        return {
          planDigest,
          baselineDigest: (await readDocument(baselineFile, "baseline")).digest,
        };
      });
    }
    await frozenOwnership(plan, ownerFile);
    const independent = (await readDocument(plan.anchors, "anchors")).value;
    const anchors = object(
      independent,
      [
        "version",
        "planDigest",
        "baselineDigest",
        "traceDigest",
        "manifestDigest",
      ],
      "anchors",
    );
    equal(anchors.version, 1, "anchors.version");
    equal(anchors.planDigest, planDigest, "anchors.planDigest");
    const saved = await readDocument(baselineFile, "baseline");
    equal(
      saved.digest,
      checksum(anchors.baselineDigest, "anchors.baselineDigest"),
      "anchors.baselineDigest",
    );
    if (operation === "restore") {
      const checkWindow = async () => {
        const window = (await readDocument(plan.window, "window")).value;
        equal(
          window,
          {
            version: 1,
            planDigest,
            baselineDigest: saved.digest,
            state: "before-writes",
          },
          "ROLLBACK_WINDOW",
        );
      };
      await checkWindow();
      await protectedDir(path.dirname(request.out), "restore parent");
      const restore = async () =>
        usingTemp(evidence, async (work) => {
          const observed = await baseline(
            plan,
            planDigest,
            evidence,
            work,
            tools,
            signal,
            operation,
          );
          checkBaseline(saved.value, observed, true);
          await checkWindow();
          await newDir(request.out, "restore output", true);
          for (const row of plan.workbenches) {
            const id = row.public.sourceId;
            const item = observed.document.sources.find(
              (source) => source.sourceId === id,
            );
            demand(item, "BACKUP_MISSING", id);
            const dest = path.join(request.out, id);
            await mkdir(dest, { mode: 0o700 });
            await holdKernels(children(row.backup, row), async () => {
              equal(
                (await inventory(row.backup, signal, dest)).digest,
                item.backupDigest,
                `${id}.restore backup`,
              );
              equal(
                (await inventory(dest, signal)).digest,
                item.backupDigest,
                `${id}.restored`,
              );
              equal(
                (await inventory(row.backup, signal)).digest,
                item.backupDigest,
                `${id}.backup unchanged`,
              );
            });
          }
          await checkWindow();
          return {
            planDigest,
            baselineDigest: saved.digest,
            workbenches: plan.workbenches.length,
          };
        });
      return await holdOperation(request.out, async () =>
        holdRestoreOccupants(plan, restore),
      );
    }
    return await usingTemp(evidence, async (work) => {
      const observed = await baseline(
        plan,
        planDigest,
        evidence,
        work,
        tools,
        signal,
        operation,
      );
      checkBaseline(saved.value, observed, false);
      const { publicSource, owned } = observed;
      demand(publicSource, "AMBIGUOUS_PUBLIC", "public source");
      const buildManifest = (
        traceDigest: string,
        maps: Awaited<ReturnType<typeof verifyCandidate>>,
      ) => ({
        version: 1,
        planDigest,
        baselineDigest: saved.digest,
        traceDigest,
        sources: observed.document.sources,
        selectedPublicId: plan.selectedPublicId,
        archives: plan.archives.map((sourceId) => {
          const item = observed.document.sources.find(
            (source) => source.sourceId === sourceId,
          );
          demand(item, "ARCHIVE_MISSING", sourceId);
          return {
            sourceId,
            archiveRef: item.backupRef,
            archiveDigest: item.backupDigest,
          };
        }),
        ...maps,
      });
      await protectedDir(path.dirname(plan.target), "target parent");
      return await holdOperation(plan.target, async () => {
        if (operation === "migrate") {
          demand(
            !(await statMaybe(traceFile)) && !(await statMaybe(manifestFile)),
            "OUTPUT_EXISTS",
            "evidence",
          );
          const target = await checkPath(plan.target, "target");
          demand(
            !target ||
              (target.isDirectory() &&
                (await readdir(plan.target)).length === 0),
            "TARGET_NOT_EMPTY",
            "target",
          );
          for (const item of [publicSource, ...owned])
            await checkCarNative(work, item, signal);
          await newDir(plan.target, "target", true);
          const candidate = await buildCandidate(
            plan.target,
            publicSource,
            owned,
            signal,
          );
          const actual = await verifyCandidate(
            plan.target,
            work,
            publicSource,
            owned,
            signal,
          );
          const { writes, ...reported } = candidate;
          equal(actual, reported, "candidate");
          verifyTrace(writes, publicSource, actual.private);
          await recheckFrozen(plan, observed, signal);
          signal.throwIfAborted();
          await publish(traceFile, writes);
          const { digest: traceDigest } = await readDocument(
            traceFile,
            "trace",
          );
          signal.throwIfAborted();
          await publish(manifestFile, buildManifest(traceDigest, actual));
          return {
            planDigest,
            baselineDigest: saved.digest,
            traceDigest,
            manifestDigest: (await readDocument(manifestFile, "manifest"))
              .digest,
          };
        }
        const trace = await readDocument(traceFile, "trace");
        const manifest = await readDocument(manifestFile, "manifest");
        const actual = await verifyCandidate(
          plan.target,
          work,
          publicSource,
          owned,
          signal,
        );
        verifyTrace(trace.value, publicSource, actual.private);
        equal(manifest.value, buildManifest(trace.digest, actual), "manifest");
        equal(
          trace.digest,
          checksum(anchors.traceDigest, "anchors.traceDigest"),
          "anchors.traceDigest",
        );
        equal(
          manifest.digest,
          checksum(anchors.manifestDigest, "anchors.manifestDigest"),
          "anchors.manifestDigest",
        );
        await recheckFrozen(plan, observed, signal);
        return {
          planDigest,
          baselineDigest: saved.digest,
          traceDigest: trace.digest,
          manifestDigest: manifest.digest,
        };
      });
    });
  });
}
