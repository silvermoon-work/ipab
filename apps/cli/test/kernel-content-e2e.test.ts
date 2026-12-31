import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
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
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CarReader, CarWriter } from "@ipld/car";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  ensureSecureDirectory,
  L1IpcClient,
  type RootClient,
} from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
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
import { L1Host } from "@ipab/host";
import { buildBundle } from "../src/authoring.js";

const execFileAsync = promisify(execFile);
const cliMain = fileURLToPath(new URL("../dist/main.js", import.meta.url));

const rejectMcpImports = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@modelcontextprotocol/sdk/")) {
        throw new Error("Non-MCP CLI command loaded the MCP SDK: " + specifier);
      }
      return nextResolve(specifier, context);
    },
  });
`)}`;

const goldenPaths = [
  [
    "issue #37.md",
    "issue%20%2337.md",
    "fixture-A: issue #37 markdown body\n",
    "bafybeib2yagw7pnij6kyiym75vhohxjhttly5qi4ovrcerw7osi56edhli",
  ],
  [
    "100% complete.txt",
    "100%25%20complete.txt",
    "fixture-B: 100% complete text body\n",
    "bafybeiacqgghw6epn36bkq6yq56gqtwcizsvob5sdq2edswchkqgcbx7va",
  ],
  [
    "C#/%20literal.txt",
    "C%23/%2520literal.txt",
    "fixture-C: literal %20 filename body\n",
    "bafybeia3ei6dwtcmuyhmxemqybfoyopppmtn2vjn5iyz623znv7cajfyiu",
  ],
  [
    "C#/ literal.txt",
    "C%23/%20literal.txt",
    "fixture-D: leading space filename body\n",
    "bafybeidch5hk4qgwabv2ojwovsn3xku223rplliknhfy6epigzwbccmawe",
  ],
] as const;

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

async function expectIpcFileAndCar(
  ipc: L1IpcClient,
  target: { root: string | null; path: string },
  cid: string,
  body: string,
) {
  const file = await ipc.downloadFile({ target });
  expect(file.nodeCid).toBe(cid);
  expect(await buffer(file.stream)).toEqual(Buffer.from(body));
  const car = await ipc.downloadCar({ target });
  expect(car.nodeCid).toBe(cid);
  const reader = await CarReader.fromBytes(await buffer(car.stream));
  expect((await reader.getRoots()).map(String)).toEqual([cid]);
  const chunks: Uint8Array[] = [];
  for await (const block of reader.blocks()) {
    if (block.cid.code === 0x55) chunks.push(block.bytes);
  }
  expect(Buffer.concat(chunks)).toEqual(Buffer.from(body));
}

describe(
  "kernel-content real ipab-kernel e2e",
  { tags: ["release-e2e"] },
  () => {
    it(
      "round-trips an H6 Bundle across roots and into a fresh native block store",
      { timeout: 90_000 },
      async () => {
        const fixture = await mkdtemp(
          path.join(await realpath(tmpdir()), "h6-bundle-"),
        );
        const source = path.join(fixture, "source");
        const stateDir = path.join(fixture, "state");
        const freshDir = path.join(fixture, "fresh");
        const host = new L1Host({ stateDir });
        const fresh = new L1Host({ stateDir: freshDir });
        const file = Buffer.alloc(800_000);
        for (let i = 0; i < file.length; i += 4) file.writeUInt32BE(i, i);
        const files = {
          ".bundle.yaml": Buffer.from(
            "title: H6 Bundle\ndescription: Real multi-root round trip\nentry: README.md\ntype: .bundle-type.yaml\n",
          ),
          ".bundle-type.yaml": Buffer.from("contentType: text/markdown\n"),
          "README.md": Buffer.from("# H6\n"),
          "assets/small.bin": Buffer.from([0, 255, 17, 34]),
          "assets/large.bin": file,
        };
        const readCar = async (bytes: Uint8Array) => {
          const car = await CarReader.fromBytes(bytes);
          const blocks = new Map<string, Uint8Array>();
          let raw = 0;
          for await (const item of car.blocks()) {
            expect(blocks.has(String(item.cid))).toBe(false);
            blocks.set(String(item.cid), item.bytes);
            if (item.cid.code === 0x55) raw++;
          }
          expect(raw).toBeGreaterThan(5);
          return { roots: (await car.getRoots()).map(String), blocks };
        };
        try {
          await mkdir(path.join(source, "assets"), { recursive: true });
          for (const [name, bytes] of Object.entries(files)) {
            await writeFile(path.join(source, name), bytes);
          }
          const carPath = path.join(fixture, "original.car");
          const built = await buildBundle(source, { output: carPath });
          const original = await readFile(carPath);
          const baseline = await readCar(original);
          expect(baseline.roots).toHaveLength(1);
          // The offline builder also carries an unlinked schema block. L0
          // stores the content closure, not this authoring-only sidecar.
          expect(baseline.blocks.delete(built.schemaCid)).toBe(true);
          const cid = baseline.roots[0]!;
          const verify = async (root: RootClient, parent: string) => {
            const target = { root: null, path: parent || "/" };
            const bundle = await bundleInspectKernel(root, target);
            expect(bundle).toMatchObject({
              cid,
              manifest: {
                title: "H6 Bundle",
                entry: "README.md",
                type: ".bundle-type.yaml",
              },
            });
            const nodes = [];
            for (const [name, bytes] of Object.entries(files)) {
              const target = { root: null, path: `${parent}/${name}` };
              const node = await root.content.inspect({ target });
              const file = await root.downloadFile({ target });
              expect(file.nodeCid).toBe(node.cid);
              expect(baseline.blocks.has(node.cid)).toBe(true);
              expect(await buffer(file.stream)).toEqual(bytes);
              nodes.push(node.cid);
            }
            const car = await root.downloadCar({ target });
            expect(car.nodeCid).toBe(cid);
            const bytes = await buffer(car.stream);
            expect(await readCar(bytes)).toEqual(baseline);
            return { bytes, nodes, manifest: bundle.manifest };
          };
          await ensureSecureDirectory(stateDir);
          await host.start();
          const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
          const privateRoot = ipc.localContent.private;
          expect((await bundleImportKernel(privateRoot, carPath)).cid).toBe(
            cid,
          );
          const keep = (
            await privateRoot.uploadFile(Buffer.from("sibling bytes"))
          ).cid;
          const baselineHead = (await privateRoot.content.snapshot()).headCid;
          const privateHead = (
            await privateRoot.content.commit({
              expectedHead: baselineHead,
              changes: [
                {
                  kind: "bind",
                  path: "/bundle",
                  cid,
                  expect: { kind: "absent" },
                },
                {
                  kind: "bind",
                  path: "/sibling",
                  cid: keep,
                  expect: { kind: "absent" },
                },
              ],
            })
          ).headCid;
          const before = await verify(privateRoot, "/bundle");
          const draft = await ipc.createTemporaryRoot({ cid: null });
          let published: Awaited<ReturnType<typeof verify>>;
          try {
            const empty = await draft.client.content.snapshot();
            await expect(
              draft.client.uploadCar(before.bytes.subarray(0, -1)),
            ).rejects.toMatchObject({
              httpStatus: 422,
              code: "content.invalidGraph",
            });
            await expect(
              draft.client.uploadCar(Uint8Array.of(0xff, 0xff, 0xff, 0x7f)),
            ).rejects.toMatchObject({
              httpStatus: 413,
              code: "protocol.tooLarge",
            });
            expect((await draft.client.content.snapshot()).headCid).toBe(
              empty.headCid,
            );
            await draft.client.content.commit({
              expectedHead: empty.headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/draft",
                  cid,
                  expect: { kind: "absent" },
                },
              ],
            });
            expect((await verify(draft.client, "/draft")).nodes).toEqual(
              before.nodes,
            );
            const main = await ipc.content.snapshot();
            const transfer = {
              from: { space: "private", root: privateHead, path: "/bundle" },
              to: { space: "shared", path: "/published" },
              expect: { kind: "absent" },
              expectedHead: main.headCid,
              expose: true,
            } as const;
            await expect(
              ipc.localContent.copy({ ...transfer, expectedHead: privateHead }),
            ).rejects.toMatchObject({ code: "content.headConflict" });
            expect((await ipc.content.snapshot()).headCid).toBe(main.headCid);
            expect((await privateRoot.content.snapshot()).headCid).toBe(
              privateHead,
            );
            await ipc.localContent.copy(transfer);
            published = await verify(ipc, "/published");
            expect(published.nodes).toEqual(before.nodes);
            expect(published.manifest).toEqual(before.manifest);
            expect((await privateRoot.content.snapshot()).headCid).toBe(
              privateHead,
            );
            const sibling = await privateRoot.downloadFile({
              target: { root: null, path: "/sibling" },
            });
            expect(sibling.nodeCid).toBe(keep);
            expect(await buffer(sibling.stream)).toEqual(
              Buffer.from("sibling bytes"),
            );
          } finally {
            await draft.release();
          }
          await host.stop();
          await ensureSecureDirectory(freshDir);
          await fresh.start();
          const imported = new L1IpcClient({ endpoint: fresh.getEndpoint() });
          await expect(
            imported.downloadCar({ target: { root: cid, path: "/" } }),
          ).rejects.toMatchObject({
            httpStatus: 404,
            code: "content.notFound",
          });
          expect((await imported.uploadCar(published.bytes)).cid).toBe(cid);
          await imported.content.commit({
            expectedHead: (await imported.content.snapshot()).headCid,
            changes: [
              {
                kind: "bind",
                path: "/imported",
                cid,
                expect: { kind: "absent" },
              },
            ],
          });
          const restored = await verify(imported, "/imported");
          expect(restored.nodes).toEqual(before.nodes);
          expect(restored.manifest).toEqual(before.manifest);
          console.log("H6 Bundle", {
            cid,
            manifestCid: before.nodes[0],
            blocks: baseline.blocks.size,
          });
        } finally {
          await fresh.stop();
          await host.stop();
          await rm(fixture, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "isolates selected private paths through the built CLI and stdio MCP",
      { timeout: 120_000 },
      async () => {
        const root = await mkdtemp(
          path.join(await realpath(tmpdir()), "ipab-private-cli-"),
        );
        const stateDir = path.join(root, "state");
        const host = new L1Host({ stateDir, maintenanceIntervalMs: 0 });
        const args = [cliMain, "--state-dir", stateDir];
        const run = (...command: string[]) =>
          execFileAsync(process.execPath, [...args, ...command], {
            cwd: root,
            timeout: 15_000,
          });
        const privatePath = "/test/C#/%20 state";
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [...args, "mcp"],
          cwd: root,
        });
        const mcp = new Client({ name: "private-path", version: "1.0.0" });
        try {
          const status = await host.start();
          const ipc = new L1IpcClient({ endpoint: status.endpoint });
          const optionPath = "/synthetic-option-path";
          await writeFile(
            path.join(root, "shared-value"),
            "shared positive control",
          );
          await run("fs", "set", optionPath, "./shared-value");
          for (const option of ["-o", "--output"]) {
            const operands = ["fs", "get", optionPath, option, "--private"];
            const remote = execFileAsync(
              process.execPath,
              [cliMain, "--remote", "unregistered", ...operands],
              { cwd: root, timeout: 15_000 },
            );
            await expect(remote).rejects.toThrow(
              "Option --output requires a value.",
            );
            await expect(run(...operands)).rejects.toThrow(
              "Option --output requires a value.",
            );
            await expect(
              readFile(path.join(root, "--private")),
            ).rejects.toMatchObject({
              code: "ENOENT",
            });
          }
          await run("fs", "get", optionPath, "--output=--private");
          await expect(
            readFile(path.join(root, "--private"), "utf8"),
          ).resolves.toBe("shared positive control");
          const shared = await ipc.content.snapshot();
          await expect(
            execFileAsync(
              process.execPath,
              [
                cliMain,
                "--remote",
                "unregistered",
                "fs",
                "set",
                "/remote",
                "./missing",
                "--private",
              ],
              { cwd: root, timeout: 15_000 },
            ),
          ).rejects.toThrow("PRIVATE_LOCAL_ONLY");
          await writeFile(
            path.join(root, "value"),
            "synthetic local state",
            "utf8",
          );
          await run("fs", "set", privatePath, "./value", "--private");
          const privateSnapshot =
            await ipc.localContent.private.content.snapshot();
          const inspection = await ipc.localContent.private.content.inspect({
            target: { root: null, path: privatePath },
          });
          await expect(
            run(
              "fs",
              "cat",
              `ipfs://${privateSnapshot.headCid}/test/C%23/%2520%20state`,
              "--private",
            ),
          ).resolves.toMatchObject({ stdout: "synthetic local state" });
          const stale = run(
            "fs",
            "set",
            privatePath,
            "./value",
            "--private",
            "--expected-head",
            shared.headCid,
            "--replace",
          );
          await expect(stale).rejects.toMatchObject({ code: 3 });
          await expect(stale).rejects.toThrow("content.headConflict");
          for (const invalid of [
            "/test/../state",
            "/test/./state",
            "/test/state/",
            "/test/e\u0301",
          ]) {
            await expect(
              run("fs", "scope", invalid, "--private"),
            ).rejects.toMatchObject({ code: 2 });
          }
          expect(
            (await run("fs", "scope", "/test/\u00e9", "--private")).stdout,
          ).toContain("inherited");
          for (const [verb, name] of [
            ["fs", "/published"],
            ["app", "published"],
            ["binding", "schema"],
          ] as const) {
            await expect(
              run(verb, "set", name, privatePath, "--from-space", "private"),
            ).rejects.toThrow("PRIVATE_BIND_FORBIDDEN");
          }
          await expect(run("fs", "set", "/archive", root)).rejects.toThrow(
            "PRIVATE_BIND_FORBIDDEN",
          );
          const output = await run(
            "fs",
            "get",
            privatePath,
            "--private",
            "--car",
            "--output",
            "private.car",
          );
          expect(output.stderr).toContain("no longer be protected");
          const bundle = await CarReader.fromBytes(
            await readFile(path.join(root, "private.car")),
          );
          expect((await bundle.getRoots()).map(String)).toEqual([
            inspection.cid,
          ]);
          await mcp.connect(transport);
          for (const [scopePath, origin] of [
            ["/", "direct"],
            ["/uncreated/child", "inherited"],
          ] as const) {
            for (const space of ["shared", "private"] as const) {
              const cli = await run(
                "fs",
                "scope",
                scopePath,
                "--json",
                ...(space === "private" ? ["--private"] : []),
              );
              expect(JSON.parse(cli.stdout)).toMatchObject({
                path: scopePath,
                boundary: "/",
                space,
                origin,
              });
              const mcpScope = await mcp.callTool({
                name: "fs_scope",
                arguments: { path: scopePath, space },
              });
              expect(mcpScope.isError).not.toBe(true);
              expect(JSON.stringify(mcpScope)).toContain(origin);
            }
          }
          const scope = await mcp.callTool({
            name: "fs_scope",
            arguments: { path: privatePath, space: "private" },
          });
          expect(scope.isError).not.toBe(true);
          expect(JSON.stringify(scope)).toContain('"private"');
          const sharedValue = await ipc.content.inspect({
            target: { root: null, path: optionPath },
          });
          const pathConflict = run(
            "fs",
            "set",
            privatePath,
            inspection.cid,
            "--private",
            "--expect",
            sharedValue.cid,
          );
          await expect(pathConflict).rejects.toMatchObject({ code: 3 });
          await expect(pathConflict).rejects.toThrow("content.pathConflict");
          for (const [condition, code] of [
            [{ expect: sharedValue.cid }, "content.pathConflict"],
            [
              { expectedHead: shared.headCid, replace: true },
              "content.headConflict",
            ],
          ] as const) {
            const result = await mcp.callTool({
              name: "fs_set",
              arguments: {
                path: privatePath,
                source: inspection.cid,
                space: "private",
                ...condition,
              },
            });
            expect(result.isError).toBe(true);
            expect(JSON.stringify(result)).toContain(code);
          }
          const denied = await mcp.callTool({
            name: "fs_set",
            arguments: {
              path: "/published",
              source: privatePath,
              fromSpace: "private",
            },
          });
          expect(denied.isError).toBe(true);
          expect(JSON.stringify(denied)).toContain("PRIVATE_BIND_FORBIDDEN");
          await expect(ipc.content.snapshot()).resolves.toMatchObject({
            headCid: shared.headCid,
          });
          await run(
            "fs",
            "cp",
            privatePath,
            "/published",
            "--from-space",
            "private",
            "--to-space",
            "shared",
            "--expose",
          );
          await expect(
            ipc.content.inspect({ target: { root: null, path: "/published" } }),
          ).resolves.toMatchObject({ cid: inspection.cid });
          await expect(
            ipc.localContent.private.content.snapshot(),
          ).resolves.toMatchObject({ headCid: privateSnapshot.headCid });
          const bundleSource = path.join(root, "bundle");
          await mkdir(bundleSource);
          await writeFile(
            path.join(bundleSource, ".bundle.yaml"),
            'title: "Local State"\ndescription: "Synthetic fixture"\nentry: "state.md"\ntype: ".bundle-type.yaml"\n',
          );
          await writeFile(
            path.join(bundleSource, ".bundle-type.yaml"),
            'contentType: "text/markdown"\n',
          );
          await writeFile(
            path.join(bundleSource, "state.md"),
            "# Private Bundle\n",
          );
          await run("bundle", "import", "./bundle", "--private");
          await run("fs", "set", "/bundle", "./bundle", "--private");
          await expect(
            run("fs", "cat", "/bundle", "--entry", "--private"),
          ).resolves.toMatchObject({
            stdout: "# Private Bundle\n",
          });
          expect(
            (await run("bundle", "inspect", "/bundle", "--private")).stdout,
          ).toContain("Local State");
          const { cid } = await ipc.localContent.private.content.inspect({
            target: { root: null, path: "/bundle" },
          });
          await expect(
            ipc.content.probe({ cids: [cid] }),
          ).resolves.toMatchObject({ states: ["complete"] });
        } finally {
          await mcp.close();
          await host.stop();
          await rm(root, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "round-trips literal hash/percent names through the built CLI, Host and stdio MCP",
      { timeout: 180_000 },
      async () => {
        const root = await mkdtemp(
          path.join(await realpath(tmpdir()), "ipab-literal-"),
        );
        const stateDir = path.join(root, "state");
        const host = new L1Host({
          stateDir,
          maintenanceIntervalMs: 0,
        });
        const args = [cliMain, "--state-dir", stateDir];
        const run = (...command: string[]) =>
          execFileAsync(process.execPath, [...args, ...command], {
            cwd: root,
            timeout: 15_000,
          });
        const cli = async (...command: string[]): Promise<unknown> =>
          JSON.parse((await run("--json", ...command)).stdout) as unknown;
        const cidOf = (result: unknown) => {
          if (
            typeof result === "object" &&
            result !== null &&
            "cid" in result &&
            typeof result.cid === "string"
          )
            return result.cid;
          throw new Error("CLI result did not contain a CID");
        };
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [...args, "mcp"],
          cwd: root,
        });
        const mcp = new Client({ name: "literal-paths", version: "1.0.0" });
        try {
          const status = await host.start();
          const ipc = new L1IpcClient({ endpoint: status.endpoint });
          expect(status.kernel?.implementation.version).toBe("0.4.0-rc.1");
          expect(status.kernel?.abiVersion).toBe("2.0.0");
          console.log("Golden tree runtime", {
            implementation: status.kernel?.implementation,
            abi: status.kernel?.abiVersion,
            platform: process.platform,
            arch: process.arch,
          });
          await mcp.connect(transport);
          const source = " plain #%";
          await mkdir(path.join(root, source, "C#"), { recursive: true });
          const expectedTree: Record<string, Buffer | "directory"> = {
            "C#": "directory",
          };
          for (const [name, , body] of goldenPaths) {
            await writeFile(path.join(root, source, name), body);
            expectedTree[name] = Buffer.from(body);
          }
          const mount = "/demo #%";
          const plainCid = cidOf(await cli("fs", "set", mount, source));
          expect(plainCid).toBe(
            "bafybeich2irj32imhfxal2r3pff63flh6wd75wlvkokugcntqsdj34lbuu",
          );
          const stat = await execFileAsync(
            process.execPath,
            [
              "--import",
              rejectMcpImports,
              ...args,
              "--json",
              "fs",
              "stat",
              mount,
            ],
            { cwd: root, timeout: 15_000 },
          );
          expect(JSON.parse(stat.stdout) as unknown).toMatchObject({
            cid: plainCid,
          });
          const output = " output #%";
          await cli("fs", "get", mount, "--output", output);
          expect(await readTree(path.join(root, output))).toEqual(expectedTree);
          expect(cidOf(await cli("fs", "set", "/again", output))).toBe(
            plainCid,
          );

          for (const [name, encoded, body, expectedCid] of goldenPaths) {
            const defaultName = name.split("/").at(-1)!;
            const cid = cidOf(await cli("fs", "stat", `${mount}/${name}`));
            expect(cid).toBe(expectedCid);
            expect(await cli("fs", "get", `${mount}/${name}`)).toMatchObject({
              cid,
              destination: path.join(root, defaultName),
            });
            expect(await readFile(path.join(root, defaultName), "utf8")).toBe(
              body,
            );
            const parent = name.includes("/") ? "/C#" : "";
            const encodedParent = parent ? "/C%23" : "";
            for (const target of [
              { root: null, path: `${mount}/${name}` },
              { root: plainCid, path: `/${name}` },
            ]) {
              await expectIpcFileAndCar(ipc, target, cid, body);
            }
            for (const [target, directory] of [
              [`${mount}/${name}`, `${mount}${parent}`],
              [
                `ipfs://${plainCid}/${encoded}`,
                `ipfs://${plainCid}${encodedParent}`,
              ],
            ] as const) {
              const cliOutput = ` cli #%-${defaultName}`;
              const mcpOutput = ` mcp #%-${defaultName}`;
              // Only the export writes a local file; all four read the same tree.
              const pending = [
                cli("fs", "ls", directory),
                cli("fs", "stat", target),
                run("fs", "cat", target),
                cli("fs", "get", target, "--output", cliOutput),
              ] as const;
              try {
                const [listed, inspected, cat, exported] =
                  await Promise.all(pending);
                expect(listed).toMatchObject({
                  entries: expect.arrayContaining([
                    expect.objectContaining({ name: defaultName, cid }),
                  ]) as unknown,
                });
                expect(inspected).toMatchObject({ cid });
                expect(cat.stdout).toBe(body);
                expect(exported).toMatchObject({ cid });
              } finally {
                // Drain the batch before closing the Host or deleting its state.
                await Promise.allSettled(pending);
              }
              expect(
                await mcp.callTool({
                  name: "fs_ls",
                  arguments: { target: directory },
                }),
              ).toMatchObject({
                structuredContent: {
                  entries: {
                    entries: expect.arrayContaining([
                      expect.objectContaining({ name: defaultName, cid }),
                    ]) as unknown,
                  },
                },
              });
              expect(
                await mcp.callTool({ name: "fs_stat", arguments: { target } }),
              ).toMatchObject({ structuredContent: { cid } });
              expect(
                await mcp.callTool({
                  name: "fs_get",
                  arguments: { target, output: path.join(root, mcpOutput) },
                }),
              ).toMatchObject({ structuredContent: { cid } });
              expect(await readFile(path.join(root, cliOutput), "utf8")).toBe(
                body,
              );
              expect(await readFile(path.join(root, mcpOutput), "utf8")).toBe(
                body,
              );
              await Promise.all(
                [cliOutput, mcpOutput].map((file) => rm(path.join(root, file))),
              );
            }
            console.log("Golden leaf", {
              literal: `${mount}/${name}`,
              uri: `ipfs://${plainCid}/${encoded}`,
              cid,
              sha256: createHash("sha256").update(body).digest("hex"),
            });
          }
          const aliasFile = " upload a%GGb#.txt";
          await writeFile(path.join(root, aliasFile), "literal");
          const alias = "/notes/a%GGb#.txt";
          const set = await mcp.callTool({
            name: "fs_set",
            arguments: { path: alias, source: path.join(root, aliasFile) },
          });
          expect(set).toMatchObject({ structuredContent: { path: alias } });
          expect((await run("fs", "cat", alias)).stdout).toBe("literal");
          const aliasDownload = await ipc.downloadFile({
            target: { root: null, path: alias },
          });
          expect(await buffer(aliasDownload.stream)).toEqual(
            Buffer.from("literal"),
          );
          const notes = [
            ["%2F.txt", "%252F.txt", "literal percent slash"],
            ["%GG.txt", "%25GG.txt", "literal percent GG"],
            ["a%GGb.txt", "a%25GGb.txt", "literal malformed escape"],
            ["a+b.txt", "a+b.txt", "literal plus"],
            ["a b.txt", "a%20b.txt", "space, not plus"],
          ] as const;
          const entries = [];
          for (const [name, encoded, body] of notes) {
            await writeFile(path.join(root, aliasFile), body);
            const cid = cidOf(
              await cli("fs", "set", `/notes/${name}`, aliasFile),
            );
            entries.push({ name, encoded, body, cid });
          }
          await cli("fs", "set", "/a", goldenPaths[0][3]);
          const head = cidOf(await cli("fs", "stat", "/"));
          for (const { encoded, cid } of entries) {
            const target = `ipfs://${head}/notes/${encoded}`;
            expect(await cli("fs", "stat", target)).toMatchObject({ cid });
            expect(
              await mcp.callTool({ name: "fs_stat", arguments: { target } }),
            ).toMatchObject({ structuredContent: { cid } });
          }
          for (const rootCid of [null, head]) {
            const listed = await ipc.content.list({
              target: { root: rootCid, path: "/notes" },
              after: null,
              limit: 20,
            });
            for (const { name, cid, body } of entries) {
              expect(listed.entries).toContainEqual(
                expect.objectContaining({ name, cid }),
              );
              const target = { root: rootCid, path: `/notes/${name}` };
              expect(await ipc.content.inspect({ target })).toMatchObject({
                cid,
              });
              await expectIpcFileAndCar(ipc, target, cid, body);
            }
          }

          const content = host.getHostApi().content;
          const inspect = vi.spyOn(content, "inspect");
          const calls = [
            inspect,
            vi.spyOn(content, "list"),
            vi.spyOn(content, "probe"),
            vi.spyOn(content, "commit"),
            vi.spyOn(content, "getFile"),
            vi.spyOn(content, "getCar"),
            vi.spyOn(content, "putFile"),
            vi.spyOn(content, "putCar"),
          ];
          for (const [target, cid, body] of [
            [`ipfs://${head}/a`, goldenPaths[0][3], goldenPaths[0][2]],
            [
              `ipfs://${plainCid}/C%23/%20literal.txt`,
              goldenPaths[3][3],
              goldenPaths[3][2],
            ],
          ] as const) {
            expect((await run("fs", "cat", target)).stdout).toBe(body);
            expect(
              await mcp.callTool({ name: "fs_stat", arguments: { target } }),
            ).toMatchObject({ structuredContent: { cid } });
          }
          expect(inspect).toHaveBeenCalled();
          for (const call of calls) call.mockClear();
          const outputBefore = (await readdir(root)).sort();
          const badOutput = path.join(root, "must-not-exist", "output");
          const uri = `ipfs://${head}`;
          const treeUri = `ipfs://${plainCid}`;
          for (const [target, stdioOnly] of [
            [`${treeUri}/issue #37.md`],
            [`${treeUri}/C%23/ literal.txt`],
            [`${treeUri}/C%23%2F%20literal.txt`],
            [`${treeUri}/C%23//%20literal.txt`],
            [`${treeUri}/C%23\\%20literal.txt`],
            [`${uri}/a#frag`],
            [`${uri}/a?b=1`],
            [`${uri}/a\u0001`],
            [`${uri}/a\u0000`, true],
            [`${uri}/a\ud800`, true],
            ["/notes/100%\udc00.txt", true],
            [`${uri}/notes/a%GGb.txt`],
            [`${uri}/a%FF`],
            [`${uri}/a%00`],
            [`${uri}/notes/%2e%2e/a`],
            [`ipfs://user@${head}/a`],
            [`ipfs://${head}:80/a`],
            [`unknown://${head}/a`],
          ] as const) {
            if (!stdioOnly) {
              await expect(
                run("--json", "fs", "get", target, "--output", badOutput),
                JSON.stringify(target),
              ).rejects.toMatchObject({
                code: 2,
                stdout: expect.stringContaining(
                  '"code":"INVALID_ARGUMENT"',
                ) as unknown,
              });
            }
            expect(
              await mcp.callTool({
                name: "fs_get",
                arguments: { target, output: badOutput },
              }),
              JSON.stringify(target),
            ).toMatchObject({
              isError: true,
              structuredContent: { error: { code: "INVALID_ARGUMENT" } },
            });
            for (const call of calls) {
              expect(call, JSON.stringify(target)).not.toHaveBeenCalled();
            }
            expect((await readdir(root)).sort()).toEqual(outputBefore);
          }
          for (const call of calls) call.mockRestore();

          const manifest =
            'title: "Paths"\ndescription: "Literal paths"\nentry: "issue #37.md"\ntype: ".bundle-type.yaml"\n';
          const type = 'contentType: "text/markdown"\n';
          await writeFile(path.join(root, source, ".bundle.yaml"), manifest);
          await writeFile(path.join(root, source, ".bundle-type.yaml"), type);
          const firstCar = " original #%.car";
          const bundleCid = cidOf(
            await cli("bundle", "build", source, "--output", firstCar),
          );
          const car = await CarReader.fromBytes(
            await readFile(path.join(root, firstCar)),
          );
          expect((await car.getRoots()).map(String)).toEqual([bundleCid]);
          expect(await cli("bundle", "import", firstCar)).toMatchObject({
            cid: bundleCid,
          });
          expect(await cli("fs", "set", "/bundle #%", bundleCid)).toMatchObject(
            { cid: bundleCid },
          );
          expect(await cli("fs", "stat", "/bundle #%")).toMatchObject({
            cid: bundleCid,
          });
          expect((await run("fs", "cat", "/bundle #%", "--entry")).stdout).toBe(
            goldenPaths[0][2],
          );
          const exported = " bundle #%-export";
          await cli("fs", "get", "/bundle #%", "--output", exported);
          expect(await readTree(path.join(root, exported))).toEqual({
            ...expectedTree,
            ".bundle.yaml": Buffer.from(manifest),
            ".bundle-type.yaml": Buffer.from(type),
          });
          const rebuilt = " rebuilt #%.car";
          expect(
            cidOf(await cli("bundle", "build", exported, "--output", rebuilt)),
          ).toBe(bundleCid);
          expect(await cli("bundle", "diff", firstCar, rebuilt)).toMatchObject({
            added: [],
            modified: [],
            removed: [],
            manifestChanges: [],
          });
          await writeFile(
            path.join(root, exported, goldenPaths[2][0]),
            "changed\n",
          );
          expect(await cli("bundle", "diff", firstCar, exported)).toMatchObject(
            {
              added: [],
              modified: [{ path: goldenPaths[2][0] }],
              removed: [],
              manifestChanges: [],
            },
          );
          expect(
            await readFile(
              path.join(root, exported, goldenPaths[3][0]),
              "utf8",
            ),
          ).toBe(goldenPaths[3][2]);

          const unicodeSource = path.join(root, "unicode");
          await mkdir(unicodeSource);
          await writeFile(
            path.join(unicodeSource, "cafe\u0301#1.txt"),
            "NFC round trip",
          );
          const unicodeCid = cidOf(
            await cli("fs", "set", "/unicode", unicodeSource),
          );
          expect(
            (await run("fs", "cat", "/unicode/caf\u00e9#1.txt")).stdout,
          ).toBe("NFC round trip");
          await expect(
            cli("fs", "stat", "/unicode/cafe\u0301#1.txt"),
          ).rejects.toMatchObject({ code: 2 });
          await cli("fs", "get", "/unicode", "--output", "unicode-out");
          expect(
            (await readdir(path.join(root, "unicode-out"))).map((name) =>
              name.normalize("NFC"),
            ),
          ).toEqual(["caf\u00e9#1.txt"]);
          expect(
            cidOf(await cli("fs", "set", "/unicode-again", "unicode-out")),
          ).toBe(unicodeCid);
          console.log("Golden directory and Bundle CIDs", {
            plainCid,
            bundleCid,
            unicodeCid,
          });

          await mkdir(path.join(root, "ordinary", "docs"), { recursive: true });
          await writeFile(path.join(root, "ordinary", "a.txt"), "alpha\n");
          await writeFile(
            path.join(root, "ordinary", "docs", "b.txt"),
            "beta\n",
          );
          expect(cidOf(await cli("fs", "set", "/ordinary", "ordinary"))).toBe(
            "bafybeihgwmpgzurfna657wggkb24jicauq3u5m72msc5nuxze7iwb75kcq",
          );

          const bytes = Buffer.from("portable CAR test");
          const file = {
            bytes,
            cid: CID.createV1(0x55, await sha256.digest(bytes)),
            size: bytes.byteLength,
          };
          const makeDir = async (
            children: ReadonlyArray<
              readonly [string, { cid: CID; size: number }]
            >,
          ) => {
            const data = dagPb.encode(
              dagPb.prepare({
                Data: new UnixFS({ type: "directory" }).marshal(),
                Links: children.map(([Name, block]) => ({
                  Name,
                  Hash: block.cid,
                  Tsize: block.size,
                })),
              }),
            );
            return {
              cid: CID.createV1(dagPb.code, await sha256.digest(data)),
              bytes: data,
              size: children.reduce(
                (size, [, block]) => size + block.size,
                data.byteLength,
              ),
            };
          };
          for (const [directory, fileNames, exitCode] of [
            ["C#", ["NUL.txt"], 2],
            ["100%", ["con.md"], 2],
            ["#1", ["COM1"], 2],
            ["notes%", ["LPT9.txt"], 2],
            ["C#", ["File%.txt", "file%.txt"], 1],
          ] as const) {
            const child = await makeDir(
              fileNames.map((name) => [name, file] as const),
            );
            const unsafe = await makeDir([
              ["!valid.txt", file],
              [directory, child],
            ]);
            const { writer, out } = CarWriter.create([unsafe.cid]);
            const uploaded = host.getHostApi().content.putCar(out, {
              source: "local",
              signal: new AbortController().signal,
            });
            const [receipt] = await Promise.all([
              uploaded,
              (async () => {
                for (const block of [unsafe, child, file])
                  await writer.put(block);
                await writer.close();
              })(),
            ]);
            expect(receipt.cid).toBe(unsafe.cid.toString());
            await expect(
              cli(
                "fs",
                "get",
                `ipfs://${receipt.cid}`,
                "--output",
                "unsafe-out",
              ),
            ).rejects.toMatchObject({ code: exitCode });
            expect(await readdir(root)).not.toContain("unsafe-out");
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

        const host = new L1Host({ stateDir });
        try {
          await ensureSecureDirectory(stateDir);
          await ensureSecureDirectory(path.join(stateDir, "runtime"));
          const status = await host.start();
          const client = new L1IpcClient({ endpoint: status.endpoint });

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
          await host.stop();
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
