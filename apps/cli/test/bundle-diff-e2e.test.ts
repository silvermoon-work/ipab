import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ensureKernel } from "@ipab/host";
import { stateLocation } from "@ipab/host-client";
import { describe, expect, it } from "vitest";
import { buildBundle } from "../src/authoring.js";
import { fsSet } from "../src/kernel-content.js";
import { makeBundle } from "./bundle-diff-fixture.js";

const exec = promisify(execFile);
const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const probe = new URL("./bundle-diff-probe.mjs", import.meta.url).href;
type Report = {
  attempts: string[];
  kernels: {
    pid: number;
    detached: boolean;
    stateDir: string;
    exited: boolean;
  }[];
};
const contains = (text: string): unknown => expect.stringContaining(text);
const matches = (pattern: RegExp): unknown => expect.stringMatching(pattern);

async function fingerprints(root: string) {
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  return Promise.all(
    files.map(async (path) => [
      path,
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
    ]),
  );
}

describe(
  "bundle diff installed-entry workflow",
  { tags: ["release-e2e"] },
  () => {
    it(
      "uses only the selected store offline, reuses but never stops borrowed L0, and produces identical results for every carrier",
      { timeout: 120_000 },
      async () => {
        const root = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-diff-e2e-"),
        );
        let proxyConnections = 0;
        const proxy = createServer((socket) => {
          proxyConnections++;
          socket.destroy();
        });
        const proxyReady = new Promise<void>((ready, reject) => {
          proxy.once("error", reject);
          proxy.listen(0, "127.0.0.1", ready);
        });
        try {
          await proxyReady;
          const address = proxy.address();
          if (!address || typeof address === "string")
            throw new Error("Missing proxy trap port");
          const proxyUrl = `http://127.0.0.1:${address.port}`;
          const state = join(root, "state");
          const fallback = join(root, "fallback");
          const empty = join(root, "empty");
          const absent = join(root, "absent");
          const onlyBase = join(root, "only-base");
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            IPAB_STATE_DIR: fallback,
            LOCALAPPDATA: join(root, "appdata"),
            XDG_DATA_HOME: join(root, "xdg"),
            USERPROFILE: root,
            HOME: root,
            HTTP_PROXY: proxyUrl,
            HTTPS_PROXY: proxyUrl,
            ALL_PROXY: proxyUrl,
            NO_PROXY: "",
          };
          const defaultState = stateLocation(
            { json: false },
            { ...env, IPAB_STATE_DIR: undefined },
          ).path;
          let invocation = 0;
          const call = async (
            args: string[],
            stateDir: string | null,
            envState = fallback,
          ) => {
            const report = join(root, `probe-${++invocation}.json`);
            const result = await exec(
              process.execPath,
              [
                "--disable-warning=ExperimentalWarning",
                "--import",
                probe,
                entry,
                ...(stateDir === null ? [] : ["--state-dir", stateDir]),
                "bundle",
                "diff",
                ...args,
              ],
              {
                encoding: "utf8",
                windowsHide: true,
                timeout: 15_000,
                env: {
                  ...env,
                  IPAB_STATE_DIR: envState,
                  IPAB_DIFF_PROBE: report,
                },
              },
            ).then(
              ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
              (error: unknown) => {
                if (
                  !error ||
                  typeof error !== "object" ||
                  !("code" in error) ||
                  typeof error.code !== "number" ||
                  !("stdout" in error) ||
                  typeof error.stdout !== "string" ||
                  !("stderr" in error) ||
                  typeof error.stderr !== "string"
                )
                  throw error;
                return {
                  code: error.code,
                  stdout: error.stdout,
                  stderr: error.stderr,
                };
              },
            );
            const observation = JSON.parse(
              await readFile(report, "utf8"),
            ) as Report;
            expect(observation.attempts).toEqual([]);
            expect(proxyConnections).toBe(0);
            for (const owned of observation.kernels) {
              expect(owned).toMatchObject({
                detached: false,
                stateDir: stateDir ?? envState,
                exited: true,
              });
              expect(owned.pid).toBeGreaterThan(0);
              expect(() => process.kill(owned.pid, 0)).toThrow(
                expect.objectContaining({ code: "ESRCH" }),
              );
            }
            return { ...result, spawned: observation.kernels.length };
          };

          const base = await makeBundle(
            join(root, "base"),
            "Old",
            {
              ".bundle-ignore": "ignored.txt\n",
              "ignored.txt": "not bundled",
              "remove.md": "removed\n",
            },
            "version: 0\n",
          );
          const target = await makeBundle(
            join(root, "target"),
            "New",
            {
              "add.md": "added\n",
            },
            'description: ""\n',
          );
          const baseCar = await buildBundle(base, {
            output: join(root, "base.car"),
          });
          const targetCar = await buildBundle(target, {
            output: join(root, "target.car"),
          });
          const inputs = await fingerprints(root);
          await mkdir(empty);
          const populate = async (dir: string, both: boolean) => {
            const handle = await ensureKernel({
              stateDir: dir,
              mode: "managed",
            });
            try {
              expect(handle.started).toBe(true);
              expect(
                (await fsSet(handle.client, "/base", baseCar.output)).cid,
              ).toBe(baseCar.cid);
              if (both)
                expect(
                  (await fsSet(handle.client, "/target", targetCar.output)).cid,
                ).toBe(targetCar.cid);
              return handle.client;
            } finally {
              await handle.stop();
            }
          };
          const client = await populate(state, true);
          await populate(fallback, true);
          await populate(defaultState, true);
          await populate(onlyBase, false);
          await expect(client.kernel.ping()).rejects.toThrow();

          const cids = [baseCar.cid, targetCar.cid];
          const coldHuman = await call(cids, state, empty);
          expect(coldHuman).toMatchObject({ code: 0, stderr: "", spawned: 1 });
          expect(coldHuman.stdout).toContain(`${cids[0]} -> ${cids[1]}\n`);
          expect(coldHuman.stdout).not.toContain("ignored.txt");
          expect(coldHuman.stdout).toContain("\nD remove.md\n");
          await expect(client.kernel.ping()).rejects.toThrow();
          const cold = await call([...cids, "--json"], state);
          expect(cold).toMatchObject({ code: 0, stderr: "", spawned: 1 });
          expect(JSON.parse(cold.stdout)).toMatchObject({
            baseCid: cids[0],
            targetCid: cids[1],
            added: [{ path: "add.md", patch: contains("+added") }],
            removed: [{ path: "remove.md", patch: contains("-removed") }],
          });
          const reversed = await call([cids[1]!, cids[0]!, "--json"], state);
          expect(reversed).toMatchObject({ code: 0, spawned: 1 });
          expect(JSON.parse(reversed.stdout)).toMatchObject({
            baseCid: cids[1],
            targetCid: cids[0],
            added: [{ path: "remove.md", patch: contains("+removed") }],
            removed: [{ path: "add.md", patch: contains("-added") }],
            manifestChanges: [
              {
                field: "description",
                change: "removed",
                before: "",
                after: null,
              },
              {
                field: "title",
                change: "modified",
                before: "New",
                after: "Old",
              },
              { field: "version", change: "added", before: null, after: 0 },
            ],
          });

          const borrowed = await ensureKernel({
            stateDir: state,
            mode: "managed",
          });
          const pid = borrowed.pid!;
          try {
            expect(borrowed.started).toBe(true);
            expect(pid).toBeGreaterThan(0);
            const request = {
              target: { root: null, path: "/" },
              after: null,
              limit: 100,
            };
            const before = await borrowed.client.content.list(request);
            for (const [i, a] of [base, baseCar.output, cids[0]!].entries()) {
              for (const [j, b] of [
                target,
                targetCar.output,
                cids[1]!,
              ].entries()) {
                expect(
                  await call(
                    [a, b, "--json"],
                    i === 2 || j === 2 ? state : absent,
                  ),
                ).toEqual({
                  code: 0,
                  stderr: "",
                  stdout: cold.stdout,
                  spawned: 0,
                });
              }
            }
            expect(await borrowed.client.content.list(request)).toEqual(before);
            expect(() => process.kill(pid, 0)).not.toThrow();
            await expect(borrowed.client.kernel.ping()).resolves.toBeDefined();
          } finally {
            await borrowed.stop();
          }
          expect(() => process.kill(pid, 0)).toThrow(
            expect.objectContaining({ code: "ESRCH" }),
          );
          expect(
            (await fingerprints(root)).filter(([path]) =>
              inputs.some(([saved]) => saved === path),
            ),
          ).toEqual(inputs);
          const broken = join(root, "broken.car");
          const plain = join(root, "plain");
          await writeFile(broken, "not a CAR");
          await mkdir(plain);
          const small = await makeBundle(join(root, "small"), "Line budget");
          const long = await makeBundle(join(root, "long"), "Line budget", {
            "a.txt": "ordinary change before the failure\n",
            "more.txt": "x\n".repeat(500_001),
          });
          const cases = [
            {
              args: cids,
              dir: empty,
              side: "base",
              code: "NOT_FOUND",
              message: /not found/u,
            },
            {
              args: cids,
              dir: absent,
              side: "base",
              code: "NOT_FOUND",
              message: /not found/u,
            },
            {
              args: cids,
              dir: null,
              envState: empty,
              side: "base",
              code: "NOT_FOUND",
              message: /not found/u,
            },
            {
              args: cids,
              dir: onlyBase,
              side: "target",
              code: "NOT_FOUND",
              message: /not found/u,
            },
            {
              args: [base, broken],
              dir: absent,
              side: "target",
              code: "CAR",
              message: /Invalid Bundle CAR/u,
            },
            {
              args: [plain, target],
              dir: absent,
              side: "base",
              code: "INVALID",
              message: /Invalid Content Bundle/u,
            },
            {
              args: [base, "ipab://local/foo"],
              dir: absent,
              side: "target",
              code: "REFERENCE",
              message: /Unsupported Bundle reference/u,
            },
            {
              args: [base, cids[1]!],
              dir: base,
              side: "target",
              code: "REFERENCE",
              message: /inside an input Bundle directory/u,
            },
            {
              args: [small, long],
              dir: absent,
              side: "target",
              code: "LIMIT",
              message: /Text line budget exceeded\./u,
            },
            {
              args: [long, small],
              dir: absent,
              side: "base",
              code: "LIMIT",
              message: /Text line budget exceeded\./u,
            },
          ];
          for (const { args, dir, envState, side, code, message } of cases) {
            const diagnostic = matches(
              new RegExp(`${side}: .*${message.source}`, "u"),
            );
            expect(await call(args, dir, envState)).toMatchObject({
              code: 1,
              stderr: diagnostic,
              stdout: "",
            });
            const result = await call([...args, "--json"], dir, envState);
            expect(result).toMatchObject({ code: 1, stderr: "" });
            expect(JSON.parse(result.stdout)).toEqual({
              error: {
                code: `BUNDLE_DIFF_${code}`,
                details: { side },
                message: diagnostic,
              },
            });
          }
          await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          await new Promise<void>((done) => {
            proxy.close(() => {
              done();
            });
          });
          await rm(root, { recursive: true, force: true, maxRetries: 3 });
        }
      },
    );
  },
);
