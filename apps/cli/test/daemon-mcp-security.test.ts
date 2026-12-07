import { request as httpRequest, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  FAKE_BUNDLE_CID,
  installFakeSessionBackend,
  startHarness,
  type Harness,
} from "./daemon-mcp-harness.js";

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/**
 * Send a request with full control over `Host`/`Origin`/`Authorization`,
 * which `fetch` forbids overriding.
 */
function rawRequest(options: {
  readonly url: string;
  readonly method: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawResponse> {
  const target = new URL(options.url);
  return new Promise<RawResponse>((resolve, reject) => {
    const request = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: options.method,
        headers: options.headers ?? {},
      },
      (response: IncomingMessage) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.on("error", reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function initializeBody(): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "security-test", version: "0.0.0" },
    },
  });
}

const INIT_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

describe(
  "TC-44: loopback binding and bearer authentication",
  { tags: ["unit"] },
  () => {
    it("bounds /mcp to 127.0.0.1 and rejects POST, GET and DELETE without a valid Bearer token", async () => {
      harness = await startHarness();
      const { url, token, port } = harness.mcpEndpoint;

      // Only the loopback interface is addressed.
      expect(new URL(url).hostname).toBe("127.0.0.1");
      expect(url).toBe(`http://127.0.0.1:${port}/mcp`);

      for (const method of ["POST", "GET", "DELETE"] as const) {
        const missing = await rawRequest({
          url,
          method,
          headers: { ...INIT_HEADERS },
          ...(method === "POST" ? { body: initializeBody() } : {}),
        });
        expect(missing.status, `${method} without token`).toBe(403);

        const wrong = await rawRequest({
          url,
          method,
          headers: {
            ...INIT_HEADERS,
            authorization: `Bearer ${"0".repeat(64)}`,
          },
          ...(method === "POST" ? { body: initializeBody() } : {}),
        });
        expect(wrong.status, `${method} with wrong token`).toBe(403);

        const shortToken = await rawRequest({
          url,
          method,
          headers: {
            ...INIT_HEADERS,
            authorization: `Bearer ${token.slice(0, 8)}`,
          },
          ...(method === "POST" ? { body: initializeBody() } : {}),
        });
        expect(shortToken.status, `${method} with truncated token`).toBe(403);
      }

      // A valid token authorizes the initialize handshake.
      const ok = await rawRequest({
        url,
        method: "POST",
        headers: { ...INIT_HEADERS, authorization: `Bearer ${token}` },
        body: initializeBody(),
      });
      expect(ok.status).toBe(200);
      expect(ok.headers["mcp-session-id"]).toBeTruthy();
    });
  },
);

describe(
  "TC-45: Host and Origin anti-DNS-rebinding",
  { tags: ["unit"] },
  () => {
    it("rejects non-loopback Host and unexpected Origin with 403", async () => {
      harness = await startHarness();
      const { url, token, port } = harness.mcpEndpoint;
      const authorized = {
        ...INIT_HEADERS,
        authorization: `Bearer ${token}`,
      };

      const badHost = await rawRequest({
        url,
        method: "POST",
        headers: { ...authorized, host: `evil.example:${port}` },
        body: initializeBody(),
      });
      expect(badHost.status).toBe(403);

      const loopbackSubdomain = await rawRequest({
        url,
        method: "POST",
        headers: { ...authorized, host: `127.0.0.1.evil.example:${port}` },
        body: initializeBody(),
      });
      expect(loopbackSubdomain.status).toBe(403);

      const badOrigin = await rawRequest({
        url,
        method: "POST",
        headers: { ...authorized, origin: "http://evil.example" },
        body: initializeBody(),
      });
      expect(badOrigin.status).toBe(403);

      const goodOrigin = await rawRequest({
        url,
        method: "POST",
        headers: {
          ...authorized,
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
        },
        body: initializeBody(),
      });
      expect(goodOrigin.status).toBe(200);

      const noOrigin = await rawRequest({
        url,
        method: "POST",
        headers: { ...authorized, host: `localhost:${port}` },
        body: initializeBody(),
      });
      expect(noOrigin.status).toBe(200);
    });
  },
);

describe(
  "TC-46: request body and managed session limits",
  { tags: ["unit"] },
  () => {
    it("rejects an oversized JSON-RPC body with 413", async () => {
      harness = await startHarness();
      const { url, token } = harness.mcpEndpoint;
      const oversized = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        padding: "x".repeat(16 * 1024 * 1024 + 1024),
      });
      const response = await rawRequest({
        url,
        method: "POST",
        headers: {
          ...INIT_HEADERS,
          authorization: `Bearer ${token}`,
          "content-length": String(Buffer.byteLength(oversized)),
        },
        body: oversized,
      });
      expect(response.status).toBe(413);
      expect(response.body).toContain("maximum size");
    });

    it("rejects a session beyond MAX_MANAGED_SESSIONS with a clear error", async () => {
      harness = await startHarness({ env: { IPAB_MAX_MANAGED_SESSIONS: "2" } });
      installFakeSessionBackend(harness.registry);
      const client = await harness.connectClient({ name: "limit-test" });

      const opened: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        const result = await client.callTool({
          name: "session_open",
          arguments: { target: FAKE_BUNDLE_CID },
        });
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
        opened.push(
          (result.structuredContent as { sessionId: string }).sessionId,
        );
      }

      const third = await client.callTool({
        name: "session_open",
        arguments: { target: FAKE_BUNDLE_CID },
      });
      expect(third.isError).toBe(true);
      const text = (third.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(text).toContain("MAX_SESSIONS_REACHED");

      // Explicit close frees a slot for a subsequent session.
      const first = await client.callTool({
        name: "session_close",
        arguments: { sessionId: opened[0], save: false },
      });
      expect(first.isError, JSON.stringify(first.content)).toBeFalsy();

      const reopened = await client.callTool({
        name: "session_open",
        arguments: { target: FAKE_BUNDLE_CID },
      });
      expect(reopened.isError, JSON.stringify(reopened.content)).toBeFalsy();
    });
  },
);
