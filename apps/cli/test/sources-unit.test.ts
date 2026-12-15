import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { bundleLimits, ContentBundleError, openBundle } from "@ipab/bundle";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { IpfsStore } from "@ipab/ipfs-store";
import * as authoring from "../src/authoring.js";
import * as skillDefinition from "../src/skill-definition.js";
import { HostError, message } from "../src/errors.js";
import { getBundle } from "../src/get.js";
import { publicationSource } from "../src/publish-source.js";
import { bundledSkillSource, seedSkillSource } from "../src/skill-source.js";
import { captureSource } from "../src/source-bundle.js";
import { seedTemplateSource, templateSource } from "../src/template-source.js";
import { jsonBundle } from "../src/swarm.js";

describe("getBundle edge cases", { tags: ["mock"] }, () => {
  const noteType = {
    contentType: "application/json",
    schema: { type: "object" },
  } as const;
  let work: string;
  let store: IpfsStore;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "get-unit-"));
    store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("Missing mocked block")) },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
    await rm(work, { recursive: true, force: true });
  });

  it("rejects destinations that cross a regular file or symlink", async () => {
    const cid = await jsonBundle(store, noteType, { ok: true });
    const filePath = join(work, "blocker.txt");
    await writeFile(filePath, "file");
    await expect(
      getBundle(store, cid, join(filePath, "nested")),
    ).rejects.toThrow(/symlink|cross a file/i);

    const realDir = join(work, "real-dir");
    await mkdir(realDir);
    const linkDir = join(work, "link-dir");
    await symlink(
      realDir,
      linkDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      getBundle(store, cid, join(linkDir, "nested")),
    ).rejects.toThrow(/symbolic link|symlink|cross a file/i);
  });

  it("cleans up temporary directory when export fails", async () => {
    const cid = await jsonBundle(store, noteType, { ok: true });
    let tempDir = "";
    vi.spyOn(authoring, "scaffoldFiles").mockImplementationOnce(
      async (directory) => {
        tempDir = directory;
        await writeFile(join(directory, "leftover.txt"), "busy");
        throw new Error("Simulated scaffold failure");
      },
    );
    try {
      await expect(getBundle(store, cid)).rejects.toThrow(
        "Simulated scaffold failure",
      );
      expect(tempDir).toBeTruthy();
      await expect(
        import("node:fs").then((fs) => fs.existsSync(tempDir)),
      ).resolves.toBe(false);
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves tree depth protection while streaming downloads above 64 MiB", async () => {
    const cid = await jsonBundle(store, noteType, { ok: true });
    const rootCid = CID.parse(cid);
    const readSpy = vi.spyOn(store, "read");

    // Recursive directory chain exceeding bundleLimits.depth
    readSpy.mockImplementation(() =>
      Promise.resolve({
        type: "directory",
        entries: async function* () {
          yield await Promise.resolve({ name: "sub", cid: rootCid });
        },
      } as unknown as Awaited<ReturnType<IpfsStore["read"]>>),
    );
    await expect(getBundle(store, cid, join(work, "deep"))).rejects.toThrow(
      "exceeds Bundle limits",
    );

    const chunk = new Uint8Array(1024 * 1024);
    const chunksNeeded = 65;
    const fileCid = CID.createV1(0x55, rootCid.multihash);
    readSpy.mockImplementation((target) => {
      if (target.toString() === rootCid.toString()) {
        return Promise.resolve({
          type: "directory",
          entries: async function* () {
            yield await Promise.resolve({ name: "huge.bin", cid: fileCid });
          },
        } as unknown as Awaited<ReturnType<IpfsStore["read"]>>);
      }
      return Promise.resolve({
        type: "file",
        content: async function* () {
          for (let i = 0; i < chunksNeeded; i++)
            yield await Promise.resolve(chunk);
        },
      } as unknown as Awaited<ReturnType<IpfsStore["read"]>>);
    });
    const destination = await getBundle(store, cid, join(work, "huge"));
    expect((await stat(join(destination, "huge.bin"))).size).toBe(
      chunksNeeded * chunk.length,
    );
  });
});

describe("skill-source builtin loader", { tags: ["unit"] }, () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads both seedSkillSource and bundledSkillSource from the builtin CAR", async () => {
    const seed = await seedSkillSource();
    expect(seed.cid).toMatch(/^bafy/u);
    expect(seed.blocks.size).toBeGreaterThan(0);

    const bundled = await bundledSkillSource();
    expect(bundled.cid).toBe(seed.cid);
    expect(bundled.files.has("SKILL.md")).toBe(true);
  });

  it("rejects when the builtin skill identity is not ipab", async () => {
    vi.spyOn(skillDefinition, "skillIdentity").mockResolvedValueOnce("other");
    await expect(seedSkillSource()).rejects.toThrow(
      "IPAB Skill seed identity must be ipab.",
    );
  });
});

describe("publicationSource edge cases", { tags: ["mock"] }, () => {
  let work: string;
  let store: IpfsStore;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "publish-source-"));
    store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("Missing mocked block")) },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
    await rm(work, { recursive: true, force: true });
  });

  it("I07/I08/I09: stages selected sources with their exact identity and rejects malformed explicit Bundles without fallback", async () => {
    const roots: string[] = [];
    const owner = {
      retain: () => Promise.resolve(),
      importBlocks: async (
        session: string,
        blocks: readonly { cid: CID; bytes: Uint8Array }[],
        root: CID | string,
      ) => {
        expect(session).toBe("source-unit");
        for (const block of blocks) await store.put(block.cid, block.bytes);
        roots.push(root.toString());
        return root.toString();
      },
    };
    const operation = { owner, session: "source-unit" };
    for (const extension of ["json", "yaml", "yml", "md", "txt"]) {
      const source = join(work, `note.${extension}`);
      const data = extension === "json" ? '{"note":true}' : "note";
      await writeFile(source, data);
      const cid = await publicationSource(source, store, operation);
      const bundle = await openBundle(CID.parse(cid), {
        resolveCid: (key) => store.block.get(key.toString()),
      });
      expect(bundle.manifest.entry).toBe(`note.${extension}`);
      const chunks: Uint8Array[] = [];
      for await (const chunk of await bundle.readFile(bundle.manifest.entry))
        chunks.push(chunk);
      expect(Buffer.concat(chunks).toString("utf8")).toBe(data);
      expect(await publicationSource(cid, store, operation)).toBe(cid);
    }
    expect(roots).toHaveLength(5);
    const invalid = join(work, "invalid-explicit");
    await mkdir(invalid);
    await writeFile(
      join(invalid, "package.json"),
      '{"name":"fallback-must-not-run"}',
    );
    await writeFile(
      join(invalid, ".bundle.yaml"),
      "title: Broken\nentry: missing.json\ntype: missing.yaml\n",
    );
    await expect(
      publicationSource(invalid, store, operation),
    ).rejects.toThrow();
    expect(roots).toHaveLength(5);
    for (const input of ["ipab://local/note", "builtin:node-app.v1"])
      await expect(publicationSource(input, store, operation)).rejects.toThrow(
        "does not accept URIs",
      );
    const directory = join(work, "selected-bundle");
    await mkdir(join(directory, "dist"), { recursive: true });
    await writeFile(
      join(directory, ".bundle.yaml"),
      "title: Selected\nentry: entry.json\ntype: .bundle-type.yaml\n",
    );
    await writeFile(
      join(directory, ".bundle-type.yaml"),
      "contentType: application/json\n",
    );
    await writeFile(join(directory, "entry.json"), '{"selected":true}');
    await writeFile(join(directory, "kept.txt"), "kept Bundle resource");
    await writeFile(join(directory, "ignored.txt"), "excluded");
    await writeFile(join(directory, "dist/old.txt"), "excluded output");
    await writeFile(join(directory, ".bundle-ignore"), "/ignored.txt\n");
    const directoryCid = await publicationSource(directory, store, operation);
    const directoryBundle = await openBundle(CID.parse(directoryCid), {
      resolveCid: (key) => store.block.get(key.toString()),
    });
    expect(directoryBundle.files).toContain("kept.txt");
    expect(directoryBundle.files).not.toContain("ignored.txt");
    expect(directoryBundle.files).not.toContain("dist/old.txt");

    const sourceProject = join(work, "source-project");
    await mkdir(join(sourceProject, "node_modules"), { recursive: true });
    await writeFile(
      join(sourceProject, "package.json"),
      '{"name":"source-project","scripts":{"build":"never execute"}}',
    );
    await writeFile(join(sourceProject, ".gitignore"), "ignored.txt\n");
    await writeFile(
      join(sourceProject, "kept.txt"),
      "untracked project resource",
    );
    await writeFile(
      join(sourceProject, "ignored.txt"),
      "excluded project file",
    );
    await writeFile(
      join(sourceProject, "node_modules/ignored.txt"),
      "excluded dependencies",
    );
    const projectCid = await publicationSource(sourceProject, store, operation);
    const projectBundle = await openBundle(CID.parse(projectCid), {
      resolveCid: (key) => store.block.get(key.toString()),
    });
    expect(projectBundle.manifest.entry).toBe("package.json");
    expect(projectBundle.files).toContain("kept.txt");
    expect(projectBundle.files).not.toContain("ignored.txt");
    expect(projectBundle.files).not.toContain("node_modules/ignored.txt");
    const source = join(work, "failed.txt");
    await writeFile(source, "failure");
    let failed = false;
    await expect(
      publicationSource(source, store, {
        owner: {
          ...owner,
          importBlocks: () => Promise.reject(new Error("stage sentinel")),
        },
        session: "source-unit",
        onImportFailure: () => {
          failed = true;
        },
      }),
    ).rejects.toThrow("stage sentinel");
    expect(failed).toBe(true);
    const project = join(work, "changing-project");
    await mkdir(project);
    await writeFile(
      join(project, "package.json"),
      '{"name":"changing-project"}',
    );
    await writeFile(join(project, "note.txt"), "before");
    await expect(
      publicationSource(project, store, {
        owner: {
          ...owner,
          importBlocks: async (...args) => {
            const result = await owner.importBlocks(args[0], args[1], args[2]);
            await writeFile(join(project, "note.txt"), "changed during stage");
            return result;
          },
        },
        session: "source-unit",
      }),
    ).rejects.toThrow("source changed");
  });

  it("rejects missing paths, symlinks, dotfiles, and unsupported file extensions", async () => {
    await expect(
      publicationSource(join(work, "does-not-exist"), store),
    ).rejects.toThrow("Publication SOURCE must be an exact CID");

    const realDir = join(work, "real");
    await mkdir(realDir);
    const linkPath = join(work, "link");
    await symlink(
      realDir,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(publicationSource(linkPath, store)).rejects.toThrow(
      "never a symlink",
    );

    const unsupported = join(work, "binary.bin");
    await writeFile(unsupported, "data");
    await expect(publicationSource(unsupported, store)).rejects.toThrow(
      "File entry/type is ambiguous",
    );

    const reserved = join(work, ".bundle.yaml");
    await writeFile(reserved, "title: x\n");
    await expect(publicationSource(reserved, store)).rejects.toThrow(
      "reserved Bundle metadata filenames",
    );

    const reservedType = join(work, ".bundle-type.yaml");
    await writeFile(reservedType, "contentType: text/plain\n");
    await expect(publicationSource(reservedType, store)).rejects.toThrow(
      "reserved Bundle metadata filenames",
    );
  });

  it("publishes standalone text files (including dotfiles) and detects concurrent source directory mutation", async () => {
    const mdFile = join(work, "note.md");
    await writeFile(mdFile, "# Hello\n");
    const mdCid = await publicationSource(mdFile, store);
    expect(mdCid).toMatch(/^bafy/u);
    expect(await publicationSource(mdCid, store)).toBe(mdCid);

    const dotMdFile = join(work, ".acceptance-note.md");
    await writeFile(dotMdFile, "# Hidden note\n");
    const dotMdCid = await publicationSource(dotMdFile, store);
    expect(dotMdCid).toMatch(/^bafy/u);

    // Directory with explicit .bundle.yaml
    const bundleDir = join(work, "explicit-bundle");
    await mkdir(bundleDir);
    await writeFile(
      join(bundleDir, ".bundle.yaml"),
      JSON.stringify({
        title: "Explicit",
        entry: "entry.json",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(bundleDir, ".bundle-type.yaml"),
      JSON.stringify({ contentType: "application/json" }),
    );
    await writeFile(join(bundleDir, "entry.json"), '{"v":1}');
    const dirCid = await publicationSource(bundleDir, store);
    expect(dirCid).toMatch(/^bafy/u);

    // Single-root .car file
    const carPath = join(work, "bundle.car");
    const encoded = await encodeBundleCar(
      memoryTree(
        new Map<string, Uint8Array>([
          [
            ".bundle.yaml",
            new TextEncoder().encode(
              JSON.stringify({
                title: "Car",
                entry: "entry.json",
                type: ".bundle-type.yaml",
              }),
            ),
          ],
          [
            ".bundle-type.yaml",
            new TextEncoder().encode(
              JSON.stringify({ contentType: "application/json" }),
            ),
          ],
          ["entry.json", new TextEncoder().encode("{}")],
        ]),
      ),
    );
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of encoded.stream) chunks.push(chunk);
      await writeFile(carPath, Buffer.concat(chunks));
    } finally {
      await encoded.close();
    }
    expect(await publicationSource(carPath, store)).toBe(
      encoded.cid.toString(),
    );
    const controller = new AbortController();
    const canceled = new HostError(
      "Canceled CAR source",
      130,
      "CANCELLED",
      "publication",
    );
    await expect(
      publicationSource(carPath, store, {
        owner: {
          retain: () => Promise.resolve(),
          importBlocks: () => {
            controller.abort(canceled);
            return Promise.reject(new Error("Wrapped import cancellation"));
          },
        },
        session: "car-cancellation",
        options: { signal: controller.signal },
      }),
    ).rejects.toBe(canceled);

    const dir = join(work, "mutating-dir");
    await mkdir(dir);
    await writeFile(join(dir, "package.json"), '{"name":"demo"}\n');
    await writeFile(join(dir, "index.txt"), "v1");

    const originalPut = store.put.bind(store);
    let mutated = false;
    vi.spyOn(store, "put").mockImplementation(async (cid, bytes) => {
      if (!mutated) {
        mutated = true;
        await writeFile(join(dir, "index.txt"), "v2-changed");
      }
      return originalPut(cid, bytes);
    });
    await expect(publicationSource(dir, store)).rejects.toThrow(
      "Publication source changed while capturing its Bundle",
    );
  });
});

describe("templateSource edge cases", { tags: ["unit"] }, () => {
  let work: string;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "template-source-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(work, { recursive: true, force: true });
  });

  it("rejects non-CAR files, CID without resolver, non-template directories, and listing a file path", async () => {
    const plain = join(work, "plain.txt");
    await writeFile(plain, "hello");
    await expect(templateSource(plain, {})).rejects.toThrow(
      "Bundle directory, single-root .car or exact CID",
    );

    const seed = await seedTemplateSource("node");
    await expect(templateSource(seed.cid, {})).rejects.toThrow(
      "requires a configured Store",
    );

    // Listing a file path inside a template CID throws "must be a directory"
    await expect(seed.tree.list(".bundle.yaml")).rejects.toThrow(
      "must be a directory",
    );
    const rootEntries = await seed.tree.list("");
    expect(rootEntries.some((entry) => entry.kind === "file")).toBe(true);

    // Non-template .car file is rejected
    const carPath = join(work, "wrong.car");
    const wrongEncoded = await encodeBundleCar(
      memoryTree(
        new Map<string, Uint8Array>([
          [
            ".bundle.yaml",
            new TextEncoder().encode(
              JSON.stringify({
                title: "Wrong",
                entry: "data.json",
                type: ".bundle-type.yaml",
              }),
            ),
          ],
          [
            ".bundle-type.yaml",
            new TextEncoder().encode(
              JSON.stringify({ contentType: "application/json" }),
            ),
          ],
          ["data.json", new TextEncoder().encode("{}")],
        ]),
      ),
    );
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of wrongEncoded.stream) chunks.push(chunk);
      await writeFile(carPath, Buffer.concat(chunks));
    } finally {
      await wrongEncoded.close();
    }
    await expect(templateSource(carPath, {})).rejects.toThrow(
      "exact builtin project-template type CID",
    );

    // Directory with a non-template schema
    const wrongDir = join(work, "wrong-schema");
    await mkdir(wrongDir);
    await writeFile(
      join(wrongDir, ".bundle.yaml"),
      JSON.stringify({
        title: "Not a template",
        entry: "data.json",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(wrongDir, ".bundle-type.yaml"),
      JSON.stringify({ contentType: "application/json" }),
    );
    await writeFile(join(wrongDir, "data.json"), "{}");
    await expect(templateSource(wrongDir, {})).rejects.toThrow(
      "exact builtin project-template type CID",
    );
  });
});

describe("errors and source-bundle edge cases", { tags: ["unit"] }, () => {
  let work: string;

  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(resolve(".test-work"), "source-bundle-unit-"));
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it("formats ContentBundleError metadata, non-Error values, and redacts URLs", () => {
    expect(message("plain-string")).toBe("Unknown operation failure.");
    expect(
      message(
        new ContentBundleError(
          "MANIFEST_INVALID",
          "Bad field",
          ".bundle.yaml",
          "/entry",
        ),
      ),
    ).toBe("Bad field [.bundle.yaml] at /entry");
    expect(message(new ContentBundleError("MANIFEST_INVALID", "Minimal"))).toBe(
      "Minimal",
    );
    expect(
      message(
        new Error(
          "Fetch https://user:secret@example.test/v1/item?token=abc#frag and http://[::1 failed",
        ),
      ),
    ).toBe("Fetch https://example.test/v1/item and [redacted URL] failed");
  });

  it("rejects excessive directory depth and excluded synthesized .bundle.yaml", async () => {
    // Excluded .bundle.yaml when manifest is absent
    const excludedDir = join(work, "excluded-manifest");
    await mkdir(excludedDir);
    await writeFile(join(excludedDir, "package.json"), "{}");
    await writeFile(join(excludedDir, ".gitignore"), ".bundle.yaml\n");
    await expect(captureSource(excludedDir, [])).rejects.toThrow(
      "Source .bundle.yaml is excluded by .gitignore.",
    );

    // Existing .bundle-type.yaml preserved when .bundle.yaml is synthesized
    const keepTypeDir = join(work, "keep-type");
    await mkdir(keepTypeDir);
    await writeFile(join(keepTypeDir, "package.json"), "{}");
    await writeFile(
      join(keepTypeDir, ".bundle-type.yaml"),
      '{"contentType":"application/json"}\n',
    );
    const kept = await captureSource(keepTypeDir, []);
    expect(new TextDecoder().decode(kept.get(".bundle-type.yaml"))).toBe(
      '{"contentType":"application/json"}\n',
    );

    // Depth limit exceeded
    let deep = join(work, "deep");
    await mkdir(deep);
    for (let i = 0; i <= bundleLimits.depth; i++) {
      deep = join(deep, "d");
      await mkdir(deep);
    }
    await expect(captureSource(join(work, "deep"), [])).rejects.toThrow(
      "Bundle tree depth limit",
    );
  });
});
