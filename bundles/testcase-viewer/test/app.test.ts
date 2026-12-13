import { execFile } from "node:child_process";
import {
  access,
  cp,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CarBlockIterator } from "@ipld/car/iterator";
import { openBundle } from "@ipab/bundle";
import {
  createIpabChannelTransport,
  IPAB_MCP_CHANNEL_NAME,
  MCP_APPS_MIME_TYPE,
} from "@ipab/mcp-apps-sdk";
import { runEditor, type OpenHostContext } from "@ipab/open-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, test } from "vitest";
import {
  MCP_VIEWER_ASSET_PATH,
  testcaseEditor,
  VIEWER_RESOURCE_URI,
} from "../src/server/app.js";

function createInMemoryChannelPair(name: string) {
  let closed = false;
  const leftMessages = new Set<(message: Record<string, unknown>) => void>();
  const rightMessages = new Set<(message: Record<string, unknown>) => void>();
  const leftQueue: Record<string, unknown>[] = [];
  const rightQueue: Record<string, unknown>[] = [];
  const leftCloses = new Set<(reason?: string) => void>();
  const rightCloses = new Set<(reason?: string) => void>();

  const closeAll = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const listener of [...leftCloses]) listener(reason);
    for (const listener of [...rightCloses]) listener(reason);
    leftMessages.clear();
    rightMessages.clear();
    leftQueue.length = 0;
    rightQueue.length = 0;
    leftCloses.clear();
    rightCloses.clear();
  };

  const makeSide = (
    channelId: string,
    myMessages: Set<(message: Record<string, unknown>) => void>,
    myQueue: Record<string, unknown>[],
    peerMessages: Set<(message: Record<string, unknown>) => void>,
    peerQueue: Record<string, unknown>[],
    myCloses: Set<(reason?: string) => void>,
  ) => ({
    channelId,
    name,
    get closed() {
      return closed;
    },
    send(message: Record<string, unknown>) {
      if (closed) return Promise.reject(new Error("Channel closed"));
      const cloned = structuredClone(message);
      queueMicrotask(() => {
        if (closed) return;
        if (peerMessages.size === 0) {
          peerQueue.push(cloned);
          return;
        }
        for (const listener of [...peerMessages]) listener(cloned);
      });
      return Promise.resolve();
    },
    onMessage(listener: (message: Record<string, unknown>) => void) {
      if (closed) return () => {};
      myMessages.add(listener);
      if (myQueue.length > 0) {
        const queued = myQueue.splice(0, myQueue.length);
        queueMicrotask(() => {
          if (closed) return;
          for (const message of queued) listener(message);
        });
      }
      return () => {
        myMessages.delete(listener);
      };
    },
    onClose(listener: (reason?: string) => void) {
      if (closed) return () => {};
      myCloses.add(listener);
      return () => {
        myCloses.delete(listener);
      };
    },
    close(reason?: string) {
      closeAll(reason);
      return Promise.resolve();
    },
  });

  return {
    appChannel: makeSide(
      "ch-app",
      leftMessages,
      leftQueue,
      rightMessages,
      rightQueue,
      leftCloses,
    ),
    hostChannel: makeSide(
      "ch-host",
      rightMessages,
      rightQueue,
      leftMessages,
      leftQueue,
      rightCloses,
    ),
  };
}

async function loadCarBundle(carPath: string) {
  const bytes = await readFile(carPath);
  const iterator = await CarBlockIterator.fromBytes(bytes);
  const roots = await iterator.getRoots();
  const root = roots[0]!;
  const blocks = new Map<string, Uint8Array>();
  for await (const block of iterator) {
    blocks.set(block.cid.toString(), block.bytes);
  }
  const bundle = await openBundle(root, {
    resolveCid(cid) {
      const found = blocks.get(cid.toString());
      if (!found) {
        return Promise.reject(new Error(`Missing block: ${cid.toString()}`));
      }
      return Promise.resolve(found);
    },
  });
  return { rootCid: root.toV1().toString(), bundle };
}

describe("built read-only case App CAR", { tags: ["release-e2e"] }, () => {
  test("serves real snapshotted case and inert assertion text over ipab.mcp without executing assertions", async () => {
    const work = await realpath(
      await mkdtemp(join(tmpdir(), "ipab-case-viewer-")),
    );
    const cli = fileURLToPath(
      new URL("../../../apps/cli/dist/main.js", import.meta.url),
    );
    const example = fileURLToPath(
      new URL("../../../packages/testlab/examples/shell-case", import.meta.url),
    );
    const env = {
      ...process.env,
      HOME: work,
      USERPROFILE: work,
      TASK_CONTENT_CONFIG: join(work, "store.json"),
    };
    await writeFile(
      env.TASK_CONTENT_CONFIG,
      JSON.stringify({ backend: "local", dataDir: join(work, "blocks") }),
    );
    const command = async (args: string[]) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [cli, "--state-dir", join(work, "state"), "--json", ...args],
        { env, timeout: 30000 },
      );
      return JSON.parse(stdout) as { cid: string };
    };

    try {
      const folder = join(work, "case");
      await cp(example, folder, { recursive: true });
      const sentinel = join(work, "MUST-NOT-EXECUTE");
      const source = `import {writeFileSync} from "node:fs";\nwriteFileSync(${JSON.stringify(sentinel)}, "executed");\nthrow new Error("DO NOT IMPORT");\n// </script><script>window.UNSAFE=true</script>`;
      await writeFile(join(folder, "assertions.mjs"), source);

      const caseCarPath = join(work, "case.car");
      await command(["bundle", "build", folder, "--output", caseCarPath]);

      const appCarPath = fileURLToPath(
        new URL("../dist/app.car", import.meta.url),
      );
      const [appLoaded, caseLoaded] = await Promise.all([
        loadCarBundle(appCarPath),
        loadCarBundle(caseCarPath),
      ]);

      // Verify single-track built app bundle contains app.cjs and inline MCP viewer HTML
      const viewerHtml = await new Response(
        await appLoaded.bundle.readFile(MCP_VIEWER_ASSET_PATH),
      ).text();
      expect(viewerHtml).toContain('id="ipab-mcp-viewer"');
      await expect(
        appLoaded.bundle.readFile("resources/web/index.html"),
      ).rejects.toThrow();

      const caseFiles = [
        ".bundle.yaml",
        ".bundle-type.yaml",
        "testcase.yaml",
        "assertions.mjs",
      ];
      const { appChannel, hostChannel } = createInMemoryChannelPair(
        IPAB_MCP_CHANNEL_NAME,
      );

      const hostContext: OpenHostContext = {
        abiVersion: 1,
        capabilities: new Set(["channels", "open-session"]),
        appCid: appLoaded.rootCid,
        async get(cid, path) {
          if (cid === appLoaded.rootCid) {
            if (!path) {
              return { type: "directory", cid, entries: [] };
            }
            const stream = await appLoaded.bundle.readFile(path);
            return { type: "file", cid, content: stream };
          }
          if (cid === caseLoaded.rootCid) {
            if (!path) {
              return {
                type: "directory",
                cid,
                entries: caseFiles.map((name) => ({
                  name,
                  cid,
                  type: "file" as const,
                })),
              };
            }
            const stream = await caseLoaded.bundle.readFile(path);
            return { type: "file", cid, content: stream };
          }
          throw new Error(`Unknown CID: ${cid}`);
        },
        openChannel(name) {
          expect(name).toBe(IPAB_MCP_CHANNEL_NAME);
          return Promise.resolve(appChannel);
        },
        put() {
          return Promise.reject(new Error("Read-only viewer must not put"));
        },
        beginOpenSession() {
          return Promise.resolve();
        },
        cancelOpenSession() {
          return Promise.resolve();
        },
        deriveBundle() {
          return Promise.reject(new Error("Read-only viewer must not derive"));
        },
        submitBundleResult() {
          return Promise.reject(new Error("Read-only viewer must not submit"));
        },
      };

      const running = runEditor({
        context: hostContext,
        editor: testcaseEditor,
        argv: [caseLoaded.rootCid, "--no-open"],
      });

      const client = new Client({
        name: "testcase-viewer-e2e",
        version: "1.0.0",
      });
      await client.connect(createIpabChannelTransport(hostChannel));

      try {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual([
          "show_testcase",
          "read_testcase",
          "session_state",
          "close",
          "session_suspend",
        ]);

        const shown = await client.callTool({
          name: "show_testcase",
          arguments: {},
        });
        expect(shown.isError).not.toBe(true);
        const shownText = (
          shown.content as Array<{ type: string; text: string }>
        )[0]!.text;
        expect(shownText).toContain(
          "Native shell state and independent clients",
        );

        const read = await client.callTool({
          name: "read_testcase",
          arguments: {},
        });
        expect(read.isError).not.toBe(true);
        const payload = read.structuredContent as {
          assertionSource: string;
        };
        expect(payload.assertionSource).toContain("DO NOT IMPORT");

        const resource = await client.readResource({
          uri: VIEWER_RESOURCE_URI,
        });
        expect(resource.contents[0]).toMatchObject({
          uri: VIEWER_RESOURCE_URI,
          mimeType: MCP_APPS_MIME_TYPE,
        });

        await expect(access(sentinel)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        await client.close();
        await hostChannel.close("test-complete");
        await running;
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }, 60000);
});
