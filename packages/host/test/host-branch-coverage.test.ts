import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { L1IpcClient, L1IpcError, MEDIA_TYPE_JSON } from "@ipab/host-client";
import { describe, expect, it } from "vitest";
import { doctorDevice, doctorText } from "../src/doctor.js";
import {
  GatewayLifecycle,
  type GatewayController,
} from "../src/gateway-controller.js";
import {
  openKernelCarWithRange,
  openKernelEventStream,
} from "../src/kernel-event-source.js";
import { L1Host, withL1HostClient } from "../src/l1-host.js";
import { L1IpcServer } from "../src/l1-ipc.js";

function makeTempPipeEndpoint(prefix: string): string {
  const id = randomUUID().replace(/-/g, "").slice(0, 16);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\ipab-hcov-${prefix}-${id}`
    : path.join(tmpdir(), `h-${prefix.slice(0, 1)}-${id}`);
}

describe("Host branch coverage polish", { tags: ["unit"] }, () => {
  it("dispatches bounded requests over the local endpoint and can be restarted after closing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ipab-ipc-handler-"));
    const endpoint =
      process.platform === "win32"
        ? makeTempPipeEndpoint("handler")
        : path.join(root, "private", "host.sock");
    const server = new L1IpcServer({
      endpoint,
      verifyDirectory: false,
      handler: (method, route, body) => {
        if (route === "/error")
          return Promise.reject(new Error("handler error"));
        return Promise.resolve({ method, route, body });
      },
    });
    const request = (method: string, route: string, payload?: string) =>
      new Promise<{ code: number | undefined; body: string }>(
        (resolve, reject) => {
          const req = http.request(
            {
              socketPath: endpoint,
              path: route,
              method,
              agent: false,
              ...(payload !== undefined
                ? {
                    headers: {
                      "Content-Type": MEDIA_TYPE_JSON,
                      "Content-Length": Buffer.byteLength(payload),
                    },
                  }
                : {}),
            },
            (res) => {
              res.setEncoding("utf8");
              let body = "";
              res.on("data", (chunk: string) => {
                body += chunk;
              });
              res.on("end", () => {
                resolve({ code: res.statusCode, body });
              });
              res.on("error", reject);
            },
          );
          req.on("error", reject);
          req.end(payload);
        },
      );
    try {
      await server.start();
      await server.start();
      const echo = await request("POST", "/echo?ignored=1", '{"value":2}');
      expect(echo.code).toBe(200);
      expect(JSON.parse(echo.body)).toEqual({
        method: "POST",
        route: "/echo",
        body: { value: 2 },
      });
      expect((await request("POST", "/echo", "{")).code).toBe(400);
      expect((await request("GET", "/error")).code).toBe(500);
      await server.stop();
      await server.start();
      const restarted = await request("GET", "/echo");
      expect(restarted.code).toBe(200);
      expect(JSON.parse(restarted.body)).toEqual({
        method: "GET",
        route: "/echo",
        body: {},
      });
    } finally {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("covers doctorDevice with fix=true and doctorText formatting branches", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ipab-doc-cov-"));
    try {
      const subDir = path.join(root, "new-state");
      const diagMsgs: string[] = [];
      const res = await doctorDevice(subDir, process.env, {
        fix: true,
        diagnostic: (t) => diagMsgs.push(t),
      });
      const text = doctorText(res);
      expect(text).toContain("IPAB Doctor:");

      const missingRes = await doctorDevice(
        path.join(root, "missing-state"),
        process.env,
      );
      expect(missingRes.ready).toBe(false);

      const filePath = path.join(root, "state-as-file");
      await writeFile(filePath, "x", "utf8");
      const invalidRes = await doctorDevice(
        path.join(filePath, "child"),
        process.env,
        { fix: true },
      );
      expect(invalidRes.ready).toBe(false);

      const syntheticText = doctorText({
        ready: false,
        stateDir: subDir,
        endpoint: null,
        checks: [
          {
            id: "c1",
            status: "invalid",
            summary: "bad",
            detail: "more info",
          },
          { id: "c2", status: "ok", summary: "good" },
        ],
      });
      expect(syntheticText).toContain("NOT READY");
      expect(syntheticText).toContain("more info");
      expect(syntheticText).not.toContain("Kernel Endpoint:");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("polishes gateway-controller, l1-host, kernel-event-source, and l1-ipc server branches", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ipab-pol-host-"));
    try {
      await writeFile(
        path.join(dir, "config.json"),
        JSON.stringify({
          "gateway.enabled": true,
          "gateway.port": 4123,
          "gateway.identityRef": "ref:main",
        }),
        "utf8",
      );
      const ctrlUndef: GatewayController = {
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(),
        status: () => undefined as never,
      };
      const slotUndef = new GatewayLifecycle({ controller: ctrlUndef });
      await slotUndef.startAsync(dir);
      expect(slotUndef.getStatus().reason).toBe("C5_NOT_IMPLEMENTED");
      await slotUndef.stop();

      const ctrlDisabled: GatewayController = {
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(),
        status: () => ({
          enabled: false,
          state: "disabled",
          reason: null,
          listening: false,
        }),
      };
      const slotDis = new GatewayLifecycle({ controller: ctrlDisabled });
      await slotDis.startAsync(dir);
      expect(slotDis.getStatus().state).toBe("disabled");
      await slotDis.stop();

      let resolvePending!: () => void;
      const ctrlPending: GatewayController = {
        start: () =>
          new Promise<void>((r) => {
            resolvePending = r;
          }),
        stop: () => Promise.resolve(),
      };
      const slotPend = new GatewayLifecycle({
        controller: ctrlPending,
        initTimeoutMs: 5_000,
        stopTimeoutMs: 100,
      });
      const initP = slotPend.startAsync(dir);
      await new Promise((r) => setTimeout(r, 15));
      const stopP = slotPend.stop();
      resolvePending();
      await Promise.all([initP, stopP]);

      let rejectLate!: (e: Error) => void;
      const gwLate = new GatewayLifecycle({
        controller: {
          start: () =>
            new Promise<void>((_r, rej) => {
              rejectLate = rej;
            }),
          stop: () => Promise.resolve(),
        },
        initTimeoutMs: 5_000,
        stopTimeoutMs: 50,
      });
      const initLate = gwLate.startAsync(dir);
      await new Promise((r) => setTimeout(r, 15));
      const stopLate = gwLate.stop();
      rejectLate(new Error("late fail"));
      await Promise.all([initLate, stopLate]);

      const gwCancel = new GatewayLifecycle({
        controller: {
          start: () => Promise.resolve(),
          stop: () => Promise.resolve(),
        },
      });
      const pStart = gwCancel.startAsync(dir);
      await gwCancel.stop();
      await pStart;

      const unstarted = new L1Host({ stateDir: dir, verifyDirectory: false });
      expect(() => unstarted.getHostApi()).toThrow();
      expect(() => unstarted.getStatus()).toThrow();
      await unstarted.waitForGatewayInit();

      const fileStateHost = new L1Host({
        stateDir: path.join(dir, "not-a-dir-2"),
      });
      await writeFile(path.join(dir, "not-a-dir-2"), "x", "utf8");
      await expect(fileStateHost.start()).rejects.toThrow();
      await fileStateHost.stop();

      const epSrv = makeTempPipeEndpoint("srv");
      const srv = new L1IpcServer({
        endpoint: epSrv,
        verifyDirectory: false,
        handler: () => Promise.resolve({ ok: true }),
      });
      await srv.start();
      await Promise.all([srv.stop(), srv.stop()]);

      const badEp = makeTempPipeEndpoint("err");
      const errServer = http.createServer((_req, res) => {
        res.writeHead(500, { "Content-Type": MEDIA_TYPE_JSON });
        res.end(
          JSON.stringify({ error: { code: "INTERNAL", message: "boom" } }),
        );
      });
      await new Promise<void>((r) => errServer.listen(badEp, r));
      try {
        await expect(
          withL1HostClient(
            {
              stateDir: dir,
              verifyDirectory: false,
              endpointDeps: {
                platform: "win32",
                deriveKernelEndpointFn: () => {
                  throw new L1IpcError("INTERNAL", "non-transport", 500);
                },
              },
            },
            () => Promise.resolve("ok"),
          ),
        ).rejects.toThrow(L1IpcError);

        const ipc = new L1IpcClient({ endpoint: badEp });
        const ac = new AbortController();
        await expect(
          ipc.uploadFile(Readable.from(["text-chunk"]), {
            signal: ac.signal,
          }),
        ).rejects.toBeInstanceOf(L1IpcError);

        await expect(
          openKernelEventStream(
            badEp,
            { topics: "*", sessions: "*", rawQuery: "" },
            new AbortController().signal,
            0,
          ),
        ).rejects.toThrow();

        const carAbort = new AbortController();
        setTimeout(() => {
          carAbort.abort();
        }, 5);
        await expect(
          openKernelCarWithRange(
            badEp,
            { root: null, path: "/" },
            "bytes=0-1",
            carAbort.signal,
          ),
        ).rejects.toThrow();
      } finally {
        await new Promise<void>((r) => {
          errServer.closeAllConnections();
          errServer.close(() => {
            r();
          });
        });
      }

      const epReset = makeTempPipeEndpoint("rst");
      const resetSrv = http.createServer((_req, res) => {
        res.writeHead(500, {
          "Content-Type": "application/json",
          "Content-Length": "100",
        });
        res.write("{partial");
        res.destroy();
      });
      await new Promise<void>((r) => resetSrv.listen(epReset, r));
      try {
        await expect(
          openKernelEventStream(
            epReset,
            { topics: "*", sessions: "*" },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
      } finally {
        await new Promise<void>((r) => {
          resetSrv.closeAllConnections();
          resetSrv.close(() => {
            r();
          });
        });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
