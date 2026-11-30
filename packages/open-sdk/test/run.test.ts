import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeSchema } from "@ipab/bundle/data";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
  parseOpenInput,
  runOpenApp,
  type OpenHostContext,
} from "../src/index.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const model = z.object({ text: z.string() });
const type = { contentType: "application/json" };
const format = defineFormat({
  model,
  type,
  load: () => ({ text: "original" }),
  save: () => ({ "entry.json": Buffer.from("{}") }),
});
const app = defineOpenApp({
  editors: [
    defineEditor({
      id: "note",
      model,
      formats: [format],
      actions: {
        read: defineAction({
          kind: "read",
          model,
          input: z.null(),
          output: model,
          run: ({ model }) => model,
        }),
      },
    }),
  ],
});
async function context(): Promise<OpenHostContext> {
  const schemaCid = (await encodeSchema(type)).cid.toString();
  return {
    appCid: cid,
    beginOpenSession: vi.fn(async () => {}),
    cancelOpenSession: vi.fn(async () => {}),
    deriveBundle: vi.fn(() => Promise.resolve(cid)),
    submitBundleResult: vi.fn(async () => {}),
    inspectBundle: vi.fn(() =>
      Promise.resolve({
        cid,
        schemaCid,
        files: [".bundle.yaml", "type.json", "entry.json"],
      }),
    ),
    readFile: vi.fn((_cid: string, path: string) =>
      Promise.resolve(
        ReadableStream.from([
          Buffer.from(
            path === ".bundle.yaml"
              ? "title: Note\nentry: entry.json\ntype: type.json\n"
              : JSON.stringify(type),
          ),
        ]),
      ),
    ),
  };
}
describe("standard input", { tags: ["unit"] }, () => {
  it("accepts one exact CID and only browser runtime controls", () => {
    expect(parseOpenInput([cid, "--no-open"])).toEqual({
      bundleCid: cid,
      openBrowser: false,
    });
    for (const input of [
      [],
      [cid, cid],
      ["name"],
      ["ipab://work/note"],
      [cid, "--type", cid],
    ])
      expect(() => parseOpenInput(input)).toThrow();
  });
});
describe("standard startup errors", { tags: ["mock"] }, () => {
  it("rejects ambiguous inputs and prior cancellation without contacting the host", async () => {
    const host = await context();
    await expect(
      runOpenApp({ app, context: host, bundleCid: cid, argv: [cid] }),
    ).rejects.toThrow("not both");
    await expect(
      runOpenApp({
        app,
        context: host,
        bundleCid: cid,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
    expect(host.beginOpenSession).not.toHaveBeenCalled();
  });
  it("cancels the host on missing interfaces or invalid loaded state", async () => {
    const host = await context();
    await expect(
      runOpenApp({ app, context: host, bundleCid: cid }),
    ).rejects.toThrow("interface");
    expect(host.cancelOpenSession).toHaveBeenCalledOnce();
  });
});
describe("standard lifecycle", { tags: ["release-e2e"] }, () => {
  it("uses explicit host completion and sends its final MCP reply before shutdown", async () => {
    const host = await context();
    const running = await runOpenApp({
      app,
      context: host,
      argv: [cid, "--no-open"],
      onDescriptor: () => {},
      onDiagnostic: () => {},
      mcp: (session) => {
        const server = new McpServer({ name: "standard", version: "1" });
        server.registerTool("finish", {}, async () => ({
          content: [
            { type: "text", text: JSON.stringify(await session.finish()) },
          ],
        }));
        return server;
      },
    });
    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(running.descriptor.interfaces.mcp!.url),
        ),
      );
      const reply = await client.callTool({ name: "finish" });
      expect(reply.isError).not.toBe(true);
      const contents = z
        .array(z.object({ type: z.literal("text"), text: z.string() }))
        .parse(reply.content);
      expect(contents[0]!.text).toContain(cid);
      expect(await running.closed).toMatchObject({
        status: "finished",
        bundleCid: cid,
      });
      expect(host.submitBundleResult).toHaveBeenCalledOnce();
      expect(host.cancelOpenSession).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await running.close();
    }
  });
  it.each(["cancel", "close"] as const)(
    "keeps %s distinct from Finish and cleans up signals",
    async (method) => {
      const host = await context();
      const before = process.listenerCount("SIGINT");
      const running = await runOpenApp({
        app,
        context: host,
        bundleCid: cid,
        onDescriptor: () => {},
        mcp: () => new McpServer({ name: "standard", version: "1" }),
      });
      const outcome = await running[method]();
      expect(outcome.status).toBe(method === "cancel" ? "cancelled" : "closed");
      expect(host.submitBundleResult).not.toHaveBeenCalled();
      expect(host.cancelOpenSession).toHaveBeenCalledOnce();
      expect(process.listenerCount("SIGINT")).toBe(before);
    },
  );
});
