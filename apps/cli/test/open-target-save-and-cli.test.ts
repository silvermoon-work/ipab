import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { serveDaemon } from "../src/daemon.js";
import { DaemonClient } from "../src/daemon-client.js";
import type { SessionRunHost } from "../src/daemon-session-registry.js";
import { State } from "../src/state.js";
import { app, cli, content, schemaCar } from "./helpers.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), `ipab-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const DOC_SCHEMA: BundleType = {
  schema: { type: "object" },
  contentType: "application/json",
};

/** Minimal MCP-over-ipab.mcp Open App script for real Daemon integration tests. */
const MCP_OPEN_APP_SOURCE = `
(async () => {
  const inputCid = process.argv[2];
  await ipab.beginOpenSession(inputCid);
  ipab.onShutdownRequest(() => ({
    accepted: true,
    finalize: () => {
      setTimeout(() => process.exit(0), 10);
    },
  }));
  const channel = await ipab.openChannel("ipab.mcp", {
    lifecycle: { kind: "open-v1" },
  });
  let finished = false;
  channel.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    if (msg.method === "initialize") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "test-open-app", version: "1.0.0" },
        },
      });
      return;
    }
    if (msg.method === "tools/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "finish",
              description: "Finish and submit",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "cancel",
              description: "Cancel session",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      });
      return;
    }
    if (msg.method === "resources/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { resources: [] },
      });
      return;
    }
    if (msg.method === "tools/call") {
      const name = msg.params && msg.params.name;
      if (name === "finish") {
        finished = true;
        void ipab.submitBundleResult(inputCid).then(() =>
          channel.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: "finished" }],
              structuredContent: { bundleCid: inputCid },
            },
          })
        );
        return;
      }
      if (name === "cancel") {
        void ipab.cancelOpenSession().then(() =>
          channel.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "cancelled" }] },
          })
        ).then(() => {
          setTimeout(() => process.exit(0), 20);
        });
        return;
      }
    }
  });
  setInterval(() => {
    if (finished) return;
  }, 60000);
})();
`;

const MCP_EXEC_APP_SOURCE = `
(async () => {
  ipab.onShutdownRequest(() => ({
    accepted: true,
    finalize: () => {
      setTimeout(() => process.exit(0), 10);
    },
  }));
  const channel = await ipab.openChannel("ipab.mcp");
  channel.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    if (msg.method === "initialize") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "test-exec-app", version: "1.0.0" },
        },
      });
      return;
    }
    if (msg.method === "tools/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: [] },
      });
      return;
    }
    if (msg.method === "resources/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { resources: [] },
      });
      return;
    }
  });
  setInterval(() => {}, 60000);
})();
`;

describe(
  "Host openTarget capability, CAS conflict & CLI Daemon-hosted open/exec",
  { tags: ["unit"] },
  () => {
    it(
      "TC-13: getOpenTarget & saveOpenTarget enforce least privilege and atomic CAS write",
      { timeout: 30_000 },
      async () => {
        const work = await makeTempDir("tc13");
        const stateDir = join(work, "state");
        const storeDir = join(work, "store");
        const state = new State(stateDir);
        const store = new IpfsStore({
          backend: "local",
          dataDir: storeDir,
        });

        const docV1 = await content(store, { text: "v1" });
        const otherDoc = await content(store, { text: "unowned" });
        const schemaCid = docV1.schema;
        const schemaEncoded = await encodeSchema(docV1.definition);
        const supported = schemaCar([schemaEncoded.cid], [schemaEncoded]);
        const openApp = await app(store, `console.log("open");`, supported);

        const api = await DaemonService.create({
          stateDir,
          state,
          store,
          env: { ...process.env, IPAB_NO_OPEN_BROWSER: "1" },
        });
        const runHost = (
          api as unknown as {
            createSessionRunHost(): SessionRunHost;
          }
        ).createSessionRunHost();
        const mcp = api.createMcpBackend();
        const signal = new AbortController().signal;

        try {
          await mcp.bindingSet({
            schemaCid,
            appRef: openApp,
            swarm: LOCAL_SWARM_URL,
          });
          await mcp.fsSet({
            target: "ipab://local/demo/doc",
            cid: docV1.root,
          });

          // 1. Writable URI target
          const preparedUri = await runHost.prepareRun({
            origin: "open",
            target: "ipab://local/demo/doc",
            swarm: LOCAL_SWARM_URL,
          });

          const targetInfo = await runHost.runIpc(
            preparedUri.runId,
            "getOpenTarget",
            null,
            signal,
          );
          expect(targetInfo).toEqual({
            uri: "ipab://local/demo/doc",
            writable: true,
            baseCid: docV1.root,
          });

          // Derive a new bundle within this session
          const derivedCid = (await runHost.runIpc(
            preparedUri.runId,
            "deriveBundle",
            {
              inputCid: docV1.root,
              replacements: {
                "data.json": new TextEncoder().encode(
                  JSON.stringify({ text: "v2" }),
                ),
              },
            },
            signal,
          )) as string;
          expect(derivedCid).not.toBe(docV1.root);

          // Save derived CID with matching expectCid
          const saveRes = await runHost.runIpc(
            preparedUri.runId,
            "saveOpenTarget",
            { cid: derivedCid, expectCid: docV1.root },
            signal,
          );
          expect(saveRes).toEqual({
            status: "saved",
            uri: "ipab://local/demo/doc",
            cid: derivedCid,
            previousCid: docV1.root,
          });

          // getOpenTarget().baseCid and fs_stat both reflect derivedCid
          const afterSave = (await runHost.runIpc(
            preparedUri.runId,
            "getOpenTarget",
            null,
            signal,
          )) as { baseCid: string };
          expect(afterSave.baseCid).toBe(derivedCid);

          const stat = (await mcp.fsStat({
            target: "ipab://local/demo/doc",
          })) as { cid: string };
          expect(stat.cid).toBe(derivedCid);

          // Rejects CID not produced/opened by this session
          await expect(
            runHost.runIpc(
              preparedUri.runId,
              "saveOpenTarget",
              { cid: otherDoc.root, expectCid: derivedCid },
              signal,
            ),
          ).rejects.toThrow(/not opened or derived/i);

          await runHost.cancelRun(preparedUri.runId, {});

          // 2. Bare CID target -> getOpenTarget() is null, saveOpenTarget rejected
          const preparedCid = await runHost.prepareRun({
            origin: "open",
            target: docV1.root,
            swarm: LOCAL_SWARM_URL,
          });
          const bareInfo = await runHost.runIpc(
            preparedCid.runId,
            "getOpenTarget",
            null,
            signal,
          );
          expect(bareInfo).toBeNull();
          await expect(
            runHost.runIpc(
              preparedCid.runId,
              "saveOpenTarget",
              { cid: docV1.root, expectCid: docV1.root },
              signal,
            ),
          ).rejects.toThrow(/writable open target/i);
          await runHost.cancelRun(preparedCid.runId, {});

          // 3. Local directory target -> getOpenTarget() is null, saveOpenTarget rejected
          const localDir = join(work, "local-doc");
          await mkdir(localDir, { recursive: true });
          await writeFile(
            join(localDir, ".bundle.yaml"),
            `type: .bundle-type.yaml\nentry: data.json\ntitle: Doc\ndescription: Doc\n`,
          );
          await writeFile(
            join(localDir, ".bundle-type.yaml"),
            JSON.stringify(DOC_SCHEMA),
          );
          await writeFile(
            join(localDir, "data.json"),
            JSON.stringify({ text: "local" }),
          );
          const preparedLocal = await runHost.prepareRun({
            origin: "open",
            target: localDir,
            swarm: LOCAL_SWARM_URL,
          });
          const localInfo = await runHost.runIpc(
            preparedLocal.runId,
            "getOpenTarget",
            null,
            signal,
          );
          expect(localInfo).toBeNull();
          await expect(
            runHost.runIpc(
              preparedLocal.runId,
              "saveOpenTarget",
              { cid: docV1.root, expectCid: docV1.root },
              signal,
            ),
          ).rejects.toThrow(/writable open target/i);
          await runHost.cancelRun(preparedLocal.runId, {});
        } finally {
          await api.close();
          await store.close();
          state.close();
        }
      },
    );

    it(
      "TC-14: saveOpenTarget returns structured CAS conflict, preserves localCid & remoteCid, and allows retry with remoteCid",
      { timeout: 30_000 },
      async () => {
        const work = await makeTempDir("tc14");
        const stateDir = join(work, "state");
        const storeDir = join(work, "store");
        const state = new State(stateDir);
        const store = new IpfsStore({
          backend: "local",
          dataDir: storeDir,
        });

        const baseDoc = await content(store, { text: "base" });
        const remoteDoc = await content(store, { text: "remote-concurrent" });
        const schemaCid = baseDoc.schema;
        const schemaEncoded = await encodeSchema(baseDoc.definition);
        const supported = schemaCar([schemaEncoded.cid], [schemaEncoded]);
        const openApp = await app(store, `console.log("open");`, supported);

        const api = await DaemonService.create({
          stateDir,
          state,
          store,
          env: { ...process.env, IPAB_NO_OPEN_BROWSER: "1" },
        });
        const runHost = (
          api as unknown as {
            createSessionRunHost(): SessionRunHost;
          }
        ).createSessionRunHost();
        const mcp = api.createMcpBackend();
        const signal = new AbortController().signal;

        try {
          await mcp.bindingSet({
            schemaCid,
            appRef: openApp,
            swarm: LOCAL_SWARM_URL,
          });
          await mcp.fsSet({
            target: "ipab://local/demo/doc",
            cid: baseDoc.root,
          });

          const prepared = await runHost.prepareRun({
            origin: "open",
            target: "ipab://local/demo/doc",
            swarm: LOCAL_SWARM_URL,
          });

          // Derive local candidate
          const localCid = (await runHost.runIpc(
            prepared.runId,
            "deriveBundle",
            {
              inputCid: baseDoc.root,
              replacements: {
                "data.json": new TextEncoder().encode(
                  JSON.stringify({ text: "local-edit" }),
                ),
              },
            },
            signal,
          )) as string;

          // External concurrent update advances Swarm path to remoteDoc.root
          await mcp.fsSet({
            target: "ipab://local/demo/doc",
            cid: remoteDoc.root,
            expectedCid: baseDoc.root,
          });

          // Attempt save with stale expectCid -> structured conflict
          const conflictRes = await runHost.runIpc(
            prepared.runId,
            "saveOpenTarget",
            { cid: localCid, expectCid: baseDoc.root },
            signal,
          );

          expect(conflictRes).toEqual({
            status: "conflict",
            uri: "ipab://local/demo/doc",
            baseCid: baseDoc.root,
            localCid,
            remoteCid: remoteDoc.root,
          });

          // Swarm path is untouched; baseCid unchanged; both localCid & remoteCid readable
          const statAfterConflict = (await mcp.fsStat({
            target: "ipab://local/demo/doc",
          })) as { cid: string };
          expect(statAfterConflict.cid).toBe(remoteDoc.root);

          const targetAfterConflict = (await runHost.runIpc(
            prepared.runId,
            "getOpenTarget",
            null,
            signal,
          )) as { baseCid: string };
          expect(targetAfterConflict.baseCid).toBe(baseDoc.root);

          const remoteRead = (await runHost.runIpc(
            prepared.runId,
            "get",
            { target: remoteDoc.root, path: "data.json" },
            signal,
          )) as { type: string };
          expect(remoteRead.type).toBe("file");

          const localRead = (await runHost.runIpc(
            prepared.runId,
            "get",
            { target: localCid, path: "data.json" },
            signal,
          )) as { type: string };
          expect(localRead.type).toBe("file");

          // Retry with remoteCid as expectCid -> succeeds
          const saved = await runHost.runIpc(
            prepared.runId,
            "saveOpenTarget",
            { cid: localCid, expectCid: remoteDoc.root },
            signal,
          );
          expect(saved).toEqual({
            status: "saved",
            uri: "ipab://local/demo/doc",
            cid: localCid,
            previousCid: remoteDoc.root,
          });

          await runHost.cancelRun(prepared.runId, {});
        } finally {
          await api.close();
          await store.close();
          state.close();
        }
      },
    );
  },
);

const BATCH_EXEC_APP_SOURCE = `(async () => {
  if (process.argv.includes("--fail")) {
    console.error("batch failed intentionally");
    process.exit(5);
  }
  await ipab.output.writeFile("out.txt", new ReadableStream({
    start(c) { c.enqueue(Buffer.from("batch-ok")); c.close(); }
  }));
})();`;

async function setupCliDaemonFixture(prefix: string) {
  const work = await makeTempDir(prefix);
  const stateDir = join(work, "state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    IPAB_NO_OPEN_BROWSER: "1",
  };

  const state = new State(stateDir);
  const store = new IpfsStore({
    backend: "local",
    dataDir: join(work, "blocks"),
  });
  const service = await DaemonService.create({
    stateDir,
    state,
    store,
    env,
  });
  let daemonPort = 0;
  const baseApiHandler = createDaemonApiHandler(service);
  let onWaitRequest: (() => void) | undefined;
  const awaitNextWaitRequest = () =>
    new Promise<void>((resolveWait) => {
      onWaitRequest = resolveWait;
    });
  const stopDaemon = await serveDaemon(stateDir, {
    env,
    apiHandler: (req, res) => {
      if (req.url?.includes("/wait") && onWaitRequest) {
        const notify = onWaitRequest;
        onWaitRequest = undefined;
        notify();
      }
      return baseApiHandler(req, res);
    },
    browserHostHandler: createDaemonBrowserHostHandler(
      service.sessionRegistry,
      { getPort: () => daemonPort },
    ),
    onListen: (info) => {
      daemonPort = info.port;
      service.setDaemonPort(info.port);
    },
    hasActiveWork: () => service.hasActiveWork(),
  });
  const client = new DaemonClient({ stateDir });

  return {
    stateDir,
    env,
    state,
    store,
    service,
    client,
    awaitNextWaitRequest,
    close: async () => {
      await stopDaemon();
      await service.close();
      await store.close();
      state.close();
    },
  };
}

describe(
  "CLI Daemon-hosted open/exec (release-e2e)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "TC-07 CLI open immediate return, reuse, --new & app-name resolution",
      { timeout: 45_000 },
      async () => {
        const fixture = await setupCliDaemonFixture("cli-daemon-tc07");
        const { stateDir, env, store, client } = fixture;

        try {
          const note = await content(store, { title: "CLI Test" });
          const schemaCid = note.schema;
          const schemaEncoded = await encodeSchema(note.definition);
          const supported = schemaCar([schemaEncoded.cid], [schemaEncoded]);
          const openAppCid = await app(store, MCP_OPEN_APP_SOURCE, supported);

          // Register app & bind note in local swarm via CLI
          const regRes = await cli(
            stateDir,
            ["binding", "set", schemaCid, openAppCid, "--swarm", "local"],
            { env },
          );
          expect(regRes.code, regRes.err).toBe(0);
          const setRes = await cli(
            stateDir,
            ["fs", "set", "demo/note", note.root, "--swarm", "local"],
            { env },
          );
          expect(setRes.code, setRes.err).toBe(0);

          const openA = await cli(
            stateDir,
            ["open", "ipab://local/demo/note", "--no-browser", "--json"],
            { env },
          );
          expect(openA.code, openA.err).toBe(0);
          const jsonA = JSON.parse(openA.out) as {
            sessionId: string;
            mode: string;
            reused: boolean;
            status: string;
            bundleCid: string;
            appCid: string;
            webUrl: string | null;
          };
          expect(jsonA.mode).toBe("open");
          expect(jsonA.reused).toBe(false);
          expect(jsonA.status).toBe("active");
          expect(jsonA.bundleCid).toBe(note.root);
          expect(jsonA.appCid).toBe(openAppCid);
          expect(jsonA.webUrl).toBeTruthy();

          const openB = await cli(
            stateDir,
            ["open", "ipab://local/demo/note", "--no-browser", "--json"],
            { env },
          );
          expect(openB.code, openB.err).toBe(0);
          const jsonB = JSON.parse(openB.out) as {
            sessionId: string;
            reused: boolean;
          };
          expect(jsonB.sessionId).toBe(jsonA.sessionId);
          expect(jsonB.reused).toBe(true);

          const openHuman = await cli(
            stateDir,
            ["open", "ipab://local/demo/note", "--no-browser"],
            { env },
          );
          expect(openHuman.code, openHuman.err).toBe(0);
          expect(openHuman.out).toContain(jsonA.sessionId);
          expect(openHuman.out).toContain("reused");

          const openC = await cli(
            stateDir,
            [
              "open",
              "ipab://local/demo/note",
              "--no-browser",
              "--new",
              "--json",
            ],
            { env },
          );
          expect(openC.code, openC.err).toBe(0);
          const jsonC = JSON.parse(openC.out) as {
            sessionId: string;
            reused: boolean;
          };
          expect(jsonC.sessionId).not.toBe(jsonA.sessionId);
          expect(jsonC.reused).toBe(false);

          await client.sessions.close(jsonC.sessionId);
          await client.sessions.close(jsonA.sessionId);

          // open --app resolves registered App short names (ipab/apps/<name>),
          // maps missing local short names to NOT_FOUND, and reports caller CWD for missing relative paths
          const regOpenApp = await cli(
            stateDir,
            ["app", "set", "my-open-app", openAppCid, "--swarm", "local"],
            { env },
          );
          expect(regOpenApp.code, regOpenApp.err).toBe(0);

          const openByShortName = await cli(
            stateDir,
            [
              "open",
              note.root,
              "--app",
              "my-open-app",
              "--swarm",
              "local",
              "--no-browser",
              "--json",
            ],
            { env },
          );
          expect(openByShortName.code, openByShortName.err).toBe(0);
          expect(
            (JSON.parse(openByShortName.out) as { appCid: string }).appCid,
          ).toBe(openAppCid);

          const missingShortApp = await cli(
            stateDir,
            [
              "open",
              note.root,
              "--app",
              "missing-short-app",
              "--swarm",
              "local",
              "--no-browser",
              "--json",
            ],
            { env },
          );
          expect(missingShortApp.code).toBe(1);
          expect(missingShortApp.err).toContain(
            'App "missing-short-app" was not found',
          );

          const missingRelApp = await cli(
            stateDir,
            [
              "open",
              note.root,
              "--app",
              "missing-rel-dir/no-such-app",
              "--swarm",
              "local",
              "--no-browser",
            ],
            { env },
          );
          expect(missingRelApp.code).toBe(1);
          expect(missingRelApp.err).toContain(
            resolve("missing-rel-dir/no-such-app"),
          );
        } finally {
          await fixture.close();
        }
      },
    );

    it("TC-08 CLI --wait & SIGINT detach", { timeout: 45_000 }, async () => {
      const fixture = await setupCliDaemonFixture("cli-daemon-tc08");
      const { stateDir, env, store, service, client, awaitNextWaitRequest } =
        fixture;

      try {
        const note = await content(store, { title: "CLI Test" });
        const schemaCid = note.schema;
        const schemaEncoded = await encodeSchema(note.definition);
        const supported = schemaCar([schemaEncoded.cid], [schemaEncoded]);
        const openAppCid = await app(store, MCP_OPEN_APP_SOURCE, supported);

        const mcp = service.createMcpBackend();
        await mcp.bindingSet({
          schemaCid,
          appRef: openAppCid,
          swarm: LOCAL_SWARM_URL,
        });
        await mcp.fsSet({
          target: "ipab://local/demo/note",
          cid: note.root,
        });

        const openA = await cli(
          stateDir,
          ["open", "ipab://local/demo/note", "--no-browser", "--json"],
          { env },
        );
        expect(openA.code, openA.err).toBe(0);
        const jsonA = JSON.parse(openA.out) as { sessionId: string };

        const cliMain = fileURLToPath(
          new URL("../dist/main.js", import.meta.url),
        );
        const wait1Attached = awaitNextWaitRequest();
        const waitChild1 = spawn(
          process.execPath,
          [
            cliMain,
            "--state-dir",
            stateDir,
            "open",
            "ipab://local/demo/note",
            "--no-browser",
            "--wait",
            "--json",
          ],
          { env, stdio: ["ignore", "pipe", "pipe"] },
        );
        await wait1Attached;
        expect(waitChild1.exitCode).toBeNull();
        waitChild1.kill("SIGINT");
        await new Promise<void>((resolveClose) => {
          waitChild1.once("close", () => {
            resolveClose();
          });
        });

        // Session s1 is STILL alive in Daemon after SIGINT!
        const activeList = await client.sessions.list();
        expect(
          activeList.sessions.some(
            (s) => s.sessionId === jsonA.sessionId && s.status === "active",
          ),
        ).toBe(true);

        // Second --wait attaches to s1 and exits 0 with outputCid when s1 finishes
        const wait2Attached = awaitNextWaitRequest();
        const waitPromise = cli(
          stateDir,
          [
            "open",
            "ipab://local/demo/note",
            "--no-browser",
            "--wait",
            "--json",
          ],
          { env },
        );
        await wait2Attached;
        await client.sessions.call(jsonA.sessionId, {
          tool: "finish",
          arguments: {},
        });
        await client.sessions.close(jsonA.sessionId);
        const waited = await waitPromise;
        expect(waited.code, waited.err).toBe(0);
        const waitedJson = JSON.parse(waited.out) as {
          sessionId: string;
          status: string;
          outputCid: string | null;
        };
        expect(waitedJson.sessionId).toBe(jsonA.sessionId);
        expect(waitedJson.status).toBe("finished");
        expect(waitedJson.outputCid).toBe(note.root);
      } finally {
        await fixture.close();
      }
    });

    it(
      "TC-09 CLI exec non-reuse & batch exec immediate/wait success/failure",
      { timeout: 45_000 },
      async () => {
        const fixture = await setupCliDaemonFixture("cli-daemon-tc09");
        const { stateDir, env, store, client } = fixture;

        try {
          const mcpExecCid = await app(store, MCP_EXEC_APP_SOURCE);
          const batchExecCid = await app(store, BATCH_EXEC_APP_SOURCE);

          const exec1 = await cli(
            stateDir,
            ["exec", "--no-browser", "--json", mcpExecCid],
            { env },
          );
          expect(exec1.code, exec1.err).toBe(0);
          const execJson1 = JSON.parse(exec1.out) as {
            sessionId: string;
            runId: string;
            status: string;
            webUrl: string | null;
          };
          expect(execJson1.status).toBe("active");
          expect(execJson1.runId).toBeTruthy();

          const exec2 = await cli(
            stateDir,
            ["exec", "--no-browser", "--json", mcpExecCid],
            { env },
          );
          expect(exec2.code, exec2.err).toBe(0);
          const execJson2 = JSON.parse(exec2.out) as { sessionId: string };
          expect(execJson2.sessionId).not.toBe(execJson1.sessionId);

          await client.sessions.close(execJson1.sessionId);
          await client.sessions.close(execJson2.sessionId);

          // Non-MCP batch app without --wait
          const batchImmediate = await cli(
            stateDir,
            ["exec", "--no-browser", "--json", batchExecCid],
            { env },
          );
          expect(batchImmediate.code, batchImmediate.err).toBe(0);
          const batchImmediateJson = JSON.parse(batchImmediate.out) as {
            sessionId: string;
            tools: unknown[];
            views: unknown[];
          };
          expect(batchImmediateJson.tools).toEqual([]);
          expect(batchImmediateJson.views).toEqual([]);

          // Non-MCP batch app with --wait (success)
          const batchWaitOk = await cli(
            stateDir,
            ["exec", "--no-browser", "--wait", "--json", batchExecCid],
            { env },
          );
          expect(batchWaitOk.code, batchWaitOk.err).toBe(0);
          const batchWaitOkJson = JSON.parse(batchWaitOk.out) as {
            status: string;
            exitCode: number;
            outputCid: string | null;
          };
          expect(batchWaitOkJson.status).toBe("finished");
          expect(batchWaitOkJson.exitCode).toBe(0);
          expect(batchWaitOkJson.outputCid).toBeTruthy();

          // Non-MCP batch app with --wait (non-zero exit)
          const batchWaitFail = await cli(
            stateDir,
            ["exec", "--no-browser", "--wait", batchExecCid, "--fail"],
            { env },
          );
          expect(batchWaitFail.code).toBe(5);
          expect(batchWaitFail.err).toContain("Error:");

          // exec resolves registered App short names (ipab/apps/<name>)
          const regBatchApp = await cli(
            stateDir,
            ["app", "set", "my-batch-app", batchExecCid, "--swarm", "local"],
            { env },
          );
          expect(regBatchApp.code, regBatchApp.err).toBe(0);

          const execByShortName = await cli(
            stateDir,
            [
              "exec",
              "--no-browser",
              "--wait",
              "--json",
              "--swarm",
              "local",
              "my-batch-app",
            ],
            { env },
          );
          expect(execByShortName.code, execByShortName.err).toBe(0);
          expect(
            JSON.parse(execByShortName.out) as {
              appCid: string;
              status: string;
            },
          ).toMatchObject({ appCid: batchExecCid, status: "finished" });
        } finally {
          await fixture.close();
        }
      },
    );
  },
);
