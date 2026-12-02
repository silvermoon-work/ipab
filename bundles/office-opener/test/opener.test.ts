import { EventEmitter } from "node:events";
import type { SpawnOptions } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { encodeSchema } from "@ipab/bundle";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BundleInspection } from "../../../apps/cli/dist/context.js";
import { exportDocument, openDocument } from "../src/opener.js";
import formats from "../src/formats.json" with { type: "json" };

const { spawn } = vi.hoisted(() => ({
  spawn:
    vi.fn<
      (command: string, args: string[], options: SpawnOptions) => EventEmitter
    >(),
}));
vi.mock("node:child_process", () => ({ spawn }));

const folders: string[] = [];
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(
    folders
      .splice(0)
      .map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

async function setup(type = formats.docx) {
  const directory = await mkdtemp(join(tmpdir(), "ipab-office-test-"));
  folders.push(directory);
  const bytes = new Uint8Array([0x50, 0x4b, 0, 0xff, 0x80]);
  const inspection: BundleInspection = {
    cid: "content-cid",
    targetCid: "content-cid",
    title: "Office document",
    description: "",
    entry: "nested/incorrect.exe",
    schemaCid: (await encodeSchema(type)).cid.toString(),
    contentType: type.contentType,
    files: ["nested/incorrect.exe"],
  };
  const context = {
    inspectBundle: vi.fn(() => Promise.resolve(inspection)),
    readFile: vi.fn(() =>
      Promise.resolve(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      ),
    ),
  };
  return { context, directory, bytes, inspection };
}

describe("Office document export", { tags: ["mock"] }, () => {
  it.each(Object.entries(formats))(
    "exports %s entry bytes with a type-derived extension and preserves prior copies",
    async (extension, type) => {
      const { context, directory, bytes } = await setup(type);
      const file = await exportDocument(context, "content-cid", directory);
      expect(basename(file)).toBe(`document.${extension}`);
      expect(new Uint8Array(await readFile(file))).toEqual(bytes);
      expect(context.readFile).toHaveBeenCalledWith(
        "content-cid",
        "nested/incorrect.exe",
      );
      const next = await exportDocument(context, "content-cid", directory);
      expect(next).not.toBe(file);
      expect(await readFile(file)).toEqual(await readFile(next));
    },
  );

  it("rejects a resolved name or Artifact instead of an exact content CID", async () => {
    const { context, directory } = await setup();
    await expect(
      exportDocument(context, "ipab:///documents/test", directory),
    ).rejects.toThrow("exact content Bundle CID");
    expect(await readdir(directory)).toEqual([]);
    expect(context.readFile).not.toHaveBeenCalled();
  });

  it("rejects a similar MIME type with a different exact Schema", async () => {
    const { context, directory, inspection } = await setup();
    inspection.schemaCid = (
      await encodeSchema({ ...formats.docx, schema: true })
    ).cid.toString();
    await expect(
      exportDocument(context, "content-cid", directory),
    ).rejects.toThrow("Unsupported Office Bundle type");
    expect(await readdir(directory)).toEqual([]);
    expect(context.readFile).not.toHaveBeenCalled();
  });

  it("removes its own incomplete copy when the content stream fails", async () => {
    const { context, directory } = await setup();
    const kept = await exportDocument(context, "content-cid", directory);
    context.readFile.mockResolvedValue(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("Content unavailable"));
        },
      }),
    );
    await expect(
      exportDocument(context, "content-cid", directory),
    ).rejects.toThrow("Content unavailable");
    expect(await readdir(directory)).toHaveLength(1);
    expect(await readFile(kept)).toBeDefined();
  });

  it("reports inspection and entry read failures", async () => {
    const { context, directory } = await setup();
    context.inspectBundle.mockRejectedValueOnce(new Error("Inspection failed"));
    await expect(
      exportDocument(context, "content-cid", directory),
    ).rejects.toThrow("Inspection failed");
    context.readFile.mockRejectedValueOnce(new Error("Entry missing"));
    await expect(
      exportDocument(context, "content-cid", directory),
    ).rejects.toThrow("Entry missing");
    expect(await readdir(directory)).toEqual([]);
  });
});

describe("default application handoff", { tags: ["mock"] }, () => {
  it.each([
    ["win32", "powershell.exe"],
    ["darwin", "open"],
    ["linux", "xdg-open"],
  ] as const)(
    "uses %s without putting document paths in shell code",
    async (platform, command) => {
      const child = new EventEmitter();
      spawn.mockReturnValue(child);
      const file = join(tmpdir(), "quotes ' & $ spaces", "document.docx");
      const opened = openDocument(file, platform);
      expect(spawn).toHaveBeenCalledOnce();
      const [actualCommand, args, options] = spawn.mock.calls[0]!;
      expect(actualCommand).toBe(command);
      expect(options.shell).toBe(false);
      expect(options.env?.IPAB_OFFICE_DOCUMENT).toBe(file);
      if (platform === "win32") {
        expect(args.join(" ")).not.toContain(file);
        expect(args.join(" ")).toContain("$ErrorActionPreference = 'Stop'");
        expect(args.join(" ")).toContain("$env:IPAB_OFFICE_DOCUMENT");
      } else {
        expect(args).toEqual(platform === "darwin" ? ["--", file] : [file]);
      }
      child.emit("close", 0, null);
      await opened;
    },
  );

  it.each([
    [1, null],
    [null, "SIGTERM"],
  ])("rejects failed handoff (%s, %s)", async (code, signal) => {
    const child = new EventEmitter();
    spawn.mockReturnValue(child);
    const opened = openDocument("retained.docx", "linux");
    child.emit("close", code, signal);
    await expect(opened).rejects.toThrow(
      "local copy retained at retained.docx",
    );
  });

  it("reports a missing launcher and rejects unsupported platforms", async () => {
    const child = new EventEmitter();
    spawn.mockReturnValue(child);
    const opened = openDocument("retained.docx", "linux");
    child.emit("error", new Error("spawn ENOENT"));
    await expect(opened).rejects.toThrow("spawn ENOENT");
    await expect(openDocument("test.docx", "aix")).rejects.toThrow(
      "Unsupported operating system",
    );
  });
});
