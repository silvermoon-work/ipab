import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buffer } from "node:stream/consumers";
import {
  canonicalizeStateDir,
  computeStateHash,
  ensureSecureDirectory,
  L1IpcClient,
  PRIVATE_ROOT_RECEIPT,
} from "@ipab/host-client";
import type { Change, KernelClient } from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import { buildCandidate } from "../src/internal/h5/candidate.js";
import { inspectCar } from "../src/internal/h5/car.js";
import * as io from "../src/internal/h5/io.js";
import * as native from "../src/internal/h5/native.js";
import { execute } from "../src/internal/h5/operations.js";
import { L1Host } from "../src/l1-host.js";
import { getL1StorePath, L1Store } from "../src/l1-store.js";
import { connectHomeEndpoint } from "../src/managed-home-client.js";

const exec = promisify(execFile);
const entry = fileURLToPath(
  new URL("../dist/internal/h5/cli.js", import.meta.url),
);
const oldSha = "37af6a1e547de5c38a966add03294d9be1b48553";
const { inventory } = io;

function run(entry: string, args: string[], cwd?: string) {
  return exec(process.execPath, [entry, ...args], {
    windowsHide: true,
    cwd,
    timeout: 60_000,
  });
}

function readLegacy(state: string) {
  const db = new DatabaseSync(path.join(state, "content", "metadata.db"), {
    readOnly: true,
  });
  try {
    const sourceCid = db
      .prepare("SELECT value FROM meta WHERE key='head_cid'")
      .get()?.value;
    if (typeof sourceCid !== "string") throw new Error("Missing legacy HEAD.");
    const sourceDeviceId = readFileSync(
      path.join(state, "device_id"),
      "utf8",
    ).trim();
    return { sourceCid, sourceDeviceId, car: null };
  } finally {
    db.close();
  }
}

function bindFixturePath(state: string, boundPath: string | null) {
  const db = new DatabaseSync(path.join(state, "l1-host.sqlite"));
  try {
    const result = db
      .prepare("UPDATE workspace SET state_hash = ? WHERE id = 1")
      .run(
        boundPath === null
          ? ""
          : computeStateHash(canonicalizeStateDir(boundPath)),
      );
    expect(result.changes).toBe(1);
  } finally {
    db.close();
  }
}

type LegacyTarget = { root: null; path: string };
interface LegacyContent {
  inspect(input: {
    target: LegacyTarget;
  }): ReturnType<KernelClient["content"]["inspect"]>;
  list(input: {
    target: LegacyTarget;
    after: string | null;
    limit: number;
  }): ReturnType<KernelClient["content"]["list"]>;
  commit(input: {
    expectedHead: string;
    changes: Change[];
  }): Promise<{ headCid: string }>;
}

function assertLegacyContent(client: object): asserts client is {
  content: LegacyContent;
  downloadFile(input: {
    target: LegacyTarget;
  }): ReturnType<KernelClient["downloadFile"]>;
} {
  if (
    !("content" in client) ||
    !client.content ||
    typeof client.content !== "object" ||
    !("inspect" in client.content) ||
    typeof client.content.inspect !== "function" ||
    !("list" in client.content) ||
    typeof client.content.list !== "function" ||
    !("commit" in client.content) ||
    typeof client.content.commit !== "function" ||
    !("downloadFile" in client) ||
    typeof client.downloadFile !== "function"
  )
    throw new Error("Missing ABI 1 content API");
}

const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

async function tree(
  inspect: (path: string) => ReturnType<KernelClient["content"]["inspect"]>,
  list: (
    path: string,
    after: string | null,
  ) => ReturnType<KernelClient["content"]["list"]>,
  download: (path: string) => ReturnType<KernelClient["downloadFile"]>,
) {
  const rows: {
    path: string;
    kind: string;
    cid: string;
    length: string | null;
    sha256: string | null;
  }[] = [];
  async function visit(name: string) {
    const { cid, node } = await inspect(name);
    const isFile = node.kind === "file" || node.kind === "block";
    rows.push({
      path: name,
      kind: node.kind,
      cid,
      length: isFile ? node.size : node.entries,
      sha256: isFile ? hash(await buffer((await download(name)).stream)) : null,
    });
    if (isFile) return;
    let after: string | null = null;
    do {
      const page = await list(name, after);
      for (const child of page.entries)
        await visit(`${name === "/" ? "" : name}/${child.name}`);
      after = page.next;
    } while (after !== null);
  }
  await visit("/");
  return rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function oldTree(
  tools: Awaited<ReturnType<typeof native.legacyTools>>,
  state: string,
  source: ReturnType<typeof readLegacy>,
  signal: AbortSignal,
) {
  return native.withLegacy(tools, state, source, signal, (client) => {
    assertLegacyContent(client);
    const target = (path: string) => ({ root: null, path }) as const;
    return tree(
      (name) => client.content.inspect({ target: target(name) }),
      (name, after) =>
        client.content.list({ target: target(name), after, limit: 32 }),
      (name) => client.downloadFile({ target: target(name) }),
    );
  });
}

async function assertHomeWrites(
  dir: string,
  deviceId: unknown,
  maps: Record<string, unknown>[],
) {
  if (typeof deviceId !== "string")
    throw new Error("Missing candidate deviceId");
  const host = new L1Host({ stateDir: dir });
  await host.start();
  try {
    const ipc = new L1IpcClient({ stateDir: dir });
    const local = ipc.localContent.private;
    const managed = await connectHomeEndpoint(
      host.getEndpoint(),
      host.getStatus(),
    );
    try {
      const readHeads = async () => {
        const kernel = host.getKernelClient();
        return Promise.all(
          [
            "main",
            ...maps.map(({ rootId }) => {
              if (typeof rootId !== "string") throw new Error("Invalid rootId");
              return rootId;
            }),
          ].map(
            async (rootId) => (await kernel.root.inspect({ rootId })).headCid,
          ),
        );
      };
      const target = { root: null, path: "/h5-isolated-write" };
      const place = (expectedHead: string, cid: string) => ({
        expectedHead,
        changes: [
          {
            kind: "bind" as const,
            path: target.path,
            cid,
            expect: { kind: "absent" as const },
          },
        ],
      });
      for (const [i, row] of maps.entries()) {
        const { owner, homeId, rootId, sourceCid } = row;
        if (typeof homeId !== "string" || typeof rootId !== "string")
          throw new Error("Incomplete Home mapping");
        const before = await readHeads();
        const cid = (await ipc.uploadFile(Buffer.from(`H5 owner ${i}`))).cid;
        if (owner === "local") {
          expect(homeId).toBe("default");
          expect(await local.content.snapshot()).toMatchObject({
            headCid: sourceCid,
          });
          await local.content.commit(place(before[i + 1]!, cid));
          expect(await local.content.inspect({ target })).toMatchObject({
            cid,
          });
        } else {
          expect(owner).toBe("runtime");
          const home = await managed.resume({
            owner: "runtime",
            homeId,
            deviceId,
            rootId,
          });
          try {
            expect(await home.snapshot()).toMatchObject({
              rootId,
              headCid: sourceCid,
              expiresAt: null,
            });
            await home.commit(place(before[i + 1]!, cid));
            expect(await home.inspect(target.path)).toMatchObject({ cid });
          } finally {
            await home.release();
          }
        }
        const after = await readHeads();
        expect(after[i + 1]).not.toBe(before[i + 1]);
        expect(
          after.map((head, index) => (index === i + 1 ? before[index] : head)),
        ).toEqual(before);
      }
    } finally {
      managed.close();
    }
  } finally {
    await host.stop();
  }
}

async function usingOldHost(
  oldCli: string,
  home: string,
  dir: string,
  use: (cli: (...args: string[]) => ReturnType<typeof run>) => Promise<void>,
) {
  const cli = (...args: string[]) =>
    run(oldCli, ["--state-dir", dir, ...args], home);
  const host = spawn(
    process.execPath,
    [oldCli, "--state-dir", dir, "host", "run"],
    {
      cwd: home,
      windowsHide: true,
      stdio: "ignore",
    },
  );
  const closed = once(host, "exit");
  let ready = false;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await cli("fs", "ls", "/");
        ready = true;
        break;
      } catch (error) {
        if (attempt === 40 || host.exitCode !== null) throw error;
        await sleep(250);
      }
    }
    await use(cli);
  } finally {
    try {
      if (ready && host.exitCode === null && host.signalCode === null) {
        await cli("host", "stop");
        await closed;
      }
    } finally {
      if (host.exitCode === null && host.signalCode === null) {
        host.kill();
        await closed;
      }
    }
  }
}

async function fixture(oldCli: string, home: string, n: number) {
  const dir = path.join(home, `source-${n}`);
  await usingOldHost(oldCli, home, dir, async (cli) => {
    await cli(
      "fs",
      "set",
      "/same",
      n === 2 ? "./public-2.txt" : "./public-0.txt",
    );
    await cli("fs", "set", "/tree", "./tree");
    await cli("fs", "set", "/tree-again", "./tree");
    await cli("fs", "set", "/shared", "./private.txt");
    await cli("fs", "set", "/same", "./private.txt", "--private");
    await cli("fs", "set", "/private-only", "./private.txt", "--private");
  });
  let trustDigest: string | null = null;
  if (n === 1) {
    const trust = path.join(dir, "trust");
    await mkdir(trust, { recursive: true, mode: 0o700 });
    await writeFile(path.join(trust, "archived-fixture.txt"), "not selected");
    trustDigest = (await inventory(trust, AbortSignal.timeout(10_000))).digest;
  }
  return {
    source: dir,
    backup: path.join(home, `backup-${n}`),
    public: { sourceId: `public-${n}`, ...readLegacy(dir), trustDigest },
    private: {
      sourceId: `private-${n}`,
      ...readLegacy(path.join(dir, "private-v1")),
      owner: n === 0 ? "local" : "runtime",
      homeId: n === 0 ? "default" : `home-${n}`,
    },
  };
}

async function writeJson(file: string, value: unknown) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8")) as unknown;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a result object.");
  }
  return value as Record<string, unknown>;
}

async function rejectsWith(result: Promise<unknown>, diagnostic: string) {
  const error: unknown = await result.then(
    () => {
      throw new Error(`Unexpected success instead of ${diagnostic}`);
    },
    (error: unknown) => error,
  );
  expect(error).toMatchObject({ code: 1, stdout: "" });
  expect(record(error).stderr).toContain(diagnostic);
}

describe("H5 native migration rehearsal", { tags: ["release-e2e"] }, () => {
  it(
    "rebuilds public CAS batches and creates a persistent empty private root",
    { timeout: 180_000 },
    async () => {
      const legacy = process.env.IPAB_H5_LEGACY_REPO;
      if (!legacy) throw new Error("Missing IPAB_H5_LEGACY_REPO");
      const oldCli = path.join(legacy, "apps", "cli", "dist", "main.js");
      const tools = await native.legacyTools(
        path.join(legacy, "packages", "host"),
      );
      const home = await mkdtemp(
        path.join(await realpath(tmpdir()), "h5-batch-"),
      );
      const signal = AbortSignal.timeout(170_000);
      try {
        const state = await ensureSecureDirectory(path.join(home, "legacy"));
        await usingOldHost(oldCli, home, state, () => Promise.resolve());
        const exportCar = async (id: string) => {
          const source = readLegacy(state);
          const carFile = path.join(home, `${id}.car`);
          await native.withLegacy(
            tools,
            state,
            source,
            signal,
            async (client) => {
              const { stream } = await client.downloadCar({
                target: { root: null, path: "/" },
                signal,
              });
              await writeFile(carFile, await buffer(stream));
            },
          );
          const { changes, bytes, sha256 } = await inspectCar(
            carFile,
            path.join(home, `${id}.sqlite`),
            source.sourceCid,
            signal,
          );
          return {
            sourceId: id,
            sourceCid: source.sourceCid,
            carFile,
            car: { ref: `${id}.car`, bytes, sha256 },
            changes,
          };
        };
        const empty = await exportCar("empty");
        const emptyPrivate = {
          ...empty,
          sourceId: "empty-private",
          owner: "local" as const,
          homeId: "default",
        };
        await writeFile(path.join(home, "leaf.txt"), "H5 batch leaf");
        await usingOldHost(oldCli, home, state, async (cli) => {
          await cli("fs", "set", "/seed", "./leaf.txt");
        });
        const seeded = readLegacy(state);
        await native.withLegacy(
          tools,
          state,
          seeded,
          signal,
          async (client) => {
            assertLegacyContent(client);
            const { cid } = await client.content.inspect({
              target: { root: null, path: "/seed" },
            });
            await client.content.commit({
              expectedHead: seeded.sourceCid,
              changes: Array.from({ length: 1024 }, (_, n): Change => ({
                kind: "bind",
                path: `/bulk-${String(n).padStart(4, "0")}`,
                cid,
                expect: { kind: "absent" },
              })),
            });
          },
        );
        const large = await exportCar("large");
        expect(empty.changes).toEqual([]);
        expect(large.changes).toHaveLength(1025);
        const realWithNew = native.withNew;
        for (const [source, expectedBatchSizes] of [
          [empty, []],
          [large, [1024, 1]],
        ] as const) {
          const target = await ensureSecureDirectory(
            path.join(home, `dst-${source.sourceId}`),
          );
          const seen: string[] = [];
          const batchSizes: number[] = [];
          const heads: string[] = [empty.sourceCid];
          const writes = vi
            .spyOn(native, "withNew")
            .mockImplementation(async (dir, signal, callback) =>
              realWithNew(dir, signal, async (client, deviceId, boot) => {
                const { commit } = client.content;
                vi.spyOn(client.content, "commit").mockImplementation(
                  async (request, options) => {
                    const { changes, rootId, expectedHead } = request;
                    expect(rootId).toBe("main");
                    expect(expectedHead).toBe(heads.at(-1));
                    seen.push(...changes.map(({ path }) => path));
                    batchSizes.push(changes.length);
                    const result = await commit(request, options);
                    heads.push(result.headCid);
                    let after: string | null = null;
                    const paths: string[] = [];
                    do {
                      const page = await client.content.list(
                        { target: { rootId, path: "/" }, after, limit: 128 },
                        options,
                      );
                      paths.push(...page.entries.map(({ name }) => `/${name}`));
                      after = page.next;
                    } while (after !== null);
                    expect(paths.sort()).toEqual([...seen].sort());
                    return result;
                  },
                );
                return callback(client, deviceId, boot);
              }),
            );
          try {
            const candidate = await buildCandidate(
              target,
              source,
              [emptyPrivate],
              signal,
            );
            expect(batchSizes).toEqual(expectedBatchSizes);
            expect(seen).toEqual(source.changes.map(({ path }) => path));
            expect(heads.at(-1)).toBe(source.sourceCid);
            const rootId = candidate.private[0]!.rootId;
            expect(rootId).not.toBe("main");
            await realWithNew(target, signal, async (client) => {
              await expect(
                client.root.inspect({ rootId }, { signal }),
              ).resolves.toMatchObject({
                rootId,
                headCid: empty.sourceCid,
                expiresAt: null,
              });
            });
          } finally {
            writes.mockRestore();
          }
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it(
    "preserves native roots, detects tampering and restores without the old source",
    { timeout: 900_000 },
    async () => {
      const legacy = process.env.IPAB_H5_LEGACY_REPO;
      if (!legacy)
        throw new Error(
          "Set IPAB_H5_LEGACY_REPO to the built legacy checkout (docs/h5-offline-migration.md).",
        );
      expect(
        execFileSync("git", ["-C", legacy, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim(),
      ).toBe(oldSha);
      const oldCli = path.join(legacy, "apps", "cli", "dist", "main.js");
      const signal = AbortSignal.timeout(880_000);
      const temp = await mkdtemp(
        path.join(await realpath(tmpdir()), "h5-e2e-"),
      );
      try {
        const home = await ensureSecureDirectory(path.join(temp, "safe"));
        for (const n of [0, 2])
          await writeFile(path.join(home, `public-${n}.txt`), `public-${n}\n`);
        await mkdir(path.join(home, "tree", "empty"), { recursive: true });
        const bundle = path.join(home, "tree", "bundle");
        await mkdir(bundle);
        await writeFile(
          path.join(bundle, ".bundle.yaml"),
          "title: H5 test bundle\ndescription: Nested fixture\nentry: index.txt\ntype: .bundle-type.yaml\n",
        );
        await writeFile(
          path.join(bundle, ".bundle-type.yaml"),
          "contentType: text/plain\n",
        );
        await writeFile(path.join(bundle, "index.txt"), "H5 nested\n");
        await writeFile(
          path.join(home, "private.txt"),
          "shared between the private roots\n",
        );
        const workbenches: Awaited<ReturnType<typeof fixture>>[] = [];
        for (const n of [0, 1, 2])
          workbenches.push(await fixture(oldCli, home, n));
        const evidence = path.join(home, "evidence");
        const target = path.join(home, "candidate");
        const restored = path.join(home, "restored");
        const anchors = path.join(home, "anchors.json");
        const window = path.join(home, "window.json");
        const ownerFile = path.join(home, "old-ownership.json");
        await writeJson(ownerFile, {
          version: 1,
          claims: workbenches.map(
            ({ private: { sourceId, sourceDeviceId, owner, homeId } }) => ({
              sourceId,
              sourceDeviceId,
              owner,
              homeId,
            }),
          ),
        });
        const planFile = path.join(home, "plan.json");
        const manifestFile = path.join(evidence, "manifest.json");
        const plan = {
          version: 1,
          legacyTools: path.join(legacy, "packages", "host"),
          ownership: {
            path: ownerFile,
            sha256: createHash("sha256")
              .update(await readFile(ownerFile))
              .digest("hex"),
          },
          selectedPublicId: "public-0",
          archiveOnlyIds: ["public-1", "public-2"],
          anchors,
          window,
          target,
          workbenches,
        };
        const h5 = (operation: string, ...args: string[]) =>
          run(entry, [operation, "--plan", planFile, ...args]);
        const exportArgs = ["--out", evidence];
        const migrateArgs = ["--evidence", evidence, "--target", target];
        const verifyArgs = [...migrateArgs, "--manifest", manifestFile];
        const restoreArgs = [
          "--evidence",
          evidence,
          "--out",
          restored,
          "--confirm-before-writes",
        ];

        const first = workbenches[0]!;
        expect(workbenches[1]!.public.sourceCid).toBe(first.public.sourceCid);
        expect(workbenches[1]!.public.sourceDeviceId).not.toBe(
          first.public.sourceDeviceId,
        );
        expect(workbenches[2]!.public.sourceCid).not.toBe(
          first.public.sourceCid,
        );
        for (const [changes, diagnostic] of [
          [{ selectedPublicId: null }, "AMBIGUOUS_PUBLIC"],
          [{ archiveOnlyIds: ["public-1"] }, "AMBIGUOUS_PUBLIC"],
          [{ archiveOnlyIds: ["public-0", "public-2"] }, "AMBIGUOUS_PUBLIC"],
          [{ archiveOnlyIds: ["public-1", "public-1"] }, "AMBIGUOUS_PUBLIC"],
          [
            {
              workbenches: [
                { ...first, private: { ...first.private, homeId: "other" } },
                ...workbenches.slice(1),
              ],
            },
            "INVALID_OWNER",
          ],
          [
            {
              workbenches: [
                { ...first, private: null },
                ...workbenches.slice(1),
              ],
            },
            "old ownership",
          ],
          [
            {
              workbenches: [
                first,
                {
                  ...workbenches[1]!,
                  private: {
                    ...workbenches[1]!.private,
                    owner: "local",
                    homeId: "default",
                  },
                },
                workbenches[2],
              ],
            },
            "DUPLICATE_OWNER",
          ],
          [{ target: first.source }, "PATH_OVERLAP"],
        ] as const) {
          await writeJson(planFile, { ...plan, ...changes });
          await rejectsWith(h5("export", ...exportArgs), diagnostic);
        }
        const alias = path.join(home, "source-alias");
        await symlink(
          first.source,
          alias,
          process.platform === "win32" ? "junction" : "dir",
        );
        await writeJson(planFile, {
          ...plan,
          workbenches: [{ ...first, source: alias }, ...workbenches.slice(1)],
        });
        await rejectsWith(h5("export", ...exportArgs), "PATH_ALIAS");
        const tools = await native.legacyTools(plan.legacyTools);
        const externalCar = path.join(home, "external.car");
        await native.withLegacy(
          tools,
          path.join(first.source, "private-v1"),
          first.private,
          signal,
          async (client) => {
            const value = await client.downloadCar({
              target: { root: null, path: "/" },
              signal,
            });
            await writeFile(externalCar, await buffer(value.stream));
          },
        );
        const withPreExported = {
          ...plan,
          workbenches: [
            {
              ...first,
              private: {
                ...first.private,
                car: {
                  path: externalCar,
                  sha256: hash(await readFile(externalCar)),
                },
              },
            },
            ...workbenches.slice(1),
          ],
        };
        await writeJson(planFile, {
          ...plan,
          workbenches: [
            {
              ...first,
              source: path.join(first.source, "private-v1"),
            },
            ...workbenches.slice(1),
          ],
        });
        await rejectsWith(
          h5("export", "--out", path.join(home, "rejected-private-source")),
          "PRIVATE_AS_PUBLIC",
        );
        await writeJson(planFile, {
          ...plan,
          legacyTools: path.resolve(
            fileURLToPath(new URL("..", import.meta.url)),
          ),
        });
        await rejectsWith(
          h5("export", "--out", path.join(home, "rejected-new-tools")),
          "KERNEL_VERSION",
        );
        try {
          for (const [kind, boundPath] of [
            ["wrong", workbenches[1]!.source],
            ["missing", null],
          ] as const) {
            const rejectedWorkspace = path.join(
              home,
              `rejected-workspace-${kind}`,
            );
            await writeJson(planFile, {
              ...plan,
              workbenches: [
                {
                  ...first,
                  backup: path.join(home, `backup-workspace-${kind}`),
                },
                ...workbenches.slice(1),
              ],
            });
            bindFixturePath(first.source, boundPath);
            await rejectsWith(
              h5("export", "--out", rejectedWorkspace),
              "WORKSPACE_MISMATCH: public-0",
            );
            await expect(
              readFile(path.join(rejectedWorkspace, "baseline.json")),
            ).rejects.toMatchObject({ code: "ENOENT" });
          }
        } finally {
          bindFixturePath(first.source, first.source);
        }
        for (const kind of ["missing-metadata", "new-schema", "missing-leaf"]) {
          const invalidSource = path.join(home, kind);
          await mkdir(invalidSource, { mode: 0o700 });
          await inventory(first.source, signal, invalidSource);
          const metadata = path.join(invalidSource, "content", "metadata.db");
          const invalidPrivate = path.join(invalidSource, "private-v1");
          if (kind === "missing-metadata") {
            await rm(metadata);
          } else if (kind === "new-schema") {
            const db = new DatabaseSync(metadata);
            try {
              db.exec("CREATE TABLE roots (root_id TEXT PRIMARY KEY)");
            } finally {
              db.close();
            }
          } else {
            bindFixturePath(invalidSource, invalidSource);
            await writeFile(
              path.join(invalidPrivate, "ipab-private-store"),
              `${invalidSource}\n`,
            );
            const db = new DatabaseSync(
              path.join(invalidPrivate, "content", "metadata.db"),
            );
            try {
              const result = db
                .prepare("DELETE FROM blocks WHERE cid <> ?")
                .run(first.private.sourceCid);
              expect(result.changes).toBeGreaterThan(0);
            } finally {
              db.close();
            }
          }
          const altered = (await inventory(invalidSource, signal)).digest;
          await writeJson(planFile, {
            ...withPreExported,
            workbenches: [
              {
                ...withPreExported.workbenches[0]!,
                source: invalidSource,
                backup: path.join(home, `backup-${kind}`),
              },
              ...withPreExported.workbenches.slice(1),
            ],
          });
          await rejectsWith(
            h5("export", "--out", path.join(home, `rejected-${kind}`)),
            kind === "missing-leaf"
              ? "OLD_EXPORT_FAILED: private-0"
              : "INVALID_OLD_STORE",
          );
          expect((await inventory(invalidSource, signal)).digest).toBe(altered);
        }
        await writeJson(planFile, {
          ...withPreExported,
          workbenches: withPreExported.workbenches.map((row, i) =>
            i === 0
              ? {
                  ...row,
                  backup: path.join(home, "backup-bad-digest"),
                  private: {
                    ...row.private,
                    car: { path: externalCar, sha256: "0".repeat(64) },
                  },
                }
              : row,
          ),
        });
        await rejectsWith(
          h5("export", "--out", path.join(home, "rejected-car-digest")),
          "private-0.car.sha256",
        );
        await writeJson(planFile, withPreExported);
        const oldPublic = await oldTree(
          tools,
          first.source,
          first.public,
          signal,
        );
        expect(oldPublic.map(({ path }) => path)).toContain("/tree/empty");
        expect(oldPublic).toContainEqual(
          expect.objectContaining({
            path: "/tree/bundle",
            kind: "bundle",
          }) as unknown,
        );
        const oldPrivate: Awaited<ReturnType<typeof oldTree>>[] = [];
        for (const row of workbenches)
          oldPrivate.push(
            await oldTree(
              tools,
              path.join(row.source, "private-v1"),
              row.private,
              signal,
            ),
          );
        await native.withLegacy(
          tools,
          first.source,
          first.public,
          signal,
          async () => {
            await expect(
              execute({ operation: "export", planFile, out: evidence }, signal),
            ).rejects.toMatchObject({ code: "BUSY_OR_UNKNOWN" });
            await rejectsWith(h5("export", ...exportArgs), "BUSY_OR_UNKNOWN");
          },
        );
        const preSources = await Promise.all(
          workbenches.map(({ source }) => inventory(source, signal)),
        );
        const preSource = preSources[0]!;
        const { planDigest, baselineDigest } = await execute(
          { operation: "export", planFile, out: evidence },
          signal,
        );
        const preflight = {
          version: 1,
          traceDigest: null,
          manifestDigest: null,
          planDigest,
          baselineDigest,
        };
        await writeJson(anchors, preflight);
        const before = {
          version: 1,
          planDigest: preflight.planDigest,
          baselineDigest: preflight.baselineDigest,
        };
        await writeJson(window, { ...before, state: "before-writes" });

        const privateCar = path.join(evidence, "private-0.car");
        const goodCar = await readFile(privateCar);
        await writeFile(privateCar, goodCar.subarray(0, -1));
        await rejectsWith(h5("migrate", ...migrateArgs), "CAR_TRUNCATED");
        await expect(
          readFile(path.join(target, "device_id")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await writeFile(privateCar, goodCar);
        await mkdir(target);
        await writeFile(path.join(target, "keep"), "not an empty target");
        await rejectsWith(h5("migrate", ...migrateArgs), "TARGET_NOT_EMPTY");
        expect(await readFile(path.join(target, "keep"), "utf8")).toBe(
          "not an empty target",
        );
        await rename(target, path.join(home, "occupied-target"));

        const captured: unknown[] = [];
        const checked: string[] = [];
        const expectedChecks = [
          first.public.sourceCid,
          ...workbenches.map(({ private: item }) => item.sourceCid),
        ];
        const realWithNew = native.withNew;
        const injected = new Error(
          "H5 fixture: lost root.create acknowledgement",
        );
        let interrupt = true;
        const capture = vi.spyOn(native, "withNew").mockImplementation(
          async (dir, signal, callback) =>
            await realWithNew(dir, signal, async (client, deviceId, boot) => {
              if (dir === target) {
                expect(checked.splice(0)).toEqual(expectedChecks);
                const { commit } = client.content;
                const { create, renew, delete: remove } = client.root;
                const upload = client.uploadCar.bind(client);
                vi.spyOn(client, "uploadCar").mockImplementation(
                  async (...args) => {
                    captured.push("uploadCar");
                    return await upload(...args);
                  },
                );
                vi.spyOn(client.content, "commit").mockImplementation(
                  async (request, options) => {
                    captured.push({
                      op: "commit",
                      rootId: request.rootId,
                      changes: request.changes.map((change) => change.path),
                    });
                    return await commit(request, options);
                  },
                );
                vi.spyOn(client.root, "create").mockImplementation(
                  async (request, options) => {
                    captured.push({ op: "root.create", ...request });
                    const root = await create(request, options);
                    if (interrupt) throw injected;
                    return root;
                  },
                );
                vi.spyOn(client.root, "renew").mockImplementation(
                  async (...args) => {
                    captured.push("root.renew");
                    return await renew(...args);
                  },
                );
                vi.spyOn(client.root, "delete").mockImplementation(
                  async (...args) => {
                    captured.push("root.delete");
                    return await remove(...args);
                  },
                );
              } else {
                const upload = client.uploadCar.bind(client);
                vi.spyOn(client, "uploadCar").mockImplementation(
                  async (...args) => {
                    const receipt = await upload(...args);
                    checked.push(receipt.cid);
                    return receipt;
                  },
                );
              }
              return await callback(client, deviceId, boot);
            }),
        );
        let migrated: Awaited<ReturnType<typeof execute>>;
        try {
          await expect(
            execute(
              { operation: "migrate", planFile, evidence, target },
              signal,
            ),
          ).rejects.toBe(injected);
          await expect(readFile(manifestFile)).rejects.toMatchObject({
            code: "ENOENT",
          });
          await expect(
            readFile(path.join(target, "local-private-v2.json")),
          ).rejects.toMatchObject({ code: "ENOENT" });
          const interrupted = path.join(home, "restored-interrupted");
          await realWithNew(target, signal, async (client) => {
            const roots = await client.root.list({ signal });
            await rejectsWith(
              h5(
                "restore",
                "--evidence",
                evidence,
                "--out",
                interrupted,
                "--confirm-before-writes",
              ),
              "BUSY_OR_UNKNOWN",
            );
            await expect(readdir(interrupted)).rejects.toMatchObject({
              code: "ENOENT",
            });
            await expect(client.root.list({ signal })).resolves.toEqual(roots);
          });
          await execute(
            { operation: "restore", planFile, evidence, out: interrupted },
            signal,
          );
          expect(
            (await inventory(path.join(interrupted, "public-0"), signal))
              .digest,
          ).toBe(preSource.digest);
          await rename(target, path.join(home, "failed-candidate"));
          interrupt = false;
          const publish = io.publish;
          const publicationError = new Error(
            "H5 fixture: publication interrupted",
          );
          const interruptedPublish = vi
            .spyOn(io, "publish")
            .mockImplementation((file, value) =>
              file === manifestFile
                ? Promise.reject(publicationError)
                : publish(file, value),
            );
          try {
            await expect(
              execute(
                { operation: "migrate", planFile, evidence, target },
                signal,
              ),
            ).rejects.toBe(publicationError);
            await expect(readFile(manifestFile)).rejects.toMatchObject({
              code: "ENOENT",
            });
            await expect(
              execute(
                { operation: "migrate", planFile, evidence, target },
                signal,
              ),
            ).rejects.toMatchObject({ code: "OUTPUT_EXISTS" });
          } finally {
            interruptedPublish.mockRestore();
          }
          await rename(target, path.join(home, "unpublished-candidate"));
          await rename(
            path.join(evidence, "trace.json"),
            path.join(home, "unpublished-trace.json"),
          );
          captured.length = 0;
          migrated = await execute(
            { operation: "migrate", planFile, evidence, target },
            signal,
          );
        } finally {
          capture.mockRestore();
        }
        const privateCid = first.private.sourceCid;
        const created = {
          op: "root.create",
          initialCid: privateCid,
          ttlMs: null,
        };
        expect(captured).toEqual([
          "uploadCar",
          {
            op: "commit",
            rootId: "main",
            changes: ["/same", "/shared", "/tree", "/tree-again"],
          },
          "uploadCar",
          created,
          "uploadCar",
          created,
          "uploadCar",
          created,
        ]);
        const frozen = { version: 1, ...migrated };
        await writeJson(anchors, frozen);
        const manifest = record(await readJson(manifestFile));
        expect(manifest.public).toMatchObject({
          rootId: "main",
          sourceCid: workbenches[0]!.public.sourceCid,
        });
        expect(manifest.private).toHaveLength(3);
        const privateRows: unknown[] = Array.isArray(manifest.private)
          ? manifest.private
          : [];
        expect(new Set(privateRows.map((row) => record(row).rootId)).size).toBe(
          3,
        );
        expect(
          new Set(privateRows.map((row) => record(row).targetCid)).size,
        ).toBe(1);
        const verified = record(
          JSON.parse((await h5("verify", ...verifyArgs)).stdout),
        );
        expect(verified.status).toBe("ok");
        await expect(
          readFile(path.join(target, "trust", "archived-fixture.txt")),
        ).rejects.toMatchObject({ code: "ENOENT" });

        const maps = privateRows.map(record);
        const targetInventory = await inventory(target, signal);
        const routeCopy = path.join(home, "routes");
        await mkdir(routeCopy, { mode: 0o700 });
        await inventory(target, signal, routeCopy);
        await realWithNew(routeCopy, signal, async (client) => {
          await expect(
            client.content.probe(
              { cids: [workbenches[2]!.public.sourceCid] },
              { signal },
            ),
          ).resolves.toMatchObject({ states: ["missing"] });
          for (const [i, rootId] of [
            "main",
            ...maps.map(({ rootId }) => rootId),
          ].entries()) {
            if (typeof rootId !== "string") throw new Error("Missing rootId");
            const target = (path: string) => ({ rootId, path });
            expect(
              await tree(
                (name) =>
                  client.content.inspect({ target: target(name) }, { signal }),
                (name, after) =>
                  client.content.list(
                    { target: target(name), after, limit: 32 },
                    { signal },
                  ),
                (name) => client.downloadFile({ target: target(name), signal }),
              ),
            ).toEqual(i === 0 ? oldPublic : oldPrivate[i - 1]);
          }
        });
        await assertHomeWrites(routeCopy, manifest.deviceId, maps);
        expect((await inventory(target, signal)).digest).toBe(
          targetInventory.digest,
        );

        const goodManifest = await readFile(manifestFile);
        const traceFile = path.join(evidence, "trace.json");
        const goodTrace = await readFile(traceFile);
        const trace: unknown = JSON.parse(goodTrace.toString("utf8"));
        if (!Array.isArray(trace)) throw new Error("Expected trace array");
        const writes: unknown[] = trace;
        const head = first.public.sourceCid;
        await writeJson(traceFile, [
          ...writes,
          { op: "commit", rootId: "main", before: head, after: privateCid },
          { op: "commit", rootId: "main", before: privateCid, after: head },
        ]);
        await rejectsWith(h5("verify", ...verifyArgs), "WRITE_TRACE");
        await writeFile(traceFile, goodTrace);
        const duplicate = goodManifest
          .toString("utf8")
          .replace("{", '{"version": 1,');
        await writeFile(manifestFile, duplicate);
        await rejectsWith(
          h5("verify", ...verifyArgs),
          "INVALID_JSON: manifest",
        );
        for (const [changes, diagnostic] of [
          [{ deviceId: "other-device" }, "manifest.deviceId"],
          [{ traceDigest: "0".repeat(64) }, "manifest.traceDigest"],
          [{ selectedPublicId: "public-2" }, "manifest.selectedPublicId"],
          [
            { public: { ...record(manifest.public), targetCid: privateCid } },
            "manifest.public.targetCid",
          ],
          [
            {
              public: {
                ...record(manifest.public),
                car: {
                  ...record(record(manifest.public).car),
                  sha256: "0".repeat(64),
                },
              },
            },
            "manifest.public.car.sha256",
          ],
          [
            {
              private: [
                { ...maps[0], rootId: maps[1]!.rootId },
                { ...maps[1], rootId: maps[0]!.rootId },
                maps[2],
              ],
            },
            "manifest.private[0].rootId",
          ],
          [
            { public: { ...record(manifest.public), instanceId: "obsolete" } },
            "instanceId",
          ],
          [{ private: maps.slice(1) }, "manifest.private"],
          [{ archives: [] }, "manifest.archives"],
        ] as const) {
          await writeJson(manifestFile, { ...manifest, ...changes });
          await rejectsWith(h5("verify", ...verifyArgs), diagnostic);
        }
        await writeFile(manifestFile, goodManifest);
        expect((await inventory(target, signal)).digest).toBe(
          targetInventory.digest,
        );
        await rename(anchors, `${anchors}.frozen`);
        await rejectsWith(
          h5("verify", ...verifyArgs),
          "MISSING_OR_LARGE_FILE: anchors",
        );
        await rename(`${anchors}.frozen`, anchors);
        await realWithNew(target, signal, async () => {
          await rejectsWith(h5("verify", ...verifyArgs), "BUSY_OR_UNKNOWN");
          await rejectsWith(h5("restore", ...restoreArgs), "BUSY_OR_UNKNOWN");
          await expect(readdir(restored)).rejects.toMatchObject({
            code: "ENOENT",
          });
        });
        const receipt = path.join(target, PRIVATE_ROOT_RECEIPT);
        const receiptBytes = await readFile(receipt);
        await writeJson(receipt, {
          ...record(await readJson(receipt)),
          rootId: maps[1]!.rootId,
        });
        await rejectsWith(
          h5("verify", ...verifyArgs),
          "default receipt.rootId",
        );
        await writeFile(receipt, receiptBytes);
        const store = new L1Store(getL1StorePath(target));
        try {
          const row = store.homes.get("runtime", "home-1");
          if (!row?.rootId) throw new Error("Missing runtime/home-1 mapping");
          store.homes.record(
            { ...row, rootId: row.rootId },
            {
              requestId: "h5-fixture-pending",
              kernelBoot: "h5-fixture-boot",
              kernelPid: process.pid,
              workbenchRunId: "h5-fixture-run",
              expectedHead: privateCid,
              rootId: row.rootId,
            },
          );
        } finally {
          store.close();
        }
        await rejectsWith(h5("verify", ...verifyArgs), "PENDING_WRITE");
        const repair = new L1Store(getL1StorePath(target));
        try {
          const row = repair.homes.get("runtime", "home-1");
          if (!row?.rootId) throw new Error("Missing runtime/home-1 mapping");
          repair.homes.clear(
            { ...row, rootId: row.rootId },
            "h5-fixture-pending",
          );
          repair.homes.begin(
            "runtime",
            "unfinished",
            row.deviceId,
            "h5-fixture-init",
          );
        } finally {
          repair.close();
        }
        await rejectsWith(
          h5("verify", ...verifyArgs),
          "OWNER_MISMATCH: home_root",
        );
        const cleanupStore = new L1Store(getL1StorePath(target));
        try {
          cleanupStore.homes.cancelInitialization(
            "runtime",
            "unfinished",
            "h5-fixture-init",
          );
        } finally {
          cleanupStore.close();
        }
        const privateRoot = record(privateRows[0]).rootId;
        if (typeof privateRoot !== "string")
          throw new Error("Expected actual private root ID");
        await realWithNew(target, signal, async (client) => {
          const item = await client.content.inspect(
            { target: { rootId: privateRoot, path: "/private-only" } },
            { signal },
          );
          await client.content.commit(
            {
              rootId: "main",
              expectedHead: head,
              changes: [
                {
                  kind: "bind",
                  path: "/private-only",
                  cid: item.cid,
                  expect: { kind: "absent" },
                },
              ],
            },
            { signal },
          );
        });
        await rejectsWith(h5("verify", ...verifyArgs), "head_cid");
        await realWithNew(target, signal, async (client) => {
          const current = await client.root.inspect(
            { rootId: "main" },
            { signal },
          );
          const restoredMain = await client.content.commit(
            {
              rootId: "main",
              expectedHead: current.headCid,
              changes: [
                {
                  kind: "remove",
                  path: "/private-only",
                  expect: { kind: "any" },
                },
              ],
            },
            { signal },
          );
          expect(restoredMain.headCid).toBe(head);
          await client.root.delete({ rootId: privateRoot }, { signal });
          const replacement = await client.root.create(
            { initialCid: privateCid, ttlMs: null },
            { signal },
          );
          expect(replacement.rootId).not.toBe(privateRoot);
        });
        await rejectsWith(h5("verify", ...verifyArgs), "roots on disk");
        for (const [i, row] of workbenches.entries()) {
          expect((await inventory(row.source, signal)).digest).toBe(
            preSources[i]!.digest,
          );
          expect((await inventory(row.backup, signal)).digest).toBe(
            preSources[i]!.digest,
          );
        }
        for (const state of ["writes-opened", "unknown"]) {
          await writeJson(window, { ...before, state });
          await rejectsWith(h5("restore", ...restoreArgs), "ROLLBACK_WINDOW");
        }
        await writeJson(window, { ...before, state: "before-writes" });
        await usingOldHost(oldCli, home, first.source, async (cli) => {
          await rejectsWith(h5("restore", ...restoreArgs), "BUSY_OR_UNKNOWN");
          await expect(readdir(restored)).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect((await cli("fs", "stat", "/", "--json")).stdout).toContain(
            first.public.sourceCid,
          );
        });
        const unavailable = path.join(home, "unavailable-backup");
        await rename(first.backup, unavailable);
        await rejectsWith(h5("restore", ...restoreArgs), "BACKUP_MISSING");
        await rename(unavailable, first.backup);
        const changedBackup = path.join(first.backup, "modified-fixture.txt");
        await writeFile(changedBackup, "changed after freeze");
        await rejectsWith(h5("restore", ...restoreArgs), "backup index digest");
        await rm(changedBackup);
        await mkdir(restored);
        await writeFile(path.join(restored, "keep"), "must not overwrite");
        await rejectsWith(h5("restore", ...restoreArgs), "OUTPUT_EXISTS");
        expect(await readFile(path.join(restored, "keep"), "utf8")).toBe(
          "must not overwrite",
        );
        await rename(restored, path.join(home, "occupied-restore"));
        await rename(
          workbenches[0]!.source,
          path.join(home, "unavailable-original"),
        );
        await rm(manifestFile);
        const baselineFile = path.join(evidence, "baseline.json");
        const backupIndex = path.join(evidence, "public-0.backup-index.json");
        const validBackup = path.join(home, "backup-valid-original");
        const frozenFiles = await Promise.all(
          [baselineFile, backupIndex, anchors, window].map(async (file) => ({
            file,
            bytes: await readFile(file),
          })),
        );
        await rename(first.backup, validBackup);
        try {
          // Reproduce a seal made by the previous tool, with matching physical digests.
          await ensureSecureDirectory(first.backup);
          await inventory(validBackup, signal, first.backup);
          bindFixturePath(first.backup, workbenches[1]!.source);
          const wrongBackup = await inventory(first.backup, signal);
          await writeJson(backupIndex, wrongBackup.entries);
          const saved = record(await readJson(baselineFile));
          expect(Array.isArray(saved.sources)).toBe(true);
          const savedSources: unknown[] = Array.isArray(saved.sources)
            ? saved.sources
            : [];
          await writeJson(baselineFile, {
            ...saved,
            sources: savedSources.map((value) => {
              const item = record(value);
              return item.backupRef === "backup:public-0"
                ? { ...item, backupDigest: wrongBackup.digest }
                : item;
            }),
          });
          const alteredDigest = hash(await readFile(baselineFile));
          await writeJson(anchors, {
            ...record(await readJson(anchors)),
            baselineDigest: alteredDigest,
          });
          await writeJson(window, {
            ...before,
            state: "before-writes",
            baselineDigest: alteredDigest,
          });
          await rejectsWith(
            h5("restore", ...restoreArgs),
            "WORKSPACE_MISMATCH: public-0",
          );
          await expect(readdir(restored)).rejects.toMatchObject({
            code: "ENOENT",
          });
        } finally {
          await rename(first.backup, path.join(home, "backup-wrong-restored"));
          await rename(validBackup, first.backup);
          for (const { file, bytes } of frozenFiles)
            await writeFile(file, bytes);
        }

        const lateOutput = path.join(home, "restore-late-lock");
        const lateLock = path.join(workbenches[2]!.source, "l1-host.lock");
        const lateOccupancy = vi
          .spyOn(io, "inventory")
          .mockImplementation(async (dir, signal, destination) => {
            const result = await inventory(dir, signal, destination);
            if (destination === path.join(lateOutput, "public-2"))
              await writeFile(lateLock, "", { flag: "wx" });
            return result;
          });
        try {
          await expect(
            execute(
              { operation: "restore", planFile, evidence, out: lateOutput },
              signal,
            ),
          ).rejects.toMatchObject({
            code: "BUSY_OR_UNKNOWN",
            field: "l1-host.lock",
          });
          expect(await readFile(lateLock, "utf8")).toBe("");
        } finally {
          lateOccupancy.mockRestore();
          await rm(lateLock, { force: true });
        }
        await execute(
          { operation: "restore", planFile, evidence, out: restored },
          signal,
        );
        for (const [i, row] of workbenches.entries()) {
          const restoredState = path.join(restored, row.public.sourceId);
          expect((await inventory(restoredState, signal)).digest).toBe(
            (await inventory(row.backup, signal)).digest,
          );
          const restoredCopy = path.join(home, `restored-content-${i}`);
          await mkdir(restoredCopy);
          await inventory(restoredState, signal, restoredCopy);
          expect(
            await oldTree(
              tools,
              path.join(restoredCopy, "private-v1"),
              row.private,
              signal,
            ),
          ).toEqual(oldPrivate[i]);
          if (i === 0) {
            expect(
              await oldTree(tools, restoredCopy, row.public, signal),
            ).toEqual(oldPublic);
          }
        }
        expect(
          (await inventory(path.join(restored, "public-0"), signal)).digest,
        ).toBe(preSource.digest);
        await mkdir(first.source, { mode: 0o700 });
        await inventory(path.join(restored, "public-0"), signal, first.source);
        await usingOldHost(oldCli, home, first.source, async (cli) => {
          expect((await cli("fs", "cat", "/same")).stdout).toBe("public-0\n");
          expect((await cli("fs", "cat", "/same", "--private")).stdout).toBe(
            "shared between the private roots\n",
          );
          expect(
            (await cli("fs", "cat", "/private-only", "--private")).stdout,
          ).toBe("shared between the private roots\n");
        });
        expect(
          (await inventory(path.join(restored, "public-0"), signal)).digest,
        ).toBe(preSource.digest);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    },
  );
});
