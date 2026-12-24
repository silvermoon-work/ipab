import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { HostFailureError as KernelApiError } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import {
  buildBundle,
  inspectBundle,
  resolveLocalBundleInput,
} from "../src/authoring.js";
import { BUILTIN_NODE_APP_SCHEMA_URI } from "../src/builtin-uri.js";
import { runCli, type IO } from "../src/cli.js";
import { processIO } from "../src/cli/format.js";
import { GatewayLifecycle, type GatewayController } from "@ipab/host";
import {
  fsCat,
  fsGet,
  normalizeKernelPath,
  parseKernelTarget,
} from "../src/kernel-content.js";
import { openKernelCarWithRange, openKernelEventStream } from "@ipab/host";
import { L1Host, withL1HostClient } from "@ipab/host";
import { MEDIA_TYPE_JSON } from "@ipab/host";
import { L1IpcClient, L1IpcError } from "@ipab/host";
import {
  withWorkbench,
  type WorkbenchClient,
} from "../src/workbench-client.js";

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

function makeTempPipeEndpoint(prefix: string): string {
  const id = randomUUID().replace(/-/g, "").slice(0, 16);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\ipab-pol-${prefix}-${id}`
    : path.join(tmpdir(), `p-${prefix.slice(0, 1)}-${id}`);
}

describe(
  "Branch coverage polish across Phase C modules, authoring, and kernel-content",
  { tags: ["unit"] },
  () => {
    it("polishes cli/catalog-commands, cli/fs-commands, cli/direct-commands, cli/session-commands branches", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-pol-cli-"));
      try {
        // Create bundle dir with preview & .bundle-ignore for authoring + direct-commands
        const bundleDir = path.join(root, "b1");
        await mkdir(path.join(bundleDir, "ignored-dir"), { recursive: true });
        await writeFile(
          path.join(bundleDir, ".bundle.yaml"),
          [
            "title: Rich Bundle",
            "description: With preview",
            "entry: index.txt",
            "type: .bundle-type.yaml",
            "preview: preview.yaml",
          ].join("\n") + "\n",
          "utf8",
        );
        await writeFile(
          path.join(bundleDir, "preview.yaml"),
          [
            "thumbnail:",
            "  path: thumb.png",
            "snapshots:",
            "  - id: snap1",
            "    path: snap.png",
          ].join("\n") + "\n",
          "utf8",
        );
        await writeFile(
          path.join(bundleDir, ".bundle-type.yaml"),
          "contentType: text/plain\n",
          "utf8",
        );
        await writeFile(path.join(bundleDir, "index.txt"), "hi\n", "utf8");
        const png1x1 = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
          "base64",
        );
        await writeFile(path.join(bundleDir, "thumb.png"), png1x1);
        await writeFile(path.join(bundleDir, "snap.png"), png1x1);
        await writeFile(
          path.join(bundleDir, ".bundle-ignore"),
          "ignored.tmp\nignored-dir/\n",
          "utf8",
        );
        await writeFile(path.join(bundleDir, "ignored.tmp"), "skip", "utf8");
        await writeFile(
          path.join(bundleDir, "ignored-dir", "sub.txt"),
          "skip",
          "utf8",
        );
        await writeFile(
          path.join(bundleDir, "ipab.build.yaml"),
          JSON.stringify({
            version: 1,
            files: [
              { source: "index.txt", target: "index.txt" },
              { source: ".bundle-type.yaml", target: ".bundle-type.yaml" },
              { source: "preview.yaml", target: "preview.yaml" },
              { source: "thumb.png", target: "thumb.png" },
              { source: "snap.png", target: "snap.png" },
            ],
            imports: [],
          }),
          "utf8",
        );

        // authoring.ts: buildBundle without --output (uses default dist/bundle.car) + preview + .bundle-ignore
        const builtDefault = await buildBundle(bundleDir, { replace: true });
        expect(builtDefault.output).toContain("bundle.car");
        const { readFile } = await import("node:fs/promises");
        const builtCarBytes = await readFile(builtDefault.output);

        // authoring.ts: resolveLocalBundleInput branches
        expect(await resolveLocalBundleInput("ipab://s/a")).toBeUndefined();
        expect(
          await resolveLocalBundleInput(BUILTIN_NODE_APP_SCHEMA_URI),
        ).toBeUndefined();
        expect(await resolveLocalBundleInput(SAMPLE_CID)).toBeUndefined();
        await expect(
          resolveLocalBundleInput(path.join(root, "nope")),
        ).rejects.toThrow(/does not exist/);
        expect((await resolveLocalBundleInput(bundleDir))?.kind).toBe(
          "directory",
        );
        expect((await resolveLocalBundleInput(builtDefault.output))?.kind).toBe(
          "car",
        );

        // authoring.ts: inspectBundle with CID without resolveCid fails
        await expect(inspectBundle(SAMPLE_CID)).rejects.toThrow();

        // authoring.ts: .bundle-ignore excluding required entry file fails
        const badIgnDir = path.join(root, "bad-ign");
        await mkdir(badIgnDir, { recursive: true });
        await writeFile(
          path.join(badIgnDir, ".bundle.yaml"),
          "title: Bad\nentry: index.txt\ntype: .bundle-type.yaml\n",
          "utf8",
        );
        await writeFile(
          path.join(badIgnDir, ".bundle-type.yaml"),
          "contentType: text/plain\n",
          "utf8",
        );
        await writeFile(path.join(badIgnDir, "index.txt"), "hi\n", "utf8");
        await writeFile(
          path.join(badIgnDir, ".bundle-ignore"),
          "index.txt\n",
          "utf8",
        );
        await expect(buildBundle(badIgnDir)).rejects.toThrow();

        // Rich mock client exercising all optional fields in fs/catalog/direct/session commands
        const manifestYaml = [
          "title: Demo App",
          "description: Rich description",
          "entry: index.txt",
          "type: .bundle-type.yaml",
        ].join("\n");
        const typeYaml = "contentType: text/plain\n";
        const localFile = path.join(root, "f.txt");
        await writeFile(localFile, "data", "utf8");

        const richClient = {
          hostStatus: vi.fn().mockResolvedValue({
            stateDir: root,
            stateHash: "h",
            endpoint: "mock",
            workbenchRunId: "wb",
            deviceId: "dev",
            kernel: null,
            watchdog: { state: "healthy", restartCount: 0, lastError: null },
            trustUnavailable: false,
            shutdownFence: false,
            gateway: {
              enabled: false,
              state: "disabled",
              reason: null,
              listening: false,
            },
          }),
          serviceRegister: vi.fn().mockResolvedValue({
            service: { serviceId: "s1" },
            runtime: { status: "stopped" },
            activeRun: null,
            activeGrant: null,
          }),
          serviceUpdate: vi.fn().mockResolvedValue({
            service: { serviceId: "s1", configRevision: 2 },
            runtime: { status: "stopped" },
            activeRun: null,
            activeGrant: null,
          }),
          activityOpen: vi.fn().mockResolvedValue({
            activityId: "a1",
            sessionId: null,
            attachmentId: "att1",
            disposition: "reused",
          }),
          activityAttach: vi.fn().mockResolvedValue({
            attachmentId: "att1",
            activityId: "a1",
            participantId: "p1",
            expiresAt: "2026-01-01T00:05:00Z",
          }),
          activityRequest: vi.fn().mockResolvedValue({
            data: Buffer.from("ok", "utf8").toString("base64url"),
          }),
          activityNotify: vi.fn().mockResolvedValue({}),
          activityLogs: vi.fn().mockResolvedValue({
            data: Buffer.from("log", "utf8").toString("base64url"),
            next: "1",
          }),
          activityWait: vi.fn().mockResolvedValue({
            activityId: "act-1",
            events: [],
            nextSeq: 0,
            snapshotTail: 0,
            hasMore: false,
            timedOut: true,
            terminated: false,
            reason: null,
            truncated: false,
          }),
          noteSet: vi.fn().mockResolvedValue({
            note: {
              activityId: "a1",
              version: 2,
              text: null,
              author: null,
              updatedAt: "2026-01-01T00:00:00Z",
            },
            idempotentReplay: true,
          }),
          noteHistory: vi.fn().mockResolvedValue({
            entries: [
              {
                version: 2,
                text: null,
                author: "agent-1",
                operationId: "op-2",
                createdAt: "2026-01-01T00:00:00Z",
              },
            ],
          }),
          content: {
            snapshot: vi
              .fn()
              .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
            inspect: vi
              .fn()
              .mockImplementation((req: { target: { path: string } }) => {
                if (req.target.path.endsWith(".bundle.yaml")) {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: {
                      kind: "file",
                      size: String(manifestYaml.length),
                      mediaType: "text/yaml",
                    },
                  });
                }
                if (req.target.path.endsWith(".bundle-type.yaml")) {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: {
                      kind: "file",
                      size: String(typeYaml.length),
                      mediaType: "text/yaml",
                    },
                  });
                }
                if (req.target.path === "/file.txt") {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: { kind: "file", size: "4", mediaType: "text/plain" },
                  });
                }
                if (req.target.path === `/ipab/bindings/${SAMPLE_SCHEMA_CID}`) {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: {
                      kind: "directory",
                      entries: "1",
                      invalidManifest: false,
                    },
                  });
                }
                return Promise.resolve({
                  rootCid: SAMPLE_CID,
                  cid: SAMPLE_CID_2,
                  node: {
                    kind: "bundle",
                    entries: "3",
                    invalidManifest: false,
                    tid: SAMPLE_SCHEMA_CID,
                  },
                });
              }),
            list: vi
              .fn()
              .mockImplementation(
                (req: { target: { root: string | null; path: string } }) => {
                  let entries: Array<{
                    name: string;
                    cid: string;
                    kind: string;
                    size: number | null;
                  }> = [];
                  if (
                    (req.target.root === null ||
                      req.target.root === SAMPLE_CID) &&
                    req.target.path === "/"
                  ) {
                    entries = [
                      {
                        name: "demo-app",
                        cid: SAMPLE_CID_2,
                        kind: "directory",
                        size: null,
                      },
                      {
                        name: "ipab",
                        cid: SAMPLE_CID_2,
                        kind: "directory",
                        size: null,
                      },
                    ];
                  } else if (req.target.path === "/ipab") {
                    entries = [
                      {
                        name: "apps",
                        cid: SAMPLE_CID_2,
                        kind: "directory",
                        size: null,
                      },
                      {
                        name: "bindings",
                        cid: SAMPLE_CID_2,
                        kind: "directory",
                        size: null,
                      },
                      {
                        name: "open",
                        cid: SAMPLE_CID_2,
                        kind: "directory",
                        size: null,
                      },
                    ];
                  } else if (req.target.path === "/ipab/apps") {
                    entries = [
                      {
                        name: "demo-app",
                        cid: SAMPLE_CID_2,
                        kind: "directory",
                        size: null,
                      },
                    ];
                  } else if (req.target.path === "/ipab/bindings") {
                    entries = [
                      {
                        name: SAMPLE_SCHEMA_CID,
                        cid: SAMPLE_CID_2,
                        kind: "directory",
                        size: null,
                      },
                    ];
                  }
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID,
                    entries,
                    next: null,
                  });
                },
              ),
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
          uploadFile: vi
            .fn()
            .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
          uploadCar: vi
            .fn()
            .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
          downloadFile: vi
            .fn()
            .mockImplementation((opts: { target: { path: string } }) => {
              const body = opts.target.path.endsWith(".bundle.yaml")
                ? manifestYaml
                : opts.target.path.endsWith(".bundle-type.yaml")
                  ? typeYaml
                  : "data";
              return Promise.resolve({
                status: 200,
                rootCid: SAMPLE_CID,
                nodeCid: SAMPLE_CID_2,
                etag: '"e"',
                acceptRanges: "bytes",
                contentLength: body.length,
                contentRange: null,
                stream: Readable.from([Buffer.from(body)]),
              });
            }),
          downloadCar: vi.fn().mockImplementation(() =>
            Promise.resolve({
              rootCid: builtDefault.cid,
              nodeCid: builtDefault.cid,
              stream: Readable.from([builtCarBytes]),
            }),
          ),
        } as unknown as WorkbenchClient;

        const cmds: string[][] = [
          // fs-commands optional branches
          ["fs", "ls", "/", "--recursive"],
          ["fs", "stat", "/bundle"],
          [
            "fs",
            "set",
            "/file.txt",
            localFile,
            "--expect",
            SAMPLE_CID,
            "--expected-head",
            SAMPLE_CID,
          ],
          ["fs", "rm", "/file.txt", "--expected-head", SAMPLE_CID],
          // catalog-commands optional branches
          ["app", "list"],
          ["app", "inspect", "demo-app"],
          [
            "app",
            "set",
            "demo-app",
            SAMPLE_CID_2,
            "--expect",
            SAMPLE_CID,
            "--expected-head",
            SAMPLE_CID,
          ],
          ["app", "rm", "demo-app", "--expected-head", SAMPLE_CID],
          [
            "binding",
            "set",
            SAMPLE_SCHEMA_CID,
            SAMPLE_CID_2,
            "--expect",
            SAMPLE_CID,
            "--expected-head",
            SAMPLE_CID,
          ],
          ["binding", "rm", SAMPLE_SCHEMA_CID, "--expected-head", SAMPLE_CID],
          // direct-commands optional branches
          ["bundle", "build", bundleDir, "--output-dir", "out-b", "--replace"],
          [
            "bundle",
            "assemble",
            bundleDir,
            "--no-import",
            "--output-dir",
            "out-a1",
            "--replace",
          ],
          [
            "bundle",
            "assemble",
            bundleDir,
            "--output-dir",
            "out-a2",
            "--replace",
          ],
          ["bundle", "inspect", bundleDir],
          ["bundle", "inspect", BUILTIN_NODE_APP_SCHEMA_URI],
          ["bundle", "inspect", `ipfs://${SAMPLE_CID_2}`],
          ["bundle", "inspect", SAMPLE_CID_2],
          ["config", "get", "gateway.port"],
          // session-commands optional branches
          ["service", "register", "s1", SAMPLE_CID, "--contract-version", "2"],
          ["service", "update", "s1", "--contract-version", "3", "--", "--x"],
          ["session", "attach", "a1"],
          [
            "session",
            "request",
            "a1",
            Buffer.from("hi").toString("base64url"),
            "--base64url",
          ],
          [
            "session",
            "notify",
            "a1",
            Buffer.from("hi").toString("base64url"),
            "--base64url",
          ],
          ["session", "logs", "a1"],
          [
            "session",
            "note",
            "set",
            "a1",
            "--clear",
            "--expected-version",
            "1",
          ],
          ["session", "note", "history", "a1"],
          ["open", "/bundle", "--participant", "p1", "--lease-ttl-ms", "5000"],
          ["exec", SAMPLE_CID, "--participant", "p1", "--lease-ttl-ms", "5000"],
        ];

        for (const cmd of cmds) {
          const io = createTestIO();
          const code = await runCli(
            ["--state-dir", root, ...cmd],
            io.io,
            {},
            { workbenchClient: richClient },
          );
          expect(code, `cmd: ${cmd.join(" ")} err: ${io.err.join("")}`).toBe(0);
        }

        // session note set invalid combinations (--clear with text, neither --clear nor text)
        for (const bad of [
          [
            "session",
            "note",
            "set",
            "a1",
            "txt",
            "--clear",
            "--expected-version",
            "1",
          ],
          ["session", "note", "set", "a1", "--expected-version", "1"],
        ]) {
          const io = createTestIO();
          expect(
            await runCli(
              ["--state-dir", root, ...bad],
              io.io,
              {},
              { workbenchClient: richClient },
            ),
          ).toBe(2);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("polishes kernel-content.ts error & path validation branches", async () => {
      // normalizeKernelPath error branches
      expect(() => normalizeKernelPath("/", { allowRoot: false })).toThrow();
      expect(() =>
        normalizeKernelPath(
          "/" + Array.from({ length: 300 }, (_, i) => `s${i}`).join("/"),
        ),
      ).toThrow();
      expect(() => normalizeKernelPath("/" + "a".repeat(300))).toThrow();
      expect(() =>
        normalizeKernelPath(
          "/" + Array.from({ length: 20 }, () => "a".repeat(220)).join("/"),
        ),
      ).toThrow();
      expect(
        parseKernelTarget("/", { allowRoot: true, allowEmpty: false }),
      ).toEqual({
        root: null,
        path: "/",
      });

      const dir = await mkdtemp(path.join(tmpdir(), "ipab-kc-pol-"));
      try {
        const mockClient = {
          content: {
            snapshot: vi
              .fn()
              .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
            inspect: vi.fn().mockResolvedValue({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID_2,
              node: { kind: "directory", entries: "1", invalidManifest: false },
            }),
            list: vi.fn(),
            probe: vi.fn(),
            commit: vi.fn().mockRejectedValue(
              new KernelApiError({
                code: "content.wrongKind",
                message: "wrong kind",
                httpStatus: 409,
                detail: null,
              }),
            ),
          },
          downloadFile: vi.fn().mockResolvedValue({
            status: 200,
            rootCid: SAMPLE_CID,
            nodeCid: SAMPLE_CID_2,
            etag: '"e"',
            acceptRanges: "bytes",
            contentLength: 3,
            contentRange: null,
            stream: Readable.from([Buffer.from("abc")]),
          }),
          downloadCar: vi.fn(),
          uploadFile: vi.fn(),
          uploadCar: vi.fn(),
        } as unknown as WorkbenchClient;

        // fsCat on directory without --entry throws
        await expect(
          fsCat(mockClient, { root: null, path: "/dir" }),
        ).rejects.toThrow(/directory/);

        // fsCat with bytes: 0 returns empty buffer without downloadFile
        (
          mockClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValueOnce({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID_2,
          node: { kind: "file", size: "10", mediaType: "text/plain" },
        });
        const zeroCat = await fsCat(
          mockClient,
          { root: null, path: "/f.txt" },
          { bytes: 0, signal: new AbortController().signal },
        );
        expect(zeroCat.bytes.byteLength).toBe(0);

        // fsGet single file with default derived name into cwd-safe temp output
        (
          mockClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValueOnce({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID_2,
          node: { kind: "file", size: "3", mediaType: "text/plain" },
        });
        const outSingle = path.join(dir, "single.txt");
        const got = await fsGet(
          mockClient,
          { root: null, path: "/f.txt" },
          { output: outSingle },
        );
        expect(got.filesWritten).toBe(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("polishes gateway-controller, workbench-client, l1-host, kernel-event-source, l1-ipc, and format branches", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-pol-infra-"));
      try {
        // GatewayLifecycle: config without gateway.host (default fallback), status() -> undefined & disabled, stop() while start() pending
        await writeFile(
          path.join(dir, "config.json"),
          JSON.stringify({
            "gateway.enabled": true,
            "gateway.port": 4123,
            "gateway.identityRef": "ref:main",
          }),
          "utf8",
        );
        const ctrlUndef: GatewayController = {
          start: () => Promise.resolve(),
          stop: () => Promise.resolve(),
          status: () => undefined as never,
        };
        const slotUndef = new GatewayLifecycle({ controller: ctrlUndef });
        await slotUndef.startAsync(dir);
        expect(slotUndef.getStatus().reason).toBe("C5_NOT_IMPLEMENTED");
        await slotUndef.stop();

        const ctrlDisabled: GatewayController = {
          start: () => Promise.resolve(),
          stop: () => Promise.resolve(),
          status: () => ({
            enabled: false,
            state: "disabled",
            reason: null,
            listening: false,
          }),
        };
        const slotDis = new GatewayLifecycle({ controller: ctrlDisabled });
        await slotDis.startAsync(dir);
        expect(slotDis.getStatus().state).toBe("disabled");
        await slotDis.stop();

        let resolvePending!: () => void;
        const ctrlPending: GatewayController = {
          start: () =>
            new Promise<void>((r) => {
              resolvePending = r;
            }),
          stop: () => Promise.resolve(),
        };
        const slotPend = new GatewayLifecycle({
          controller: ctrlPending,
          initTimeoutMs: 5_000,
          stopTimeoutMs: 100,
        });
        const initP = slotPend.startAsync(dir);
        await new Promise((r) => setTimeout(r, 15));
        const stopP = slotPend.stop();
        resolvePending();
        await Promise.all([initP, stopP]);

        // L1Host before start: getHostApi() throws, waitForGatewayInit() resolves
        const unstarted = new L1Host({ stateDir: dir, verifyDirectory: false });
        expect(() => unstarted.getHostApi()).toThrow();
        await unstarted.waitForGatewayInit();

        // withL1HostClient rethrows non-transport error
        const badEp = makeTempPipeEndpoint("err");
        const errServer = http.createServer((_req, res) => {
          res.writeHead(500, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(
            JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }),
          );
        });
        await new Promise<void>((r) => errServer.listen(badEp, r));
        try {
          await expect(
            withL1HostClient(
              {
                stateDir: dir,
                verifyDirectory: false,
                endpointDeps: {
                  platform: "win32",
                  deriveKernelEndpointFn: () => {
                    throw new L1IpcError("INTERNAL", "non-transport", 500);
                  },
                },
              },
              () => Promise.resolve("ok"),
            ),
          ).rejects.toThrow(L1IpcError);

          // L1IpcClient uploadFile with string chunk & signal, downloadFile/downloadCar/openEvents with signal & oversized error
          const ipc = new L1IpcClient({ endpoint: badEp });
          const ac = new AbortController();
          await expect(
            ipc.uploadFile(Readable.from(["text-chunk"]), {
              signal: ac.signal,
            }),
          ).rejects.toBeInstanceOf(L1IpcError);
          await expect(
            ipc.downloadFile({
              target: { root: null, path: "/" },
              signal: ac.signal,
            }),
          ).rejects.toBeInstanceOf(L1IpcError);
          await expect(
            ipc.downloadCar({
              target: { root: null, path: "/" },
              signal: ac.signal,
            }),
          ).rejects.toBeInstanceOf(L1IpcError);
          await expect(
            ipc.openEvents({
              topics: ["content.headChanged"],
              sessions: "*",
              signal: ac.signal,
            }),
          ).rejects.toBeInstanceOf(L1IpcError);

          // kernel-event-source: rawQuery="", handshakeTimeoutMs=0
          await expect(
            openKernelEventStream(
              badEp,
              { topics: "*", sessions: "*", rawQuery: "" },
              new AbortController().signal,
              0,
            ),
          ).rejects.toThrow();

          // openKernelCarWithRange abort during request
          const carAbort = new AbortController();
          setTimeout(() => {
            carAbort.abort();
          }, 5);
          await expect(
            openKernelCarWithRange(
              badEp,
              { root: null, path: "/" },
              "bytes=0-1",
              carAbort.signal,
            ),
          ).rejects.toThrow();
        } finally {
          await new Promise<void>((r) => {
            errServer.closeAllConnections();
            errServer.close(() => {
              r();
            });
          });
        }

        // workbench-client: non-Error remote rejection and local transport failure
        await expect(
          withWorkbench(
            { kind: "remote", name: "lab" },
            () => Promise.resolve("x"),
            {
              remoteResolver: { resolve: (name) => ({ name }) },
              remoteConnector: {
                // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
                connect: () => Promise.reject("string-failure"),
              },
            },
          ),
        ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });

        await expect(
          withWorkbench(
            { kind: "local", stateDir: dir },
            () => Promise.resolve("x"),
            {
              createLocalClient: () =>
                ({
                  hostStatus: () =>
                    Promise.reject(
                      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
                    ),
                }) as never,
            },
          ),
        ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });

        // processIO non-TTY helpers
        await processIO.outBytes?.(new Uint8Array(0));
        expect(processIO.columns?.()).toBeUndefined();
        expect(await processIO.confirm("proceed?")).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
