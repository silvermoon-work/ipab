import { mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { build as esbuild } from "esbuild";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { DaemonClient } from "../src/daemon-client.js";
import { createDaemonMcpHandler, DaemonMcpServer } from "../src/daemon-mcp.js";
import { serveDaemon } from "../src/daemon.js";
import { SessionRegistry } from "../src/daemon-session-registry.js";
import { State } from "../src/state.js";
import { app, cli, content, schemaCar } from "./helpers.js";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const stockOpenAppServerEntry = join(
  repoRoot,
  "templates",
  "open-app",
  "project",
  "src",
  "server",
  "main.ts",
);
const stockOpenAppSchemaPath = join(
  repoRoot,
  "templates",
  "open-app",
  "project",
  "schemas",
  "document.json",
);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), `ipab-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    }).catch(() => {});
  }
});

async function buildStockOpenEditorCjs(outDir: string): Promise<string> {
  const outFile = join(outDir, "app.cjs");
  await esbuild({
    entryPoints: [stockOpenAppServerEntry],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: outFile,
    logLevel: "silent",
  });
  return readFile(outFile, "utf8");
}

describe(
  "BUG-005: stock Open App save checkpoint history end-to-end",
  { tags: ["release-e2e"] },
  () => {
    it(
      "records save checkpoints immediately for bare CID and writable URI, preserves history across restart, enforces close flags and dirty-draft boundary, and matches MCP parity",
      { timeout: 90_000 },
      async () => {
        const work = await makeTempDir("bug005-e2e");
        const home = join(work, "home");
        const stateDir = join(work, "state");
        const storeDir = join(work, "store");
        const buildDir = join(work, "build");
        await mkdir(home, { recursive: true, mode: 0o700 });
        await mkdir(buildDir, { recursive: true });

        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          IPAB_NO_OPEN_BROWSER: "1",
        };
        const docType = JSON.parse(
          await readFile(stockOpenAppSchemaPath, "utf8"),
        ) as BundleType;
        const compiledEditorSource = await buildStockOpenEditorCjs(buildDir);

        const state = new State(stateDir, env);
        const store = new IpfsStore({ backend: "local", dataDir: storeDir });
        const docA = await content(
          store,
          { title: "Doc A", text: "initial" },
          docType.schema,
        );
        const schemaEncoded = await encodeSchema(docType);
        const supported = schemaCar([schemaEncoded.cid], [schemaEncoded]);
        const editorAppCid = await app(store, compiledEditorSource, supported);

        const service = await DaemonService.create({
          stateDir,
          state,
          store,
          env,
        });
        const mcpServer = new DaemonMcpServer({
          backend: service.createMcpBackend(),
        });
        const browserHandler = createDaemonBrowserHostHandler(
          service.sessionRegistry,
        );
        let endpointInfo:
          | {
              pid: number;
              port: number;
              url: string;
              stateDir: string;
              token: string;
            }
          | undefined;
        const closeDaemon = await serveDaemon(stateDir, {
          env,
          apiHandler: createDaemonApiHandler(service),
          mcpHandler: createDaemonMcpHandler(mcpServer),
          browserHostHandler: browserHandler,
          onEndpoint: (info) => {
            endpointInfo = info;
            service.setDaemonPort(info.port);
          },
        });

        const client = new DaemonClient({
          stateDir,
          env,
          endpoint: endpointInfo!,
          autoStart: false,
        });
        const mcpBackend = service.createMcpBackend();

        try {
          await mcpBackend.bindingSet({
            schemaCid: docA.schema,
            appRef: editorAppCid,
            swarm: LOCAL_SWARM_URL,
          });
          await mcpBackend.fsSet({
            target: "ipab://local/notes/a",
            cid: docA.root,
          });

          const runWithDaemon = (args: string[]) =>
            cli(stateDir, ["--store-data-dir", storeDir, ...args], { env });

          // ---- Variant 1: Bare CID open -> update B -> save -> immediate session show -> dirty C -> forbidden close flags -> close --publish ----
          const bareOpenRes = await runWithDaemon([
            "open",
            docA.root,
            "--app",
            editorAppCid,
            "--no-browser",
            "--json",
          ]);
          expect(bareOpenRes.code, bareOpenRes.err).toBe(0);
          const bareSessionId = (
            JSON.parse(bareOpenRes.out) as { sessionId: string }
          ).sessionId;

          const bareUpdateRes = await runWithDaemon([
            "session",
            "call",
            bareSessionId,
            "update_document",
            "--args",
            JSON.stringify({ title: "Doc B", text: "confirmed" }),
            "--json",
          ]);
          expect(bareUpdateRes.code, bareUpdateRes.err).toBe(0);

          const bareSaveRes = await runWithDaemon([
            "session",
            "call",
            bareSessionId,
            "save",
            "--args",
            "{}",
            "--json",
          ]);
          expect(bareSaveRes.code, bareSaveRes.err).toBe(0);
          const bareSavePayload = JSON.parse(bareSaveRes.out) as {
            isError?: boolean;
            structuredContent: {
              status: string;
              bundleCid: string;
              revision: number;
              uri: string | null;
            };
          };
          expect(bareSavePayload.isError).not.toBe(true);
          expect(bareSavePayload.structuredContent).toMatchObject({
            status: "saved",
            revision: 1,
            uri: null,
          });
          const savedBareCid = bareSavePayload.structuredContent.bundleCid;
          expect(savedBareCid).not.toBe(docA.root);

          // Immediate session show & MCP session_inspect parity.
          const bareShowRes = await runWithDaemon([
            "session",
            "show",
            bareSessionId,
            "--json",
          ]);
          expect(bareShowRes.code, bareShowRes.err).toBe(0);
          const bareShowJson = JSON.parse(bareShowRes.out) as {
            session: {
              revision: number;
              checkpointsCount: number;
              checkpoints: Array<{
                bundleCid: string;
                revision: number;
                createdAt: string;
              }>;
            };
          };
          expect(bareShowJson.session.revision).toBe(1);
          expect(bareShowJson.session.checkpointsCount).toBe(1);
          expect(bareShowJson.session.checkpoints).toHaveLength(1);
          expect(bareShowJson.session.checkpoints[0]!.bundleCid).toBe(
            savedBareCid,
          );
          expect(bareShowJson.session.checkpoints[0]!.revision).toBe(1);
          expect(
            Number.isFinite(
              Date.parse(bareShowJson.session.checkpoints[0]!.createdAt),
            ),
          ).toBe(true);

          const mcpInspectBare = await mcpServer.dispatchTool(
            "session_inspect",
            { sessionId: bareSessionId },
          );
          expect(mcpInspectBare.isError).not.toBe(true);
          const mcpInspectBareData = mcpInspectBare.structuredContent as {
            session: {
              checkpointsCount: number;
              checkpoints: Array<{ bundleCid: string; revision: number }>;
            };
          };
          expect(mcpInspectBareData.session.checkpointsCount).toBe(1);
          expect(mcpInspectBareData.session.checkpoints[0]!.bundleCid).toBe(
            savedBareCid,
          );

          // Bare save must NOT advance notes/a.
          const notesStatAfterBare = await mcpBackend.fsStat({
            target: "ipab://local/notes/a",
          });
          expect(notesStatAfterBare.cid).toBe(docA.root);

          // Dirty edit C (unsaved) + forbidden close flags exit 2 without closing.
          await runWithDaemon([
            "session",
            "call",
            bareSessionId,
            "update_document",
            "--args",
            JSON.stringify({ title: "Doc C", text: "UNCONFIRMED" }),
            "--json",
          ]);
          const badFlag1 = await runWithDaemon([
            "session",
            "close",
            bareSessionId,
            "--save",
          ]);
          expect(badFlag1.code).toBe(2);
          const badFlag2 = await runWithDaemon([
            "session",
            "close",
            bareSessionId,
            "--discard",
          ]);
          expect(badFlag2.code).toBe(2);

          // Graceful close with --publish publishes confirmed B, never dirty C.
          const bareCloseRes = await runWithDaemon([
            "session",
            "close",
            bareSessionId,
            "--publish",
            "ipab://local/notes/bare-out",
            "--json",
          ]);
          expect(bareCloseRes.code, bareCloseRes.err).toBe(0);
          const bareCloseJson = JSON.parse(bareCloseRes.out) as {
            saved: boolean;
            outputCid: string;
          };
          expect(bareCloseJson.saved).toBe(true);
          expect(bareCloseJson.outputCid).toBe(savedBareCid);

          const bareOutStat = await mcpBackend.fsStat({
            target: "ipab://local/notes/bare-out",
          });
          expect(bareOutStat.cid).toBe(savedBareCid);
          const bareOutCat = await runWithDaemon([
            "fs",
            "cat",
            "ipab://local/notes/bare-out/data.json",
          ]);
          expect(bareOutCat.code, bareOutCat.err).toBe(0);
          const bareOutText = bareOutCat.outBytes.toString("utf8");
          expect(bareOutText).toContain("confirmed");
          expect(bareOutText).not.toContain("UNCONFIRMED");

          // ---- Variant 2: Writable URI via MCP session_open / session_call / session_inspect ----
          const writableOpen = await mcpServer.dispatchTool("session_open", {
            target: "ipab://local/notes/a",
            app: editorAppCid,
            openBrowser: false,
          });
          expect(writableOpen.isError).not.toBe(true);
          const writableSessionId = (
            writableOpen.structuredContent as {
              sessionId: string;
            }
          ).sessionId;

          const writableUpdate = await mcpServer.dispatchTool("session_call", {
            sessionId: writableSessionId,
            tool: "update_document",
            arguments: { title: "Doc B", text: "confirmed" },
          });
          expect(writableUpdate.isError).not.toBe(true);

          const writableSave = await mcpServer.dispatchTool("session_call", {
            sessionId: writableSessionId,
            tool: "save",
            arguments: {},
          });
          expect(writableSave.isError).not.toBe(true);
          const writableStructured = writableSave.structuredContent as {
            status: string;
            bundleCid: string;
            revision: number;
            uri: string | null;
          };
          expect(writableStructured).toMatchObject({
            status: "saved",
            bundleCid: savedBareCid,
            revision: 1,
            uri: "ipab://local/notes/a",
          });

          const writableInspect = await mcpServer.dispatchTool(
            "session_inspect",
            { sessionId: writableSessionId },
          );
          expect(writableInspect.isError).not.toBe(true);
          const writableInspectData = writableInspect.structuredContent as {
            session: {
              checkpointsCount: number;
              checkpoints: Array<{ bundleCid: string; revision: number }>;
            };
          };
          expect(writableInspectData.session.checkpointsCount).toBe(1);
          expect(writableInspectData.session.checkpoints).toHaveLength(1);
          expect(writableInspectData.session.checkpoints[0]!.bundleCid).toBe(
            savedBareCid,
          );
          expect(writableInspectData.session.checkpoints[0]!.revision).toBe(1);

          // Writable save DID advance ipab://local/notes/a.
          const notesStatAfterWritable = await mcpBackend.fsStat({
            target: "ipab://local/notes/a",
          });
          expect(notesStatAfterWritable.cid).toBe(savedBareCid);

          // Dirty edit C then graceful close -> outputCid is still confirmed B.
          await mcpServer.dispatchTool("session_call", {
            sessionId: writableSessionId,
            tool: "update_document",
            arguments: { title: "Doc C", text: "UNCONFIRMED" },
          });
          const writableClose = await client.sessions.close(writableSessionId);
          expect(writableClose.saved).toBe(true);
          expect(writableClose.outputCid).toBe(savedBareCid);

          const writableOutCat = await runWithDaemon([
            "fs",
            "cat",
            "ipab://local/notes/a/data.json",
          ]);
          expect(writableOutCat.code, writableOutCat.err).toBe(0);
          const writableOutText = writableOutCat.outBytes.toString("utf8");
          expect(writableOutText).toContain("confirmed");
          expect(writableOutText).not.toContain("UNCONFIRMED");

          // ---- Restart persistence check: terminal history still has exactly 1 checkpoint for both sessions ----
          await service.sessionRegistry.shutdown({ force: true });
          const restartedRegistry = new SessionRegistry({
            stateDir,
            isProcessAlive: () => false,
          });
          await restartedRegistry.init();
          try {
            const persistedBare =
              restartedRegistry.getSessionDetail(bareSessionId);
            const persistedWritable =
              restartedRegistry.getSessionDetail(writableSessionId);
            expect(persistedBare?.checkpointsCount).toBe(1);
            expect(persistedBare?.checkpoints[0]?.bundleCid).toBe(savedBareCid);
            expect(persistedWritable?.checkpointsCount).toBe(1);
            expect(persistedWritable?.checkpoints[0]?.bundleCid).toBe(
              savedBareCid,
            );
          } finally {
            await restartedRegistry.shutdown({ force: true });
          }
        } finally {
          await closeDaemon();
          await service.close();
          state.close();
          await store.close();
        }
      },
    );
  },
);
