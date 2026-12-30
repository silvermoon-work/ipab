import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ensureSecureDirectory } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { inventory } from "../src/internal/h5/io.js";
import * as native from "../src/internal/h5/native.js";
import { execute } from "../src/internal/h5/operations.js";

const exec = promisify(execFile);
const entry = fileURLToPath(
  new URL("../dist/internal/h5/cli.js", import.meta.url),
);
const oldSha = "37af6a1e547de5c38a966add03294d9be1b48553";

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
    await cli("fs", "set", "/same", `./public-${n}.txt`);
    await cli("fs", "set", "/same", "./private.txt", "--private");
    await cli("fs", "set", "/private-only", "./private.txt", "--private");
  });
  return {
    source: dir,
    backup: path.join(home, `backup-${n}`),
    public: { sourceId: `public-${n}`, ...readLegacy(dir), trustDigest: null },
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
    "preserves native roots, detects tampering and restores without the old source",
    { timeout: 360_000 },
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
      const signal = AbortSignal.timeout(345_000);
      const temp = await mkdtemp(
        path.join(await realpath(tmpdir()), "h5-e2e-"),
      );
      try {
        const home = await ensureSecureDirectory(path.join(temp, "safe"));
        for (const n of [0, 1, 2])
          await writeFile(path.join(home, `public-${n}.txt`), `public-${n}\n`);
        await writeFile(
          path.join(home, "private.txt"),
          "shared between the private roots\n",
        );
        const workbenches = [];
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

        await writeJson(planFile, { ...plan, selectedPublicId: null });
        await rejectsWith(h5("export", ...exportArgs), "AMBIGUOUS_PUBLIC");
        await writeJson(planFile, plan);
        const tools = await native.legacyTools(plan.legacyTools);
        const first = workbenches[0]!;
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
        const preSource = await inventory(workbenches[0]!.source, signal);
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

        const captured: unknown[] = [];
        const realWithNew = native.withNew;
        const injected = new Error(
          "H5 fixture: lost root.create acknowledgement",
        );
        let interrupt = true;
        const capture = vi.spyOn(native, "withNew").mockImplementation(
          async (dir, signal, callback) =>
            await realWithNew(dir, signal, async (client, deviceId, boot) => {
              if (dir === target) {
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
          { op: "commit", rootId: "main", changes: ["/same"] },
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
        await writeJson(manifestFile, {
          ...manifest,
          deviceId: "other-device",
        });
        await rejectsWith(h5("verify", ...verifyArgs), "manifest.deviceId");
        await writeFile(manifestFile, goodManifest);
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
        expect((await inventory(workbenches[0]!.source, signal)).digest).toBe(
          preSource.digest,
        );
        await writeJson(window, { ...before, state: "writes-opened" });
        await rejectsWith(h5("restore", ...restoreArgs), "ROLLBACK_WINDOW");
        await writeJson(window, { ...before, state: "before-writes" });
        await rename(
          workbenches[0]!.source,
          path.join(home, "unavailable-original"),
        );
        await rm(manifestFile);
        await execute(
          { operation: "restore", planFile, evidence, out: restored },
          signal,
        );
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
