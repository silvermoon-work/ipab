import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWebAppMethod } from "@ipab/web-app-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startOpenApp, type OpenApp } from "../src/index.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const context = {
  appCid: cid,
  readFile: () => Promise.reject(new Error("No files")),
};
describe("terminal replies", { tags: ["release-e2e"] }, () => {
  it("flushes the MCP Finish reply before closing both endpoints", async () => {
    const app: OpenApp = await startOpenApp({
      context,
      bundleCid: cid,
      onDescriptor: () => {},
      onDiagnostic: () => {},
      web: { frontendRoot: "web", handlers: {}, openBrowser: false },
      mcp: () => {
        const server = new McpServer({ name: "finish", version: "1" });
        server.registerTool("finish", {}, () => {
          void app.close({ drain: true });
          return { content: [{ type: "text", text: cid }] };
        });
        return server;
      },
    });
    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(app.descriptor.interfaces.mcp!.url),
        ),
      );
      expect((await client.callTool({ name: "finish" })).content).toEqual([
        { type: "text", text: cid },
      ]);
      await app.closed;
      await expect(fetch(app.descriptor.interfaces.web!.url)).rejects.toThrow();
    } finally {
      await client.close();
      await app.close();
    }
  });
  it("flushes a Web Finish reply before disconnecting its own caller", async () => {
    const app: OpenApp = await startOpenApp({
      context,
      bundleCid: cid,
      onDescriptor: () => {},
      onDiagnostic: () => {},
      web: {
        frontendRoot: "web",
        openBrowser: false,
        handlers: {
          finish: defineWebAppMethod({
            request: z.null(),
            response: z.string(),
            handle: () => {
              void app.close({ drain: true });
              return cid;
            },
          }),
        },
      },
    });
    const url = app.descriptor.interfaces.web!.url;
    try {
      const page = await (await fetch(url)).text();
      const secret = /X-IPAB-Web":"([a-f0-9]+)"/.exec(page)![1]!;
      const headers = {
        Origin: new URL(url).origin,
        "Content-Type": "application/json",
        "X-IPAB-Web": secret,
      };
      const session = z.object({ session: z.string() }).parse(
        await (
          await fetch(`${url}session`, {
            method: "POST",
            headers,
            body: "{}",
          })
        ).json(),
      );
      const response = await fetch(`${url}call`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...session,
          id: "finish",
          method: "finish",
          input: null,
        }),
      });
      expect(await response.json()).toMatchObject({
        type: "result",
        value: cid,
      });
      await app.closed;
    } finally {
      await app.close();
    }
  });
});
