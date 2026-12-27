import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { HostFailureError as KernelApiError } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import { runSessionCommand } from "../src/cli/session-commands.js";
import { doctorDevice, doctorText } from "@ipab/host";
import {
  appInspect,
  bindingInspect,
  fsCat,
  fsLs,
  fsRm,
  fsSet,
  fsStat,
} from "../src/kernel-content.js";
import {
  CaseCollisionTracker,
  exactCid,
  relativePath,
} from "../src/path-tools.js";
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

function createTestIO(opts: { omitStdoutIsTty?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: IO = {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    tty: false,
    ...(opts.omitStdoutIsTty ? {} : { stdoutIsTty: false }),
    confirm: () => Promise.resolve(true),
  };
  return { io, out, err };
}

describe(
  "Final branch coverage across CLI, kernel-content, path-tools, doctor",
  { tags: ["unit"] },
  () => {
    it("covers path-tools CaseCollisionTracker, relativePath, and exactCid branches", () => {
      const set = new CaseCollisionTracker();
      set.add("a/b.txt", "file");
      // Ancestor is already a file
      expect(() => {
        set.add("a/b.txt/c.txt", "file");
      }).toThrow();
      // Case-insensitive directory collision
      expect(() => {
        set.add("A/c.txt", "file");
      }).toThrow();
      // Case-insensitive file collision
      expect(() => {
        set.add("a/B.TXT", "file");
      }).toThrow();
      // File collides with existing directory
      expect(() => {
        set.add("a", "file");
      }).toThrow();
      // Directory collides with existing file
      expect(() => {
        set.add("a/b.txt", "directory");
      }).toThrow();
      // Directory case-insensitive collision
      expect(() => {
        set.add("A", "directory");
      }).toThrow();

      // Windows reserved device name
      expect(() => relativePath("CON")).toThrow();
      expect(() => relativePath("dir/nul.txt")).toThrow();

      // exactCid whitespace & syntaxError flag
      expect(() => exactCid(` ${SAMPLE_CID}`, true)).toThrow();
      expect(() => exactCid(` ${SAMPLE_CID}`, false)).toThrow();
      expect(() => exactCid("not-a-cid", false)).toThrow();
      expect(exactCid(SAMPLE_CID, true)).toBe(SAMPLE_CID);
    });

    it("covers doctorDevice with fix=true and doctorText formatting branches", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-doc-cov-"));
      try {
        const subDir = path.join(root, "new-state");
        const diagMsgs: string[] = [];
        const res = await doctorDevice(subDir, process.env, {
          fix: true,
          diagnostic: (t) => diagMsgs.push(t),
        });
        const text = doctorText(res);
        expect(text).toContain("IPAB Doctor:");

        const syntheticText = doctorText({
          ready: false,
          stateDir: subDir,
          endpoint: null,
          checks: [
            {
              id: "c1",
              status: "invalid",
              summary: "bad",
              detail: "more info",
            },
            { id: "c2", status: "ok", summary: "good" },
          ],
        });
        expect(syntheticText).toContain("NOT READY");
        expect(syntheticText).toContain("more info");
        expect(syntheticText).not.toContain("Kernel Endpoint:");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }, 120_000);

    it("covers remaining cli/fs-commands, cli/direct-commands, cli/session-commands branches", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-fin-cli-"));
      try {
        const mockClient = {
          activityHeartbeat: vi.fn().mockResolvedValue({
            attachmentId: "att-1",
            activityId: "a1",
            participantId: "p1",
            expiresAt: "2026-01-01T00:05:00Z",
          }),
          content: {
            snapshot: vi
              .fn()
              .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
            inspect: vi
              .fn()
              .mockImplementation((req: { target: { path: string } }) => {
                if (req.target.path === "/plain-file.txt") {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: { kind: "file", size: "3", mediaType: "text/plain" },
                  });
                }
                if (req.target.path.startsWith("/ipab/bindings/")) {
                  return Promise.reject(
                    new KernelApiError({
                      code: "content.notFound",
                      message: "not found",
                      httpStatus: 404,
                      detail: null,
                    }),
                  );
                }
                if (req.target.path.endsWith(".bundle.yaml")) {
                  return Promise.reject(
                    new KernelApiError({
                      code: "content.notFound",
                      message: "not found",
                      httpStatus: 404,
                      detail: null,
                    }),
                  );
                }
                return Promise.resolve({
                  rootCid: SAMPLE_CID,
                  cid: SAMPLE_CID_2,
                  node: {
                    kind: "bundle",
                    entries: "1",
                    invalidManifest: false,
                    tid: SAMPLE_SCHEMA_CID,
                  },
                });
              }),
            list: vi.fn().mockResolvedValue({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID,
              entries: [],
              next: null,
            }),
            probe: vi.fn(),
            commit: vi.fn(),
          },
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
          downloadCar: vi.fn(),
          uploadFile: vi.fn(),
          uploadCar: vi.fn(),
        } as unknown as WorkbenchClient;

        // fs stat on bundle with missing .bundle.yaml (tid present, manifest null)
        const ioStat = createTestIO();
        expect(
          await runCli(
            ["--state-dir", root, "fs", "stat", "/b"],
            ioStat.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(0);

        // fs cat with omitStdoutIsTty + --raw
        const ioCat = createTestIO({ omitStdoutIsTty: true });
        expect(
          await runCli(
            ["--state-dir", root, "fs", "cat", "/plain-file.txt", "--raw"],
            ioCat.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(0);

        // session heartbeat without --lease-ttl-ms
        const ioHb = createTestIO();
        expect(
          await runCli(
            ["--state-dir", root, "session", "heartbeat", "att-1"],
            ioHb.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(0);

        // open /b without --app when bindingResolve returns appCid: null
        const ioOpenNoBind = createTestIO();
        expect(
          await runCli(
            ["--state-dir", root, "open", "/b"],
            ioOpenNoBind.io,
            {},
            { workbenchClient: mockClient },
          ),
        ).toBe(1);

        // runSessionCommand unknown subcommand fallback error
        for (const badPath of [
          "host bogus",
          "service bogus",
          "session bogus",
          "trust bogus",
        ]) {
          await expect(
            runSessionCommand({
              parsed: {
                flags: { json: false },
                path: badPath,
                positional: [],
                options: {},
                help: false,
                version: false,
              },
              io: createTestIO().io,
              env: {},
              target: { kind: "local", stateDir: root },
              resolveLocalStateDir: () => root,
              emit: () => {},
              withWorkbench: async (fn) => fn(mockClient),
              workbenchOptions: {},
              first: undefined,
              second: undefined,
            }),
          ).rejects.toThrow(/Unhandled/);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("covers kernel-content error mapping, paginated fsLs, bundle fsCat --entry, and appInspect/bindingInspect errors", async () => {
      const manifestYaml = [
        "title: Entry Bundle",
        "entry: index.txt",
        "type: .bundle-type.yaml",
      ].join("\n");

      let listCall = 0;
      const client = {
        content: {
          snapshot: vi
            .fn()
            .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
          inspect: vi
            .fn()
            .mockImplementation((req: { target: { path: string } }) => {
              if (req.target.path === "/b") {
                return Promise.resolve({
                  rootCid: SAMPLE_CID,
                  cid: SAMPLE_CID_2,
                  node: {
                    kind: "bundle",
                    entries: "2",
                    invalidManifest: false,
                    tid: SAMPLE_SCHEMA_CID,
                    manifest: {
                      title: "Entry Bundle",
                      description: null,
                      entry: "index.txt",
                      type: ".bundle-type.yaml",
                      preview: null,
                    },
                  },
                });
              }
              if (req.target.path === "/b/.bundle.yaml") {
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
              if (req.target.path === "/b/index.txt") {
                return Promise.resolve({
                  rootCid: SAMPLE_CID,
                  cid: SAMPLE_CID_2,
                  node: { kind: "file", size: "5", mediaType: "text/plain" },
                });
              }
              return Promise.resolve({
                rootCid: SAMPLE_CID,
                cid: SAMPLE_CID_2,
                node: {
                  kind: "directory",
                  entries: "2",
                  invalidManifest: false,
                },
              });
            }),
          list: vi.fn().mockImplementation(() => {
            listCall += 1;
            if (listCall === 1) {
              return Promise.resolve({
                rootCid: SAMPLE_CID,
                cid: SAMPLE_CID,
                entries: [
                  { name: "a.txt", cid: SAMPLE_CID_2, kind: "file", size: "1" },
                ],
                next: "cursor-2",
              });
            }
            return Promise.resolve({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID,
              entries: [
                { name: "b.txt", cid: SAMPLE_CID_2, kind: "file", size: "2" },
              ],
              next: null,
            });
          }),
          probe: vi.fn(),
          commit: vi
            .fn()
            .mockRejectedValueOnce(
              new KernelApiError({
                code: "content.pathConflict",
                message: "conflict",
                httpStatus: 409,
                detail: { kind: "path", index: 0, actual: null },
              }),
            )
            .mockRejectedValueOnce(
              new KernelApiError({
                code: "content.pathConflict",
                message: "conflict",
                httpStatus: 409,
                detail: { kind: "path", index: 0, actual: SAMPLE_CID_2 },
              }),
            )
            .mockRejectedValueOnce(
              new KernelApiError({
                code: "content.headConflict",
                message: "stale head",
                httpStatus: 409,
                detail: { kind: "head", actual: SAMPLE_CID_2 },
              }),
            )
            .mockRejectedValueOnce(
              new KernelApiError({
                code: "content.wrongKind",
                message: "wrong kind",
                httpStatus: 409,
                detail: null,
              }),
            ),
        },
        downloadFile: vi
          .fn()
          .mockImplementation((opts: { target: { path: string } }) => {
            const text = opts.target.path.endsWith(".bundle.yaml")
              ? manifestYaml
              : "hello";
            return Promise.resolve({
              status: 200,
              rootCid: SAMPLE_CID,
              nodeCid: SAMPLE_CID_2,
              etag: '"e"',
              acceptRanges: "bytes",
              contentLength: text.length,
              contentRange: null,
              stream: Readable.from([Buffer.from(text)]),
            });
          }),
        downloadCar: vi.fn(),
        uploadFile: vi.fn(),
        uploadCar: vi.fn(),
      } as unknown as WorkbenchClient;

      // Paginated fsLs
      const paged = await fsLs(client, { root: null, path: "/" });
      expect(paged.entries.map((e) => e.name)).toEqual(["a.txt", "b.txt"]);

      // fsCat on bundle without --entry -> throws Bundle hint; with --entry -> reads index.txt
      await expect(fsCat(client, { root: null, path: "/b" })).rejects.toThrow(
        /--entry/,
      );
      const entryCat = await fsCat(
        client,
        { root: null, path: "/b" },
        { entry: true },
      );
      expect(Buffer.from(entryCat.bytes).toString("utf8")).toBe("hello");

      // fsStat on bundle with signal
      const st = await fsStat(
        client,
        { root: null, path: "/b" },
        { signal: new AbortController().signal },
      );
      expect(st.isBundle).toBe(true);

      // commit error mappings: pathConflict (actual null & cid), headConflict, wrongKind
      await expect(fsRm(client, "/x", { expect: SAMPLE_CID })).rejects.toThrow(
        /CAS conflict/,
      );
      await expect(fsRm(client, "/x", { expect: SAMPLE_CID })).rejects.toThrow(
        /CAS conflict/,
      );
      await expect(
        fsRm(client, "/x", { expectedHead: SAMPLE_CID }),
      ).rejects.toThrow(/conflict|stale|head/i);
      await expect(fsSet(client, "/x", SAMPLE_CID_2)).rejects.toThrow(
        /wrong|kind/i,
      );

      // appInspect & bindingInspect on missing entries
      (
        client.content.inspect as ReturnType<typeof vi.fn>
      ).mockRejectedValueOnce(
        new KernelApiError({
          code: "content.notFound",
          message: "missing",
          httpStatus: 404,
          detail: null,
        }),
      );
      await expect(appInspect(client, "missing-app")).rejects.toThrow();

      (
        client.content.inspect as ReturnType<typeof vi.fn>
      ).mockRejectedValueOnce(
        new KernelApiError({
          code: "content.notFound",
          message: "missing",
          httpStatus: 404,
          detail: null,
        }),
      );
      await expect(bindingInspect(client, SAMPLE_SCHEMA_CID)).rejects.toThrow();
    });

    it("covers workbench-client option forwarding on local eager probe", async () => {
      const res = await withWorkbench(
        { kind: "local", stateDir: "/tmp/wb-opt-fwd" },
        async (c) => (await c.hostStatus()).deviceId,
        {
          env: { FOO: "1" },
          endpointDeps: { platform: "win32" },
          createLocalClient: () =>
            ({
              hostStatus: () => Promise.resolve({ deviceId: "running-dev" }),
            }) as never,
        },
      );
      expect(res).toBe("running-dev");
    });

    it("covers additional kernel-content, cli/fs-commands, cli/direct-commands, and gateway-controller branches", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "f2-"));
      try {
        // fsSet on empty directory -> throws empty directory error
        const emptyDir = path.join(root, "empty-dir");
        await mkdir(emptyDir, { recursive: true });
        const client = {
          content: {
            snapshot: vi
              .fn()
              .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
            inspect: vi
              .fn()
              .mockImplementation((req: { target: { path: string } }) => {
                if (req.target.path === "/") {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: {
                      kind: "bundle",
                      entries: "2",
                      invalidManifest: false,
                      tid: SAMPLE_SCHEMA_CID,
                      manifest: {
                        title: "Root Bundle",
                        description: "desc",
                        entry: "index.txt",
                        type: ".bundle-type.yaml",
                        preview: null,
                      },
                    },
                  });
                }
                if (
                  req.target.path === "/f.txt" ||
                  req.target.path === "/index.txt"
                ) {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: { kind: "file", size: "5", mediaType: "text/plain" },
                  });
                }
                if (
                  req.target.path === "/ipab/apps/decl-app" ||
                  req.target.path === "/ipab/apps/valid-app"
                ) {
                  return Promise.resolve({
                    rootCid: SAMPLE_CID,
                    cid: SAMPLE_CID_2,
                    node: {
                      kind: "bundle",
                      entries: "3",
                      invalidManifest: false,
                      tid: SAMPLE_SCHEMA_CID,
                      manifest: {
                        title: "App",
                        description: "desc",
                        entry: "app.json",
                        type: ".bundle-type.yaml",
                        preview: null,
                      },
                    },
                  });
                }
                return Promise.resolve({
                  rootCid: SAMPLE_CID,
                  cid: SAMPLE_CID_2,
                  node: {
                    kind: "directory",
                    entries: "0",
                    invalidManifest: false,
                  },
                });
              }),
            list: vi.fn().mockResolvedValue({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID,
              entries: [],
              next: null,
            }),
            probe: vi.fn().mockResolvedValue({ states: [] }),
            commit: vi.fn().mockResolvedValue({
              previousHead: SAMPLE_CID,
              headCid: SAMPLE_CID_2,
              cursor: "b:2",
            }),
          },
          downloadFile: vi.fn().mockImplementation(() =>
            Promise.resolve({
              status: 200,
              rootCid: SAMPLE_CID,
              nodeCid: SAMPLE_CID_2,
              etag: '"e"',
              acceptRanges: "bytes",
              contentLength: 3,
              contentRange: "bytes 2-4/5",
              stream: Readable.from([Buffer.from("llo")]),
            }),
          ),
          downloadCar: vi.fn(),
          uploadFile: vi
            .fn()
            .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
          uploadCar: vi
            .fn()
            .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
        } as unknown as WorkbenchClient;

        const emptyRes = await fsSet(client, "/empty", emptyDir);
        expect(emptyRes.cid).toBe(SAMPLE_CID_2);

        // fsCat with offset only (no bytes) + signal
        const catOffset = await fsCat(
          client,
          { root: null, path: "/f.txt" },
          { offset: 2, signal: new AbortController().signal },
        );
        expect(Buffer.from(catOffset.bytes).toString("utf8")).toBe("llo");

        // fsCat on root "/" bundle with --entry
        const catRootEntry = await fsCat(
          client,
          { root: null, path: "/" },
          { entry: true },
        );
        expect(Buffer.from(catRootEntry.bytes).toString("utf8")).toBe("llo");

        // CLI fs stat on root bundle (has tid, manifest.title, manifest.entry, entries)
        const ioStatBundle = createTestIO();
        expect(
          await runCli(
            ["--state-dir", root, "fs", "stat", "/"],
            ioStatBundle.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(0);
        expect(ioStatBundle.out.join("\n")).toContain("Title: Root Bundle");
        expect(ioStatBundle.out.join("\n")).toContain("Entry: index.txt");

        // CLI fs get without --output (uses cwd-derived filename; run inside temp cwd)
        const prevCwd = process.cwd();
        process.chdir(root);
        try {
          const ioGetDefault = createTestIO();
          expect(
            await runCli(
              ["--state-dir", root, "fs", "get", "/f.txt"],
              ioGetDefault.io,
              {},
              { workbenchClient: client },
            ),
          ).toBe(0);
        } finally {
          process.chdir(prevCwd);
        }

        // CLI bundle assemble with --remote (mocked remoteResolver + remoteConnector)
        const bDir = path.join(root, "rem-bundle");
        await mkdir(bDir, { recursive: true });
        await writeFile(
          path.join(bDir, ".bundle.yaml"),
          "title: Rem\nentry: a.txt\ntype: .bundle-type.yaml\n",
          "utf8",
        );
        await writeFile(
          path.join(bDir, ".bundle-type.yaml"),
          "contentType: text/plain\n",
          "utf8",
        );
        await writeFile(path.join(bDir, "a.txt"), "ok\n", "utf8");
        await writeFile(
          path.join(bDir, "ipab.build.yaml"),
          JSON.stringify({
            version: 1,
            files: [
              { source: "a.txt", target: "a.txt" },
              { source: ".bundle-type.yaml", target: ".bundle-type.yaml" },
            ],
            imports: [],
          }),
          "utf8",
        );
        const ioRemAsm = createTestIO();
        expect(
          await runCli(
            ["--remote", "lab", "bundle", "assemble", bDir, "--replace"],
            ioRemAsm.io,
            {},
            {
              workbenchOptions: {
                remoteResolver: { resolve: (name) => ({ name }) },
                remoteConnector: {
                  connect: async (_d, fn) => fn(client),
                },
              },
            },
          ),
        ).toBe(0);

        // Direct-commands: bundle build & bundle assemble --no-import with default "." (first === undefined)
        process.chdir(bDir);
        try {
          expect(
            await runCli(
              ["--state-dir", root, "bundle", "build", "--replace"],
              createTestIO().io,
              {},
              { workbenchClient: client },
            ),
          ).toBe(0);
          expect(
            await runCli(
              [
                "--state-dir",
                root,
                "bundle",
                "assemble",
                "--no-import",
                "--replace",
              ],
              createTestIO().io,
              {},
              { workbenchClient: client },
            ),
          ).toBe(0);
        } finally {
          process.chdir(prevCwd);
        }

        // kernel-content: signal forwarding across fsLs, fsGet (file & dir), fsSet (.car & ENOENT), fsRm, bundleImportKernel, appList/bindingList NOT_FOUND
        const sig = new AbortController().signal;
        await fsLs(client, { root: null, path: "/" }, { signal: sig });
        await fsRm(client, "/f.txt", { signal: sig });

        const builtCar = path.join(bDir, "dist", "bundle.car");
        const setCarRes = await fsSet(client, "/car-bind", builtCar, {
          signal: sig,
        });
        expect(setCarRes.cid).toBe(SAMPLE_CID_2);
        await expect(
          fsSet(client, "/missing", path.join(root, "does-not-exist.txt")),
        ).rejects.toThrow();

        // fsGet file with signal & string chunk + EEXIST on existing destination
        (client.downloadFile as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
          {
            status: 200,
            rootCid: SAMPLE_CID,
            nodeCid: SAMPLE_CID_2,
            etag: '"e"',
            acceptRanges: "bytes",
            contentLength: 3,
            contentRange: null,
            stream: Readable.from(["str"]),
          },
        );
        const existingOut = path.join(root, "exists.txt");
        await writeFile(existingOut, "old", "utf8");
        const { fsGet, bundleImportKernel, appList, bindingList } =
          await import("../src/kernel-content.js");
        await expect(
          fsGet(
            client,
            { root: null, path: "/f.txt" },
            { output: existingOut, signal: sig },
          ),
        ).rejects.toThrow();

        // fsGet directory with default output name & signal
        const { readFile } = await import("node:fs/promises");
        const carBytes = await readFile(builtCar);
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: SAMPLE_CID_2,
          nodeCid: SAMPLE_CID_2,
          stream: Readable.from([carBytes]),
        });
        process.chdir(root);
        try {
          await fsGet(client, { root: null, path: "/mydir" }, { signal: sig });
        } finally {
          process.chdir(prevCwd);
        }

        // bundleImportKernel on non-.car file -> throws; on .car with signal -> succeeds
        await expect(
          bundleImportKernel(client, path.join(bDir, "a.txt")),
        ).rejects.toThrow(/\.car/i);
        await bundleImportKernel(client, builtCar, { signal: sig });

        // appList & bindingList return [] when /ipab/apps or /ipab/bindings is NOT_FOUND
        (client.content.list as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
          new KernelApiError({
            code: "content.notFound",
            message: "missing",
            httpStatus: 404,
            detail: null,
          }),
        );
        expect(await appList(client, { signal: sig })).toEqual([]);
        (client.content.list as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
          new KernelApiError({
            code: "content.notFound",
            message: "missing",
            httpStatus: 404,
            detail: null,
          }),
        );
        expect(await bindingList(client, { signal: sig })).toEqual([]);

        // L1IpcServer double stop() + L1IpcClient readBoundedResponse overflow + openEvents mixed types
        const { L1IpcServer, L1IpcClient } = await import("@ipab/host");
        const ep =
          process.platform === "win32"
            ? `\\\\.\\pipe\\ipab-fin2-${Date.now()}`
            : path.join(root, "fin2.sock");
        const srv = new L1IpcServer({
          endpoint: ep,
          verifyDirectory: false,
          handler: () => Promise.resolve({ ok: true }),
        });
        await srv.start();
        await Promise.all([srv.stop(), srv.stop()]);

        const http = await import("node:http");
        const ep2 =
          process.platform === "win32"
            ? `\\\\.\\pipe\\ipab-fin3-${Date.now()}`
            : path.join(root, "fin3.sock");
        const bigSrv = http.createServer((_req, res) => {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end("x".repeat(70_000));
        });
        await new Promise<void>((r) => bigSrv.listen(ep2, r));
        try {
          const cli2 = new L1IpcClient({ endpoint: ep2 });
          await expect(
            cli2.openEvents({ topics: "*", sessions: ["*"] }),
          ).rejects.toThrow();
          await expect(
            cli2.downloadFile({ target: { root: null, path: "/" } }),
          ).rejects.toThrow();
        } finally {
          await new Promise<void>((r) => {
            bigSrv.closeAllConnections();
            bigSrv.close(() => {
              r();
            });
          });
        }

        // GatewayLifecycle: start() rejects AFTER stop() (isStale catch branch)
        const { GatewayLifecycle } = await import("@ipab/host");
        await writeFile(
          path.join(root, "config.json"),
          JSON.stringify({
            "gateway.enabled": true,
            "gateway.port": 4123,
            "gateway.identityRef": "ref:main",
          }),
          "utf8",
        );
        let rejectLate!: (e: Error) => void;
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        const gwLate = new GatewayLifecycle({
          controller: {
            start: () =>
              new Promise<void>((_r, rej) => {
                rejectLate = rej;
                markStarted();
              }),
            stop: () => Promise.resolve(),
          },
          initTimeoutMs: 5_000,
          stopTimeoutMs: 50,
        });
        const initLate = gwLate.startAsync(root);
        await started;
        const stopLate = gwLate.stop();
        rejectLate(new Error("late fail"));
        await Promise.all([initLate, stopLate]);

        // L1Host default verifyDirectory=true path (fails fast when stateDir is a file) + stop()
        const { L1Host } = await import("@ipab/host");
        const rawHost = new L1Host({ stateDir: root, verifyDirectory: false });
        expect(() => rawHost.getStatus()).toThrow();
        const fileStateHost = new L1Host({
          stateDir: path.join(root, "not-a-dir-2"),
        });
        await writeFile(path.join(root, "not-a-dir-2"), "x", "utf8");
        await expect(fileStateHost.start()).rejects.toThrow();
        await fileStateHost.stop();

        // kernel-event-source: 500 response whose body is truncated mid-stream (socket reset)
        const { openKernelEventStream } = await import("@ipab/host");
        const epReset =
          process.platform === "win32"
            ? `\\\\.\\pipe\\ipab-reset-${Date.now()}`
            : path.join(root, "reset.sock");
        const resetSrv = http.createServer((_req, res) => {
          res.writeHead(500, {
            "Content-Type": "application/json",
            "Content-Length": "100",
          });
          res.write("{partial");
          res.destroy();
        });
        await new Promise<void>((r) => resetSrv.listen(epReset, r));
        try {
          await expect(
            openKernelEventStream(
              epReset,
              { topics: "*", sessions: "*" },
              new AbortController().signal,
            ),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
        } finally {
          await new Promise<void>((r) => {
            resetSrv.closeAllConnections();
            resetSrv.close(() => {
              r();
            });
          });
        }

        // kernel-content: mapKernelError with context=undefined, kind="path" (null & cid), kind="head", wrongKind
        const { mapKernelError } = await import("../src/kernel-content.js");
        expect(() =>
          mapKernelError(
            new KernelApiError({
              code: "content.pathConflict",
              message: "c",
              httpStatus: 409,
              detail: { kind: "path", index: 0, actual: null } as never,
            }),
          ),
        ).toThrow(/<absent>/);
        expect(() =>
          mapKernelError(
            new KernelApiError({
              code: "content.pathConflict",
              message: "c",
              httpStatus: 409,
              detail: { kind: "path", index: 0, actual: SAMPLE_CID } as never,
            }),
            "ctx",
          ),
        ).toThrow(SAMPLE_CID);
        expect(() =>
          mapKernelError(
            new KernelApiError({
              code: "content.headConflict",
              message: "h",
              httpStatus: 409,
              detail: { kind: "head", actual: SAMPLE_CID } as never,
            }),
          ),
        ).toThrow(SAMPLE_CID);

        // kernel-content: multi-file & multi-subdir plain directory upload (exercises sort comparators) + fsGet to file-as-ancestor error + fsGet single file on root "/"
        const multiDir = path.join(root, "multi-dir");
        await mkdir(path.join(multiDir, "z-sub"), { recursive: true });
        await mkdir(path.join(multiDir, "a-sub"), { recursive: true });
        await writeFile(path.join(multiDir, "z.txt"), "z", "utf8");
        await writeFile(path.join(multiDir, "a.txt"), "a", "utf8");
        await writeFile(path.join(multiDir, "z-sub", "f1.txt"), "1", "utf8");
        await writeFile(path.join(multiDir, "a-sub", "f2.txt"), "2", "utf8");
        await fsSet(client, "/multi", multiDir, { signal: sig });

        const blockerFile = path.join(root, "blocker-file");
        await writeFile(blockerFile, "x", "utf8");
        await expect(
          fsGet(
            client,
            { root: null, path: "/f.txt" },
            { output: path.join(blockerFile, "child.txt") },
          ),
        ).rejects.toThrow();

        // fsGet single file at root "/" with default derived filename (uses inspection.cid)
        (
          client.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValueOnce({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID_2,
          node: { kind: "file", size: "3", mediaType: "text/plain" },
        });
        process.chdir(root);
        try {
          await fsGet(client, { root: null, path: "/" }, { signal: sig });
        } finally {
          process.chdir(prevCwd);
        }

        // kernel-content: appInspect with VALID declared supportedSchemas CAR (L1657)
        const { encodeSchemaCar, streamChunks } =
          await import("@ipab/bundle-builder");
        const validSchemaCar = await encodeSchemaCar({
          contentType: "application/json",
          schema: { type: "object" },
        });
        const schemaCarChunks: Buffer[] = [];
        for await (const c of streamChunks(validSchemaCar.stream)) {
          schemaCarChunks.push(Buffer.from(c));
        }
        await validSchemaCar.close();
        const appValidDir = path.join(root, "app-valid-schemas");
        await mkdir(appValidDir, { recursive: true });
        await writeFile(
          path.join(appValidDir, ".bundle.yaml"),
          "title: Valid App\nentry: app.json\ntype: .bundle-type.yaml\n",
          "utf8",
        );
        await writeFile(
          path.join(appValidDir, ".bundle-type.yaml"),
          "contentType: application/json\n",
          "utf8",
        );
        await writeFile(
          path.join(appValidDir, "app.json"),
          JSON.stringify({
            name: "valid-app",
            version: "1.0.0",
            entry: "main.js",
            supportedSchemas: "schemas.car",
          }),
          "utf8",
        );
        await writeFile(
          path.join(appValidDir, "schemas.car"),
          Buffer.concat(schemaCarChunks),
        );
        const { buildBundle: buildB2 } = await import("../src/authoring.js");
        const validAppCarOut = path.join(root, "app-valid.car");
        await buildB2(appValidDir, { output: validAppCarOut });
        const validAppCarBytes = await readFile(validAppCarOut);
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: SAMPLE_CID_2,
          nodeCid: SAMPLE_CID_2,
          stream: Readable.from([validAppCarBytes]),
        });
        const inspValid = await appInspect(client, "valid-app", {
          signal: sig,
        });
        expect(inspValid.name).toBe("valid-app");

        // GatewayLifecycle: stop() immediately after startAsync() before diagnoseGatewayConfig finishes (L250)
        const gwCancel = new GatewayLifecycle({
          controller: {
            start: () => Promise.resolve(),
            stop: () => Promise.resolve(),
          },
        });
        const pStart = gwCancel.startAsync(root);
        await gwCancel.stop();
        await pStart;

        // cli/direct-commands: bundle assemble with default "." (first === undefined) + with import
        process.chdir(bDir);
        try {
          expect(
            await runCli(
              ["--state-dir", root, "bundle", "assemble", "--replace"],
              createTestIO().io,
              {},
              { workbenchClient: client },
            ),
          ).toBe(0);
        } finally {
          process.chdir(prevCwd);
        }

        // cli/session-commands: host run option parsing (fails fast when stateDir is a regular file)
        const fileAsDir = path.join(root, "not-a-dir");
        await writeFile(fileAsDir, "x", "utf8");
        const ioHostRun = createTestIO();
        const hostRunCode = await runCli(
          [
            "--state-dir",
            fileAsDir,
            "host",
            "run",
            "--trust-root",
            "root-key",
            "--node-bin",
            process.execPath,
            "--maintenance-interval-ms",
            "1000",
            "--lease-ttl-ms",
            "5000",
            "--max-bg-activities",
            "2",
            "--bg-idle-ttl-ms",
            "3000",
          ],
          ioHostRun.io,
          {},
        );
        expect(hostRunCode).toBe(1);

        // kernel-content: bundleInspectKernel with signal & open on non-bundle & appInspect declared/invalid supportedSchemas
        const { bundleInspectKernel } =
          await import("../src/kernel-content.js");
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: SAMPLE_CID_2,
          nodeCid: SAMPLE_CID_2,
          stream: Readable.from([carBytes]),
        });
        const inspKernel = await bundleInspectKernel(
          client,
          { root: null, path: "/" },
          { signal: sig },
        );
        expect(inspKernel.kind).toBe("content-bundle");

        // open on non-bundle file fails via resolveTargetBinding
        expect(
          await runCli(
            ["--state-dir", root, "open", "/f.txt"],
            createTestIO().io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(1);

        // appInspect with bundle containing supportedSchemas (declared & invalid)
        const { buildBundle } = await import("../src/authoring.js");
        const appDeclDir = path.join(root, "app-decl");
        await mkdir(appDeclDir, { recursive: true });
        await writeFile(
          path.join(appDeclDir, ".bundle.yaml"),
          "title: Decl App\nentry: app.json\ntype: .bundle-type.yaml\n",
          "utf8",
        );
        await writeFile(
          path.join(appDeclDir, ".bundle-type.yaml"),
          "contentType: application/json\n",
          "utf8",
        );
        await writeFile(
          path.join(appDeclDir, "app.json"),
          JSON.stringify({
            name: "decl-app",
            version: "1.0.0",
            entry: "main.js",
            supportedSchemas: "schemas.car",
          }),
          "utf8",
        );
        await writeFile(
          path.join(appDeclDir, "schemas.car"),
          "not-a-valid-car",
          "utf8",
        );
        const declCarOut = path.join(root, "app-decl.car");
        await buildBundle(appDeclDir, { output: declCarOut });
        const declCarBytes = await readFile(declCarOut);
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: SAMPLE_CID_2,
          nodeCid: SAMPLE_CID_2,
          stream: Readable.from([declCarBytes]),
        });
        const inspDecl = await appInspect(client, "decl-app", { signal: sig });
        expect(inspDecl.name).toBe("decl-app");

        // kernel-content: multi-block (>262 KiB) UnixFS file inside a bundle CAR extracted via fsGet (hits dag-pb file recursion & multi-chunk write)
        const bigBundleDir = path.join(root, "big-bundle");
        await mkdir(bigBundleDir, { recursive: true });
        await writeFile(
          path.join(bigBundleDir, ".bundle.yaml"),
          "title: Big\nentry: big.bin\ntype: .bundle-type.yaml\n",
          "utf8",
        );
        await writeFile(
          path.join(bigBundleDir, ".bundle-type.yaml"),
          "contentType: application/octet-stream\n",
          "utf8",
        );
        await writeFile(
          path.join(bigBundleDir, "big.bin"),
          Buffer.alloc(300_000, 0x42),
        );
        const bigCarOut = path.join(root, "big.car");
        await buildB2(bigBundleDir, { output: bigCarOut });
        const bigCarBytes = await readFile(bigCarOut);
        (client.downloadCar as ReturnType<typeof vi.fn>).mockReset();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: SAMPLE_CID_2,
          nodeCid: SAMPLE_CID_2,
          stream: Readable.from([bigCarBytes]),
        });
        const bigExportDir = path.join(root, "big-exported");
        const bigGot = await fsGet(
          client,
          { root: null, path: "/bigdir" },
          { output: bigExportDir },
        );
        expect(bigGot.bytesWritten).toBeGreaterThanOrEqual(300_000);

        // kernel-content: fsGet with empty CAR (0 roots -> error)
        const { CarWriter } = await import("@ipld/car");
        const { writer: emptyCarWriter, out: emptyCarOut } = CarWriter.create(
          [],
        );
        const emptyCarPromise = (async () => {
          const parts: Buffer[] = [];
          for await (const c of emptyCarOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await emptyCarWriter.close();
        const emptyCarBytes = await emptyCarPromise;
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: SAMPLE_CID_2,
          nodeCid: SAMPLE_CID_2,
          stream: Readable.from([emptyCarBytes]),
        });
        await expect(
          fsGet(
            client,
            { root: null, path: "/badcar" },
            { output: path.join(root, "badcar-out") },
          ),
        ).rejects.toThrow(/root/i);

        // kernel-content: fsGet with non-dagPb root CAR (raw block as directory root -> error)
        const { CID: MultiformatsCid } = await import("multiformats/cid");
        const { sha256: mhSha256 } = await import("multiformats/hashes/sha2");
        const rawBlock = Buffer.from("not-a-dir");
        const rawCid = MultiformatsCid.createV1(
          0x55,
          await mhSha256.digest(rawBlock),
        );
        const { writer: rawCarWriter, out: rawCarOut } = CarWriter.create([
          rawCid,
        ]);
        const rawCarPromise = (async () => {
          const parts: Buffer[] = [];
          for await (const c of rawCarOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await rawCarWriter.put({ cid: rawCid, bytes: rawBlock });
        await rawCarWriter.close();
        const rawCarBytes = await rawCarPromise;
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: rawCid.toString(),
          nodeCid: rawCid.toString(),
          stream: Readable.from([rawCarBytes]),
        });
        await expect(
          fsGet(
            client,
            { root: null, path: "/rawdir" },
            { output: path.join(root, "rawdir-out") },
          ),
        ).rejects.toThrow();

        // kernel-content: fsSet with a schema-only .car (contains dag-cbor block -> L468)
        const schemaCarPath = path.join(root, "only-schema.car");
        await writeFile(schemaCarPath, Buffer.concat(schemaCarChunks));
        await expect(
          fsSet(client, "/schema-car", schemaCarPath, { signal: sig }),
        ).rejects.toThrow(/Unsupported block codec/);

        // kernel-content: appSet, appRm, bindingSet, bindingRm with signal
        const { appSet, appRm, bindingSet, bindingRm } =
          await import("../src/kernel-content.js");
        await appSet(client, "sig-app", SAMPLE_CID_2, {
          replace: true,
          signal: sig,
        });
        await appRm(client, "sig-app", { signal: sig });
        await bindingSet(client, SAMPLE_SCHEMA_CID, SAMPLE_CID_2, {
          replace: true,
          signal: sig,
        });
        await bindingRm(client, SAMPLE_SCHEMA_CID, { signal: sig });

        // l1-ipc.ts: server sends early 415 response while Readable stream is still yielding chunks (hits responseReceived / isStopped)
        const epEarly =
          process.platform === "win32"
            ? `\\\\.\\pipe\\ipab-early-${Date.now()}`
            : path.join(root, "early.sock");
        const earlySrv = http.createServer((_req, res) => {
          res.writeHead(415, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "UNSUPPORTED_MEDIA_TYPE",
                message: "early reject",
              },
            }),
          );
        });
        await new Promise<void>((r) => earlySrv.listen(epEarly, r));
        try {
          const cliEarly = new L1IpcClient({ endpoint: epEarly });
          async function* slowGen(): AsyncGenerator<Buffer> {
            yield Buffer.from("chunk-1");
            await new Promise((r) => setTimeout(r, 40));
            yield Buffer.from("chunk-2");
          }
          await expect(
            cliEarly.uploadFile(Readable.from(slowGen())),
          ).rejects.toMatchObject({ statusCode: 415 });
        } finally {
          await new Promise<void>((r) => {
            earlySrv.closeAllConnections();
            earlySrv.close(() => {
              r();
            });
          });
        }

        // kernel-content.ts: dag-pb CARs covering missing root block, missing child block, inline UnixFS file data, and HAMT directory
        const dagPb = await import("@ipld/dag-pb");
        const { UnixFS } = await import("ipfs-unixfs");

        // 1) CAR whose declared root block is missing -> uploadCarWithProbe throws (L423)
        const fakeRootBytes = Buffer.from("missing-root");
        const fakeRootCid = MultiformatsCid.createV1(
          0x55,
          await mhSha256.digest(fakeRootBytes),
        );
        const { writer: missRootW, out: missRootOut } = CarWriter.create([
          fakeRootCid,
        ]);
        const missRootP = (async () => {
          const parts: Buffer[] = [];
          for await (const c of missRootOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await missRootW.close();
        const missRootCarPath = path.join(root, "missing-root.car");
        await writeFile(missRootCarPath, await missRootP);
        await expect(
          fsSet(client, "/miss-root", missRootCarPath),
        ).rejects.toThrow();

        // 2) Directory CAR referencing a missing child block -> fsGet throws (L1067)
        const missChildDirBytes = dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [{ Name: "ghost.txt", Tsize: 5, Hash: fakeRootCid }],
        });
        const missChildDirCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(missChildDirBytes),
        );
        const { writer: mcW, out: mcOut } = CarWriter.create([missChildDirCid]);
        const mcP = (async () => {
          const parts: Buffer[] = [];
          for await (const c of mcOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await mcW.put({ cid: missChildDirCid, bytes: missChildDirBytes });
        await mcW.close();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: missChildDirCid.toString(),
          nodeCid: missChildDirCid.toString(),
          stream: Readable.from([await mcP]),
        });
        await expect(
          fsGet(
            client,
            { root: null, path: "/miss-child" },
            { output: path.join(root, "mc-out") },
          ),
        ).rejects.toThrow();

        // 3) Directory CAR with inline UnixFS dag-pb file data + HAMT-sharded-directory (L1023, L1057, L1062)
        const inlineFileBytes = dagPb.encode({
          Data: new UnixFS({
            type: "file",
            data: Buffer.from("inline-content"),
          }).marshal(),
          Links: [],
        });
        const inlineFileCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(inlineFileBytes),
        );
        const hamtSubBytes = dagPb.encode({
          Data: new UnixFS({ type: "hamt-sharded-directory" }).marshal(),
          Links: [{ Name: "0Ahello.txt", Tsize: 14, Hash: inlineFileCid }],
        });
        const hamtSubCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(hamtSubBytes),
        );
        const hamtRootBytes = dagPb.encode({
          Data: new UnixFS({ type: "hamt-sharded-directory" }).marshal(),
          Links: [{ Name: "00", Tsize: hamtSubBytes.length, Hash: hamtSubCid }],
        });
        const hamtRootCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(hamtRootBytes),
        );
        const { writer: hamtW, out: hamtOut } = CarWriter.create([hamtRootCid]);
        const hamtP = (async () => {
          const parts: Buffer[] = [];
          for await (const c of hamtOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await hamtW.put({ cid: hamtRootCid, bytes: hamtRootBytes });
        await hamtW.put({ cid: hamtSubCid, bytes: hamtSubBytes });
        await hamtW.put({ cid: inlineFileCid, bytes: inlineFileBytes });
        await hamtW.close();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: hamtRootCid.toString(),
          nodeCid: hamtRootCid.toString(),
          stream: Readable.from([await hamtP]),
        });
        const hamtGot = await fsGet(
          client,
          { root: null, path: "/hamt" },
          { output: path.join(root, "hamt-out") },
        );
        expect(hamtGot.filesWritten).toBe(1);

        // 4) dag-pb file referencing a missing child block -> fsGet throws (L1011)
        const brokenFileBytes = dagPb.encode({
          Data: new UnixFS({ type: "file", blockSizes: [5n] }).marshal(),
          Links: [{ Name: "", Tsize: 5, Hash: fakeRootCid }],
        });
        const brokenFileCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(brokenFileBytes),
        );
        const brokenDirBytes = dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [{ Name: "broken.bin", Tsize: 5, Hash: brokenFileCid }],
        });
        const brokenDirCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(brokenDirBytes),
        );
        const { writer: brW, out: brOut } = CarWriter.create([brokenDirCid]);
        const brP = (async () => {
          const parts: Buffer[] = [];
          for await (const c of brOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await brW.put({ cid: brokenDirCid, bytes: brokenDirBytes });
        await brW.put({ cid: brokenFileCid, bytes: brokenFileBytes });
        await brW.close();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: brokenDirCid.toString(),
          nodeCid: brokenDirCid.toString(),
          stream: Readable.from([await brP]),
        });
        await expect(
          fsGet(
            client,
            { root: null, path: "/broken-file" },
            { output: path.join(root, "br-out") },
          ),
        ).rejects.toThrow();

        // kernel-content: normalizeKernelPath empty string with allowRoot true & false
        const { normalizeKernelPath: normKP } =
          await import("../src/kernel-content.js");
        expect(normKP("", { allowRoot: true })).toBe("/");
        expect(() => normKP("", { allowRoot: false })).toThrow();

        // l1-ipc.ts: downloadFile & downloadCar 200 responses with NO Content-Type header (hits L265 & L776)
        const epNoCt =
          process.platform === "win32"
            ? `\\\\.\\pipe\\ipab-noct-${Date.now()}`
            : path.join(root, "noct.sock");
        const noCtSrv = http.createServer((_req, res) => {
          res.writeHead(200, {
            "IPAB-Root-Cid": SAMPLE_CID,
            "IPAB-Node-Cid": SAMPLE_CID_2,
            ETag: '"e"',
            "Accept-Ranges": "bytes",
            "Content-Length": "1",
          });
          res.end("x");
        });
        await new Promise<void>((r) => noCtSrv.listen(epNoCt, r));
        try {
          const cliNoCt = new L1IpcClient({ endpoint: epNoCt });
          await expect(
            cliNoCt.downloadFile({ target: { root: null, path: "/" } }),
          ).rejects.toMatchObject({ statusCode: 502 });
          await expect(
            cliNoCt.downloadCar({ target: { root: null, path: "/" } }),
          ).rejects.toMatchObject({ statusCode: 502 });
        } finally {
          await new Promise<void>((r) => {
            noCtSrv.closeAllConnections();
            noCtSrv.close(() => {
              r();
            });
          });
        }

        // kernel-content.ts: additional CAR & path branches (///, root dir fsGet default name, nested subdir CAR, missing dir root block, dag-cbor child, dag-pb without Data/Name, CIDv0 block)
        expect(normKP("/", { allowRoot: true })).toBe("/");
        expect(() => normKP("///", { allowRoot: true })).toThrow();
        expect(() => normKP("///", { allowRoot: false })).toThrow();

        // fsGet directory at root "/" without output (uses inspection.cid as defaultDirName -> L1223)
        (
          client.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValueOnce({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID_2,
          node: { kind: "directory", entries: "1", invalidManifest: false },
        });
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: SAMPLE_CID_2,
          nodeCid: SAMPLE_CID_2,
          stream: Readable.from([carBytes]),
        });
        process.chdir(root);
        try {
          await fsGet(client, { root: null, path: "/" }, { signal: sig });
        } finally {
          process.chdir(prevCwd);
        }

        // fsGet directory CAR with missing root block (L1045)
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: fakeRootCid.toString(),
          nodeCid: fakeRootCid.toString(),
          stream: Readable.from([await readFile(missRootCarPath)]),
        });
        await expect(
          fsGet(
            client,
            { root: null, path: "/miss-dir-root" },
            { output: path.join(root, "mdr-out") },
          ),
        ).rejects.toThrow();

        // fsGet directory CAR with nested subdirectory (sub/leaf.txt -> L1077) and dag-pb without Data (L1052)
        const leafRaw = Buffer.from("leaf-in-sub");
        const leafRawCid = MultiformatsCid.createV1(
          0x55,
          await mhSha256.digest(leafRaw),
        );
        const nestedSubBytes = dagPb.encode({
          Links: [
            { Name: "leaf.txt", Tsize: leafRaw.length, Hash: leafRawCid },
          ],
        });
        const nestedSubCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(nestedSubBytes),
        );
        const nestedRootBytes = dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [
            { Name: "sub", Tsize: nestedSubBytes.length, Hash: nestedSubCid },
          ],
        });
        const nestedRootCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(nestedRootBytes),
        );
        const { writer: nW, out: nOut } = CarWriter.create([nestedRootCid]);
        const nP = (async () => {
          const parts: Buffer[] = [];
          for await (const c of nOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await nW.put({ cid: nestedRootCid, bytes: nestedRootBytes });
        await nW.put({ cid: nestedSubCid, bytes: nestedSubBytes });
        await nW.put({ cid: leafRawCid, bytes: leafRaw });
        await nW.close();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: nestedRootCid.toString(),
          nodeCid: nestedRootCid.toString(),
          stream: Readable.from([await nP]),
        });
        const nestedGot = await fsGet(
          client,
          { root: null, path: "/nested-dir" },
          { output: path.join(root, "nested-out") },
        );
        expect(nestedGot.filesWritten).toBe(1);

        // fsGet directory CAR with dag-cbor child block (non-dagPb/non-raw -> L1017)
        const cborChildBytes = Buffer.from([0xa0]);
        const cborChildCid = MultiformatsCid.createV1(
          0x71,
          await mhSha256.digest(cborChildBytes),
        );
        const cborDirBytes = dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [{ Name: "bad.cbor", Tsize: 1, Hash: cborChildCid }],
        });
        const cborDirCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(cborDirBytes),
        );
        const { writer: cbW, out: cbOut } = CarWriter.create([cborDirCid]);
        const cbP = (async () => {
          const parts: Buffer[] = [];
          for await (const c of cbOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await cbW.put({ cid: cborDirCid, bytes: cborDirBytes });
        await cbW.put({ cid: cborChildCid, bytes: cborChildBytes });
        await cbW.close();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: cborDirCid.toString(),
          nodeCid: cborDirCid.toString(),
          stream: Readable.from([await cbP]),
        });
        await expect(
          fsGet(
            client,
            { root: null, path: "/cbor-child" },
            { output: path.join(root, "cbor-out") },
          ),
        ).rejects.toThrow();

        // fsGet CAR with CIDv0 block -> decodeCarStreamToBlocks rejects (L561)
        const v0Cid = MultiformatsCid.createV0(
          await mhSha256.digest(nestedRootBytes),
        );
        const { writer: v0W, out: v0Out } = CarWriter.create([v0Cid]);
        const v0P = (async () => {
          const parts: Buffer[] = [];
          for await (const c of v0Out) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await v0W.put({ cid: v0Cid, bytes: nestedRootBytes });
        await v0W.close();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: v0Cid.toString(),
          nodeCid: v0Cid.toString(),
          stream: Readable.from([await v0P]),
        });
        await expect(
          fsGet(
            client,
            { root: null, path: "/v0-dir" },
            { output: path.join(root, "v0-out") },
          ),
        ).rejects.toThrow();

        // 5) uploadCarWithProbe on a CAR with a missing referenced child block (L465)
        const mcCarPath = path.join(root, "miss-child.car");
        await writeFile(mcCarPath, await mcP);
        await expect(fsSet(client, "/mc-car", mcCarPath)).rejects.toThrow();

        // 6) fsGet directory CAR with a dag-pb file without Data (L1021)
        const noDataFileBytes = dagPb.encode({
          Links: [{ Name: "", Tsize: leafRaw.length, Hash: leafRawCid }],
        });
        const noDataFileCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(noDataFileBytes),
        );
        const noDataDirBytes = dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [
            { Name: "nodata.bin", Tsize: leafRaw.length, Hash: noDataFileCid },
          ],
        });
        const noDataDirCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(noDataDirBytes),
        );
        const { writer: ndW, out: ndOut } = CarWriter.create([noDataDirCid]);
        const ndP = (async () => {
          const parts: Buffer[] = [];
          for await (const c of ndOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await ndW.put({ cid: noDataDirCid, bytes: noDataDirBytes });
        await ndW.put({ cid: noDataFileCid, bytes: noDataFileBytes });
        await ndW.put({ cid: leafRawCid, bytes: leafRaw });
        await ndW.close();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: noDataDirCid.toString(),
          nodeCid: noDataDirCid.toString(),
          stream: Readable.from([await ndP]),
        });
        const ndGot = await fsGet(
          client,
          { root: null, path: "/nd-dir" },
          { output: path.join(root, "nd-out") },
        );
        expect(ndGot.filesWritten).toBe(1);

        // 7) fsGet directory CAR with a nameless link (L1056)
        const noNameDirBytes = dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [{ Tsize: leafRaw.length, Hash: leafRawCid }],
        });
        const noNameDirCid = MultiformatsCid.createV1(
          dagPb.code,
          await mhSha256.digest(noNameDirBytes),
        );
        const { writer: nnW, out: nnOut } = CarWriter.create([noNameDirCid]);
        const nnP = (async () => {
          const parts: Buffer[] = [];
          for await (const c of nnOut) parts.push(Buffer.from(c));
          return Buffer.concat(parts);
        })();
        await nnW.put({ cid: noNameDirCid, bytes: noNameDirBytes });
        await nnW.put({ cid: leafRawCid, bytes: leafRaw });
        await nnW.close();
        (client.downloadCar as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
          rootCid: noNameDirCid.toString(),
          nodeCid: noNameDirCid.toString(),
          stream: Readable.from([await nnP]),
        });
        await expect(
          fsGet(
            client,
            { root: null, path: "/nn-dir" },
            { output: path.join(root, "nn-out") },
          ),
        ).rejects.toThrow();

        // 8) fsLs on explicit ipfs://<cid> root (hits non-null target.root branch in fsLs & fsStat)
        await fsLs(client, { root: SAMPLE_CID, path: "/" }, { signal: sig });
        await fsStat(
          client,
          { root: SAMPLE_CID, path: "/f.txt" },
          { signal: sig },
        );

        // 9) fsSet with an existing file at a non-root path using expect + replace=false + signal
        const extraFile = path.join(root, "extra-branch.txt");
        await writeFile(extraFile, "extra", "utf8");
        await fsSet(client, "/extra-branch", extraFile, {
          expect: SAMPLE_CID,
          signal: sig,
        });

        // 10) appInspect by CID directly (hits appName === "" fallback branch L1669)
        const inspByCid = await appInspect(client, SAMPLE_CID_2, {
          signal: sig,
        });
        expect(inspByCid.cid).toBe(SAMPLE_CID_2);

        // 11) bindingResolve & bindingList rethrow non-NOT_FOUND errors (L1723, L1853)
        const { bindingResolve } = await import("../src/kernel-content.js");
        (
          client.content.inspect as ReturnType<typeof vi.fn>
        ).mockRejectedValueOnce(new Error("transport failure"));
        await expect(bindingResolve(client, SAMPLE_SCHEMA_CID)).rejects.toThrow(
          "transport failure",
        );
        (client.content.list as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
          new Error("list failure"),
        );
        await expect(bindingList(client)).rejects.toThrow("list failure");

        // processIO.err non-TTY
        const { processIO } = await import("../src/cli/format.js");
        const writeSpy = vi
          .spyOn(process.stderr, "write")
          .mockImplementation(() => true);
        try {
          processIO.err("test-err", false);
          expect(writeSpy).toHaveBeenCalled();
        } finally {
          writeSpy.mockRestore();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("host run stops host and suppresses readiness if SIGTERM arrives before start completes (STAB-04)", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "ipab-cli-late-sigterm-"));
      const { L1Host } = await import("@ipab/host");
      const startSpy = vi
        .spyOn(L1Host.prototype, "start")
        .mockImplementation((signal?: AbortSignal) => {
          process.emit("SIGTERM");
          expect(signal?.aborted).toBe(true);
          return Promise.resolve({
            endpoint: "mock://late-sigterm",
          } as Awaited<ReturnType<(typeof L1Host.prototype)["start"]>>);
        });
      const stopSpy = vi
        .spyOn(L1Host.prototype, "stop")
        .mockResolvedValue(undefined);
      const waitSpy = vi
        .spyOn(L1Host.prototype, "waitForStop")
        .mockResolvedValue(undefined);
      const io = createTestIO();
      try {
        const code = await runCli(
          ["--state-dir", root, "host", "run"],
          io.io,
          {},
        );
        expect(code).toBe(1);
        expect(io.out).toEqual([]);
        expect(io.err.join("\n")).toContain(
          "Host startup interrupted by signal.",
        );
        expect(stopSpy).toHaveBeenCalledTimes(1);
        expect(waitSpy).not.toHaveBeenCalled();
      } finally {
        startSpy.mockRestore();
        stopSpy.mockRestore();
        waitSpy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);
