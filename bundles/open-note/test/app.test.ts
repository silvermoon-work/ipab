import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { noteApp, supportedTypes } from "../src/app.js";
import { NOTE_EDITOR_VIEW_URI } from "../src/note.js";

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
            (await supportedTypes(noteApp)).map((item) => item.typeCid),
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
            "checkpoint",
            "finish",
            "cancel",
          ]);
          const resources = (await client.listResources()).resources;
          expect(resources.map((resource) => resource.name)).toEqual([
            "editor",
            "metadata",
            "entry",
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
          expect(
            (
              await client.callTool({
                name: "update_note",
                arguments: { ...first, expectedRevision: 0 },
              })
            ).structuredContent,
          ).toEqual({ status: "updated", model: first, revision: 1 });

          // Stale expectedRevision -> conflict
          expect(
            (
              await client.callTool({
                name: "update_note",
                arguments: {
                  title: "Stale",
                  text: "Should conflict",
                  expectedRevision: 0,
                },
              })
            ).structuredContent,
          ).toEqual({
            status: "conflict",
            model: first,
            revision: 1,
            expectedRevision: 0,
          });

          // Retry with updated revision -> rev 1 -> 2
          const changed = {
            title: "Shared edit",
            text: "<script>not executable</script>",
          };
          expect(
            (
              await client.callTool({
                name: "update_note",
                arguments: { ...changed, expectedRevision: 1 },
              })
            ).structuredContent,
          ).toEqual({ status: "updated", model: changed, revision: 2 });

          // Checkpoint
          const checkpoint = await client.callTool({
            name: "checkpoint",
            arguments: {},
          });
          expect(checkpoint.isError).not.toBe(true);

          // Finish
          const finalReply = await client.callTool({
            name: "finish",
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

    it("cancels cleanly over openChannel(ipab.mcp) without submitting a Bundle result", async () => {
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
          (await supportedTypes(noteApp)).map((item) => item.typeCid),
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
          arguments: { title: "Discarded", text: "Will be cancelled" },
        });
        const cancelled = await client.callTool({
          name: "cancel",
          arguments: {},
        });
        expect(cancelled.isError).not.toBe(true);

        const exitCode = await exitPromise;
        expect(exitCode, stderr).toBe(0);
        expect(fatal).not.toHaveBeenCalled();
        await expect(output.finalize()).rejects.toThrow("cancelled");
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
