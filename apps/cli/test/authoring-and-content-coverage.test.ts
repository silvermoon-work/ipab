import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import {
  buildBundle,
  inspectBundle,
  outputAvailable,
} from "../src/authoring.js";
import { BUILTIN_NODE_APP_SCHEMA_URI } from "../src/builtin-uri.js";
import { runCli, type IO } from "../src/cli.js";
import {
  bundleImportKernel,
  fsCat,
  fsGet,
  fsLs,
  fsRm,
  fsSet,
  fsStat,
  parseKernelTarget,
} from "../src/kernel-content.js";
import { runL1McpStdio } from "../src/l1-mcp.js";
import type { WorkbenchClient } from "../src/workbench-client.js";

const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const SAMPLE_CID_2 =
  "bafybeihx23ygecz5n4nkyu7xaw5m7zsi32iiyefrgvau2ygvwknetn26pa";
const SAMPLE_SCHEMA_CID =
  "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

function createTestIO() {
  const out: string[] = [];
  const err: string[] = [];
  const io: IO = {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    tty: false,
    stdoutIsTty: false,
    confirm: () => Promise.resolve(true),
  };
  return { io, out, err };
}

async function createSampleBundleDir(root: string): Promise<string> {
  const bundleDir = path.join(root, "sample-bundle");
  await mkdir(bundleDir, { recursive: true });
  await writeFile(
    path.join(bundleDir, ".bundle.yaml"),
    [
      "title: Sample Bundle",
      "description: A test bundle",
      "entry: index.txt",
      "type: .bundle-type.yaml",
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    path.join(bundleDir, ".bundle-type.yaml"),
    "contentType: text/plain\n",
    "utf8",
  );
  await writeFile(path.join(bundleDir, "index.txt"), "hello bundle\n", "utf8");
  return bundleDir;
}

describe(
  "Authoring, kernel-content, CLI branch & MCP error coverage",
  { tags: ["unit"] },
  () => {
    it("covers authoring.ts buildBundle, inspectBundle, outputAvailable and CLI bundle commands", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-auth-cov-"));
      try {
        const bundleDir = await createSampleBundleDir(root);
        const schemaFile = path.join(bundleDir, ".bundle-type.yaml");
        const carOut = path.join(root, "out", "demo.car");

        // inspectBundle on directory
        const dirInfo = await inspectBundle(bundleDir);
        expect(dirInfo.kind).toBe("content-bundle");
        expect(dirInfo.sourceKind).toBe("directory");
        expect(dirInfo.manifest?.title).toBe("Sample Bundle");

        // inspectBundle on builtin schema URI
        const builtinInfo = await inspectBundle(BUILTIN_NODE_APP_SCHEMA_URI);
        expect(builtinInfo.kind).toBe("bundle-schema");

        // buildBundle directory -> CAR
        const built = await buildBundle(bundleDir, { output: carOut });
        expect(built.kind).toBe("content-bundle");
        expect(built.bytes).toBeGreaterThan(0);

        // Existing output without --replace fails; with --replace succeeds
        await expect(
          buildBundle(bundleDir, { output: carOut }),
        ).rejects.toThrow(/already exists/);
        const rebuilt = await buildBundle(bundleDir, {
          output: carOut,
          replace: true,
        });
        expect(rebuilt.cid).toBe(built.cid);

        // Output overwriting protected file fails even with --replace
        await expect(
          buildBundle(bundleDir, {
            output: path.join(bundleDir, ".bundle.yaml"),
            replace: true,
          }),
        ).rejects.toThrow(/cannot overwrite/i);

        // Non-directory without schemaOnly fails
        await expect(buildBundle(schemaFile)).rejects.toThrow(/folder/);

        // schemaOnly build on schema file
        const schemaOut = path.join(root, "out", "schema.car");
        const builtSchema = await buildBundle(schemaFile, {
          schemaOnly: true,
          output: schemaOut,
        });
        expect(builtSchema.kind).toBe("bundle-schema");

        // inspectBundle on CAR file & schema CAR file & schema definition file
        const carInfo = await inspectBundle(carOut);
        expect(carInfo.kind).toBe("content-bundle");
        expect(carInfo.sourceKind).toBe("car");
        const schemaCarInfo = await inspectBundle(schemaOut);
        expect(schemaCarInfo.kind).toBe("bundle-schema");
        const schemaFileInfo = await inspectBundle(schemaFile);
        expect(schemaFileInfo.kind).toBe("bundle-schema");

        // outputAvailable rejects directory
        await expect(outputAvailable(bundleDir, true)).rejects.toThrow(
          /not a regular artifact file/,
        );

        // CLI bundle build, bundle inspect (local dir & CAR & remote rejection), bundle import, bundle assemble --no-import & with import
        const mockClient = {
          content: {
            snapshot: vi
              .fn()
              .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
            inspect: vi.fn().mockResolvedValue({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID_2,
              node: { kind: "directory", entries: "3", invalidManifest: false },
            }),
            list: vi.fn().mockResolvedValue({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID_2,
              entries: [],
              next: null,
            }),
            probe: vi.fn().mockImplementation((req: { cids: string[] }) =>
              Promise.resolve({
                states: req.cids.map(() => "missing" as const),
              }),
            ),
            commit: vi.fn(),
          },
          uploadCar: vi
            .fn()
            .mockResolvedValue({ cid: built.cid, protectedUntil: "t" }),
          uploadFile: vi
            .fn()
            .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
          downloadFile: vi.fn(),
          downloadCar: vi.fn(),
        } as unknown as WorkbenchClient;

        const ioBuild = createTestIO();
        expect(
          await runCli(
            [
              "--state-dir",
              root,
              "bundle",
              "build",
              bundleDir,
              "--output",
              path.join(root, "cli-built.car"),
              "--replace",
            ],
            ioBuild.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(0);

        const ioInsp = createTestIO();
        expect(
          await runCli(
            ["--state-dir", root, "bundle", "inspect", carOut],
            ioInsp.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(0);
        expect(ioInsp.out.join("\n")).toContain("Sample Bundle");

        const ioRemoteLocal = createTestIO();
        expect(
          await runCli(
            ["--remote", "lab", "bundle", "inspect", carOut],
            ioRemoteLocal.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(1);

        const ioImp = createTestIO();
        expect(
          await runCli(
            ["--state-dir", root, "bundle", "import", carOut],
            ioImp.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(0);

        // bundleImportKernel when probe says already complete -> skippedComplete: true
        (
          mockClient.content.probe as ReturnType<typeof vi.fn>
        ).mockImplementationOnce((req: { cids: string[] }) => ({
          states: req.cids.map(() => "complete" as const),
        }));
        const skipped = await bundleImportKernel(mockClient, carOut);
        expect(skipped.skippedComplete).toBeGreaterThanOrEqual(1);

        // Recipe for bundle assemble
        const recipePath = path.join(bundleDir, "ipab.build.yaml");
        await writeFile(
          recipePath,
          JSON.stringify({
            version: 1,
            files: [
              { source: "index.txt", target: "index.txt" },
              { source: ".bundle-type.yaml", target: ".bundle-type.yaml" },
            ],
            imports: [],
          }),
          "utf8",
        );

        const ioAsm1 = createTestIO();
        expect(
          await runCli(
            [
              "--state-dir",
              root,
              "bundle",
              "assemble",
              recipePath,
              "--no-import",
              "--output",
              path.join(root, "asm1.car"),
              "--replace",
            ],
            ioAsm1.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(0);

        const ioAsm2 = createTestIO();
        expect(
          await runCli(
            [
              "--state-dir",
              root,
              "bundle",
              "assemble",
              recipePath,
              "--output",
              path.join(root, "asm2.car"),
              "--replace",
            ],
            ioAsm2.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("covers kernel-content fsLs/fsStat/fsCat/fsGet/fsSet/fsRm edge cases and plain directory upload", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-kc-cov-"));
      try {
        // parseKernelTarget edge cases
        expect(() =>
          parseKernelTarget(undefined, { allowRoot: true, allowEmpty: false }),
        ).toThrow();
        expect(() =>
          parseKernelTarget("ipfs://not-a-cid", {
            allowRoot: true,
            allowEmpty: false,
          }),
        ).toThrow();
        expect(
          parseKernelTarget(`ipfs://${SAMPLE_CID}/sub/file.txt`, {
            allowRoot: true,
            allowEmpty: false,
          }),
        ).toEqual({ root: SAMPLE_CID, path: "/sub/file.txt" });

        // Plain directory upload via fsSet & CAR for fsGet directory export
        const plainDir = path.join(root, "plain-dir");
        await mkdir(path.join(plainDir, "nested"), { recursive: true });
        await writeFile(path.join(plainDir, "a.txt"), "aaa", "utf8");
        await writeFile(path.join(plainDir, "nested", "b.txt"), "bbb", "utf8");
        const sampleBundleDir = await createSampleBundleDir(root);
        const sampleCarPath = path.join(root, "export-src.car");
        const builtForExport = await buildBundle(sampleBundleDir, {
          output: sampleCarPath,
        });
        const { readFile } = await import("node:fs/promises");
        const sampleCarBytes = await readFile(sampleCarPath);

        const mockClient = {
          content: {
            snapshot: vi
              .fn()
              .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
            inspect: vi
              .fn()
              .mockImplementation((req: { target: { path: string } }) => {
                if (
                  req.target.path === "/dir" ||
                  req.target.path === "/dir/sub"
                ) {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: {
                      kind: "directory",
                      entries: "2",
                      invalidManifest: false,
                    },
                  });
                }
                return Promise.resolve({
                  rootCid: SAMPLE_CID,
                  cid: SAMPLE_CID_2,
                  node: { kind: "file", size: "3", mediaType: "text/plain" },
                });
              }),
            list: vi
              .fn()
              .mockImplementation((req: { target: { path: string } }) => {
                if (req.target.path === "/dir") {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    entries: [
                      {
                        name: ".hidden",
                        cid: SAMPLE_CID_2,
                        kind: "file",
                        size: "1",
                      },
                      {
                        name: "sub",
                        cid: SAMPLE_CID_2,
                        kind: "directory",
                        size: null,
                      },
                      {
                        name: "vis.txt",
                        cid: SAMPLE_CID_2,
                        kind: "file",
                        size: "3",
                      },
                    ],
                    next: null,
                  });
                }
                return Promise.resolve({
                  rootCid: SAMPLE_CID,
                  cid: SAMPLE_CID_2,
                  entries: [
                    {
                      name: "leaf.txt",
                      cid: SAMPLE_CID_2,
                      kind: "file",
                      size: "3",
                    },
                  ],
                  next: null,
                });
              }),
            probe: vi.fn().mockImplementation((req: { cids: string[] }) =>
              Promise.resolve({
                states: req.cids.map(() => "missing" as const),
              }),
            ),
            commit: vi.fn().mockResolvedValue({
              previousHead: SAMPLE_CID,
              headCid: SAMPLE_CID_2,
              cursor: "b:2",
            }),
          },
          uploadCar: vi
            .fn()
            .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
          uploadFile: vi
            .fn()
            .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
          downloadFile: vi.fn().mockImplementation(() =>
            Promise.resolve({
              status: 200,
              rootCid: SAMPLE_CID,
              nodeCid: SAMPLE_CID_2,
              etag: '"e"',
              acceptRanges: "bytes",
              contentLength: 3,
              contentRange: null,
              stream: Readable.from([Buffer.from("abc")]),
            }),
          ),
          downloadCar: vi.fn().mockImplementation(() =>
            Promise.resolve({
              rootCid: builtForExport.cid,
              nodeCid: builtForExport.cid,
              stream: Readable.from([sampleCarBytes]),
            }),
          ),
        } as unknown as WorkbenchClient;

        // fsLs filters hidden by default and recurses subdirectories
        const lsRec = await fsLs(
          mockClient,
          { root: null, path: "/dir" },
          { all: false, recursive: true },
        );
        expect(lsRec.entries.map((e) => e.path)).toContain("sub/leaf.txt");
        expect(lsRec.entries.some((e) => e.name === ".hidden")).toBe(false);

        const lsAll = await fsLs(
          mockClient,
          { root: null, path: "/dir" },
          { all: true, recursive: false },
        );
        expect(lsAll.entries.some((e) => e.name === ".hidden")).toBe(true);

        // fsStat on directory
        const stDir = await fsStat(mockClient, { root: null, path: "/dir" });
        expect(stDir.kind).toBe("directory");

        // fsCat with offset & bytes
        const catRes = await fsCat(
          mockClient,
          { root: null, path: "/dir/vis.txt" },
          { offset: 0, bytes: 3 },
        );
        expect(Buffer.from(catRes.bytes).toString("utf8")).toBe("abc");

        // fsGet directory export
        (
          mockClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValueOnce({
          rootCid: builtForExport.cid,
          cid: builtForExport.cid,
          node: { kind: "directory", entries: "3", invalidManifest: false },
        });
        const exportDir = path.join(root, "exported");
        const getDirRes = await fsGet(
          mockClient,
          { root: null, path: "/dir" },
          { output: exportDir },
        );
        expect(getDirRes.kind).toBe("directory");
        expect(getDirRes.filesWritten).toBeGreaterThanOrEqual(2);

        // fsSet plain directory + CID binding + fsRm with expectedHead
        const setDirRes = await fsSet(mockClient, "/uploaded-dir", plainDir, {
          replace: true,
        });
        expect(setDirRes.cid).toBe(SAMPLE_CID_2);

        const setCidRes = await fsSet(mockClient, "/cid-link", SAMPLE_CID_2, {
          expectedHead: SAMPLE_CID,
          expect: SAMPLE_CID,
        });
        expect(setCidRes.cid).toBe(SAMPLE_CID_2);

        const rmRes = await fsRm(mockClient, "/cid-link", {
          expect: SAMPLE_CID_2,
          expectedHead: SAMPLE_CID,
        });
        expect(rmRes.headCid).toBe(SAMPLE_CID_2);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("covers CLI empty-state and optional-flag branches for fs, catalog, and session commands", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-cli-br-"));
      try {
        const emptyClient = {
          hostStatus: vi.fn().mockResolvedValue({
            stateDir: dir,
            stateHash: "h",
            endpoint: "mock",
            workbenchRunId: "wb",
            deviceId: "dev",
            kernel: null,
            watchdog: { state: "stopped", restartCount: 1, lastError: "err" },
            trustUnavailable: true,
            shutdownFence: true,
            gateway: {
              enabled: true,
              state: "unavailable",
              reason: "PORT_REQUIRED",
              listening: false,
            },
          }),
          hostShutdown: vi.fn().mockResolvedValue({ stopping: true }),
          serviceList: vi.fn().mockResolvedValue({ services: [] }),
          serviceInspect: vi.fn().mockResolvedValue({
            service: {
              serviceId: "s1",
              appCid: SAMPLE_CID,
              argvTemplate: [],
              restartPolicy: "on-failure",
              contractVersion: "1",
              enabled: false,
              desired: "stopped",
              configRevision: 1,
            },
            runtime: {
              serviceId: "s1",
              status: "stopped",
              runGeneration: 0,
              consecutiveFailures: 0,
              nextRetryAt: null,
              lastError: null,
            },
            activeRun: null,
            activeGrant: null,
          }),
          activityList: vi.fn().mockResolvedValue({ activities: [] }),
          noteGet: vi.fn().mockResolvedValue({
            activityId: "a1",
            version: 0,
            text: null,
            author: null,
            updatedAt: null,
          }),
          noteHistory: vi.fn().mockResolvedValue({ entries: [] }),
          content: {
            snapshot: vi
              .fn()
              .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
            inspect: vi.fn().mockResolvedValue({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID_2,
              node: { kind: "directory", entries: "0", invalidManifest: false },
            }),
            list: vi.fn().mockResolvedValue({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID_2,
              entries: [],
              next: null,
            }),
            probe: vi.fn().mockResolvedValue({ items: [] }),
            commit: vi.fn().mockResolvedValue({
              previousHead: SAMPLE_CID,
              headCid: SAMPLE_CID_2,
              cursor: "b:2",
            }),
          },
          uploadFile: vi.fn(),
          uploadCar: vi.fn(),
          downloadFile: vi.fn(),
          downloadCar: vi.fn(),
        } as unknown as WorkbenchClient;

        for (const cmd of [
          ["host", "status"],
          ["fs", "ls", "/"],
          ["app", "list"],
          ["binding", "list"],
          ["binding", "resolve", SAMPLE_SCHEMA_CID],
          ["service", "list"],
          ["service", "inspect", "s1"],
          ["session", "list"],
          ["session", "note", "get", "a1"],
          ["session", "note", "history", "a1"],
        ]) {
          const io = createTestIO();
          const code = await runCli(
            ["--state-dir", dir, ...cmd],
            io.io,
            {},
            { workbenchClient: emptyClient },
          );
          expect(code, `cmd: ${cmd.join(" ")} err: ${io.err.join("")}`).toBe(0);
        }

        // Invalid numeric option values in session commands
        for (const badCmd of [
          ["session", "attach", "a1", "--lease-ttl-ms", "0"],
          ["session", "logs", "a1", "--limit", "-5"],
          ["session", "request", "a1", "hi", "--timeout", "abc"],
        ]) {
          const io = createTestIO();
          const code = await runCli(
            ["--state-dir", dir, ...badCmd],
            io.io,
            {},
            { workbenchClient: emptyClient },
          );
          expect(code).toBe(2);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers l1-mcp.ts error handler & close timeout branches", async () => {
      const [, serverTransport] = InMemoryTransport.createLinkedPair();
      const prevErr = vi.fn();
      serverTransport.onerror = prevErr;

      const fakeClient = {} as WorkbenchClient;
      const runPromise = runL1McpStdio({
        target: { kind: "local", stateDir: "/tmp/unused" },
        transport: serverTransport,
        closeTimeoutMs: 25,
        withWorkbenchFn: async (_t, _m, fn) => fn(fakeClient),
      });

      // Trigger transport error to exercise onerror handler
      await new Promise((r) => setTimeout(r, 15));
      serverTransport.onerror(new Error("transport error"));
      await runPromise;
    });
  },
);
