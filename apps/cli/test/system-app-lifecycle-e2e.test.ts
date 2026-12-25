import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { L1Host } from "@ipab/host";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { describe, expect, it, vi } from "vitest";
import { appSchema } from "../src/app-definition.js";
import { runCli, type IO } from "../src/cli.js";
import {
  checkDoctorSystemApps,
  formatDoctorSystemAppsText,
} from "../src/cli/doctor-system-apps.js";
import {
  OFFICIAL_RELEASE_DOWNLOAD_PREFIX,
  OFFICIAL_SYSTEM_APP_NAMES,
  type SystemAppBinding,
} from "../src/system-app-manifest.js";
import {
  listSystemAppReceipts,
  readSystemAppReceiptById,
  systemAppReceiptPath,
  type SystemAppReceipt,
} from "../src/system-app-lifecycle.js";

const SCHEMA_A = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const SCHEMA_B = "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const SCHEMA_C = "bafyreigbtj4x7ip5legnfznufuopl4sg4knzc2cof6duas4b3q2fy6swua";
const SCHEMA_D = "bafyreia2j7b7p3r2w4c3y6n7l4x2h5k3m7q2z5v2b4n6c7x2z3w5e7r4tu";

function createMemoryIO(confirmResult = true): {
  readonly io: IO;
  readonly stdout: string[];
  readonly stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      out: (text: string) => stdout.push(text),
      err: (text: string) => stderr.push(text),
      tty: false,
      stdoutIsTty: false,
      confirm: () => Promise.resolve(confirmResult),
    },
    stdout,
    stderr,
  };
}

async function buildSystemAppCar(params: {
  readonly name: string;
  readonly version: string;
  readonly kernelAbi: string;
  readonly minKernelVersion?: string;
  readonly l1ApiVersion?: string;
  readonly bindings: readonly SystemAppBinding[];
  readonly marker: string;
  readonly omitSystemAppManifest?: boolean;
}): Promise<{
  readonly cid: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}> {
  const systemAppManifest = {
    format: 1,
    name: params.name,
    version: params.version,
    kernelAbi: params.kernelAbi,
    ...(params.minKernelVersion
      ? { minKernelVersion: params.minKernelVersion }
      : {}),
    ...(params.l1ApiVersion ? { l1ApiVersion: params.l1ApiVersion } : {}),
    bindings: params.bindings,
  };

  const entries = new Map<string, Uint8Array>([
    [
      ".bundle.yaml",
      new TextEncoder().encode(
        JSON.stringify({
          title: `${params.name} ${params.version}`,
          entry: "app.json",
          type: ".bundle-type.yaml",
        }),
      ),
    ],
    [".bundle-type.yaml", new TextEncoder().encode(JSON.stringify(appSchema))],
    [
      "app.json",
      new TextEncoder().encode(
        JSON.stringify({
          name: params.name,
          version: params.version,
          entry: "resources/app.cjs",
        }),
      ),
    ],
    [
      "resources/app.cjs",
      new TextEncoder().encode(
        `module.exports = { marker: ${JSON.stringify(params.marker)} };\n`,
      ),
    ],
  ]);
  if (!params.omitSystemAppManifest) {
    entries.set(
      "resources/system-app.json",
      new TextEncoder().encode(JSON.stringify(systemAppManifest, null, 2)),
    );
  }

  const encoded = await encodeBundleCar(memoryTree(entries));

  const chunks: Uint8Array[] = [];
  try {
    for await (const chunk of streamChunks(encoded.stream)) {
      chunks.push(chunk);
    }
  } finally {
    await encoded.close();
  }
  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const bytes = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { cid: encoded.cid.toString(), sha256, bytes };
}

describe(
  "System App lifecycle CLI end-to-end against isolated L1Host",
  { tags: ["release-e2e"] },
  () => {
    it(
      "covers host status l1ApiVersion, app install (dry-run & real), offline doctor, app upgrade, drift detection, offline rollback, and negative preflight cases",
      { timeout: 90_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-sysapp-lifecycle-e2e-"),
        );
        const stateDir = path.join(workDir, "state");

        // 1. Initialize local trust and start an isolated L1Host
        const trustInitIo = createMemoryIO();
        expect(
          await runCli(
            ["--state-dir", stateDir, "--json", "trust", "init"],
            trustInitIo.io,
            process.env,
          ),
        ).toBe(0);
        const trustInit = JSON.parse(trustInitIo.stdout.join("")) as {
          readonly trustRoot: string;
        };

        const host = new L1Host({
          stateDir,
          trustRoot: trustInit.trustRoot,
          initTrust: true,
        });
        await host.start();

        const origFetch = globalThis.fetch.bind(globalThis);
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        try {
          const enrollIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "trust", "enroll"],
              enrollIo.io,
              process.env,
            ),
          ).toBe(0);

          // 2. Verify host status exposes l1ApiVersion
          const statusIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "host", "status"],
              statusIo.io,
              process.env,
            ),
          ).toBe(0);
          const statusJson = JSON.parse(statusIo.stdout.join("")) as {
            readonly l1ApiVersion?: string;
            readonly kernelAbiVersion?: string;
            readonly kernelVersion?: string;
            readonly deviceId: string;
            readonly stateHash: string;
          };
          expect(statusJson.l1ApiVersion).toBe("1.0.0");
          const compatKernelAbi = "^1.0.0";
          const incompatKernelAbi = "^99.0.0";

          const fetchInputUrl = (input: Parameters<typeof fetch>[0]): string =>
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;

          // 2b. WI #119: Fresh Host offline doctor & doctor --fix with external network blocked
          fetchSpy.mockImplementation(async (input, init) => {
            const url = fetchInputUrl(input);
            if (url.startsWith("https://")) {
              throw new Error("Network must not be called during doctor");
            }
            return origFetch(input, init);
          });
          const freshDocIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "doctor"],
              freshDocIo.io,
              process.env,
            ),
          ).toBe(0);
          const freshDoc = JSON.parse(freshDocIo.stdout.join("")) as {
            readonly ready: boolean;
            readonly systemApps?: {
              readonly status: string;
              readonly offlineOnly: boolean;
              readonly apps: ReadonlyArray<{
                readonly name: string;
                readonly status: string;
                readonly suggestedCommands: readonly string[];
              }>;
            };
          };
          expect(freshDoc.ready).toBe(true);
          expect(freshDoc.systemApps?.status).toBe("ok");
          expect(freshDoc.systemApps?.offlineOnly).toBe(true);
          for (const officialName of OFFICIAL_SYSTEM_APP_NAMES) {
            const entry = freshDoc.systemApps?.apps.find(
              (a) => a.name === officialName,
            );
            expect(entry?.status).toBe("missing");
            expect(entry?.suggestedCommands).toContain(
              `ipab app install ${officialName}`,
            );
          }

          const freshFixIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "doctor", "--fix"],
              freshFixIo.io,
              process.env,
            ),
          ).toBe(0);

          // 3. Build v0.1.0, v0.2.0, v0.2.0-alt (same-version substitution), and other-app CARs
          const v1Bindings: SystemAppBinding[] = [
            { kind: "schema", schemaCid: SCHEMA_A },
            { kind: "fallback" },
          ];
          const v2Bindings: SystemAppBinding[] = [
            { kind: "schema", schemaCid: SCHEMA_A },
            { kind: "schema", schemaCid: SCHEMA_B },
            { kind: "schema", schemaCid: SCHEMA_D },
          ];
          const carV1 = await buildSystemAppCar({
            name: "console",
            version: "0.1.0",
            kernelAbi: compatKernelAbi,
            l1ApiVersion: "^1.0.0",
            bindings: v1Bindings,
            marker: "v1",
          });
          const carV2 = await buildSystemAppCar({
            name: "console",
            version: "0.2.0",
            kernelAbi: compatKernelAbi,
            l1ApiVersion: "^1.0.0",
            bindings: v2Bindings,
            marker: "v2",
          });
          const carV2Alt = await buildSystemAppCar({
            name: "console",
            version: "0.2.0",
            kernelAbi: compatKernelAbi,
            l1ApiVersion: "^1.0.0",
            bindings: v2Bindings,
            marker: "v2-alt-substitution",
          });
          const carOther = await buildSystemAppCar({
            name: "other-app",
            version: "0.1.0",
            kernelAbi: compatKernelAbi,
            bindings: [],
            marker: "other",
          });

          const urlV1 = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.1.0/console.car`;
          const urlV2 = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.2.0/console.car`;
          const urlV2Alt = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.2.0-alt/console.car`;
          const urlBadHash = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.1.1/console.car`;
          const urlIncompat = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v2.0.0/console.car`;

          const manifestPath = path.join(workDir, "release-manifest.json");
          await writeFile(
            manifestPath,
            JSON.stringify(
              {
                format: 1,
                generatedAt: "2026-04-20T00:00:00.000Z",
                apps: {
                  console: [
                    {
                      version: "0.1.0",
                      cid: carV1.cid,
                      sha256: carV1.sha256,
                      url: urlV1,
                      kernelAbi: compatKernelAbi,
                      l1ApiVersion: "^1.0.0",
                      bindings: v1Bindings,
                    },
                    {
                      version: "0.1.1",
                      cid: carV1.cid,
                      sha256: "f".repeat(64),
                      url: urlBadHash,
                      kernelAbi: compatKernelAbi,
                      l1ApiVersion: "^1.0.0",
                      bindings: v1Bindings,
                    },
                    {
                      version: "0.2.0",
                      cid: carV2.cid,
                      sha256: carV2.sha256,
                      url: urlV2,
                      kernelAbi: compatKernelAbi,
                      l1ApiVersion: "^1.0.0",
                      bindings: v2Bindings,
                    },
                    {
                      version: "2.0.0",
                      cid: carV2.cid,
                      sha256: carV2.sha256,
                      url: urlIncompat,
                      kernelAbi: incompatKernelAbi,
                      l1ApiVersion: "^1.0.0",
                      bindings: v2Bindings,
                    },
                  ],
                  "broken-app": [
                    {
                      version: "0.1.0",
                      cid: carOther.cid,
                      sha256: "e".repeat(64),
                      url: urlBadHash,
                      kernelAbi: compatKernelAbi,
                      l1ApiVersion: "^1.0.0",
                      bindings: [],
                    },
                  ],
                },
              },
              null,
              2,
            ),
            "utf8",
          );

          const sameVersionSubManifestPath = path.join(
            workDir,
            "same-version-sub-manifest.json",
          );
          await writeFile(
            sameVersionSubManifestPath,
            JSON.stringify(
              {
                format: 1,
                generatedAt: "2026-04-20T00:00:00.000Z",
                apps: {
                  console: [
                    {
                      version: "0.2.0",
                      cid: carV2Alt.cid,
                      sha256: carV2Alt.sha256,
                      url: urlV2Alt,
                      kernelAbi: compatKernelAbi,
                      l1ApiVersion: "^1.0.0",
                      bindings: v2Bindings,
                    },
                  ],
                },
              },
              null,
              2,
            ),
            "utf8",
          );

          const assetMap = new Map<string, Uint8Array>([
            [urlV1, carV1.bytes],
            [urlV2, carV2.bytes],
            [urlV2Alt, carV2Alt.bytes],
            [urlBadHash, carV1.bytes],
          ]);

          fetchSpy.mockImplementation(async (input, init) => {
            const url = fetchInputUrl(input);
            const payload = assetMap.get(url);
            if (payload) {
              return new Response(payload, { status: 200 });
            }
            if (url.startsWith("https://github.com/")) {
              return new Response("not found", { status: 404 });
            }
            return origFetch(input, init);
          });

          // 4. Dry-run install v0.1.0: succeeds without mutating state
          const dryIo = createMemoryIO();
          const dryCode = await runCli(
            [
              "--state-dir",
              stateDir,
              "--json",
              "app",
              "install",
              "console",
              "--version",
              "0.1.0",
              "--manifest-file",
              manifestPath,
              "--apply-bindings",
              "--dry-run",
            ],
            dryIo.io,
            process.env,
          );
          expect(dryIo.stderr.join("")).toBe("");
          if (dryCode !== 0) {
            throw new Error(
              `dry-run failed (${dryCode}): ${dryIo.stdout.join("")}`,
            );
          }
          const dryJson = JSON.parse(dryIo.stdout.join("")) as {
            readonly dryRun: boolean;
            readonly items: ReadonlyArray<{
              readonly name: string;
              readonly status: string;
              readonly targetVersion: string;
            }>;
          };
          expect(dryJson.dryRun).toBe(true);
          expect(dryJson.items[0]?.status).toBe("dry-run");
          expect(dryJson.items[0]?.targetVersion).toBe("0.1.0");
          expect(await listSystemAppReceipts(stateDir)).toEqual([]);

          // 5. Negative: incompatible host version fails without writing
          const incompatIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "install",
                "console",
                "--version",
                "2.0.0",
                "--manifest-file",
                manifestPath,
                "--yes",
              ],
              incompatIo.io,
              process.env,
            ),
          ).toBe(1);

          // 6. Negative: SHA-256 mismatch fails preflight before kernel import
          const badHashIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "install",
                "console",
                "--version",
                "0.1.1",
                "--manifest-file",
                manifestPath,
                "--yes",
              ],
              badHashIo.io,
              process.env,
            ),
          ).toBe(1);
          expect(await listSystemAppReceipts(stateDir)).toEqual([]);

          // 6b. WI #116: Batch preflight fails whole batch before importing earlier valid app
          const batchFailIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "install",
                "console",
                "broken-app",
                "--version",
                "0.1.0",
                "--manifest-file",
                manifestPath,
                "--yes",
              ],
              batchFailIo.io,
              process.env,
            ),
          ).toBe(1);
          expect(await listSystemAppReceipts(stateDir)).toEqual([]);
          const listAfterBatchFailIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "app", "list"],
              listAfterBatchFailIo.io,
              process.env,
            ),
          ).toBe(0);
          const listAfterBatchFail = JSON.parse(
            listAfterBatchFailIo.stdout.join(""),
          ) as { readonly apps: ReadonlyArray<{ readonly name: string }> };
          expect(
            listAfterBatchFail.apps.some((a) => a.name === "console"),
          ).toBe(false);

          // 7. Real install v0.1.0 with bindings
          const installIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "install",
                "console",
                "--version",
                "0.1.0",
                "--manifest-file",
                manifestPath,
                "--apply-bindings",
                "--yes",
              ],
              installIo.io,
              process.env,
            ),
          ).toBe(0);
          const installJson = JSON.parse(installIo.stdout.join("")) as {
            readonly items: ReadonlyArray<{
              readonly name: string;
              readonly status: string;
              readonly targetCid: string;
              readonly targetVersion: string;
              readonly receiptId: string | null;
              readonly compatibility: { readonly compatible: boolean };
              readonly effectiveRoutes: ReadonlyArray<{
                readonly route: string;
                readonly effectiveAppCid: string | null;
              }>;
              readonly targetTrust: {
                readonly status: string;
                readonly trusted?: boolean;
              } | null;
              readonly nextCommands: readonly string[];
            }>;
          };
          expect(installJson.items[0]?.status).toBe("applied");
          expect(installJson.items[0]?.targetCid).toBe(carV1.cid);
          expect(installJson.items[0]?.receiptId).toMatch(/^rcpt_/);
          expect(installJson.items[0]?.compatibility.compatible).toBe(true);
          expect(installJson.items[0]?.targetTrust?.status).toBe("evaluated");
          expect(installJson.items[0]?.targetTrust?.trusted).toBe(false);
          expect(installJson.items[0]?.nextCommands).toContain(
            `ipab trust approve ${carV1.cid}`,
          );

          const receiptsAfterInstall = await listSystemAppReceipts(stateDir);
          expect(receiptsAfterInstall).toHaveLength(1);
          const firstReceipt: SystemAppReceipt = receiptsAfterInstall[0]!;
          expect(firstReceipt.format).toBe(3);
          expect(firstReceipt.status).toBe("completed");
          expect(firstReceipt.to.version).toBe("0.1.0");
          expect(firstReceipt.to.cid).toBe(carV1.cid);
          expect(firstReceipt.to.carPath).not.toBeNull();
          expect((await stat(firstReceipt.to.carPath!)).isFile()).toBe(true);

          // 8. Offline ipab doctor --json & human-readable (MUST NOT call external HTTPS fetch)
          fetchSpy.mockClear();
          const docIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "doctor"],
              docIo.io,
              process.env,
            ),
          ).toBe(0);
          expect(
            fetchSpy.mock.calls.filter(([u]) =>
              fetchInputUrl(u).startsWith("https://"),
            ),
          ).toHaveLength(0);
          const docJson = JSON.parse(docIo.stdout.join("")) as {
            readonly ready: boolean;
            readonly systemApps?: {
              readonly status: string;
              readonly offlineOnly: boolean;
              readonly informational: boolean;
              readonly apps: ReadonlyArray<{
                readonly name: string;
                readonly status: string;
                readonly version: string | null;
                readonly trustDecision: string | null;
                readonly compatibility: { readonly compatible: boolean } | null;
                readonly bindings: ReadonlyArray<{ readonly state: string }>;
              }>;
            };
          };
          expect(docJson.ready).toBe(true);
          expect(docJson.systemApps?.status).toBe("ok");
          expect(docJson.systemApps?.offlineOnly).toBe(true);
          expect(docJson.systemApps?.informational).toBe(true);
          const consoleDoc = docJson.systemApps?.apps.find(
            (a) => a.name === "console",
          );
          expect(consoleDoc?.compatibility?.compatible).toBe(true);
          expect(consoleDoc?.version).toBe("0.1.0");
          expect(consoleDoc?.trustDecision).toBe("untrusted");
          expect(consoleDoc?.bindings.every((b) => b.state === "bound")).toBe(
            true,
          );

          const docTextIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "doctor"],
              docTextIo.io,
              process.env,
            ),
          ).toBe(0);
          expect(docTextIo.stdout.join("\n")).toContain("System Apps");

          // 8b. WI #117: upgrade --check performs zero CAR downloads and zero writes
          fetchSpy.mockClear();
          const checkIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "upgrade",
                "console",
                "--check",
                "--manifest-file",
                manifestPath,
              ],
              checkIo.io,
              process.env,
            ),
          ).toBe(0);
          expect(
            fetchSpy.mock.calls.filter(([u]) =>
              fetchInputUrl(u).startsWith("https://"),
            ),
          ).toHaveLength(0);
          const checkJson = JSON.parse(checkIo.stdout.join("")) as {
            readonly checkOnly: boolean;
            readonly items: ReadonlyArray<{
              readonly status: string;
              readonly previousVersion: string | null;
              readonly targetVersion: string;
              readonly receiptId: string | null;
            }>;
          };
          expect(checkJson.checkOnly).toBe(true);
          expect(checkJson.items[0]?.status).toBe("check");
          expect(checkJson.items[0]?.previousVersion).toBe("0.1.0");
          expect(checkJson.items[0]?.targetVersion).toBe("0.2.0");
          expect(checkJson.items[0]?.receiptId).toBeNull();
          expect(await listSystemAppReceipts(stateDir)).toHaveLength(1);

          // 9. Upgrade v0.1.0 -> v0.2.0:
          //    - pre-bind SCHEMA_B to other-app (custom route, must stay untouched)
          //    - pre-bind non-recommended SCHEMA_C to console v0.1.0 (must switch A -> B per WI #115)
          //    - fallback was recommended in v0.1.0 and dropped in v0.2.0 (must switch A -> B, NOT delete, per WI #115)
          //    - SCHEMA_D is absent (must transition null -> B as a proven addition)
          const otherCarPath = path.join(workDir, "other-app.car");
          await writeFile(otherCarPath, carOther.bytes);
          const otherSetIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "set",
                "other-app",
                otherCarPath,
              ],
              otherSetIo.io,
              process.env,
            ),
          ).toBe(0);
          const bindConflictIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "binding",
                "set",
                SCHEMA_B,
                carOther.cid,
              ],
              bindConflictIo.io,
              process.env,
            ),
          ).toBe(0);
          const bindCustomSourceIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "binding",
                "set",
                SCHEMA_C,
                carV1.cid,
              ],
              bindCustomSourceIo.io,
              process.env,
            ),
          ).toBe(0);

          const upgradeIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "upgrade",
                "console",
                "--manifest-file",
                manifestPath,
                "--apply-bindings",
                "--yes",
              ],
              upgradeIo.io,
              process.env,
            ),
          ).toBe(0);
          const upgradeJson = JSON.parse(upgradeIo.stdout.join("")) as {
            readonly items: ReadonlyArray<{
              readonly status: string;
              readonly targetVersion: string;
              readonly targetCid: string;
              readonly receiptId: string | null;
              readonly bindingsPlan: ReadonlyArray<{
                readonly route: string;
                readonly action: string;
                readonly willApply: boolean;
              }>;
              readonly effectiveRoutes: ReadonlyArray<{
                readonly route: string;
                readonly effectiveAppCid: string | null;
              }>;
              readonly previousTrust: { readonly status: string } | null;
              readonly targetTrust: { readonly status: string } | null;
              readonly nextCommands: readonly string[];
            }>;
          };
          const upgradedItem = upgradeJson.items[0]!;
          expect(upgradedItem.status).toBe("applied");
          expect(upgradedItem.targetVersion).toBe("0.2.0");
          expect(upgradedItem.targetCid).toBe(carV2.cid);
          expect(upgradedItem.receiptId).toMatch(/^rcpt_/);
          const upgradeReceiptId = upgradedItem.receiptId!;
          const scope = `workbench:${statusJson.deviceId}:${statusJson.stateHash}`;
          expect(upgradedItem).toHaveProperty("workbenchScope", scope);
          expect(upgradedItem).not.toHaveProperty("swarmScope");
          const upgradeReceipt = JSON.parse(
            await readFile(
              systemAppReceiptPath(stateDir, upgradeReceiptId),
              "utf8",
            ),
          ) as SystemAppReceipt;
          expect(upgradeReceipt).toMatchObject({
            format: 3,
            workbenchScope: scope,
          });
          expect(upgradeReceipt).not.toHaveProperty("swarmScope");
          expect(
            await readSystemAppReceiptById(workDir, upgradeReceiptId),
          ).toBeNull();

          const readTreeHead = async () => {
            const result = createMemoryIO();
            expect(
              await runCli(
                ["--state-dir", stateDir, "--json", "fs", "stat", "/"],
                result.io,
                process.env,
              ),
            ).toBe(0);
            return (JSON.parse(result.stdout.join("")) as { rootCid: string })
              .rootCid;
          };
          const beforeRejectedRollbacks = await readTreeHead();
          expect(beforeRejectedRollbacks).toBeTruthy();
          const { workbenchScope, ...unscopedReceipt } = upgradeReceipt;
          const { cid: previousCid, ...fromWithoutCid } = upgradeReceipt.from;
          expect(previousCid).toBe(carV1.cid);
          const { updatedAt, ...receiptWithoutUpdatedAt } = upgradeReceipt;
          expect(updatedAt).toBeTruthy();
          const differentTarget = { ...upgradeReceipt.to, cid: carV1.cid };
          const legacyScope = `swarm:${statusJson.deviceId}:${statusJson.stateHash}`;
          const corruptCar = path.join(workDir, "corrupt-retained.car");
          await writeFile(corruptCar, carV2.bytes);
          const rejectedReceipts = [
            [
              { ...unscopedReceipt, format: 2, swarmScope: legacyScope },
              /unsupported legacy format/,
            ],
            [
              { ...upgradeReceipt, swarmScope: legacyScope },
              /unsupported legacy format/,
            ],
            [{ ...upgradeReceipt, workbenchScope: "" }, /malformed/],
            [
              { ...upgradeReceipt, from: fromWithoutCid, to: differentTarget },
              /malformed/,
            ],
            [
              {
                ...upgradeReceipt,
                to: { ...upgradeReceipt.to, cid: "not-a-cid" },
              },
              /malformed/,
            ],
            [{ ...receiptWithoutUpdatedAt, to: differentTarget }, /malformed/],
            [
              {
                ...upgradeReceipt,
                workbenchScope: `workbench:another-device:${statusJson.stateHash}`,
              },
              /different device or workbench state/,
            ],
            [
              {
                ...upgradeReceipt,
                workbenchScope: `workbench:${statusJson.deviceId}:another-state`,
              },
              /different device or workbench state/,
            ],
            [
              {
                ...upgradeReceipt,
                name: "another-app",
                workbenchScope,
                to: differentTarget,
              },
              /belongs to app "another-app"/,
            ],
          ] as const;
          const rejectedIds: string[] = [];
          for (const [
            index,
            [receipt, diagnostic],
          ] of rejectedReceipts.entries()) {
            const receiptId = `rcpt_${index.toString(16).padStart(24, "0")}`;
            rejectedIds.push(receiptId);
            await writeFile(
              systemAppReceiptPath(stateDir, receiptId),
              JSON.stringify({
                ...receipt,
                receiptId,
                createdAt: "2099-01-01T00:00:00.000Z",
              }),
            );
            const attempt = createMemoryIO();
            expect(
              await runCli(
                [
                  "--state-dir",
                  stateDir,
                  "app",
                  "rollback",
                  "console",
                  "--receipt",
                  receiptId,
                  "--apply-bindings",
                  "--yes",
                ],
                attempt.io,
                process.env,
              ),
              attempt.stderr.join("\n"),
            ).toBe(1);
            expect(attempt.stderr.join("\n")).toMatch(diagnostic);
            expect(await readTreeHead()).toBe(beforeRejectedRollbacks);
          }
          const localReceipts = await listSystemAppReceipts(stateDir, {
            workbenchScope: scope,
            name: "console",
          });
          expect(localReceipts[0]?.receiptId).toBe(upgradeReceiptId);
          for (const receiptId of rejectedIds) {
            expect(
              localReceipts.map((receipt) => receipt.receiptId),
            ).not.toContain(receiptId);
          }

          const upgradeReceiptPath = systemAppReceiptPath(
            stateDir,
            upgradeReceiptId,
          );
          for (const [from, diagnostic] of [
            [
              { ...upgradeReceipt.from, carPath: corruptCar },
              /CAR SHA-256 mismatch/,
            ],
            [
              { ...upgradeReceipt.from, carPath: null, cid: SCHEMA_D },
              /CID is not present in Host content store/,
            ],
            [{ ...upgradeReceipt.from, carPath: null }, null],
          ] as const) {
            await writeFile(
              upgradeReceiptPath,
              JSON.stringify({ ...upgradeReceipt, from }),
            );
            const attempt = createMemoryIO();
            expect(
              await runCli(
                [
                  "--state-dir",
                  stateDir,
                  "app",
                  "rollback",
                  "console",
                  "--receipt",
                  upgradeReceiptId,
                  "--apply-bindings",
                  "--yes",
                  ...(diagnostic ? [] : ["--dry-run"]),
                ],
                attempt.io,
                process.env,
              ),
              attempt.stderr.join("\n"),
            ).toBe(diagnostic ? 1 : 0);
            if (diagnostic)
              expect(attempt.stderr.join("\n")).toMatch(diagnostic);
          }
          await writeFile(upgradeReceiptPath, JSON.stringify(upgradeReceipt));
          expect(await readTreeHead()).toBe(beforeRejectedRollbacks);
          // WI #115: conflict on SCHEMA_B preserved; dropped fallback & non-recommended SCHEMA_C switched A -> B (never deleted)
          expect(
            upgradedItem.bindingsPlan.some(
              (b) =>
                b.route === `schema(${SCHEMA_B})` &&
                b.action === "conflict-other-app" &&
                !b.willApply,
            ),
          ).toBe(true);
          expect(
            upgradedItem.bindingsPlan.some(
              (b) =>
                b.route === "fallback" &&
                b.action === "switch-same-app" &&
                b.willApply,
            ),
          ).toBe(true);
          expect(
            upgradedItem.bindingsPlan.some(
              (b) =>
                b.route === `schema(${SCHEMA_C})` &&
                b.action === "switch-same-app" &&
                b.willApply,
            ),
          ).toBe(true);
          expect(
            upgradedItem.bindingsPlan.some(
              (b) =>
                b.route === `schema(${SCHEMA_D})` &&
                b.action === "create" &&
                b.willApply,
            ),
          ).toBe(true);
          // WI #118: independent A/B trust, effective routes, CAS + rollback commands
          expect(upgradedItem.previousTrust?.status).toBe("evaluated");
          expect(upgradedItem.targetTrust?.status).toBe("evaluated");
          expect(
            upgradedItem.effectiveRoutes.find(
              (r) => r.route === `schema(${SCHEMA_C})`,
            )?.effectiveAppCid,
          ).toBe(carV2.cid);
          expect(
            upgradedItem.effectiveRoutes.find((r) => r.route === "fallback")
              ?.effectiveAppCid,
          ).toBe(carV2.cid);
          expect(upgradedItem.nextCommands).toContain(
            `ipab app rollback console --receipt ${upgradeReceiptId}`,
          );
          expect(upgradedItem.nextCommands).toContain(
            `ipab binding set ${SCHEMA_B} ${carV2.cid} --expect ${carOther.cid}`,
          );

          // 9b. WI #117: Downgrade and same-version substitution are rejected without writes
          const downgradeIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "upgrade",
                "console",
                "--version",
                "0.1.0",
                "--manifest-file",
                manifestPath,
                "--yes",
              ],
              downgradeIo.io,
              process.env,
            ),
          ).toBe(1);
          const sameVerSubIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "upgrade",
                "console",
                "--version",
                "0.2.0",
                "--manifest-file",
                sameVersionSubManifestPath,
                "--yes",
              ],
              sameVerSubIo.io,
              process.env,
            ),
          ).toBe(1);

          // 10. Doctor now detects binding drift on SCHEMA_B, while keeping ready=true and exit 0
          const driftDocIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "doctor"],
              driftDocIo.io,
              process.env,
            ),
          ).toBe(0);
          const driftDoc = JSON.parse(driftDocIo.stdout.join("")) as {
            readonly ready: boolean;
            readonly systemApps?: {
              readonly apps: ReadonlyArray<{
                readonly name: string;
                readonly status: string;
                readonly receiptCid: string | null;
                readonly bindings: ReadonlyArray<{
                  readonly route: string;
                  readonly state: string;
                }>;
              }>;
            };
          };
          expect(driftDoc.ready).toBe(true);
          const consoleDrift = driftDoc.systemApps?.apps.find(
            (a) => a.name === "console",
          );
          expect(consoleDrift?.status).toBe("warning");
          expect(consoleDrift?.receiptCid).toBe(carV2.cid);
          expect(
            driftDoc.systemApps?.apps.find((app) => app.name === "another-app"),
          ).toMatchObject({ status: "missing", receiptCid: carV1.cid });
          expect(
            consoleDrift?.bindings.some((b) => b.state === "other-app"),
          ).toBe(true);

          // 11. WI #114 & WI #115: Offline rollback requires --receipt, rejects CAS conflict, and separates proven-addition cleanup
          fetchSpy.mockImplementation(async (input, init) => {
            const url = fetchInputUrl(input);
            if (url.startsWith("https://")) {
              throw new Error("Network must not be called during rollback");
            }
            return origFetch(input, init);
          });

          // 11a. Missing --receipt is rejected
          const noReceiptIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "rollback",
                "console",
                "--yes",
              ],
              noReceiptIo.io,
              process.env,
            ),
          ).toBe(2);

          // 11b. WI #114 CAS conflict: if /ipab/apps/console was changed to C (carOther.cid), rollback with receipt (expecting B) MUST fail with CONFLICT (exit 3) and NEVER overwrite C
          const tamperIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "set",
                "console",
                carOther.cid,
                "--replace",
              ],
              tamperIo.io,
              process.env,
            ),
          ).toBe(0);
          const conflictRollbackIo = createMemoryIO();
          const beforeCasConflict = await readTreeHead();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "rollback",
                "console",
                "--receipt",
                upgradeReceiptId,
                "--apply-bindings",
                "--yes",
              ],
              conflictRollbackIo.io,
              process.env,
            ),
          ).toBe(3);
          expect(await readTreeHead()).toBe(beforeCasConflict);

          // Restore /ipab/apps/console back to B (carV2.cid) so rollback can proceed
          const restoreBIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "set",
                "console",
                carV2.cid,
                "--replace",
              ],
              restoreBIo.io,
              process.env,
            ),
          ).toBe(0);

          // 11c. Rollback with --receipt (without --cleanup-added-bindings):
          //      switches SCHEMA_A, SCHEMA_C, and fallback back B -> A, preserves SCHEMA_B (other-app),
          //      keeps proven null->B addition SCHEMA_D and emits explicit CAS rm command!
          const rollbackIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "rollback",
                "console",
                "--receipt",
                upgradeReceiptId,
                "--apply-bindings",
                "--yes",
              ],
              rollbackIo.io,
              process.env,
            ),
          ).toBe(0);
          const rollbackJson = JSON.parse(rollbackIo.stdout.join("")) as {
            readonly operation: string;
            readonly items: ReadonlyArray<{
              readonly status: string;
              readonly targetVersion: string;
              readonly targetCid: string;
              readonly effectiveRoutes: ReadonlyArray<{
                readonly route: string;
                readonly effectiveAppCid: string | null;
              }>;
              readonly nextCommands: readonly string[];
            }>;
          };
          expect(rollbackJson.operation).toBe("rollback");
          const rbItem = rollbackJson.items[0]!;
          expect(rbItem.status).toBe("applied");
          expect(rbItem).toHaveProperty("workbenchScope", scope);
          expect(rbItem).not.toHaveProperty("swarmScope");
          expect(rbItem.targetVersion).toBe("0.1.0");
          expect(rbItem.targetCid).toBe(carV1.cid);
          expect(
            rbItem.effectiveRoutes.find(
              (r) => r.route === `schema(${SCHEMA_A})`,
            )?.effectiveAppCid,
          ).toBe(carV1.cid);
          expect(
            rbItem.effectiveRoutes.find(
              (r) => r.route === `schema(${SCHEMA_C})`,
            )?.effectiveAppCid,
          ).toBe(carV1.cid);
          expect(
            rbItem.effectiveRoutes.find((r) => r.route === "fallback")
              ?.effectiveAppCid,
          ).toBe(carV1.cid);
          // SCHEMA_D (proven null -> B) was kept by default and has explicit rm --expect command
          expect(
            rbItem.effectiveRoutes.find(
              (r) => r.route === `schema(${SCHEMA_D})`,
            )?.effectiveAppCid,
          ).toBe(carV2.cid);
          expect(rbItem.nextCommands).toContain(
            `ipab binding rm ${SCHEMA_D} --expect ${carV2.cid}`,
          );

          // Doctor after rollback reports console back to ok
          const postRollbackDocIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "doctor"],
              postRollbackDocIo.io,
              process.env,
            ),
          ).toBe(0);
          const postRollbackDoc = JSON.parse(
            postRollbackDocIo.stdout.join(""),
          ) as {
            readonly ready: boolean;
            readonly systemApps?: {
              readonly apps: ReadonlyArray<{
                readonly name: string;
                readonly status: string;
                readonly version: string | null;
                readonly bindings: ReadonlyArray<{ readonly state: string }>;
              }>;
            };
          };
          expect(postRollbackDoc.ready).toBe(true);
          const consoleAfterRollback = postRollbackDoc.systemApps?.apps.find(
            (a) => a.name === "console",
          );
          expect(consoleAfterRollback?.version).toBe("0.1.0");
          expect(
            consoleAfterRollback?.bindings.every((b) => b.state === "bound"),
          ).toBe(true);
        } finally {
          fetchSpy.mockRestore();
          await host.stop();
        }

        // 12. With host stopped, doctor still runs cleanly and reports systemApps skipped
        const stoppedDocIo = createMemoryIO();
        const stoppedCode = await runCli(
          ["--state-dir", stateDir, "--json", "doctor"],
          stoppedDocIo.io,
          process.env,
        );
        expect(stoppedCode).toBe(1);
        const stoppedDoc = JSON.parse(stoppedDocIo.stdout.join("")) as {
          readonly systemApps?: {
            readonly status: string;
            readonly reason?: string;
          };
        };
        expect(stoppedDoc.systemApps?.status).toBe("skipped");

        await rm(workDir, { recursive: true, force: true });
      },
    );

    it(
      "WI #120 regression: upgrade executes strictly confirmed binding plan with original CAS and reports concurrent delete/replace drift as conflict",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-sysapp-wi120-e2e-"),
        );
        const stateDir = path.join(workDir, "state");

        const trustInitIo = createMemoryIO();
        expect(
          await runCli(
            ["--state-dir", stateDir, "--json", "trust", "init"],
            trustInitIo.io,
            process.env,
          ),
        ).toBe(0);
        const trustInit = JSON.parse(trustInitIo.stdout.join("")) as {
          readonly trustRoot: string;
        };

        const host = new L1Host({
          stateDir,
          trustRoot: trustInit.trustRoot,
          initTrust: true,
        });
        await host.start();
        const originalFetch = globalThis.fetch.bind(globalThis);
        const carByUrl = new Map<string, Uint8Array>();
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation((input, init) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            if (!url.startsWith("https://")) {
              return originalFetch(input, init);
            }
            const car = carByUrl.get(url);
            if (car) {
              return Promise.resolve(
                new Response(Buffer.from(car), {
                  status: 200,
                  headers: { "content-type": "application/octet-stream" },
                }),
              );
            }
            return Promise.resolve(new Response("not found", { status: 404 }));
          });

        try {
          const enrollIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "trust", "enroll"],
              enrollIo.io,
              process.env,
            ),
          ).toBe(0);

          const carV1 = await buildSystemAppCar({
            name: "console",
            version: "0.1.0",
            kernelAbi: "^1.0.0",
            bindings: [
              { kind: "schema", schemaCid: SCHEMA_A },
              { kind: "schema", schemaCid: SCHEMA_B },
            ],
            marker: "v1-wi120",
          });
          const carV2 = await buildSystemAppCar({
            name: "console",
            version: "0.2.0",
            kernelAbi: "^1.0.0",
            bindings: [
              { kind: "schema", schemaCid: SCHEMA_A },
              { kind: "schema", schemaCid: SCHEMA_B },
            ],
            marker: "v2-wi120",
          });
          const carOther = await buildSystemAppCar({
            name: "other-app",
            version: "1.0.0",
            kernelAbi: "^1.0.0",
            bindings: [],
            marker: "other-wi120",
          });

          const v1Url = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}v0.1.0/console-0.1.0.car`;
          const v2Url = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}v0.2.0/console-0.2.0.car`;
          carByUrl.set(v1Url, carV1.bytes);
          carByUrl.set(v2Url, carV2.bytes);

          const manifestPath = path.join(workDir, "release-manifest.json");
          await writeFile(
            manifestPath,
            JSON.stringify({
              format: 1,
              generatedAt: "2026-12-25T00:00:00.000Z",
              apps: {
                console: [
                  {
                    version: "0.1.0",
                    cid: carV1.cid,
                    sha256: carV1.sha256,
                    url: v1Url,
                    kernelAbi: "^1.0.0",
                    bindings: [
                      { kind: "schema", schemaCid: SCHEMA_A },
                      { kind: "schema", schemaCid: SCHEMA_B },
                    ],
                  },
                  {
                    version: "0.2.0",
                    cid: carV2.cid,
                    sha256: carV2.sha256,
                    url: v2Url,
                    kernelAbi: "^1.0.0",
                    bindings: [
                      { kind: "schema", schemaCid: SCHEMA_A },
                      { kind: "schema", schemaCid: SCHEMA_B },
                    ],
                  },
                ],
              },
            }),
          );

          // Install v0.1.0 with bindings SCHEMA_A -> A and SCHEMA_B -> A.
          const installIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "install",
                "console",
                "--version",
                "0.1.0",
                "--manifest-file",
                manifestPath,
                "--apply-bindings",
                "--yes",
              ],
              installIo.io,
              process.env,
            ),
          ).toBe(0);

          // Register other-app (C) so we can concurrently point SCHEMA_B -> C.
          const otherCarPath = path.join(workDir, "other-app.car");
          await writeFile(otherCarPath, carOther.bytes);
          const otherSetIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "set",
                "other-app",
                otherCarPath,
              ],
              otherSetIo.io,
              process.env,
            ),
          ).toBe(0);

          // Upgrade v0.1.0 -> v0.2.0 interactively with --force-bindings.
          // During confirmation of the previewed switch (SCHEMA_A: A -> B, SCHEMA_B: A -> B),
          // concurrently delete SCHEMA_A and replace SCHEMA_B with C.
          const upgradeStdout: string[] = [];
          const upgradeStderr: string[] = [];
          let confirmCalls = 0;
          const interactiveIo: IO = {
            out: (text: string) => upgradeStdout.push(text),
            err: (text: string) => upgradeStderr.push(text),
            tty: true,
            stdoutIsTty: false,
            confirm: async () => {
              confirmCalls += 1;
              const rmIo = createMemoryIO();
              expect(
                await runCli(
                  [
                    "--state-dir",
                    stateDir,
                    "--json",
                    "binding",
                    "rm",
                    SCHEMA_A,
                  ],
                  rmIo.io,
                  process.env,
                ),
              ).toBe(0);
              const replaceIo = createMemoryIO();
              expect(
                await runCli(
                  [
                    "--state-dir",
                    stateDir,
                    "--json",
                    "binding",
                    "set",
                    SCHEMA_B,
                    carOther.cid,
                    "--replace",
                  ],
                  replaceIo.io,
                  process.env,
                ),
              ).toBe(0);
              return true;
            },
          };

          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "app",
                "upgrade",
                "console",
                "--manifest-file",
                manifestPath,
                "--force-bindings",
              ],
              interactiveIo,
              process.env,
            ),
          ).toBe(0);

          expect(confirmCalls).toBe(1);
          const upgradeText = upgradeStdout.join("\n");
          expect(upgradeText).toContain("partial");
          expect(upgradeText).toContain("conflict");

          const receipts = await listSystemAppReceipts(stateDir);
          const latestReceipt = receipts[0]!;
          expect(latestReceipt.operation).toBe("upgrade");
          expect(latestReceipt.status).toBe("partial");
          expect(latestReceipt.to.cid).toBe(carV2.cid);

          const appliedA = latestReceipt.bindingTransitions.find(
            (b) => b.route === `schema(${SCHEMA_A})`,
          );
          expect(appliedA).toMatchObject({
            action: "switch-same-app",
            outcome: "conflict",
            expected: carV1.cid,
            target: carV2.cid,
            observedAfter: null,
          });

          const appliedB = latestReceipt.bindingTransitions.find(
            (b) => b.route === `schema(${SCHEMA_B})`,
          );
          expect(appliedB).toMatchObject({
            action: "switch-same-app",
            outcome: "conflict",
            expected: carV1.cid,
            target: carV2.cid,
            observedAfter: carOther.cid,
          });

          // Verify live Host bindings were NOT mutated: SCHEMA_A stays deleted and SCHEMA_B stays C.
          const listIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "binding", "list"],
              listIo.io,
              process.env,
            ),
          ).toBe(0);
          const liveBindings = (
            JSON.parse(listIo.stdout.join("")) as {
              readonly bindings: ReadonlyArray<{
                readonly schemaCid: string;
                readonly appCid: string;
              }>;
            }
          ).bindings;
          expect(
            liveBindings.find((b) => b.schemaCid === SCHEMA_A),
          ).toBeUndefined();
          expect(
            liveBindings.find((b) => b.schemaCid === SCHEMA_B)?.appCid,
          ).toBe(carOther.cid);
        } finally {
          fetchSpy.mockRestore();
          await host.stop();
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );

    it(
      "WI #121 regression: offline doctor keeps registered official System Apps without resources/system-app.json or receipt visible with unknown compatibility while filtering third-party apps",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-sysapp-wi121-e2e-"),
        );
        const stateDir = path.join(workDir, "state");

        const trustInitIo = createMemoryIO();
        expect(
          await runCli(
            ["--state-dir", stateDir, "--json", "trust", "init"],
            trustInitIo.io,
            process.env,
          ),
        ).toBe(0);
        const trustInit = JSON.parse(trustInitIo.stdout.join("")) as {
          readonly trustRoot: string;
        };

        const host = new L1Host({
          stateDir,
          trustRoot: trustInit.trustRoot,
          initTrust: true,
        });
        await host.start();
        const originalFetch = globalThis.fetch.bind(globalThis);
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation((input, init) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            if (!url.startsWith("https://")) {
              return originalFetch(input, init);
            }
            return Promise.reject(
              new Error(
                `Unexpected network call during offline doctor: ${url}`,
              ),
            );
          });

        try {
          const enrollIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "trust", "enroll"],
              enrollIo.io,
              process.env,
            ),
          ).toBe(0);

          const legacyConsoleCar = await buildSystemAppCar({
            name: "system-console",
            version: "0.0.1",
            kernelAbi: "^1.0.0",
            bindings: [],
            marker: "legacy-console-no-manifest",
            omitSystemAppManifest: true,
          });
          const thirdPartyCar = await buildSystemAppCar({
            name: "third-party-tool",
            version: "1.0.0",
            kernelAbi: "^1.0.0",
            bindings: [],
            marker: "third-party-no-manifest",
            omitSystemAppManifest: true,
          });

          const legacyConsolePath = path.join(workDir, "legacy-console.car");
          const thirdPartyPath = path.join(workDir, "third-party-tool.car");
          await writeFile(legacyConsolePath, legacyConsoleCar.bytes);
          await writeFile(thirdPartyPath, thirdPartyCar.bytes);

          // Register both directly via `ipab app set` (no lifecycle receipt, no resources/system-app.json).
          const setConsoleIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "set",
                "system-console",
                legacyConsolePath,
              ],
              setConsoleIo.io,
              process.env,
            ),
          ).toBe(0);

          const setThirdPartyIo = createMemoryIO();
          expect(
            await runCli(
              [
                "--state-dir",
                stateDir,
                "--json",
                "app",
                "set",
                "third-party-tool",
                thirdPartyPath,
              ],
              setThirdPartyIo.io,
              process.env,
            ),
          ).toBe(0);

          // Offline doctor --json must keep `system-console` visible with unknown compatibility
          // and must still omit `third-party-tool`.
          const docJsonIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "--json", "doctor"],
              docJsonIo.io,
              process.env,
            ),
          ).toBe(0);

          const docJson = JSON.parse(docJsonIo.stdout.join("")) as {
            readonly ready: boolean;
            readonly systemApps?: {
              readonly status: string;
              readonly apps: ReadonlyArray<{
                readonly name: string;
                readonly status: string;
                readonly cid: string | null;
                readonly version: string | null;
                readonly receiptVersion: string | null;
                readonly receiptCid: string | null;
                readonly compatibility: { readonly compatible: boolean } | null;
                readonly issues: readonly string[];
                readonly suggestedCommands: readonly string[];
              }>;
            };
          };
          expect(docJson.ready).toBe(true);
          expect(docJson.systemApps?.status).toBe("ok");

          const consoleItem = docJson.systemApps?.apps.find(
            (a) => a.name === "system-console",
          );
          expect(consoleItem).toBeDefined();
          expect(consoleItem?.status).toBe("warning");
          expect(consoleItem?.cid).toBe(legacyConsoleCar.cid);
          expect(consoleItem?.version).toBeNull();
          expect(consoleItem?.receiptVersion).toBeNull();
          expect(consoleItem?.receiptCid).toBeNull();
          expect(consoleItem?.compatibility).toBeNull();
          expect(
            consoleItem?.issues.some(
              (i) =>
                i.includes("resources/system-app.json") &&
                i.toLowerCase().includes("unknown"),
            ),
          ).toBe(true);
          expect(consoleItem?.suggestedCommands).toContain(
            "ipab app inspect system-console",
          );
          expect(consoleItem?.suggestedCommands).toContain(
            "ipab app upgrade system-console --check",
          );

          // Ordinary third-party app without declaration or receipt remains filtered out.
          expect(
            docJson.systemApps?.apps.find((a) => a.name === "third-party-tool"),
          ).toBeUndefined();

          // Offline doctor --fix prints actionable guidance without network calls.
          const docFixIo = createMemoryIO();
          expect(
            await runCli(
              ["--state-dir", stateDir, "doctor", "--fix"],
              docFixIo.io,
              process.env,
            ),
          ).toBe(0);
          const docFixText = docFixIo.stdout.join("\n");
          expect(docFixText).toContain("[WARNING] system-console (unknown");
          expect(docFixText).toContain("ipab app inspect system-console");
          expect(docFixText).toContain(
            "ipab app upgrade system-console --check",
          );
          expect(docFixText).not.toContain("third-party-tool");
        } finally {
          fetchSpy.mockRestore();
          await host.stop();
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );
  },
);

describe("doctor-system-apps unit formatting", { tags: ["unit"] }, () => {
  it("explains receipt scope in rollback help without mentioning Swarm", async () => {
    const help = createMemoryIO();
    expect(await runCli(["app", "rollback", "--help"], help.io, {})).toBe(0);
    const output = help.stdout.join("\n");
    expect(output).toContain("this device, workbench state, and App");
    expect(output).not.toMatch(/swarm/i);
  });

  it("formats skipped, empty, and all per-app statuses clearly", () => {
    expect(
      formatDoctorSystemAppsText({
        status: "skipped",
        offlineOnly: true,
        informational: true,
        reason: "Host is not running.",
        hostEnvironment: null,
        apps: [],
      }),
    ).toContain("Host is not running.");

    expect(
      formatDoctorSystemAppsText({
        status: "ok",
        offlineOnly: true,
        informational: true,
        hostEnvironment: {
          kernelVersion: "1.0.0",
          kernelAbiVersion: "1",
          l1ApiVersion: "1.0.0",
        },
        apps: [],
      }),
    ).toContain("(none installed)");

    const text = formatDoctorSystemAppsText({
      status: "ok",
      offlineOnly: true,
      informational: true,
      hostEnvironment: {
        kernelVersion: "1.0.0",
        kernelAbiVersion: "1",
        l1ApiVersion: "1.0.0",
      },
      apps: [
        {
          name: "console",
          status: "ok",
          cid: SCHEMA_A,
          version: "0.1.0",
          receiptVersion: "0.1.0",
          receiptCid: SCHEMA_A,
          retainedCarPresent: true,
          compatibility: { compatible: true, reasons: [] },
          bindings: [
            { route: "fallback", state: "bound", currentAppCid: SCHEMA_A },
          ],
          trustDecision: "trusted",
          issues: [],
          suggestedCommands: [],
        },
        {
          name: "editor",
          status: "warning",
          cid: SCHEMA_B,
          version: "0.2.0",
          receiptVersion: "0.1.0",
          receiptCid: SCHEMA_A,
          retainedCarPresent: false,
          compatibility: { compatible: true, reasons: [] },
          bindings: [
            { route: "fallback", state: "other-app", currentAppCid: SCHEMA_A },
          ],
          trustDecision: "untrusted",
          issues: ["binding drift"],
          suggestedCommands: ["ipab app upgrade editor --apply-bindings"],
        },
        {
          name: "legacy",
          status: "incompatible",
          cid: SCHEMA_A,
          version: "0.0.1",
          receiptVersion: null,
          receiptCid: null,
          retainedCarPresent: null,
          compatibility: { compatible: false, reasons: ["kernelAbi mismatch"] },
          bindings: [],
          trustDecision: null,
          issues: ["kernelAbi mismatch"],
          suggestedCommands: ["ipab app upgrade legacy"],
        },
        {
          name: "gone",
          status: "missing",
          cid: null,
          version: null,
          receiptVersion: "0.1.0",
          receiptCid: SCHEMA_A,
          retainedCarPresent: true,
          compatibility: null,
          bindings: [],
          trustDecision: null,
          issues: ["not registered in ipab/apps/gone"],
          suggestedCommands: ["ipab app install gone"],
        },
      ],
    });
    expect(text).toContain("console");
    expect(text).toContain("editor");
    expect(text).toContain("legacy");
    expect(text).toContain("gone");
  });

  it("returns status=skipped gracefully on non-existent stateDir", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ipab-doc-sysapp-empty-"));
    try {
      const report = await checkDoctorSystemApps({ stateDir: dir });
      expect(report.status).toBe("skipped");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
