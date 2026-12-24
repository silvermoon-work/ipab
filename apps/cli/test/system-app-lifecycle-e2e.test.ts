import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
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
  type SystemAppBinding,
} from "../src/system-app-manifest.js";
import {
  listSystemAppReceipts,
  type SystemAppReceipt,
} from "../src/system-app-lifecycle.js";

const SCHEMA_A = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const SCHEMA_B = "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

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

  const encoded = await encodeBundleCar(
    memoryTree(
      new Map([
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
        [
          ".bundle-type.yaml",
          new TextEncoder().encode(JSON.stringify(appSchema)),
        ],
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
        [
          "resources/system-app.json",
          new TextEncoder().encode(JSON.stringify(systemAppManifest, null, 2)),
        ],
      ]),
    ),
  );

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
          };
          expect(statusJson.l1ApiVersion).toBe("1.0.0");
          const compatKernelAbi = "^1.0.0";
          const incompatKernelAbi = "^99.0.0";

          // 3. Build v0.1.0, v0.2.0, and an incompatible v2.0.0 CAR
          const v1Bindings: SystemAppBinding[] = [
            { kind: "schema", schemaCid: SCHEMA_A },
            { kind: "fallback" },
          ];
          const v2Bindings: SystemAppBinding[] = [
            { kind: "schema", schemaCid: SCHEMA_A },
            { kind: "schema", schemaCid: SCHEMA_B },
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
          const carOther = await buildSystemAppCar({
            name: "other-app",
            version: "0.1.0",
            kernelAbi: compatKernelAbi,
            bindings: [],
            marker: "other",
          });

          const urlV1 = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.1.0/console.car`;
          const urlV2 = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.2.0/console.car`;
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
            [urlBadHash, carV1.bytes],
          ]);

          const fetchInputUrl = (input: Parameters<typeof fetch>[0]): string =>
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;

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
            }>;
          };
          expect(installJson.items[0]?.status).toBe("applied");
          expect(installJson.items[0]?.targetCid).toBe(carV1.cid);

          const receiptsAfterInstall = await listSystemAppReceipts(stateDir);
          expect(receiptsAfterInstall).toHaveLength(1);
          const firstReceipt: SystemAppReceipt = receiptsAfterInstall[0]!;
          expect(firstReceipt.current.version).toBe("0.1.0");
          expect(firstReceipt.current.cid).toBe(carV1.cid);
          expect((await stat(firstReceipt.current.carPath)).isFile()).toBe(
            true,
          );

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

          // 9. Upgrade v0.1.0 -> v0.2.0 (also test binding conflict handling by pre-binding SCHEMA_B to other-app)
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

          // Upgrade without --force-bindings: succeeds, updates SCHEMA_A, removes fallback, leaves SCHEMA_B conflicted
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
              readonly bindingsPlan: ReadonlyArray<{
                readonly action: string;
                readonly willApply: boolean;
              }>;
            }>;
          };
          expect(upgradeJson.items[0]?.status).toBe("applied");
          expect(upgradeJson.items[0]?.targetVersion).toBe("0.2.0");
          expect(upgradeJson.items[0]?.targetCid).toBe(carV2.cid);
          expect(
            upgradeJson.items[0]?.bindingsPlan.some(
              (b) => b.action === "conflict-other-app" && !b.willApply,
            ),
          ).toBe(true);
          expect(
            upgradeJson.items[0]?.bindingsPlan.some(
              (b) => b.action === "remove-owned" && b.willApply,
            ),
          ).toBe(true);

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
          expect(
            consoleDrift?.bindings.some((b) => b.state === "other-app"),
          ).toBe(true);

          // 11. Offline rollback v0.2.0 -> v0.1.0: external HTTPS fetch MUST NOT be called
          fetchSpy.mockImplementation(async (input, init) => {
            const url = fetchInputUrl(input);
            if (url.startsWith("https://")) {
              throw new Error("Network must not be called during rollback");
            }
            return origFetch(input, init);
          });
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
                "--to",
                "0.1.0",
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
            }>;
          };
          expect(rollbackJson.operation).toBe("rollback");
          expect(rollbackJson.items[0]?.status).toBe("applied");
          expect(rollbackJson.items[0]?.targetVersion).toBe("0.1.0");
          expect(rollbackJson.items[0]?.targetCid).toBe(carV1.cid);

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
  },
);

describe("doctor-system-apps unit formatting", { tags: ["unit"] }, () => {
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
