import type { Dirent } from "node:fs";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { CarWriter } from "@ipld/car";
import * as dagPb from "@ipld/dag-pb";
import { HostError, HostFailureError } from "@ipab/host-client";
import { importer as importUnixfs } from "ipfs-unixfs-importer";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import type { WorkbenchClient } from "../src/workbench-client.js";
import { parse } from "../src/cli/parse.js";
import {
  bundleImportKernel,
  bundleInspectKernel,
  fsGet,
  fsLs,
  fsRm,
  fsSet,
  fsStat,
  normalizeKernelPath,
  parseKernelTarget,
  uploadCarWithProbe,
  type ContentClient,
} from "../src/kernel-content.js";
import { buildBundle } from "../src/authoring.js";
import { makeBundle } from "./bundle-diff-fixture.js";

vi.mock(import("node:fs/promises"), { spy: true });
vi.mock(import("ipfs-unixfs-importer"), { spy: true });

function createTestIO(): {
  io: IO;
  stdout: string[];
  stderr: string[];
  bytes: Buffer[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const bytes: Buffer[] = [];
  const io: IO = {
    out(text) {
      stdout.push(text);
    },
    outBytes(chunk) {
      bytes.push(Buffer.from(chunk));
    },
    err(text) {
      stderr.push(text);
    },
    tty: false,
    stdoutIsTty: false,
    confirm: () => Promise.resolve(false),
  };
  return { io, stdout, stderr, bytes };
}

async function makeRawBlock(
  text: string,
): Promise<{ cid: CID; bytes: Uint8Array }> {
  const bytes = Buffer.from(text, "utf8");
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  return { cid, bytes };
}

async function makeDirBlock(
  links: { name: string; cid: CID; size: number }[],
): Promise<{ cid: CID; bytes: Uint8Array }> {
  const bytes = dagPb.encode(
    dagPb.prepare({
      Data: new UnixFS({ type: "directory" }).marshal(),
      Links: links.map((l) => ({ Name: l.name, Hash: l.cid, Tsize: l.size })),
    }),
  );
  const cid = CID.createV1(dagPb.code, await sha256.digest(bytes));
  return { cid, bytes };
}

function contentClient(
  overrides: Partial<Omit<ContentClient, "content">>,
  content: Partial<ContentClient["content"]>,
): ContentClient {
  const unexpected = () => {
    throw new Error("Unexpected content client call");
  };
  return {
    uploadFile: unexpected,
    uploadCar: unexpected,
    downloadFile: unexpected,
    downloadCar: unexpected,
    ...overrides,
    content: {
      inspect: unexpected,
      list: unexpected,
      probe: unexpected,
      commit: unexpected,
      ...content,
    },
  };
}

describe(
  "kernel-content path & CLI parser unit tests",
  { tags: ["unit"] },
  () => {
    it("normalizes valid kernel paths and rejects unsafe segments", () => {
      expect(normalizeKernelPath("")).toBe("/");
      expect(normalizeKernelPath("/")).toBe("/");
      expect(normalizeKernelPath("docs/guide/")).toBe("/docs/guide");
      expect(normalizeKernelPath("/a/b/c")).toBe("/a/b/c");
      expect(() => normalizeKernelPath("/", { allowRoot: false })).toThrow(
        "must not be the root",
      );
      expect(() => normalizeKernelPath("/a/../b")).toThrow(
        "Invalid path segment",
      );
      expect(() => normalizeKernelPath("/a/./b")).toThrow(
        "Invalid path segment",
      );
      expect(() => normalizeKernelPath("/a\\b")).toThrow("Invalid kernel path");
      expect(() => normalizeKernelPath("/a\0b")).toThrow("Invalid kernel path");
      expect(() => normalizeKernelPath("/a/\x01b")).toThrow(
        "control characters",
      );
    });

    it("parses tree paths, ipfs:// URIs, and bare CIDs", () => {
      const sampleCid =
        "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
      expect(parseKernelTarget()).toEqual({ root: null, path: "/" });
      expect(parseKernelTarget("/docs/readme.md")).toEqual({
        root: null,
        path: "/docs/readme.md",
      });

      expect(parseKernelTarget(`ipfs://${sampleCid}`)).toEqual({
        root: sampleCid,
        path: "/",
      });
      expect(parseKernelTarget(`ipfs://${sampleCid}/sub/file.txt`)).toEqual({
        root: sampleCid,
        path: "/sub/file.txt",
      });
      expect(parseKernelTarget(sampleCid)).toEqual({
        root: sampleCid,
        path: "/",
      });
      expect(() => parseKernelTarget("ipab://local/docs")).toThrow(
        "Unsupported URI scheme",
      );
    });

    it("decodes only URI path segments and rejects malformed URIs without normalization", () => {
      const root =
        "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
      for (const [uri, path] of [
        ["C%23/%2520literal.txt", "/C#/%20literal.txt"],
        ["C%23/%20literal.txt", "/C#/ literal.txt"],
        ["notes/%252F.txt", "/notes/%2F.txt"],
        ["notes/%25GG.txt", "/notes/%GG.txt"],
        ["notes/a+b.txt", "/notes/a+b.txt"],
        ["%20file%20", "/ file "],
      ] as const) {
        expect(parseKernelTarget(`ipfs://${root}/${uri}`)).toEqual({
          root,
          path,
        });
        expect(parseKernelTarget(path)).toEqual({ root: null, path });
      }
      for (const target of [
        `ipfs://user@${root}/a`,
        `ipfs://${root}:80/a`,
        ...[
          "a?b",
          "a#frag",
          "a b",
          "a\u0001b",
          "a\ud800b",
          "a\\b",
          "%GG",
          "%FF",
          "%00",
          "C%23%2Fx",
          "C%23/%2e%2e/x",
          "C%23//x",
          "C%23/",
        ].map((path) => `ipfs://${root}/${path}`),
      ]) {
        expect(() => parseKernelTarget(target), target).toThrow();
      }
    });

    it("rejects removed swarm and store commands and validates CAS flags", () => {
      expect(() => parse(["swarm", "list"])).toThrow('Unknown command "swarm"');
      expect(() => parse(["store", "gc"])).toThrow('Unknown command "store"');
      expect(() => parse(["store", "usage"])).toThrow(
        'Unknown command "store"',
      );

      const sampleCid =
        "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
      expect(() =>
        parse(["fs", "set", "/a", "./a", "--replace", "--expect", sampleCid]),
      ).toThrow("mutually exclusive");

      const parsedSet = parse([
        "fs",
        "set",
        "/a",
        "./a",
        "--expect",
        sampleCid,
        "--json",
      ]);
      expect(parsedSet.path).toBe("fs set");
      expect(parsedSet.flags.json).toBe(true);
      expect(parsedSet.options.expect).toBe(sampleCid);
    });
  },
);

describe("kernel-content mock client behavior", { tags: ["mock"] }, () => {
  it("rejects NFC-colliding ordinary directory entries before building or importing blocks", async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-nfc-collision-"));
    const enumerate =
      vi.mocked<
        (path: string, options: { withFileTypes: true }) => Promise<Dirent[]>
      >(readdir);
    const importer = vi.mocked(importUnixfs);
    try {
      // APFS may not allow both spellings to coexist on disk.
      await writeFile(join(root, "first.txt"), "first");
      await writeFile(join(root, "second.txt"), "second");
      const entries = await readdir(root, { withFileTypes: true });
      entries.find((entry) => entry.name === "first.txt")!.name =
        "cafe\u0301#1.txt";
      entries.find((entry) => entry.name === "second.txt")!.name =
        "caf\u00e9#1.txt";
      enumerate.mockClear();
      enumerate.mockResolvedValueOnce(entries).mockResolvedValueOnce(entries);
      importer.mockClear();
      const uploadFile = vi.fn<ContentClient["uploadFile"]>();
      const uploadCar = vi.fn<ContentClient["uploadCar"]>();
      const probe = vi.fn<ContentClient["content"]["probe"]>();
      const commit = vi.fn<ContentClient["content"]["commit"]>();
      const client = contentClient(
        { uploadFile, uploadCar },
        { probe, commit },
      );

      const result = fsSet(client, "/collision", root);
      await expect(result).rejects.toBeInstanceOf(HostError);
      await expect(result).rejects.toMatchObject({
        code: "PATH_INVALID",
        message: "Directory contains NFC-colliding names: caf\u00e9#1.txt",
      });
      expect(enumerate).toHaveBeenLastCalledWith(root, {
        withFileTypes: true,
      });
      for (const call of [importer, uploadFile, uploadCar, probe, commit]) {
        expect(call).not.toHaveBeenCalled();
      }
    } finally {
      enumerate.mockReset();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the supplied signal when inspecting the pinned CAR root", async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-inspect-pinned-"));
    try {
      const source = await makeBundle(join(root, "source"), "Pinned bundle");
      const built = await buildBundle(source, {
        output: join(root, "bundle.car"),
      });
      const bytes = await readFile(built.output);
      const inspect = vi
        .fn<ContentClient["content"]["inspect"]>()
        .mockResolvedValue({
          rootCid: built.cid,
          cid: built.cid,
          node: { kind: "directory", entries: "3", invalidManifest: false },
        });
      const downloadCar = vi
        .fn<ContentClient["downloadCar"]>()
        .mockResolvedValue({
          rootCid: built.cid,
          nodeCid: built.cid,
          stream: Readable.from([bytes], { objectMode: false }),
        });
      const client = contentClient({ downloadCar }, { inspect });
      const signal = new AbortController().signal;
      const target = { root: null, path: "/pinned" };
      await expect(
        bundleInspectKernel(client, target, { signal }),
      ).resolves.toMatchObject({
        kind: "content-bundle",
        sourceKind: "cid",
        cid: built.cid,
        manifest: { title: "Pinned bundle" },
      });
      expect(inspect).toHaveBeenCalledExactlyOnceWith({ target }, { signal });
      expect(downloadCar).toHaveBeenCalledExactlyOnceWith({
        target: { root: built.cid, path: "/" },
        signal,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a downloaded CAR with valid framing but no blocks", async () => {
    const root = await makeDirBlock([]);
    const { writer, out } = CarWriter.create([root.cid]);
    const closing = writer.close();
    const bytes: Uint8Array[] = [];
    for await (const chunk of out) bytes.push(chunk);
    await closing;
    const cid = root.cid.toString();
    const client = contentClient(
      {
        downloadCar: vi.fn<ContentClient["downloadCar"]>().mockResolvedValue({
          rootCid: cid,
          nodeCid: cid,
          stream: Readable.from(bytes, { objectMode: false }),
        }),
      },
      {
        inspect: vi
          .fn<ContentClient["content"]["inspect"]>()
          .mockResolvedValue({
            rootCid: cid,
            cid,
            node: { kind: "directory", entries: "0", invalidManifest: false },
          }),
      },
    );
    await expect(
      bundleInspectKernel(client, { root: cid, path: "/" }),
    ).rejects.toThrow("Cannot read or verify bundle content.");
  });

  it("does not import a linked directory even when its destination is valid", async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-linked-import-"));
    try {
      const bundle = await makeBundle(join(root, "source"), "Bundle");
      const link = join(root, "linked");
      // Directory junctions require no elevated symlink privilege on Windows.
      await symlink(
        bundle,
        link,
        process.platform === "win32" ? "junction" : "dir",
      );
      const uploadCar = vi.fn();
      const content = { probe: vi.fn() };
      const client = contentClient({ uploadCar }, content);
      await expect(bundleImportKernel(client, link)).rejects.toThrow(
        "not a symbolic link",
      );
      expect(uploadCar).not.toHaveBeenCalled();
      expect(content.probe).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uploadCarWithProbe skips complete subtrees and uploads only missing blocks", async () => {
    const leafA = await makeRawBlock("leaf-a");
    const leafB = await makeRawBlock("leaf-b");
    const dir = await makeDirBlock([
      { name: "a", cid: leafA.cid, size: leafA.bytes.length },
      { name: "b", cid: leafB.cid, size: leafB.bytes.length },
    ]);
    const blocks = new Map<string, Uint8Array>([
      [dir.cid.toString(), dir.bytes],
      [leafA.cid.toString(), leafA.bytes],
      [leafB.cid.toString(), leafB.bytes],
    ]);

    // Case 1: Root is already complete -> 0 bytes uploaded
    const probeComplete = vi.fn(() =>
      Promise.resolve({
        states: ["complete" as const],
        protectedUntil: "2026-12-20T04:00:00.000Z",
      }),
    );
    const uploadCarSpy = vi.fn(() =>
      Promise.resolve({
        cid: dir.cid.toString(),
        protectedUntil: "2026-12-20T04:00:00.000Z",
      }),
    );
    const mockClientComplete = {
      content: { probe: probeComplete },
      uploadCar: uploadCarSpy,
    } as unknown as ContentClient;

    const skipped = await uploadCarWithProbe(
      mockClientComplete,
      dir.cid,
      blocks,
    );
    expect(skipped.uploadedBlocks).toBe(0);
    expect(skipped.skippedComplete).toBe(1);
    expect(uploadCarSpy).not.toHaveBeenCalled();

    // Case 2: Root is partial, leafA is complete, leafB is missing -> only leafB uploaded
    const probePartial = vi.fn(({ cids }: { cids: string[] }) =>
      Promise.resolve({
        states: cids.map((c) => {
          if (c === dir.cid.toString()) return "partial" as const;
          if (c === leafA.cid.toString()) return "complete" as const;
          return "missing" as const;
        }),
        protectedUntil: "2026-12-20T04:00:00.000Z",
      }),
    );
    const uploadCarDelta = vi.fn(() =>
      Promise.resolve({
        cid: dir.cid.toString(),
        protectedUntil: "2026-12-20T04:00:00.000Z",
      }),
    );
    const mockClientPartial = {
      content: { probe: probePartial },
      uploadCar: uploadCarDelta,
    } as unknown as ContentClient;

    const delta = await uploadCarWithProbe(mockClientPartial, dir.cid, blocks);
    expect(delta.uploadedBlocks).toBe(1);
    expect(delta.skippedComplete).toBe(1);
    expect(uploadCarDelta).toHaveBeenCalledTimes(1);
  });

  it("uploadCarWithProbe handles concurrent race where root is partial and all children become complete (ISS-005)", async () => {
    const child = await makeRawBlock("race-child");
    const dir = await makeDirBlock([
      { name: "child.txt", cid: child.cid, size: child.bytes.byteLength },
    ]);
    const blocks = new Map<string, Uint8Array>([
      [dir.cid.toString(), dir.bytes],
      [child.cid.toString(), child.bytes],
    ]);

    // Case 1: Re-probe confirms root is now complete -> 0-block upload avoided.
    const probeReprobeComplete = vi
      .fn()
      .mockResolvedValueOnce({
        states: ["partial"],
        protectedUntil: "2026-12-20T04:00:00.000Z",
      })
      .mockResolvedValueOnce({
        states: ["complete"],
        protectedUntil: "2026-12-20T04:00:00.000Z",
      })
      .mockResolvedValueOnce({
        states: ["complete"],
        protectedUntil: "2026-12-20T04:05:00.000Z",
      });
    const uploadNever = vi.fn();
    const clientVerified = {
      content: { probe: probeReprobeComplete },
      uploadCar: uploadNever,
    } as unknown as ContentClient;

    const verified = await uploadCarWithProbe(clientVerified, dir.cid, blocks);
    expect(verified.cid).toBe(dir.cid.toString());
    expect(verified.uploadedBlocks).toBe(0);
    expect(verified.protectedUntil).toBe("2026-12-20T04:05:00.000Z");
    expect(uploadNever).not.toHaveBeenCalled();

    // Case 2: Re-probe still not complete -> falls back to uploading full closure (never 0-block CAR).
    const probeReprobeStillPartial = vi
      .fn()
      .mockResolvedValueOnce({
        states: ["partial"],
        protectedUntil: "2026-12-20T04:00:00.000Z",
      })
      .mockResolvedValueOnce({
        states: ["complete"],
        protectedUntil: "2026-12-20T04:00:00.000Z",
      })
      .mockResolvedValueOnce({
        states: ["partial"],
        protectedUntil: "2026-12-20T04:00:00.000Z",
      });
    const uploadFallback = vi.fn(() =>
      Promise.resolve({
        cid: dir.cid.toString(),
        protectedUntil: "2026-12-20T04:10:00.000Z",
      }),
    );
    const clientFallback = {
      content: { probe: probeReprobeStillPartial },
      uploadCar: uploadFallback,
    } as unknown as ContentClient;

    const fallback = await uploadCarWithProbe(clientFallback, dir.cid, blocks);
    expect(fallback.cid).toBe(dir.cid.toString());
    expect(fallback.uploadedBlocks).toBe(2);
    expect(fallback.protectedUntil).toBe("2026-12-20T04:10:00.000Z");
    expect(uploadFallback).toHaveBeenCalledTimes(1);
  });

  it("fsLs follows ABI §4.2 pagination continuation and filters hidden entries", async () => {
    const dirCid =
      "bafybeid24s36f4da6pfcadpyzmnqgg5fscrbygy7x46hjenre73uttiykm";
    const listMock = vi
      .fn()
      .mockResolvedValueOnce({
        rootCid: dirCid,
        cid: dirCid,
        entries: [
          { name: ".hidden", cid: "bafybeihidden", kind: "file" },
          { name: "alpha", cid: "bafybeialpha", kind: "file" },
        ],
        next: "alpha",
      })
      .mockResolvedValueOnce({
        rootCid: dirCid,
        cid: dirCid,
        entries: [{ name: "beta", cid: "bafybeibeta", kind: "file" }],
        next: null,
      });

    const client = { content: { list: listMock } } as unknown as ContentClient;
    const res = await fsLs(client, { root: null, path: "/" });
    expect(res.entries.map((e) => e.name)).toEqual(["alpha", "beta"]);
    expect(listMock).toHaveBeenNthCalledWith(
      2,
      { target: { root: dirCid, path: "/" }, after: "alpha", limit: 1024 },
      undefined,
    );
  });

  it("maps content.pathConflict and content.notFound to typed HostError codes", async () => {
    const sampleCid =
      "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
    const client = {
      content: {
        inspect: vi.fn(() =>
          Promise.reject(
            new HostFailureError({
              code: "content.notFound",
              message: "path missing",
              httpStatus: 404,
              detail: null,
            }),
          ),
        ),
        commit: vi.fn(() =>
          Promise.reject(
            new HostFailureError({
              code: "content.pathConflict",
              message: "expect mismatch",
              httpStatus: 409,
              detail: { kind: "path", index: 0, actual: sampleCid },
            }),
          ),
        ),
      },
    } as unknown as ContentClient;

    await expect(
      fsStat(client, { root: null, path: "/missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", exitCode: 1 });
    await expect(fsSet(client, "/exists", sampleCid)).rejects.toMatchObject({
      code: "CONFLICT",
      exitCode: 3,
    });
    await expect(
      fsRm(client, "/exists", { expect: sampleCid }),
    ).rejects.toMatchObject({ code: "CONFLICT", exitCode: 3 });

    const headConflictClient = {
      content: {
        commit: vi.fn(() =>
          Promise.reject(
            new HostFailureError({
              code: "content.headConflict",
              message: "head mismatch",
              httpStatus: 409,
              detail: { kind: "head", actual: sampleCid },
            }),
          ),
        ),
      },
    } as unknown as ContentClient;
    await expect(
      fsSet(headConflictClient, "/exists", sampleCid, {
        expectedHead: sampleCid,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", exitCode: 3 });
  });

  it("exits with code 3 and structured CONFLICT JSON on fs/app/binding CAS conflicts", async () => {
    const sampleCid =
      "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
    const schemaCid =
      "bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454";

    const makeConflictClient = (
      code: "content.pathConflict" | "content.headConflict",
    ) =>
      ({
        content: {
          commit: vi.fn(() =>
            Promise.reject(
              new HostFailureError({
                code,
                message:
                  code === "content.pathConflict"
                    ? "path already bound"
                    : "head mismatch",
                httpStatus: 409,
                detail:
                  code === "content.pathConflict"
                    ? { kind: "path", index: 0, actual: sampleCid }
                    : { kind: "head", actual: sampleCid },
              }),
            ),
          ),
        },
      }) as unknown as ContentClient;

    const cases: readonly {
      readonly argv: readonly string[];
      readonly code: "content.pathConflict" | "content.headConflict";
    }[] = [
      {
        argv: ["fs", "set", "/notes/x", sampleCid, "--json"],
        code: "content.pathConflict",
      },
      {
        argv: [
          "fs",
          "set",
          "/notes/x",
          sampleCid,
          "--expected-head",
          sampleCid,
          "--json",
        ],
        code: "content.headConflict",
      },
      {
        argv: ["fs", "rm", "/notes/x", "--expect", sampleCid, "--json"],
        code: "content.pathConflict",
      },
      {
        argv: ["app", "set", "qa-app", sampleCid, "--json"],
        code: "content.pathConflict",
      },
      {
        argv: ["app", "rm", "qa-app", "--expect", sampleCid, "--json"],
        code: "content.pathConflict",
      },
      {
        argv: ["binding", "set", schemaCid, sampleCid, "--json"],
        code: "content.pathConflict",
      },
      {
        argv: ["binding", "rm", schemaCid, "--expect", sampleCid, "--json"],
        code: "content.pathConflict",
      },
    ];

    for (const tc of cases) {
      const io = createTestIO();
      const exitCode = await runCli(tc.argv, io.io, process.env, {
        workbenchClient: makeConflictClient(tc.code) as never,
      });
      expect(exitCode).toBe(3);
      const parsed = JSON.parse(io.stdout[0]!) as {
        error: {
          code: string;
          details: { status: number; kernelCode: string };
        };
      };
      expect(parsed.error.code).toBe("CONFLICT");
      expect(parsed.error.details.status).toBe(409);
      expect(parsed.error.details.kernelCode).toBe(tc.code);
    }
  });

  it("runs CLI commands with injected KernelClient and local config/help/version", async () => {
    const sampleCid =
      "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
    const tmp = await mkdtemp(join(tmpdir(), "ipab-cli-unit-"));
    try {
      const localFile = join(tmp, "note.txt");
      await writeFile(localFile, "hello", "utf8");

      const mockClient = {
        content: {
          list: vi.fn(() =>
            Promise.resolve({
              rootCid: sampleCid,
              cid: sampleCid,
              entries: [{ name: "note.txt", cid: sampleCid, kind: "file" }],
              next: null,
            }),
          ),
          inspect: vi.fn(() =>
            Promise.resolve({
              rootCid: sampleCid,
              cid: sampleCid,
              node: { kind: "file", size: "5" },
            }),
          ),
          commit: vi.fn(() =>
            Promise.resolve({
              headCid: sampleCid,
              previousHead: sampleCid,
              cursor: "boot:1",
            }),
          ),
        },
        uploadFile: vi.fn(() =>
          Promise.resolve({
            cid: sampleCid,
            protectedUntil: "2026-12-20T04:00:00.000Z",
          }),
        ),
        downloadFile: vi.fn(() =>
          Promise.resolve({
            status: 200,
            rootCid: sampleCid,
            nodeCid: sampleCid,
            etag: `"${sampleCid}"`,
            acceptRanges: "bytes",
            contentLength: 5,
            contentRange: null,
            stream: Readable.from([Buffer.from("hello", "utf8")]),
          }),
        ),
      } as unknown as ContentClient;

      // --version
      const verIo = createTestIO();
      expect(await runCli(["--version"], verIo.io)).toBe(0);
      expect(verIo.stdout[0]).toMatch(/^\d+\.\d+\.\d+/);

      // --help
      const helpIo = createTestIO();
      expect(await runCli(["--help"], helpIo.io)).toBe(0);
      expect(helpIo.stdout[0]).toContain("ipab-kernel");
      expect(helpIo.stdout[0]).not.toContain("swarm");

      // fs set / ls / stat / cat / rm
      const wbClient = mockClient as unknown as WorkbenchClient;
      const setIo = createTestIO();
      expect(
        await runCli(
          ["--state-dir", tmp, "fs", "set", "/note.txt", localFile, "--json"],
          setIo.io,
          process.env,
          { workbenchClient: wbClient },
        ),
      ).toBe(0);
      expect((JSON.parse(setIo.stdout[0]!) as { cid: string }).cid).toBe(
        sampleCid,
      );

      const lsIo = createTestIO();
      expect(
        await runCli(
          ["--state-dir", tmp, "fs", "ls", "--json"],
          lsIo.io,
          process.env,
          { workbenchClient: wbClient },
        ),
      ).toBe(0);
      expect(
        (JSON.parse(lsIo.stdout[0]!) as { entries: unknown[] }).entries,
      ).toHaveLength(1);

      const catIo = createTestIO();
      expect(
        await runCli(
          ["--state-dir", tmp, "fs", "cat", "/note.txt"],
          catIo.io,
          process.env,
          { workbenchClient: wbClient },
        ),
      ).toBe(0);
      expect(Buffer.concat(catIo.bytes).toString("utf8")).toBe("hello");

      // config set / get / unset
      const cfgIo = createTestIO();
      expect(
        await runCli(
          ["--state-dir", tmp, "config", "set", "bundle.outputDir", "out"],
          cfgIo.io,
        ),
      ).toBe(0);
      const getIo = createTestIO();
      expect(
        await runCli(
          ["--state-dir", tmp, "config", "get", "bundle.outputDir", "--json"],
          getIo.io,
        ),
      ).toBe(0);
      expect((JSON.parse(getIo.stdout[0]!) as { value: string }).value).toBe(
        "out",
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fsGet writes single files via exclusive temp file and cleans up on error without overwriting existing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ipab-fsget-atomic-"));
    try {
      const dest = join(dir, "out.bin");
      const existing = join(dir, "existing.bin");
      await writeFile(existing, "original", "utf8");

      const makeClient = (
        streamFactory: () => Readable,
        contentLength: number,
      ): ContentClient => ({
        content: {
          inspect: vi.fn().mockResolvedValue({
            rootCid: "bafyroot",
            cid: "bafyfile",
            node: { kind: "file", size: String(contentLength) },
          }),
          list: vi.fn(),
          probe: vi.fn(),
          commit: vi.fn(),
        },
        uploadFile: vi.fn(),
        uploadCar: vi.fn(),
        downloadFile: vi.fn().mockResolvedValue({
          status: 200,
          rootCid: "bafyroot",
          nodeCid: "bafyfile",
          etag: '"bafyfile"',
          acceptRanges: "bytes",
          contentLength,
          contentRange: null,
          stream: streamFactory(),
        }),
        downloadCar: vi.fn(),
      });

      const res = await fsGet(
        makeClient(() => Readable.from([Buffer.from("hello-world")]), 11),
        { root: null, path: "/out.bin" },
        { output: dest },
      );
      expect(res.bytesWritten).toBe(11);
      expect(await readFile(dest, "utf8")).toBe("hello-world");

      await expect(
        fsGet(
          makeClient(() => Readable.from([Buffer.from("new")]), 3),
          { root: null, path: "/existing.bin" },
          { output: existing },
        ),
      ).rejects.toMatchObject({ code: "DESTINATION_EXISTS" });
      expect(await readFile(existing, "utf8")).toBe("original");

      const brokenTarget = join(dir, "broken.bin");
      await expect(
        fsGet(
          makeClient(() => Readable.from([Buffer.from("short")]), 100),
          { root: null, path: "/broken.bin" },
          { output: brokenTarget },
        ),
      ).rejects.toMatchObject({ code: "INCOMPLETE_DOWNLOAD" });

      const files = await readdir(dir);
      expect(files.filter((f) => f.endsWith(".part"))).toEqual([]);
      expect(files).not.toContain("broken.bin");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
