import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle/data";
import {
  createOpenSession,
  type OpenBundleReader,
  type OpenStorage,
} from "@ipab/open-sdk";
import {
  createViewerMcpServer,
  MCP_APPS_MIME_TYPE,
} from "@ipab/open-sdk/mcp-apps";
import { runViewer } from "@ipab/open-sdk/viewer";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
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
