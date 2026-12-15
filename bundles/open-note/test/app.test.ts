import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeSchema } from "@ipab/bundle/data";
import {
  runEditor,
  type OpenHostContext,
  type OpenPendingDraftInfo,
  type ShutdownRequest,
} from "@ipab/open-sdk/editor";
import {
  IPAB_MCP_CHANNEL_NAME,
  MCP_APPS_MIME_TYPE,
} from "@ipab/open-sdk/mcp-apps";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { builtinContent } from "../../../apps/cli/src/builtins.js";
import { Ownership } from "../../../apps/cli/src/history.js";
import { ContextServer } from "../../../apps/cli/src/ipc.js";
import { OutputSpace } from "../../../apps/cli/src/space.js";
import { State } from "../../../apps/cli/src/state.js";
import { cli, fixture } from "../../../apps/cli/test/helpers.js";
import {
  NOTE_EDITOR_ASSET_PATH,
  NOTE_EDITOR_VIEW_URI,
  noteEditor,
  supportedTypes,
} from "../src/app.js";
import { cid as fixtureNoteCid, fixture as noteFixture } from "./fixtures.js";

const CHILD_JS = fileURLToPath(
  new URL("../../../apps/cli/dist/child.js", import.meta.url),
);
const APP_ENTRY = fileURLToPath(
  new URL("../dist/prepared-app/resources/app.cjs", import.meta.url),
);

interface ChannelEndpointLike {
  readonly closed: boolean;
  send(message: Record<string, unknown>): Promise<void>;
  onMessage(listener: (message: Record<string, unknown>) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(reason?: string): Promise<void>;
}

function createEndpointTransport(endpoint: ChannelEndpointLike): Transport {
  let unsubMessage: (() => void) | undefined;
  let unsubClose: (() => void) | undefined;
  const transport: Transport = {
    start() {
      unsubMessage = endpoint.onMessage((message) => {
        transport.onmessage?.(message as unknown as JSONRPCMessage);
      });
      unsubClose = endpoint.onClose(() => {
        transport.onclose?.();
      });
      return Promise.resolve();
    },
    send(message) {
      return endpoint.send(
        JSON.parse(JSON.stringify(message)) as Record<string, unknown>,
      );
    },
    async close() {
      unsubMessage?.();
      unsubClose?.();
      if (!endpoint.closed) {
        await endpoint.close("client-closed");
      }
    },
  };
  return transport;
}

// Real built App CAR, real note CARs, real child.js + ContextServer IPC, and
// real zero-port openChannel("ipab.mcp") MCP protocol end-to-end.
describe(
  "real single-track Open Note App CAR over openChannel(ipab.mcp)",
  { tags: ["release-e2e"] },
  () => {
    it.each([
      { file: "note.car", version: 1 },
      { file: "note-v2.car", version: 2 },
    ])(
      "preserves format v$version and unrelated files through conflict retry, checkpoint and finish",
      async ({ file, version }) => {
        const work = await fixture();
        const config = join(work.root, "store.json");
        await writeFile(config, JSON.stringify(work.store.configuration));
        vi.stubEnv("TASK_CONTENT_CONFIG", config);

        const state = new State(work.stateDir, (await builtinContent()).apps);
        const owner = await Ownership.create(
          state,
          work.store,
          `open-note-v${String(version)}`,
          `open-note-stage-v${String(version)}`,
        );
        const output = new OutputSpace(
          work.store,
          owner,
          `open-note-stage-v${String(version)}`,
        );

        const client = new Client({ name: "open-note-e2e", version: "1" });
        let server: ContextServer | undefined;
        let child: ReturnType<typeof spawn> | undefined;

        try {
          const command = async (args: string[]) => {
            const result = await cli(work.stateDir, ["--json", ...args]);
            expect(result.code, result.err).toBe(0);
            return JSON.parse(result.out) as unknown;
          };
          const importCar = async (name: string) =>
            z
              .object({ cid: z.string() })
              .parse(
                await command([
                  "bundle",
                  "import",
                  fileURLToPath(new URL(`../dist/${name}`, import.meta.url)),
                ]),
              ).cid;

          const appCid = await importCar("app.car");
          const bundleCid = await importCar(file);
          const inspected = z
            .object({ schemaCid: z.string() })
            .parse(await command(["bundle", "inspect", bundleCid]));

          let resolveEndpoint!: (endpoint: ChannelEndpointLike) => void;
          let rejectEndpoint!: (error: Error) => void;
          const endpointReady = new Promise<ChannelEndpointLike>(
            (resolve, reject) => {
              resolveEndpoint = resolve;
              rejectEndpoint = reject;
            },
          );

          const channels = new Map([
            [
              IPAB_MCP_CHANNEL_NAME,
              {
                onOpen(endpoint: ChannelEndpointLike) {
                  resolveEndpoint(endpoint);
                },
              },
            ],
          ]);

          child = spawn(process.execPath, [CHILD_JS, APP_ENTRY, bundleCid], {
            stdio: ["ignore", "pipe", "pipe", "ipc"],
            serialization: "advanced",
            shell: false,
          });
          let stdout = "";
          let stderr = "";
          child.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          const exitPromise = new Promise<number | null>((resolve, reject) => {
            child!.once("error", (err) => {
              rejectEndpoint(err);
              reject(err);
            });
            child!.once("close", (code) => {
              rejectEndpoint(
                new Error(
                  `Child exited with code ${String(code)} before opening ipab.mcp: ${stderr}`,
                ),
              );
              resolve(code);
            });
          });

          const appSupportedTypes = new Set(
            (await supportedTypes(noteEditor)).map((item) => item.typeCid),
          );
          const fatal = vi.fn();
          server = new ContextServer({
            child,
            store: work.store,
            owner,
            output,
            fatal,
            appCid,
            supportedTypes: appSupportedTypes,
            channels,
          });

          const endpoint = await endpointReady;
          await client.connect(createEndpointTransport(endpoint));

          expect(
            (await client.listTools()).tools.map((tool) => tool.name),
          ).toEqual([
            "show_note",
            "read_entry",
            "update_note",
            "session_state",
            "save",
            "close",
            "session_suspend",
          ]);
          const resources = (await client.listResources()).resources;
          expect(resources.map((resource) => resource.name)).toEqual([
            "editor",
          ]);

          const editorHtml = await client.readResource({
            uri: NOTE_EDITOR_VIEW_URI,
          });
          expect(editorHtml.contents[0]).toMatchObject({
            uri: NOTE_EDITOR_VIEW_URI,
            mimeType: MCP_APPS_MIME_TYPE,
            text: expect.stringContaining("open-note-root") as unknown,
          });

          // Initial read
          expect(
            (await client.callTool({ name: "read_entry", arguments: {} }))
              .structuredContent,
          ).toMatchObject({
            title: expect.stringContaining("Hello, Open") as unknown,
            text: expect.any(String) as unknown,
          });

          // Update 1 (rev 0 -> 1)
          const first = { title: "First edit", text: "Body one" };
          const firstReply = await client.callTool({
            name: "update_note",
            arguments: first,
          });
          expect(firstReply.isError).not.toBe(true);
          expect(firstReply.content).toEqual([]);
          expect(
            (await client.callTool({ name: "session_state", arguments: {} }))
              .structuredContent,
          ).toMatchObject({
            model: first,
            meta: { revision: 1, dirty: true },
          });

          // Update 2 (rev 1 -> 2)
          const changed = {
            title: "Shared edit",
            text: "<script>not executable</script>",
          };
          const secondReply = await client.callTool({
            name: "update_note",
            arguments: changed,
          });
          expect(secondReply.isError).not.toBe(true);
          expect(secondReply.content).toEqual([]);
          expect(
            (await client.callTool({ name: "session_state", arguments: {} }))
              .structuredContent,
          ).toMatchObject({
            model: changed,
            meta: { revision: 2, dirty: true },
          });

          // Save checkpoint
          const saved = await client.callTool({
            name: "save",
            arguments: {},
          });
          expect(saved.isError).toBe(false);

          // Close (submits confirmedCid)
          const finalReply = await client.callTool({
            name: "close",
            arguments: {},
          });
          expect(finalReply.isError).not.toBe(true);
          expect(finalReply.content).not.toHaveLength(0);

          const exitCode = await exitPromise;
          expect(exitCode, stderr).toBe(0);
          expect(stdout).toBe("");
          expect(fatal).not.toHaveBeenCalled();

          const outputCid = await output.finalize();
          expect(outputCid).not.toBe(bundleCid);
          const exported = join(work.root, "exported");
          await command(["fs", "get", outputCid, "--output", exported]);
          expect(
            JSON.parse(await readFile(join(exported, "note.json"), "utf8")),
          ).toEqual(
            version === 1
              ? changed
              : {
                  version: 2,
                  title: changed.title,
                  body: { text: changed.text },
                },
          );
          expect(await readFile(join(exported, "companion.txt"), "utf8")).toBe(
            "This unrelated file must survive note checkpoints and finish unchanged.\n",
          );
          expect(
            z
              .object({ schemaCid: z.string() })
              .parse(await command(["bundle", "inspect", outputCid])).schemaCid,
          ).toBe(inspected.schemaCid);
        } finally {
          await client.close();
          await server?.close();
          await owner.release();
          state.close();
          vi.restoreAllMocks();
          vi.unstubAllEnvs();
          await work.cleanup();
        }
      },
      60000,
    );

    it("closes cleanly over openChannel(ipab.mcp) without save by submitting inputCid", async () => {
      const work = await fixture();
      const config = join(work.root, "store.json");
      await writeFile(config, JSON.stringify(work.store.configuration));
      vi.stubEnv("TASK_CONTENT_CONFIG", config);

      const state = new State(work.stateDir, (await builtinContent()).apps);
      const owner = await Ownership.create(
        state,
        work.store,
        "open-note-cancel",
        "open-note-stage-cancel",
      );
      const output = new OutputSpace(
        work.store,
        owner,
        "open-note-stage-cancel",
      );

      const client = new Client({ name: "open-note-cancel-e2e", version: "1" });
      let server: ContextServer | undefined;

      try {
        const command = async (args: string[]) => {
          const result = await cli(work.stateDir, ["--json", ...args]);
          expect(result.code, result.err).toBe(0);
          return JSON.parse(result.out) as unknown;
        };
        const importCar = async (name: string) =>
          z
            .object({ cid: z.string() })
            .parse(
              await command([
                "bundle",
                "import",
                fileURLToPath(new URL(`../dist/${name}`, import.meta.url)),
              ]),
            ).cid;

        const appCid = await importCar("app.car");
        const bundleCid = await importCar("note.car");

        let resolveEndpoint!: (endpoint: ChannelEndpointLike) => void;
        let rejectEndpoint!: (error: Error) => void;
        const endpointReady = new Promise<ChannelEndpointLike>(
          (resolve, reject) => {
            resolveEndpoint = resolve;
            rejectEndpoint = reject;
          },
        );

        const channels = new Map([
          [
            IPAB_MCP_CHANNEL_NAME,
            {
              onOpen(endpoint: ChannelEndpointLike) {
                resolveEndpoint(endpoint);
              },
            },
          ],
        ]);

        const child = spawn(
          process.execPath,
          [CHILD_JS, APP_ENTRY, bundleCid],
          {
            stdio: ["ignore", "pipe", "pipe", "ipc"],
            serialization: "advanced",
            shell: false,
          },
        );
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        const exitPromise = new Promise<number | null>((resolve, reject) => {
          child.once("error", (err) => {
            rejectEndpoint(err);
            reject(err);
          });
          child.once("close", (code) => {
            rejectEndpoint(
              new Error(
                `Child exited with code ${String(code)} before opening ipab.mcp: ${stderr}`,
              ),
            );
            resolve(code);
          });
        });

        const appSupportedTypes = new Set(
          (await supportedTypes(noteEditor)).map((item) => item.typeCid),
        );
        const fatal = vi.fn();
        server = new ContextServer({
          child,
          store: work.store,
          owner,
          output,
          fatal,
          appCid,
          supportedTypes: appSupportedTypes,
          channels,
        });

        const endpoint = await endpointReady;
        await client.connect(createEndpointTransport(endpoint));

        await client.callTool({
          name: "update_note",
          arguments: { title: "Discarded", text: "Will not be saved" },
        });
        const closed = await client.callTool({
          name: "close",
          arguments: {},
        });
        expect(closed.isError).not.toBe(true);

        const exitCode = await exitPromise;
        expect(exitCode, stderr).toBe(0);
        expect(fatal).not.toHaveBeenCalled();
        expect(await output.finalize()).toBe(bundleCid);
      } finally {
        await client.close();
        await server?.close();
        await owner.release();
        state.close();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await work.cleanup();
      }
    }, 60000);
  },
);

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
      "ch-open-note-app",
      leftMessages,
      leftQueue,
      rightMessages,
      rightQueue,
      leftCloses,
    ),
    hostChannel: makeSide(
      "ch-open-note-host",
      rightMessages,
      rightQueue,
      leftMessages,
      leftQueue,
      rightCloses,
    ),
  };
}

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe(
  "TC-29: open-note graceful shutdown negotiation & draft recovery",
  { tags: ["mock"] },
  () => {
    it("hot-exits dirty edits with DRAFT_SUSPENDED, recovers draft on reopen, and clean-closes after explicit save", async () => {
      const initial = await noteFixture(1);
      const initialCid = fixtureNoteCid;
      const appCid = (
        await encodeSchema({
          contentType: "application/json",
          schema: { const: "open-note-app-cid" },
        })
      ).cid.toString();
      const targetUri = "ipab://local/demo/tc29-note";
      const snapshots = new Map<string, Record<string, Uint8Array>>([
        [initialCid, { ...initial.files }],
      ]);
      let deriveCounter = 0;
      let remoteTargetCid = initialCid;
      let storedDraft: OpenPendingDraftInfo | null = null;
      const getStoredDraft = (): OpenPendingDraftInfo | null => storedDraft;

      type RegisteredShutdownHandler = Parameters<
        NonNullable<OpenHostContext["onShutdownRequest"]>
      >[0];

      const createRunHost = () => {
        const { appChannel, hostChannel } = createInMemoryChannelPair(
          IPAB_MCP_CHANNEL_NAME,
        );
        let registeredHandler: RegisteredShutdownHandler | undefined;
        let resolveHandler!: (handler: RegisteredShutdownHandler) => void;
        const handlerReady = new Promise<RegisteredShutdownHandler>(
          (resolve) => {
            resolveHandler = resolve;
          },
        );
        const disposeShutdown = vi.fn();
        const cancelOpenSession = vi.fn(() => Promise.resolve());
        const submitBundleResult = vi.fn<OpenHostContext["submitBundleResult"]>(
          () => Promise.resolve(),
        );
        const saveOpenTarget = vi.fn(
          ({ cid, expectCid }: { cid: string; expectCid: string }) => {
            if (remoteTargetCid !== expectCid) {
              return Promise.resolve({
                status: "conflict" as const,
                uri: targetUri,
                baseCid: expectCid,
                localCid: cid,
                remoteCid: remoteTargetCid,
              });
            }
            const previousCid = remoteTargetCid;
            remoteTargetCid = cid;
            return Promise.resolve({
              status: "saved" as const,
              uri: targetUri,
              cid,
              previousCid,
            });
          },
        );
        const saveOpenDraft = vi.fn(
          ({
            baseCid,
            draftCid,
          }: {
            baseCid: string;
            draftCid: string;
            revision: number;
          }) => {
            storedDraft = {
              baseCid,
              draftCid,
              remoteCid: remoteTargetCid,
              updatedAt: "2026-12-14T15:00:00.000Z",
            };
            return Promise.resolve({
              status: "saved" as const,
              draftPath: "drafts/tc29-note.json",
            });
          },
        );
        const clearOpenDraft = vi.fn(() => {
          storedDraft = null;
          return Promise.resolve();
        });

        const context: OpenHostContext = {
          abiVersion: 1,
          appCid,
          capabilities: new Set([
            "channels",
            "open-session",
            "shutdown-negotiation",
          ]),
          get(targetCid, path) {
            if (targetCid === appCid && path === NOTE_EDITOR_ASSET_PATH) {
              return Promise.resolve({
                type: "file",
                cid: appCid,
                content: bytesStream(
                  new TextEncoder().encode(
                    '<!doctype html><html><body><div id="open-note-root"></div></body></html>',
                  ),
                ),
              });
            }
            const files = snapshots.get(targetCid);
            if (!files) {
              return Promise.reject(new Error(`Unknown CID: ${targetCid}`));
            }
            if (path === undefined) {
              return Promise.resolve({
                type: "directory",
                cid: targetCid,
                entries: Object.keys(files).map((name) => ({
                  name,
                  type: "file" as const,
                  cid: targetCid,
                })),
              });
            }
            const content = files[path];
            if (!content) {
              return Promise.reject(new Error(`Missing path: ${path}`));
            }
            return Promise.resolve({
              type: "file",
              cid: targetCid,
              content: bytesStream(content),
            });
          },
          put() {
            return Promise.reject(new Error("put is unused by open-note"));
          },
          openChannel(name) {
            expect(name).toBe(IPAB_MCP_CHANNEL_NAME);
            return Promise.resolve(appChannel);
          },
          beginOpenSession() {
            return Promise.resolve();
          },
          cancelOpenSession,
          async deriveBundle(baseCid, replacements) {
            deriveCounter += 1;
            const nextCid = (
              await encodeSchema({
                contentType: "application/json",
                schema: { const: `tc29-derived-${String(deriveCounter)}` },
              })
            ).cid.toString();
            const baseFiles = snapshots.get(baseCid);
            if (!baseFiles) {
              throw new Error(`Missing base CID: ${baseCid}`);
            }
            snapshots.set(nextCid, { ...baseFiles, ...replacements });
            return nextCid;
          },
          submitBundleResult,
          getOpenTarget() {
            return Promise.resolve({
              uri: targetUri,
              writable: true,
              baseCid: remoteTargetCid,
            });
          },
          saveOpenTarget,
          saveOpenDraft,
          getOpenDraft() {
            return Promise.resolve(storedDraft);
          },
          clearOpenDraft,
          onShutdownRequest(handler) {
            registeredHandler = handler;
            resolveHandler(handler);
            return disposeShutdown;
          },
        };

        return {
          context,
          appChannel,
          hostChannel,
          handlerReady,
          getRegisteredHandler: () => registeredHandler,
          disposeShutdown,
          cancelOpenSession,
          submitBundleResult,
          saveOpenTarget,
          saveOpenDraft,
          clearOpenDraft,
        };
      };

      // Step 1 & 2: Dirty negotiation (Hot Exit) preserves draft locally and submits confirmedCid (C0).
      const unsavedEdit = {
        title: "Unsaved Hot Exit",
        text: "# Draft Heading\n\nPreserved across graceful shutdown.",
      };
      const firstRun = createRunHost();
      const firstRunning = runEditor({
        editor: noteEditor,
        bundleCid: initialCid,
        context: firstRun.context,
      });
      const firstClient = new Client({ name: "tc29-dirty-run", version: "1" });
      await firstClient.connect(createEndpointTransport(firstRun.hostChannel));

      try {
        const firstHandler = await firstRun.handlerReady;
        const editReply = await firstClient.callTool({
          name: "update_note",
          arguments: unsavedEdit,
        });
        expect(editReply.isError).not.toBe(true);

        const dirtyRequest: ShutdownRequest = {
          requestId: "req-tc29-dirty",
          reason: "user_close",
          graceMs: 5_000,
          requestedAt: new Date().toISOString(),
          signal: new AbortController().signal,
        };
        const dirtyDecision = await firstHandler(dirtyRequest);
        expect(dirtyDecision).toMatchObject({
          accepted: true,
          code: "DRAFT_SUSPENDED",
        });
        if (!dirtyDecision || !dirtyDecision.accepted) {
          throw new Error("Expected accepted dirty shutdown decision");
        }
        await dirtyDecision.finalize?.();

        const firstOutcome = await firstRunning;
        expect(firstOutcome).toEqual({
          status: "closed",
          bundleCid: initialCid,
          revision: 1,
        });
        expect(firstRun.submitBundleResult).toHaveBeenCalledTimes(1);
        expect(firstRun.submitBundleResult.mock.calls[0]?.[0]).toBe(initialCid);
        expect(firstRun.saveOpenTarget).not.toHaveBeenCalled();
        expect(remoteTargetCid).toBe(initialCid);
        expect(firstRun.saveOpenDraft).toHaveBeenCalledTimes(1);
        const suspendedDraft = getStoredDraft();
        expect(suspendedDraft).not.toBeNull();
        expect(suspendedDraft?.baseCid).toBe(initialCid);
        expect(suspendedDraft?.draftCid).not.toBe(initialCid);
        expect(firstRun.cancelOpenSession).not.toHaveBeenCalled();
        expect(firstRun.disposeShutdown).toHaveBeenCalledTimes(1);
        expect(firstRun.appChannel.closed).toBe(true);
      } finally {
        await firstClient.close();
      }

      // Step 3 & 4: Reopen with pending draft, restore edits, save to C1, then clean-close.
      const savedDraftCid = getStoredDraft()!.draftCid;
      const secondRun = createRunHost();
      const secondRunning = runEditor({
        editor: noteEditor,
        bundleCid: initialCid,
        context: secondRun.context,
      });
      const secondClient = new Client({
        name: "tc29-recover-run",
        version: "1",
      });
      await secondClient.connect(
        createEndpointTransport(secondRun.hostChannel),
      );

      try {
        const secondHandler = await secondRun.handlerReady;
        const { tools } = await secondClient.listTools();
        const toolNames = tools.map((tool) => tool.name);
        expect(toolNames).toContain("restore_draft");
        expect(toolNames).toContain("discard_draft");

        const stateBeforeRestore = await secondClient.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(stateBeforeRestore.structuredContent).toMatchObject({
          meta: {
            confirmedCid: initialCid,
            dirty: false,
            pendingDraft: {
              baseCid: initialCid,
              draftCid: savedDraftCid,
            },
          },
        });

        const restored = await secondClient.callTool({
          name: "restore_draft",
          arguments: {},
        });
        expect(restored.isError).not.toBe(true);
        expect(restored.structuredContent).toMatchObject({
          model: unsavedEdit,
          meta: {
            confirmedCid: initialCid,
            dirty: true,
            pendingDraft: null,
          },
        });

        const saved = await secondClient.callTool({
          name: "save",
          arguments: {},
        });
        expect(saved.isError).toBe(false);
        expect(saved.structuredContent).toMatchObject({
          status: "saved",
          uri: targetUri,
        });
        const confirmedCid1 = (
          saved.structuredContent as Record<string, unknown>
        )["bundleCid"] as string;
        expect(confirmedCid1).not.toBe(initialCid);
        expect(remoteTargetCid).toBe(confirmedCid1);
        expect(secondRun.saveOpenTarget).toHaveBeenCalledTimes(1);

        const stateAfterSave = await secondClient.callTool({
          name: "session_state",
          arguments: {},
        });
        expect(stateAfterSave.structuredContent).toMatchObject({
          meta: {
            confirmedCid: confirmedCid1,
            dirty: false,
            pendingDraft: null,
          },
        });

        const cleanRequest: ShutdownRequest = {
          requestId: "req-tc29-clean",
          reason: "user_close",
          graceMs: 5_000,
          requestedAt: new Date().toISOString(),
          signal: new AbortController().signal,
        };
        const cleanDecision = await secondHandler(cleanRequest);
        expect(cleanDecision).toMatchObject({
          accepted: true,
          code: "CLEAN_CLOSE",
        });
        if (!cleanDecision || !cleanDecision.accepted) {
          throw new Error("Expected accepted clean shutdown decision");
        }
        await cleanDecision.finalize?.();

        const secondOutcome = await secondRunning;
        expect(secondOutcome).toEqual({
          status: "closed",
          bundleCid: confirmedCid1,
          revision: 1,
        });
        expect(secondRun.submitBundleResult).toHaveBeenCalledTimes(1);
        expect(secondRun.submitBundleResult.mock.calls[0]?.[0]).toBe(
          confirmedCid1,
        );
        expect(secondRun.saveOpenDraft).not.toHaveBeenCalled();
        expect(secondRun.cancelOpenSession).not.toHaveBeenCalled();
        expect(secondRun.disposeShutdown).toHaveBeenCalledTimes(1);
        expect(secondRun.appChannel.closed).toBe(true);
      } finally {
        await secondClient.close();
      }
    });
  },
);
