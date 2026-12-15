import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle/data";
import {
  createOpenSession,
  type OpenBundleReader,
  type OpenStorage,
} from "@ipab/open-sdk";
import {
  createViewerMcpServer,
  IPAB_MCP_CHANNEL_NAME,
  MCP_APPS_MIME_TYPE,
} from "@ipab/open-sdk/mcp-apps";
import {
  runViewer,
  type OpenHostContext,
  type ShutdownRequest,
} from "@ipab/open-sdk/viewer";
import type * as OpenSdkViewer from "@ipab/open-sdk/viewer";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  MCP_VIEWER_ASSET_PATH,
  supportedTypes,
  templateBundleType,
  templateCodec,
  templateViewDataModel,
  templateViewer,
  VIEWER_RESOURCE_URI,
} from "../src/server/app.js";

vi.mock("@ipab/open-sdk/viewer", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runViewer: vi.fn(),
  };
});

const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

const BASE_TEMPLATE_YAML = [
  "version: 1",
  "root: project",
  "render:",
  "  suffix: .liquid",
  "parameters:",
  "  name:",
  "    type: string",
  "    required: true",
  "  description:",
  "    type: string",
  '    default: ""',
  "",
].join("\n");

const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.mocked(runViewer).mockReset();
});

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function createMemoryStorage(): Promise<OpenStorage> {
  const typeCid = (await encodeSchema(templateBundleType)).cid.toString();
  const files: Record<string, string> = {
    "template.yaml": BASE_TEMPLATE_YAML,
    "project/package.json.liquid": '{"name": {{ name | json }}}',
    "project/README.md": "# Hello\n",
  };
  const bundle: OpenBundleReader = {
    cid: SAMPLE_CID,
    typeCid,
    type: structuredClone(templateBundleType),
    manifest: {
      entry: "template.yaml",
      type: ".bundle-type.yaml",
      title: "Demo Template",
      description: "Read-only template fixture",
    },
    files: Object.keys(files),
    readFile(path) {
      const content = files[path];
      if (content === undefined) {
        return Promise.reject(new Error(`Missing fixture file: ${path}`));
      }
      return Promise.resolve(streamOf(content));
    },
  };
  return {
    open(cid) {
      if (cid !== SAMPLE_CID) {
        return Promise.reject(new Error(`Unexpected CID: ${cid}`));
      }
      return Promise.resolve(bundle);
    },
    save() {
      return Promise.reject(new Error("Read-only viewer must not save"));
    },
    submit() {
      return Promise.resolve();
    },
  };
}

describe("Template Viewer MCP App startup", { tags: ["mock"] }, () => {
  it("starts runViewer with templateViewer", async () => {
    vi.resetModules();
    vi.mocked(runViewer).mockResolvedValue({
      status: "closed",
      bundleCid: SAMPLE_CID,
    });
    const fresh = await import("../src/server/app.js");
    await import("../src/server/main.js");
    expect(runViewer).toHaveBeenCalledWith({
      viewer: fresh.templateViewer,
    });
  });

  it("reports startup errors and exits with code 1", async () => {
    vi.resetModules();
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runViewer).mockRejectedValue(new Error("Missing bundle CID"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Missing bundle CID" }),
    );
  });
});

describe(
  "Template Viewer read-only MCP Apps contract",
  { tags: ["unit"] },
  () => {
    it("exposes read-only viewer tools, ui:// viewer resource, and rejects writes", async () => {
      expect("save" in templateCodec).toBe(false);
      expect(() => templateViewDataModel.parse({ invalid: true })).toThrow(
        "Invalid template viewer payload.",
      );
      const declaredTypes = await supportedTypes(templateViewer);
      expect(declaredTypes).toHaveLength(1);
      const storage = await createMemoryStorage();
      const session = await createOpenSession({
        editor: templateViewer,
        bundleCid: SAMPLE_CID,
        storage,
        readOnly: true,
      });
      expect(session.readOnly).toBe(true);

      const readAppAsset = vi.fn((path: string) => {
        expect(path).toBe(MCP_VIEWER_ASSET_PATH);
        return Promise.resolve(
          new TextEncoder().encode(
            '<!doctype html><html><body><div id="ipab-mcp-viewer"></div></body></html>',
          ),
        );
      });

      const server = createViewerMcpServer(templateViewer, session, {
        readAppAsset,
      });
      const client = new Client({
        name: "template-viewer-mcp-test",
        version: "1.0.0",
      });
      const [left, right] = InMemoryTransport.createLinkedPair();
      await server.connect(right);
      await client.connect(left);

      try {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual([
          "show_template",
          "read_template",
          "session_state",
          "close",
        ]);
        expect(tools.map((tool) => tool.name)).not.toContain("save");
        expect(tools.map((tool) => tool.name)).not.toContain("session_suspend");

        const { resources } = await client.listResources();
        expect(resources).toEqual([
          expect.objectContaining({
            uri: VIEWER_RESOURCE_URI,
            mimeType: MCP_APPS_MIME_TYPE,
          }),
        ]);

        const shown = await client.callTool({
          name: "show_template",
          arguments: {},
        });
        expect(shown.isError).not.toBe(true);
        const shownText = (
          shown.content as Array<{ type: string; text: string }>
        )[0]!.text;
        expect(shownText).toContain("Demo Template");
        expect(shownText).toContain("package.json");

        const read = await client.callTool({
          name: "read_template",
          arguments: {},
        });
        expect(read.isError).not.toBe(true);
        expect(read.structuredContent).toMatchObject({
          model: { title: "Demo Template" },
        });

        const resource = await client.readResource({
          uri: VIEWER_RESOURCE_URI,
        });
        expect(readAppAsset).toHaveBeenCalledTimes(1);
        expect(resource.contents[0]).toMatchObject({
          uri: VIEWER_RESOURCE_URI,
          mimeType: MCP_APPS_MIME_TYPE,
        });

        await expect(session.save()).rejects.toThrow();
      } finally {
        await client.close();
        await server.close();
        await session.close();
      }
    });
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
      "ch-template-app",
      leftMessages,
      leftQueue,
      rightMessages,
      rightQueue,
      leftCloses,
    ),
    hostChannel: makeSide(
      "ch-template-host",
      rightMessages,
      rightQueue,
      leftMessages,
      leftQueue,
      rightCloses,
    ),
  };
}

function createHostTransport(endpoint: {
  readonly closed: boolean;
  send(message: Record<string, unknown>): Promise<void>;
  onMessage(listener: (message: Record<string, unknown>) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(reason?: string): Promise<void>;
}): Transport {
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

describe(
  "TC-30: Template Viewer graceful shutdown negotiation",
  { tags: ["mock"] },
  () => {
    it("automatically negotiates read-only CLEAN_CLOSE submitting inputCid via runViewer", async () => {
      const { runViewer: realRunViewer } = await vi.importActual<
        typeof OpenSdkViewer
      >("@ipab/open-sdk/viewer");

      const files: Record<string, string> = {
        ".bundle.yaml": JSON.stringify({
          title: "Demo Template",
          description: "Read-only template fixture",
          entry: "template.yaml",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(templateBundleType),
        "template.yaml": BASE_TEMPLATE_YAML,
        "project/package.json.liquid": '{"name": {{ name | json }}}',
        "project/README.md": "# Hello\n",
      };
      const appCid = (
        await encodeSchema({
          contentType: "application/json",
          schema: { const: "template-viewer-app-cid" },
        })
      ).cid.toString();

      type RegisteredShutdownHandler = Parameters<
        NonNullable<OpenHostContext["onShutdownRequest"]>
      >[0];
      let resolveHandler!: (handler: RegisteredShutdownHandler) => void;
      const handlerReady = new Promise<RegisteredShutdownHandler>((resolve) => {
        resolveHandler = resolve;
      });
      const disposeShutdown = vi.fn();
      const cancelOpenSession = vi.fn(() => Promise.resolve());
      const deriveBundle = vi.fn(() =>
        Promise.reject(new Error("Read-only viewer must not derive")),
      );
      const submitBundleResult = vi.fn<OpenHostContext["submitBundleResult"]>(
        () => Promise.resolve(),
      );
      const { appChannel, hostChannel } = createInMemoryChannelPair(
        IPAB_MCP_CHANNEL_NAME,
      );

      const hostContext: OpenHostContext = {
        abiVersion: 1,
        appCid,
        capabilities: new Set([
          "channels",
          "open-session",
          "shutdown-negotiation",
        ]),
        get(targetCid, path) {
          if (targetCid === appCid && path === MCP_VIEWER_ASSET_PATH) {
            return Promise.resolve({
              type: "file",
              cid: appCid,
              content: streamOf(
                '<!doctype html><html><body><div id="ipab-mcp-viewer"></div></body></html>',
              ),
            });
          }
          if (targetCid !== SAMPLE_CID) {
            return Promise.reject(new Error(`Unexpected CID: ${targetCid}`));
          }
          if (path === undefined) {
            return Promise.resolve({
              type: "directory",
              cid: SAMPLE_CID,
              entries: [
                { name: ".bundle.yaml", type: "file", cid: SAMPLE_CID },
                { name: ".bundle-type.yaml", type: "file", cid: SAMPLE_CID },
                { name: "template.yaml", type: "file", cid: SAMPLE_CID },
                { name: "project", type: "directory", cid: SAMPLE_CID },
              ],
            });
          }
          if (path === "project") {
            return Promise.resolve({
              type: "directory",
              cid: SAMPLE_CID,
              entries: [
                { name: "package.json.liquid", type: "file", cid: SAMPLE_CID },
                { name: "README.md", type: "file", cid: SAMPLE_CID },
              ],
            });
          }
          const content = files[path];
          if (content === undefined) {
            return Promise.reject(new Error(`Missing fixture file: ${path}`));
          }
          return Promise.resolve({
            type: "file",
            cid: SAMPLE_CID,
            content: streamOf(content),
          });
        },
        put() {
          return Promise.reject(new Error("Read-only viewer must not put"));
        },
        openChannel(name) {
          expect(name).toBe(IPAB_MCP_CHANNEL_NAME);
          return Promise.resolve(appChannel);
        },
        beginOpenSession() {
          return Promise.resolve();
        },
        cancelOpenSession,
        deriveBundle,
        submitBundleResult,
        onShutdownRequest(handler) {
          resolveHandler(handler);
          return disposeShutdown;
        },
      };

      const running = realRunViewer({
        viewer: templateViewer,
        bundleCid: SAMPLE_CID,
        context: hostContext,
      });
      const client = new Client({
        name: "template-viewer-shutdown-test",
        version: "1.0.0",
      });
      await client.connect(createHostTransport(hostChannel));

      try {
        const handler = await handlerReady;
        const shown = await client.callTool({
          name: "show_template",
          arguments: {},
        });
        expect(shown.isError).not.toBe(true);

        // Cancelled finalize must skip teardown.
        const cancelledAc = new AbortController();
        const cancelledReq: ShutdownRequest = {
          requestId: "req-template-cancel",
          reason: "user_close",
          graceMs: 5_000,
          requestedAt: new Date().toISOString(),
          signal: cancelledAc.signal,
        };
        const cancelledDecision = await handler(cancelledReq);
        expect(cancelledDecision).toMatchObject({
          accepted: true,
          code: "CLEAN_CLOSE",
        });
        if (!cancelledDecision || !cancelledDecision.accepted) {
          throw new Error("Expected accepted shutdown decision");
        }
        cancelledAc.abort(new Error("cancelled"));
        await cancelledDecision.finalize?.();
        expect(submitBundleResult).not.toHaveBeenCalled();
        expect(appChannel.closed).toBe(false);

        // Normal shutdown submits inputCid with CLEAN_CLOSE.
        const request: ShutdownRequest = {
          requestId: "req-template-close",
          reason: "user_close",
          graceMs: 5_000,
          requestedAt: new Date().toISOString(),
          signal: new AbortController().signal,
        };
        const decision = await handler(request);
        expect(decision).toMatchObject({
          accepted: true,
          code: "CLEAN_CLOSE",
        });
        if (!decision || !decision.accepted) {
          throw new Error("Expected accepted shutdown decision");
        }
        await decision.finalize?.();

        const outcome = await running;
        expect(outcome).toEqual({
          status: "closed",
          bundleCid: SAMPLE_CID,
        });
        expect(submitBundleResult).toHaveBeenCalledTimes(1);
        expect(submitBundleResult.mock.calls[0]?.[0]).toBe(SAMPLE_CID);
        expect(deriveBundle).not.toHaveBeenCalled();
        expect(cancelOpenSession).not.toHaveBeenCalled();
        expect(disposeShutdown).toHaveBeenCalledTimes(1);
        expect(appChannel.closed).toBe(true);
      } finally {
        await client.close();
      }
    });
  },
);
