import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import {
  appInspect,
  appList,
  appRm,
  appSet,
  bindingInspect,
  bindingList,
  bindingResolve,
  bindingRm,
  bindingSet,
  bundleImportKernel,
  bundleInspectKernel,
  fsCat,
  fsGet,
  fsLs,
  fsRm,
  fsSet,
  fsStat,
} from "../src/kernel-content.js";
import { ensureKernel, L1Host, type KernelHandle } from "@ipab/host";

const execFileAsync = promisify(execFile);
const cliMain = fileURLToPath(new URL("../dist/main.js", import.meta.url));

async function readTree(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries<"directory" | Buffer>(
    await Promise.all(
      entries.map(async (entry) => {
        const fullPath = path.join(entry.parentPath, entry.name);
        const relativePath = path
          .relative(root, fullPath)
          .split(path.sep)
          .join("/");
        if (entry.isDirectory()) return [relativePath, "directory"] as const;
        if (entry.isFile())
          return [relativePath, await readFile(fullPath)] as const;
        throw new Error(`Unexpected entry type: ${relativePath}`);
      }),
    ),
  );
}

describe(
  "kernel-content real ipab-kernel e2e",
  { tags: ["release-e2e"] },
  () => {
    it(
      "round-trips empty directories through CLI fs get and MCP fs_get after a Host restart",
      { timeout: 60_000 },
      async () => {
        const root = await mkdtemp(
          path.join(await realpath(tmpdir()), "ipab-fs-get-e2e-"),
        );
        const stateDir = path.join(root, "state");
        const cliArgs = [cliMain, "--state-dir", stateDir];
        const cli = async (...args: string[]): Promise<unknown> => {
          const { stdout } = await execFileAsync(
            process.execPath,
            [...cliArgs, "--json", ...args],
            { timeout: 10_000 },
          );
          return JSON.parse(stdout) as unknown;
        };
        const importCid = async (target: string, source: string) => {
          const result = await cli("fs", "set", target, source);
          if (
            !result ||
            typeof result !== "object" ||
            !("cid" in result) ||
            typeof result.cid !== "string"
          ) {
            throw new Error(`No CID returned for ${target}`);
          }
          return result.cid;
        };
        const newHost = () =>
          new L1Host({
            stateDir,
            verifyDirectory: false,
            maintenanceIntervalMs: 0,
          });
        const mcp = new Client({ name: "fs-get-e2e", version: "1.0.0" });
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [...cliArgs, "mcp"],
        });
        let host = newHost();
        try {
          await host.start();
          const fixtures = [];
          for (const kind of ["directory", "bundle"] as const) {
            for (const hasEmptyDirs of [true, false]) {
              const id = `${kind}-${hasEmptyDirs ? "empty-dirs" : "control"}`;
              const source = path.join(root, id);
              const target = `/${id}`;
              await mkdir(path.join(source, "assets"), { recursive: true });
              await writeFile(path.join(source, "README.md"), "# Round trip\n");
              await writeFile(
                path.join(source, "assets", "payload.bin"),
                Buffer.from([0, 1, 255]),
              );
              if (kind === "bundle") {
                await writeFile(
                  path.join(source, ".bundle.yaml"),
                  'title: "Round trip"\ndescription: "Export fixture"\nentry: "README.md"\ntype: ".bundle-type.yaml"\n',
                );
                await writeFile(
                  path.join(source, ".bundle-type.yaml"),
                  'contentType: "text/markdown"\n',
                );
              }
              if (hasEmptyDirs) {
                await mkdir(path.join(source, "empty"));
                await mkdir(path.join(source, "only", "nested", "empty"), {
                  recursive: true,
                });
              }
              fixtures.push({
                id,
                kind,
                target,
                cid: await importCid(target, source),
                tree: await readTree(source),
              });
            }
          }

          await host.stop();
          host = newHost();
          const started = await host.start();
          console.log("Restarted kernel:", started.kernel?.implementation);
          await mcp.connect(transport);

          for (const { id, kind, target, cid, tree } of fixtures) {
            const files = Object.values(tree).filter((entry) =>
              Buffer.isBuffer(entry),
            );
            for (const via of ["cli", "mcp"] as const) {
              const output = path.join(root, `${id}-${via}`);
              const result =
                via === "cli"
                  ? await cli("fs", "get", target, "--output", output)
                  : await mcp.callTool({
                      name: "fs_get",
                      arguments: { target, output },
                    });
              const expected = {
                cid,
                kind,
                destination: output,
                filesWritten: files.length,
                bytesWritten: files.reduce(
                  (total, file) => total + file.length,
                  0,
                ),
              };
              if (via === "mcp") {
                expect(result).toMatchObject({ structuredContent: expected });
                expect(result).not.toMatchObject({ isError: true });
              } else {
                expect(result).toMatchObject(expected);
              }
              const actualTree = await readTree(output);
              const reimportedCid = await importCid(`/${id}-${via}`, output);
              console.log(`${id} via ${via}:`, {
                original: cid,
                reimported: reimportedCid,
                directories: Object.keys(actualTree)
                  .filter((entry) => actualTree[entry] === "directory")
                  .sort(),
              });
              expect.soft(actualTree, `${id} via ${via}`).toEqual(tree);
              expect.soft(reimportedCid, `${id} via ${via}`).toBe(cid);
            }
          }
        } finally {
          try {
            await transport.close();
          } finally {
            await host.stop();
            await rm(root, {
              recursive: true,
              force: true,
              maxRetries: 10,
              retryDelay: 100,
            });
          }
        }
      },
    );

    it(
      "verifies fs set/ls/stat/cat/get, probe deduplication, CAS conflicts, fs rm, and /ipab/{apps,bindings}",
      { timeout: 60_000 },
      async () => {
        const root = await mkdtemp(
          path.join(await realpath(tmpdir()), "ipab-content-e2e-"),
        );
        const stateDir = path.join(root, "state");
        const workDir = path.join(root, "work");
        await mkdir(workDir, { recursive: true });

        let handle: KernelHandle | null = null;
        try {
          handle = await ensureKernel({ stateDir, mode: "managed" });
          const { client } = handle;

          // 1. Single file: fs set -> fs ls / fs stat / fs cat / fs get
          const helloFile = path.join(workDir, "hello.txt");
          const helloContent = "Hello IPAB 0.3.0 Kernel!\n";
          await writeFile(helloFile, helloContent, "utf8");

          const setFileRes = await fsSet(client, "/notes/hello.txt", helloFile);
          expect(setFileRes.path).toBe("/notes/hello.txt");
          expect(setFileRes.cid).toMatch(/^bafy/);

          const statFile = await fsStat(client, {
            root: null,
            path: "/notes/hello.txt",
          });
          expect(statFile.kind).toBe("file");
          expect(statFile.cid).toBe(setFileRes.cid);
          expect(statFile.size).toBe(Buffer.byteLength(helloContent, "utf8"));

          const lsRoot = await fsLs(
            client,
            { root: null, path: "/" },
            { recursive: true },
          );
          expect(lsRoot.entries.map((e) => e.path)).toContain(
            "notes/hello.txt",
          );

          const catFile = await fsCat(client, {
            root: null,
            path: "/notes/hello.txt",
          });
          expect(Buffer.from(catFile.bytes).toString("utf8")).toBe(
            helloContent,
          );

          const downloadedFile = path.join(workDir, "downloaded-hello.txt");
          const getFileRes = await fsGet(
            client,
            { root: null, path: "/notes/hello.txt" },
            { output: downloadedFile },
          );
          expect(getFileRes.filesWritten).toBe(1);
          expect(await readFile(downloadedFile, "utf8")).toBe(helloContent);

          // 2. Content Bundle directory: fs set -> fs stat / fs cat --entry / fs get / bundle inspect
          const bundleDir = path.join(workDir, "guide-bundle");
          await mkdir(path.join(bundleDir, "assets"), { recursive: true });
          await writeFile(
            path.join(bundleDir, ".bundle.yaml"),
            'title: "Kernel Guide"\ndescription: "Real kernel bundle test"\nentry: "README.md"\ntype: ".bundle-type.yaml"\n',
          );
          await writeFile(
            path.join(bundleDir, ".bundle-type.yaml"),
            'contentType: "text/markdown"\n',
          );
          await writeFile(
            path.join(bundleDir, "README.md"),
            "# Kernel Guide\nHello from UnixFS v1!\n",
          );
          await writeFile(
            path.join(bundleDir, "assets", "note.txt"),
            "nested asset payload",
          );

          const setBundleRes = await fsSet(client, "/docs/guide", bundleDir);
          expect(setBundleRes.upload).not.toBeNull();
          expect(setBundleRes.upload!.uploadedBlocks).toBeGreaterThan(0);

          const statBundle = await fsStat(client, {
            root: null,
            path: "/docs/guide",
          });
          expect(statBundle.kind).toBe("bundle");
          expect(statBundle.isBundle).toBe(true);
          expect(statBundle.cid).toBe(setBundleRes.cid);
          expect(statBundle.manifest?.title).toBe("Kernel Guide");
          expect(statBundle.manifest?.entry).toBe("README.md");
          expect(statBundle.tid).toMatch(/^bafyre/);

          const catEntry = await fsCat(
            client,
            { root: null, path: "/docs/guide" },
            { entry: true },
          );
          expect(Buffer.from(catEntry.bytes).toString("utf8")).toBe(
            "# Kernel Guide\nHello from UnixFS v1!\n",
          );

          const extractedDir = path.join(workDir, "extracted-guide");
          const getBundleRes = await fsGet(
            client,
            { root: null, path: "/docs/guide" },
            { output: extractedDir },
          );
          expect(getBundleRes.kind).toBe("bundle");
          expect(getBundleRes.filesWritten).toBe(4);
          expect(
            await readFile(path.join(extractedDir, "README.md"), "utf8"),
          ).toBe("# Kernel Guide\nHello from UnixFS v1!\n");
          expect(
            await readFile(
              path.join(extractedDir, "assets", "note.txt"),
              "utf8",
            ),
          ).toBe("nested asset payload");

          const inspected = await bundleInspectKernel(client, {
            root: null,
            path: "/docs/guide",
          });
          expect(inspected.cid).toBe(setBundleRes.cid);
          expect(inspected.schemaCid).toBe(statBundle.tid);
          expect(inspected.validation.entry?.status).toBe("schema-absent");

          // 3. Re-importing identical subtree hits content.probe "complete" (0 blocks uploaded)
          const reimport = await bundleImportKernel(client, bundleDir);
          expect(reimport.cid).toBe(setBundleRes.cid);
          expect(reimport.uploadedBlocks).toBe(0);
          expect(reimport.skippedComplete).toBe(1);

          // 4. CAS conflict tests: absent conflict, stale expect, stale expectedHead, concurrent race
          await expect(
            fsSet(client, "/notes/hello.txt", helloFile),
          ).rejects.toMatchObject({ code: "CONFLICT", exitCode: 3 });

          const wrongCid = setBundleRes.cid;
          await expect(
            fsSet(client, "/notes/hello.txt", helloFile, { expect: wrongCid }),
          ).rejects.toMatchObject({ code: "CONFLICT", exitCode: 3 });

          await expect(
            fsSet(client, "/notes/stale-head.txt", helloFile, {
              expectedHead: setFileRes.previousHead,
            }),
          ).rejects.toMatchObject({ code: "CONFLICT", exitCode: 3 });

          // Concurrent CAS race on the same new path: exactly 1 succeeds, 1 fails with CONFLICT
          const fileA = path.join(workDir, "race-a.txt");
          const fileB = path.join(workDir, "race-b.txt");
          await writeFile(fileA, "winner-a", "utf8");
          await writeFile(fileB, "winner-b", "utf8");

          const raceResults = await Promise.allSettled([
            fsSet(client, "/race/slot", fileA),
            fsSet(client, "/race/slot", fileB),
          ]);
          const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
          const rejected = raceResults.filter((r) => r.status === "rejected");
          expect(fulfilled).toHaveLength(1);
          expect(rejected).toHaveLength(1);
          expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
            code: "CONFLICT",
            exitCode: 3,
          });

          // Existing file untouched after all conflict attempts
          const verifyUnchanged = await fsCat(client, {
            root: null,
            path: "/notes/hello.txt",
          });
          expect(Buffer.from(verifyUnchanged.bytes).toString("utf8")).toBe(
            helloContent,
          );

          // 5. App & Binding catalog on /ipab/apps and /ipab/bindings via real DAG links
          const appSetRes = await appSet(client, "guide-viewer", bundleDir);
          expect(appSetRes.path).toBe("/ipab/apps/guide-viewer");

          const apps = await appList(client);
          expect(apps.map((a) => a.name)).toContain("guide-viewer");

          const inspectedApp = await appInspect(client, "guide-viewer");
          expect(inspectedApp.cid).toBe(setBundleRes.cid);
          expect(inspectedApp.title).toBe("Kernel Guide");

          const tid = statBundle.tid!;
          const bindRes = await bindingSet(client, tid, "guide-viewer");
          expect(bindRes.path).toBe(`/ipab/bindings/${tid}`);
          expect(bindRes.cid).toBe(setBundleRes.cid);

          const bindings = await bindingList(client);
          expect(bindings).toEqual([
            {
              schemaCid: tid,
              path: `/ipab/bindings/${tid}`,
              appCid: setBundleRes.cid,
              kind: "bundle",
            },
          ]);

          const resolved = await bindingResolve(client, "/docs/guide");
          expect(resolved.schemaCid).toBe(tid);
          expect(resolved.appCid).toBe(setBundleRes.cid);

          // CAS conflict on appRm leaves App and binding untouched.
          await expect(
            appRm(client, "guide-viewer", { expect: setFileRes.cid }),
          ).rejects.toMatchObject({ code: "CONFLICT", exitCode: 3 });
          expect(await appList(client)).toHaveLength(1);

          // Removing an App still referenced by a default binding warns explicitly
          // and never silently deletes the binding (STAB-12).
          const rmReferenced = await appRm(client, "guide-viewer");
          expect(rmReferenced.removedCid).toBe(setBundleRes.cid);
          expect(rmReferenced.bindingCheckStatus).toBe("checked");
          expect(rmReferenced.bindingCheckError).toBeNull();
          expect(rmReferenced.referencedByBindings).toEqual([tid]);
          expect(rmReferenced.warning).toContain(setBundleRes.cid);
          expect(rmReferenced.warning).toContain("1 default binding(s)");
          expect(rmReferenced.warning).toContain(tid);
          expect(await appList(client)).toHaveLength(0);
          const stillBound = await bindingInspect(client, tid);
          expect(stillBound.appCid).toBe(setBundleRes.cid);

          await bindingRm(client, tid);
          expect(await bindingList(client)).toHaveLength(0);

          // Removing an unreferenced App succeeds with empty referencedByBindings and null warning.
          await appSet(client, "guide-viewer", setBundleRes.cid);
          const rmUnreferenced = await appRm(client, "guide-viewer");
          expect(rmUnreferenced.removedCid).toBe(setBundleRes.cid);
          expect(rmUnreferenced.bindingCheckStatus).toBe("checked");
          expect(rmUnreferenced.bindingCheckError).toBeNull();
          expect(rmUnreferenced.referencedByBindings).toEqual([]);
          expect(rmUnreferenced.warning).toBeNull();
          expect(await appList(client)).toHaveLength(0);

          // 6. fs rm atomic removal
          const rmRes = await fsRm(client, "/notes/hello.txt", {
            expect: setFileRes.cid,
          });
          expect(rmRes.path).toBe("/notes/hello.txt");
          await expect(
            fsStat(client, { root: null, path: "/notes/hello.txt" }),
          ).rejects.toMatchObject({ code: "NOT_FOUND" });
        } finally {
          await handle?.stop();
          await rm(root, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );
  },
);
