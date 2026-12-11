import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle/data";
import {
  createOpenSession,
  type OpenBundleReader,
  type OpenStorage,
} from "@ipab/open-sdk";
import {
  createMcpAppServer,
  MCP_APPS_MIME_TYPE,
  runMcpApp,
} from "@ipab/open-sdk/mcp-apps";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MCP_VIEWER_ASSET_PATH,
  templateApp,
  templateBundleType,
  templateFormat,
  templateMcpApp,
  templateViewDataModel,
  VIEWER_RESOURCE_URI,
} from "../src/server/app.js";

vi.mock("@ipab/open-sdk/mcp-apps", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runMcpApp: vi.fn(),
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
  vi.mocked(runMcpApp).mockReset();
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
    checkpoint() {
      return Promise.reject(new Error("Read-only viewer must not checkpoint"));
    },
    submit() {
      return Promise.reject(new Error("Read-only viewer must not submit"));
    },
  };
}

describe("Template Viewer MCP App startup", { tags: ["mock"] }, () => {
  it("starts runMcpApp with templateApp and templateMcpApp", async () => {
    vi.resetModules();
    vi.mocked(runMcpApp).mockResolvedValue({
      closed: Promise.resolve({ status: "closed" }),
    } as never);
    const fresh = await import("../src/server/app.js");
    await import("../src/server/main.js");
    expect(runMcpApp).toHaveBeenCalledWith({
      app: fresh.templateApp,
      mcpApp: fresh.templateMcpApp,
    });
  });

  it("reports startup errors and exits with code 1", async () => {
    vi.resetModules();
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runMcpApp).mockRejectedValue(new Error("Missing bundle CID"));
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
    it("exposes read-only tools, ui:// viewer resource, and rejects writes", async () => {
      expect("save" in templateFormat).toBe(false);
      expect(() => templateViewDataModel.parse({ invalid: true })).toThrow(
        "Invalid template viewer payload.",
      );
      const storage = await createMemoryStorage();
      const session = await createOpenSession({
        app: templateApp,
        bundleCid: SAMPLE_CID,
        storage,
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

      const server = createMcpAppServer(templateMcpApp, session, {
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
        ]);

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

        // Fallback HTML when readAppAsset is omitted
        const directServer = templateApp.editors[0].mcp!(session);
        const directClient = new Client({ name: "fallback", version: "1.0.0" });
        const [dLeft, dRight] = InMemoryTransport.createLinkedPair();
        await directServer.connect(dRight);
        await directClient.connect(dLeft);
        try {
          const fallback = await directClient.readResource({
            uri: VIEWER_RESOURCE_URI,
          });
          expect((fallback.contents[0] as { text: string }).text).toContain(
            'id="ipab-mcp-viewer"',
          );
        } finally {
          await directClient.close();
          await directServer.close();
        }
      } finally {
        await client.close();
        await server.close();
        await session.close();
      }
    });
  },
);
