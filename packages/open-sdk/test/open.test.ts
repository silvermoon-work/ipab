import { describe, expect, it, vi } from "vitest";
import { request } from "node:http";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { startOpenApp } from "../src/index.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const context = {
  appCid: cid,
  readFile: () => Promise.reject(new Error("No ambient file access")),
};

describe("Open opt-in", { tags: ["unit"] }, () => {
  it("rejects invalid identity, missing interfaces and prior cancellation without output", async () => {
    const onDescriptor = vi.fn();
    await expect(
      startOpenApp({ context, bundleCid: cid, onDescriptor }),
    ).rejects.toThrow("interface");
    await expect(
      startOpenApp({
        context,
        bundleCid: "bad",
        mcp: () => new McpServer({ name: "test", version: "1" }),
        onDescriptor,
      }),
    ).rejects.toThrow();
    await expect(
      startOpenApp({
        context,
        bundleCid: cid,
        web: { frontendRoot: "web", handlers: {} },
        signal: AbortSignal.abort(),
        onDescriptor,
      }),
    ).rejects.toThrow();
    expect(onDescriptor).not.toHaveBeenCalled();
  });
});

describe("listening Open interfaces", { tags: ["release-e2e"] }, () => {
  it("publishes only live HTTP endpoints, supports official MCP, survives tab disconnect and closes explicitly", async () => {
    const published = vi.fn();
    const app = await startOpenApp({
      context,
      bundleCid: cid,
      web: {
        frontendRoot: "web",
        handlers: {},
        openBrowser: false,
        disconnectGraceMs: 150,
        renderFrontend: () => Promise.resolve("<h1>Shared bundle</h1>"),
      },
      mcp: () => {
        const server = new McpServer({ name: "test", version: "1" });
        server.registerResource("entry", "ipab://entry", {}, () => ({
          contents: [{ uri: "ipab://entry", text: "Shared bundle" }],
        }));
        server.registerTool("read", {}, () => ({
          content: [{ type: "text", text: "Shared bundle" }],
        }));
        return server;
      },
      onDescriptor: published,
      onDiagnostic: vi.fn(),
    });
    const client = new Client({ name: "test", version: "1" });
    const mcpUrl = app.descriptor.interfaces.mcp!.url;
    const webUrl = app.descriptor.interfaces.web!.url;
    try {
      expect(published).toHaveBeenCalledExactlyOnceWith(app.descriptor);
      await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
      expect((await client.listResources()).resources).toHaveLength(1);
      expect(
        (await client.readResource({ uri: "ipab://entry" })).contents[0],
      ).toMatchObject({ text: "Shared bundle" });
      expect((await client.listTools()).tools[0]?.name).toBe("read");
      expect((await client.callTool({ name: "read" })).content).toEqual([
        { type: "text", text: "Shared bundle" },
      ]);
      const host = await (await fetch(webUrl)).text();
      expect(await (await fetch(`${webUrl}frame/index.html`)).text()).toContain(
        "Shared bundle",
      );
      const secret = /X-IPAB-Web":"([a-f0-9]+)"/.exec(host)![1]!;
      const headers = {
        Origin: new URL(webUrl).origin,
        "Content-Type": "application/json",
        "X-IPAB-Web": secret,
      };
      const session: unknown = await (
        await fetch(`${webUrl}session`, { method: "POST", headers, body: "{}" })
      ).json();
      await fetch(`${webUrl}disconnect`, {
        method: "POST",
        headers,
        body: JSON.stringify(session),
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect((await client.listTools()).tools).toHaveLength(1);
      expect((await fetch(webUrl)).status).toBe(200);
      for (const [url, init, status] of [
        [mcpUrl, { headers: { Origin: "https://foreign.invalid" } }, 403],
        [mcpUrl, {}, 405],
        [mcpUrl.replace("/mcp", "/missing"), {}, 404],
        [mcpUrl, { method: "POST", body: "not json" }, 400],
        [mcpUrl, { method: "POST", body: "x".repeat(1024 * 1024 + 1) }, 413],
      ] as const)
        expect((await fetch(url, init)).status).toBe(status);
      expect(
        await new Promise<number | undefined>((resolve, reject) => {
          const req = request(
            mcpUrl,
            { headers: { Host: "foreign.invalid" } },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            },
          );
          req.on("error", reject);
          req.end();
        }),
      ).toBe(403);
    } finally {
      await client.close();
      await app.close();
      await app.closed;
    }
    await expect(fetch(webUrl)).rejects.toThrow();
    await expect(fetch(mcpUrl)).rejects.toThrow();
    await app.close();
  }, 15000);

  it("supports one interface, stdout discovery, signal ownership and failed startup cleanup", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const controller = new AbortController();
    const app = await startOpenApp({
      context,
      bundleCid: cid,
      signal: controller.signal,
      mcp: () => new McpServer({ name: "test", version: "1" }),
    });
    expect(stdout).toHaveBeenCalledWith(`${JSON.stringify(app.descriptor)}\n`);
    stdout.mockRestore();
    controller.abort();
    await app.closed;
    await expect(fetch(app.descriptor.interfaces.mcp!.url)).rejects.toThrow();
    const count = process.listenerCount("SIGINT");
    const onDescriptor = vi.fn();
    await expect(
      startOpenApp({
        context,
        bundleCid: cid,
        onDescriptor,
        mcp: () => new McpServer({ name: "test", version: "1" }),
        web: { frontendRoot: "../invalid", handlers: {}, openBrowser: false },
      }),
    ).rejects.toThrow("Invalid asset path");
    expect(onDescriptor).not.toHaveBeenCalled();
    expect(process.listenerCount("SIGINT")).toBe(count);
    await expect(
      startOpenApp({
        context,
        bundleCid: cid,
        onDescriptor,
        mcp: () => new McpServer({ name: "test", version: "1" }),
        web: { frontendRoot: "web", handlers: {}, openBrowser: false },
        onDiagnostic() {
          throw new Error("Diagnostic failed before readiness");
        },
      }),
    ).rejects.toThrow("Diagnostic failed before readiness");
    expect(onDescriptor).not.toHaveBeenCalled();
    const webOnly = await startOpenApp({
      context,
      bundleCid: cid,
      onDiagnostic: vi.fn(),
      web: { frontendRoot: "web", handlers: {}, openBrowser: false },
      onDescriptor,
    });
    await webOnly.close();
    await expect(
      startOpenApp({
        context,
        bundleCid: cid,
        mcp: () => new McpServer({ name: "test", version: "1" }),
        onDescriptor() {
          throw new Error("Consumer failed");
        },
      }),
    ).rejects.toThrow("Consumer failed");
  });

  it("bounds concurrency and cancels active MCP requests on disconnect and shutdown", async () => {
    let entered = 0;
    let cancelled = 0;
    const published = vi.fn();
    const app = await startOpenApp({
      context,
      bundleCid: cid,
      onDescriptor: published,
      mcp: () => {
        const server = new McpServer({ name: "test", version: "1" });
        server.registerTool(
          "wait",
          { inputSchema: z.object({}).strict() },
          async (_args, extra) => {
            entered++;
            await new Promise<void>((resolve) => {
              extra.signal.addEventListener(
                "abort",
                () => {
                  cancelled++;
                  resolve();
                },
                { once: true },
              );
            });
            return { content: [] };
          },
        );
        return server;
      },
    });
    const url = app.descriptor.interfaces.mcp!.url;
    const abort = new AbortController();
    const init = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "wait" },
      }),
    };
    const pending: Promise<unknown>[] = [];
    try {
      for (let index = 0; index < 32; index++)
        pending.push(
          fetch(url, {
            ...init,
            ...(index === 0 ? { signal: abort.signal } : {}),
          }).catch(() => null),
        );
      await vi.waitFor(() => {
        expect(entered).toBe(32);
      });
      expect((await fetch(url, init)).status).toBe(503);
      abort.abort();
      await vi.waitFor(() => {
        expect(cancelled).toBe(1);
      });
      await app.close();
      expect(cancelled).toBe(32);
      await Promise.all(pending);
    } finally {
      await app.close();
    }
  }, 10000);

  it("rejects chunked oversized input and factory failures without leaking a service", async () => {
    const diagnostic = vi.fn();
    let failFactory = false;
    const app = await startOpenApp({
      context,
      bundleCid: cid,
      onDescriptor: vi.fn(),
      onDiagnostic: diagnostic,
      mcp: () => {
        if (failFactory) throw new Error("Private factory details");
        return new McpServer({ name: "test", version: "1" });
      },
    });
    const url = app.descriptor.interfaces.mcp!.url;
    try {
      const outcome = await new Promise<number | string | undefined>(
        (resolve) => {
          const req = request(url, { method: "POST" }, (response) => {
            response.resume();
            resolve(response.statusCode);
          });
          req.on("error", () => {
            resolve("closed");
          });
          req.write("x".repeat(1024 * 1024));
          req.end("x");
        },
      );
      expect([400, "closed"]).toContain(outcome);
      failFactory = true;
      expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(
        400,
      );
      expect(diagnostic).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("reports failed request cleanup and signal-owned shutdown rather than hiding errors on stdout", async () => {
    const server = new McpServer({ name: "test", version: "1" });
    const originalClose = server.close.bind(server);
    vi.spyOn(server, "close").mockRejectedValue(new Error("Cleanup failed"));
    const diagnostic = vi.fn();
    const app = await startOpenApp({
      context,
      bundleCid: cid,
      mcp: () => server,
      onDescriptor: vi.fn(),
      onDiagnostic: diagnostic,
    });
    try {
      await fetch(app.descriptor.interfaces.mcp!.url, {
        method: "POST",
        body: "bad",
      });
      await app.closed;
      await vi.waitFor(() => {
        expect(diagnostic).toHaveBeenCalledWith("Open service shutdown failed");
      });
      expect(diagnostic).toHaveBeenCalledWith("MCP request cleanup failed");
    } finally {
      vi.restoreAllMocks();
      await originalClose();
    }
  });

  it("forwards web.readResource to the underlying web-app /resources/* route", async () => {
    const app = await startOpenApp({
      context,
      bundleCid: cid,
      onDescriptor: vi.fn(),
      web: {
        frontendRoot: "web",
        handlers: {},
        openBrowser: false,
        readResource(path) {
          if (path === "hello.txt") {
            return Promise.resolve({
              contentType: "text/plain; charset=utf-8",
              body: "streamed-from-open-sdk",
            });
          }
          return Promise.resolve(null);
        },
      },
    });
    try {
      const response = await fetch(
        new URL("resources/hello.txt", app.descriptor.interfaces.web!.url),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("streamed-from-open-sdk");
      expect(response.headers.get("content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
    } finally {
      await app.close();
    }
  });

  it("cleans up transport failure after headers and cancellation during startup without publishing dead endpoints", async () => {
    const published = vi.fn();
    const controller = new AbortController();
    const starting = startOpenApp({
      context,
      bundleCid: cid,
      signal: controller.signal,
      onDescriptor: published,
      mcp: () => new McpServer({ name: "test", version: "1" }),
    });
    controller.abort();
    await expect(starting).rejects.toThrow();
    expect(published).not.toHaveBeenCalled();
    const failure = vi
      .spyOn(StreamableHTTPServerTransport.prototype, "handleRequest")
      .mockImplementation((_request, response) => {
        response.writeHead(200);
        response.flushHeaders();
        return Promise.reject(new Error("Private transport details"));
      });
    const app = await startOpenApp({
      context,
      bundleCid: cid,
      onDescriptor: published,
      mcp: () => new McpServer({ name: "test", version: "1" }),
    });
    try {
      await expect(
        fetch(app.descriptor.interfaces.mcp!.url, {
          method: "POST",
          body: "{}",
        }).then((response) => response.text()),
      ).rejects.toThrow();
    } finally {
      failure.mockRestore();
      await app.close();
    }
  });
});
