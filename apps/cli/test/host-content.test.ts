import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  computeSidHash,
  computeStateHash,
  HostFailureError as KernelApiError,
} from "@ipab/host-client";
import { HostFailureError } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import { deriveL1Endpoint, type DeriveL1EndpointDeps } from "@ipab/host";
import { createL1HostApi } from "@ipab/host";
import {
  L1IpcClient,
  L1IpcError,
  L1IpcServer,
  MAX_IPC_BODY_BYTES,
} from "@ipab/host";
import { createL1WorkbenchClient } from "../src/workbench-client.js";

const FAST_WIN_ENDPOINT_DEPS: DeriveL1EndpointDeps | undefined =
  process.platform === "win32"
    ? {
        deriveKernelEndpointFn: (dir) =>
          `\\\\.\\pipe\\ipab-${computeSidHash("test-sid")}-${computeStateHash(dir)}`,
        canonicalize: (dir) => dir,
      }
    : undefined;

function rawHttp(
  endpoint: string,
  options: {
    method: string;
    path: string;
    label?: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
    chunked?: boolean;
  },
): Promise<{
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  const stageTag =
    options.label ??
    `${options.method} ${options.path}${options.chunked ? " (chunked)" : ""}`;
  return new Promise((resolve, reject) => {
    const buf =
      options.body !== undefined
        ? Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, "utf8")
        : undefined;
    const headers: Record<string, string> = {
      Host: "localhost",
      Connection: "close",
      ...options.headers,
    };
    if (buf && !options.chunked && headers["Content-Length"] === undefined) {
      headers["Content-Length"] = String(buf.length);
    }
    if (options.chunked) {
      headers["Transfer-Encoding"] = "chunked";
    }
    let settled = false;
    let responseReceived = false;
    let writeError: Error | null = null;
    const settleResolve = (value: {
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const settleReject = (stage: string, err: unknown) => {
      if (settled) return;
      settled = true;
      const base = err instanceof Error ? err : new Error(String(err));
      reject(
        new Error(`rawHttp[${stageTag}] failed at ${stage}: ${base.message}`, {
          cause: base,
        }),
      );
    };
    const req = http.request(
      {
        socketPath: endpoint,
        method: options.method,
        path: options.path,
        headers,
        agent: false,
      },
      (res) => {
        responseReceived = true;
        let resEnded = false;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (err) => {
          settleReject("response-read", err);
        });
        res.on("close", () => {
          if (!resEnded && !res.complete) {
            settleReject(
              "response-truncated",
              new Error("response closed before end"),
            );
          }
        });
        res.on("end", () => {
          resEnded = true;
          if (!req.writableEnded && !req.destroyed) {
            req.destroy();
          }
          settleResolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", (err) => {
      if (responseReceived) return;
      writeError ??= err;
      if (req.closed) {
        settleReject("request-write", writeError);
      }
    });
    req.once("close", () => {
      if (!responseReceived) {
        settleReject(
          "before-response",
          writeError ?? new Error("socket closed before response"),
        );
      }
    });
    req.flushHeaders();
    if (buf && options.chunked) {
      const half = Math.floor(buf.length / 2);
      req.write(buf.subarray(0, half));
      req.write(buf.subarray(half));
      req.end();
    } else if (buf) {
      req.end(buf);
    } else {
      req.end();
    }
  });
}

describe(
  "Host IPC route table, 2 MiB framing, content read/commit, and KernelApiError fidelity (PC-02/05/06)",
  { tags: ["mock"] },
  () => {
    it("enforces route-before-body (404/405/415/400), 4-point 2 MiB limits, and content read/commit semantics", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-host-content-"));
      const { endpoint } = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS);
      const historicalHead =
        "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";

      let headCounter = 1;
      const kernelClient = {
        endpoint: "mock://kernel",
        root: {
          inspect: vi.fn(({ rootId }: { rootId: string }) => {
            const n = headCounter++;
            return Promise.resolve({
              rootId,
              headCid: n === 1 ? historicalHead : `bafyhead${String(n)}`,
              cursor: `boot1:${String(n)}`,
              expiresAt: null,
            });
          }),
        },
        content: {
          inspect: vi.fn().mockResolvedValue({
            rootCid: historicalHead,
            cid: "bafynode1",
            node: { kind: "file", size: "12" },
          }),
          list: vi.fn().mockResolvedValue({
            rootCid: historicalHead,
            cid: "bafydir1",
            entries: [
              { name: "a", cid: "bafya", kind: "file" },
              { name: ".hidden", cid: "bafyh", kind: "file" },
            ],
            next: "cursor-next-1",
          }),
          probe: vi.fn().mockResolvedValue({
            states: ["complete", "partial", "missing"],
            protectedUntil: "2026-12-20T05:00:00Z",
          }),
          commit: vi.fn().mockResolvedValue({
            rootId: "main",
            previousHead: historicalHead,
            headCid: "bafyhead2",
            cursor: "boot1:2",
          }),
        },
      };

      const serviceManager = {
        list: vi.fn().mockReturnValue([]),
      } as never;

      const hostApi = createL1HostApi({
        getStatus: () => ({
          stateDir: dir,
          stateHash: "h1",
          endpoint,
          workbenchRunId: "wb-1",
          deviceId: "dev-1",
          kernel: null,
          watchdog: {
            state: "healthy",
            stateDir: dir,
            endpoint: "mock://kernel",
            pid: 1,
            info: null,
            restartCount: 0,
            shutdownFence: false,
          },
          trustUnavailable: false,
          shutdownFence: false,
          gateway: {
            enabled: false,
            state: "disabled",
            reason: null,
            listening: false,
          },
        }),
        requestShutdown: vi.fn(),
        isStopping: () => false,
        getKernelClient: () => kernelClient as never,
        getDeviceId: () => "dev-1",
        serviceManager,
        activityManager: {} as never,
        handoffNote: {} as never,
      });

      const server = new L1IpcServer({
        endpoint,
        verifyDirectory: false,
        hostApi,
      });
      await server.start();
      const ipcClient = new L1IpcClient({ endpoint });
      const wb = createL1WorkbenchClient(ipcClient);

      try {
        // 1. Route-before-body checks: 404, 405 + Allow, 415, 400 (malformed & duplicate keys)
        const r404 = await rawHttp(endpoint, {
          method: "POST",
          path: "/v1/session/start",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        expect(r404.statusCode).toBe(404);

        const r405 = await rawHttp(endpoint, {
          method: "GET",
          path: "/v1/content/commit",
        });
        expect(r405.statusCode).toBe(405);
        expect(r405.headers.allow).toBe("POST");

        const r415 = await rawHttp(endpoint, {
          method: "POST",
          path: "/v1/content/snapshot",
          headers: { "Content-Type": "text/plain" },
          body: "{}",
        });
        expect(r415.statusCode).toBe(415);

        const r400Dup = await rawHttp(endpoint, {
          method: "POST",
          path: "/v1/content/inspect",
          headers: { "Content-Type": "application/json" },
          body: '{"target":{"root":null,"path":"/"},"target":{"root":null,"path":"/"}}',
        });
        expect(r400Dup.statusCode).toBe(400);

        // 2. Exact 2 MiB boundary (2,097,152 allowed, +1 rejected with 413 both Content-Length and chunked)
        const exactBody = `${" ".repeat(MAX_IPC_BODY_BYTES - 2)}{}`;
        expect(Buffer.byteLength(exactBody, "utf8")).toBe(MAX_IPC_BODY_BYTES);
        const rExact = await rawHttp(endpoint, {
          method: "POST",
          path: "/v1/services/list",
          headers: { "Content-Type": "application/json" },
          body: exactBody,
        });
        expect(rExact.statusCode).toBe(200);

        const overBody = `${" ".repeat(MAX_IPC_BODY_BYTES - 1)}{}`;
        expect(Buffer.byteLength(overBody, "utf8")).toBe(
          MAX_IPC_BODY_BYTES + 1,
        );
        const rOverCl = await rawHttp(endpoint, {
          method: "POST",
          path: "/v1/services/list",
          headers: { "Content-Type": "application/json" },
          body: overBody,
        });
        expect(rOverCl.statusCode).toBe(413);
        expect(rOverCl.body).toContain("PAYLOAD_TOO_LARGE");

        const rOverChunked = await rawHttp(endpoint, {
          method: "POST",
          path: "/v1/services/list",
          headers: { "Content-Type": "application/json" },
          body: overBody,
          chunked: true,
        });
        expect(rOverChunked.statusCode).toBe(413);

        // Client-side local 2 MiB guard
        await expect(
          ipcClient.requestJson("POST", "/v1/services/list", {
            pad: "a".repeat(MAX_IPC_BODY_BYTES),
          }),
        ).rejects.toMatchObject({
          code: "PAYLOAD_TOO_LARGE",
          statusCode: 413,
        });

        // Server-side 2 MiB response guard (502 RESPONSE_TOO_LARGE before writeHead)
        vi.mocked(
          (serviceManager as { list: ReturnType<typeof vi.fn> }).list,
        ).mockReturnValueOnce([{ pad: "b".repeat(MAX_IPC_BODY_BYTES) }]);
        await expect(wb.serviceList()).rejects.toMatchObject({
          code: "RESPONSE_TOO_LARGE",
          statusCode: 502,
        });

        // 3. Content snapshot (fresh every call, not startup cache), inspect, list (verbatim next & hidden), probe
        expect(await wb.content.snapshot()).toEqual({
          headCid: historicalHead,
          cursor: "boot1:1",
        });
        expect(await wb.content.snapshot()).toEqual({
          headCid: "bafyhead2",
          cursor: "boot1:2",
        });
        expect(
          kernelClient.root.inspect.mock.calls.map(([request]) => request),
        ).toEqual([{ rootId: "main" }, { rootId: "main" }]);

        const page = await wb.content.list({
          target: { root: historicalHead, path: "/d" },
          after: null,
          limit: 2,
        });
        expect(page.next).toBe("cursor-next-1");
        expect(page.entries.map((e) => e.name)).toEqual(["a", ".hidden"]);

        const avail = await wb.content.probe({ cids: ["c1", "c2", "c3"] });
        expect(avail.states).toEqual(["complete", "partial", "missing"]);

        // 4. Atomic batch commit: single call, null expectedHead preserved verbatim
        const batchReq = {
          expectedHead: null,
          changes: [
            {
              kind: "bind" as const,
              path: "/target",
              cid: "bafyO",
              expect: { kind: "equal" as const, cid: "bafyE" },
            },
            {
              kind: "bind" as const,
              path: "/receipt",
              cid: "bafyR1",
              expect: { kind: "equal" as const, cid: "bafyR0" },
            },
          ],
        };
        const committed = await wb.content.commit(batchReq);
        expect(committed).toEqual({
          previousHead: historicalHead,
          headCid: "bafyhead2",
          cursor: "boot1:2",
        });
        expect(kernelClient.content.commit).toHaveBeenCalledTimes(1);
        const [commitArg, commitOpts] = kernelClient.content.commit.mock
          .calls[0] as [unknown, { signal?: AbortSignal } | undefined];
        expect(commitArg).toEqual({ ...batchReq, rootId: "main" });
        expect(commitOpts?.signal).toBeInstanceOf(AbortSignal);

        // 5. Structured KernelApiError fidelity: 409 pathConflict (index 0/1, actual null/CID) and headConflict
        const pathConflict = new KernelApiError({
          code: "content.pathConflict",
          message: "receipt mismatch",
          httpStatus: 409,
          detail: { kind: "path", index: 1, actual: null },
        });
        vi.mocked(kernelClient.content.commit).mockRejectedValueOnce(
          pathConflict,
        );
        try {
          await wb.content.commit(batchReq);
          expect.unreachable("should throw KernelApiError");
        } catch (err) {
          expect(err).toBeInstanceOf(HostFailureError);
          const kErr = err as HostFailureError;
          expect(kErr.code).toBe("content.pathConflict");
          expect(kErr.httpStatus).toBe(409);
          expect(kErr.detail).toEqual({ kind: "path", index: 1, actual: null });
        }

        // Verify wire envelope uses `detail` (NOT `details`) and preserves `null`
        vi.mocked(kernelClient.content.commit).mockRejectedValueOnce(
          new KernelApiError({
            code: "content.headConflict",
            message: "head mismatch",
            httpStatus: 409,
            detail: { kind: "head", actual: "bafyJ" },
          }),
        );
        const rawConflict = await rawHttp(endpoint, {
          method: "POST",
          path: "/v1/content/commit",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(batchReq),
        });
        expect(rawConflict.statusCode).toBe(409);
        const wireJson = JSON.parse(rawConflict.body) as {
          error: Record<string, unknown>;
        };
        expect(wireJson.error).toEqual({
          code: "content.headConflict",
          message: "head mismatch",
          detail: { kind: "head", actual: "bafyJ" },
        });
        expect("details" in wireJson.error).toBe(false);

        // CLI --json preserves KernelApiError code/detail/status
        vi.mocked(kernelClient.content.inspect).mockRejectedValueOnce(
          new KernelApiError({
            code: "content.notFound",
            message: "missing path",
            httpStatus: 404,
            detail: null,
          }),
        );
        const outLines: string[] = [];
        const io: IO = {
          out: (t) => outLines.push(t),
          err: () => {},
          tty: false,
          confirm: () => Promise.resolve(true),
        };
        const exitCode = await runCli(
          ["fs", "stat", "/missing", "--json"],
          io,
          process.env,
          { workbenchClient: wb },
        );
        expect(exitCode).toBe(1);
        const cliErr = JSON.parse(outLines[0]!) as {
          error: {
            code: string;
            details: { status: number; kernelCode: string; detail: null };
          };
        };
        expect(cliErr.error.code).toBe("NOT_FOUND");
        expect(cliErr.error.details).toEqual({
          status: 404,
          kernelCode: "content.notFound",
          detail: null,
        });

        // Verify L1IpcError still carries details for legacy domain routes
        expect(new L1IpcError("X", "m", 409, { a: 1 }).details).toEqual({
          a: 1,
        });
      } finally {
        await server.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
