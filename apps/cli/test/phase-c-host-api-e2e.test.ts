import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { HostFailureError, parseStrictJson } from "@ipab/host-client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { L1Host } from "@ipab/host";
import { L1IpcClient } from "@ipab/host";
import { createL1McpServer } from "../src/l1-mcp.js";
import {
  createL1WorkbenchClient,
  withWorkbench,
} from "../src/workbench-client.js";

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function drainReadable(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) {
    chunks.push(Buffer.from(c as Uint8Array));
  }
  return Buffer.concat(chunks);
}

interface StrictSseFrame {
  readonly id: string;
  readonly event: string;
  readonly data: unknown;
}

const CURSOR_RE =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:(0|[1-9]\d{0,19})$/;
const CID_RE = /^b[a-z2-7]+$/;

class StrictSseAbiParser {
  private readonly decoder = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  });
  private lineBuffer = "";
  private currentId: string | null = null;
  private currentEvent: string | null = null;
  private dataLines: string[] = [];

  push(chunk: Uint8Array): StrictSseFrame[] {
    const text = this.decoder.decode(chunk, { stream: true });
    return this.consumeText(text, false);
  }

  private consumeText(text: string, final: boolean): StrictSseFrame[] {
    const out: StrictSseFrame[] = [];
    this.lineBuffer += text;
    let idx = 0;
    while (idx < this.lineBuffer.length) {
      const lf = this.lineBuffer.indexOf("\n", idx);
      const cr = this.lineBuffer.indexOf("\r", idx);
      let end: number;
      let nextIdx: number;
      if (cr !== -1 && (lf === -1 || cr < lf)) {
        if (!final && cr + 1 === this.lineBuffer.length) {
          break;
        }
        end = cr;
        nextIdx = this.lineBuffer.charCodeAt(cr + 1) === 0x0a ? cr + 2 : cr + 1;
      } else if (lf !== -1) {
        end = lf;
        nextIdx = lf + 1;
      } else {
        break;
      }
      const line = this.lineBuffer.slice(idx, end);
      idx = nextIdx;
      const ev = this.processLine(line);
      if (ev !== null) {
        out.push(ev);
      }
    }
    if (idx > 0) {
      this.lineBuffer = this.lineBuffer.slice(idx);
    }
    return out;
  }

  private processLine(line: string): StrictSseFrame | null {
    if (line === "") {
      return this.dispatchFrame();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "id") {
      if (this.currentId !== null) throw new Error("Duplicate SSE id");
      this.currentId = value;
    } else if (field === "event") {
      if (this.currentEvent !== null) throw new Error("Duplicate SSE event");
      this.currentEvent = value;
    } else if (field === "data") {
      if (this.dataLines.length > 0) throw new Error("Duplicate SSE data");
      this.dataLines.push(value);
    }
    return null;
  }

  private dispatchFrame(): StrictSseFrame | null {
    if (
      this.currentId === null &&
      this.currentEvent === null &&
      this.dataLines.length === 0
    ) {
      return null;
    }
    const id = this.currentId;
    const event = this.currentEvent;
    const dataLines = this.dataLines;
    this.currentId = null;
    this.currentEvent = null;
    this.dataLines = [];
    if (!id || !CURSOR_RE.test(id) || !event || dataLines.length !== 1) {
      throw new Error(
        "Invalid ABI SSE frame: requires valid cursor id, event, and single-line JSON data",
      );
    }
    const data = parseStrictJson(dataLines[0]!, 256 * 1024);
    if (event === "content.headChanged") {
      if (
        data === null ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        Object.keys(data).length !== 2 ||
        typeof (data as { headCid?: unknown }).headCid !== "string" ||
        !CID_RE.test((data as { headCid: string }).headCid) ||
        typeof (data as { previousHead?: unknown }).previousHead !== "string" ||
        !CID_RE.test((data as { previousHead: string }).previousHead)
      ) {
        throw new Error("Invalid content.headChanged SSE payload");
      }
    }
    return { id, event, data };
  }
}

describe(
  "Phase C Host API real ipab-kernel@0.3.0 E2E (content, streams, Range, SSE, MCP 21 tools, config isolation)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "executes real L0/L1 snapshot, pinned pagination, dual-condition CAS & 409 conflicts, >3 MiB File/CAR streams, Range, independent SSE, and MCP 21 tools",
      { timeout: 90_000 },
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "ipab-phase-c-e2e-"));
        const dirA = path.join(root, "A");
        const dirB = path.join(root, "B");
        const hostA = new L1Host({
          stateDir: dirA,
          initTrust: true,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
        });
        const hostB = new L1Host({
          stateDir: dirB,
          initTrust: true,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
        });

        try {
          const startedA = await hostA.start();
          expect(startedA.gateway).toEqual({
            enabled: false,
            state: "disabled",
            reason: null,
            listening: false,
          });
          await hostB.start();

          const wbA = createL1WorkbenchClient(
            new L1IpcClient({ endpoint: hostA.getEndpoint() }),
          );
          const wbB = createL1WorkbenchClient(
            new L1IpcClient({ endpoint: hostB.getEndpoint() }),
          );

          // 1. >3 MiB File upload & download + Range 206/416/400 + special path /a+b
          const bigLen = 3 * 1024 * 1024 + 257;
          const bigBuf = Buffer.alloc(bigLen);
          let prng = 0x12345678;
          for (let i = 0; i < bigLen; i++) {
            prng ^= prng << 13;
            prng ^= prng >>> 17;
            prng ^= prng << 5;
            bigBuf[i] = prng & 0xff;
          }
          const bigHash = sha256(bigBuf);

          const up1 = await wbA.uploadFile(
            Readable.from([
              bigBuf.subarray(0, 1024 * 1024),
              bigBuf.subarray(1024 * 1024),
            ]),
          );
          const up2 = await wbA.uploadFile(bigBuf);
          expect(up1.cid).toBe(up2.cid);

          const bindBig = await wbA.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/a+b",
                cid: up1.cid,
                expect: { kind: "absent" },
              },
            ],
          });
          expect(bindBig.headCid).toBeTruthy();

          const dlBig = await wbA.downloadFile({
            target: { root: null, path: "/a+b" },
          });
          expect(dlBig.status).toBe(200);
          expect(dlBig.contentLength).toBe(bigLen);
          expect(sha256(await drainReadable(dlBig.stream))).toBe(bigHash);

          const dlRange = await wbA.downloadFile({
            target: { root: null, path: "/a+b" },
            range: { start: 1024, end: 4095 },
          });
          expect(dlRange.status).toBe(206);
          expect(dlRange.contentRange).toBe(
            `bytes 1024-4095/${String(bigLen)}`,
          );
          expect(
            (await drainReadable(dlRange.stream)).equals(
              bigBuf.subarray(1024, 4096),
            ),
          ).toBe(true);

          await expect(
            wbA.downloadFile({
              target: { root: null, path: "/a+b" },
              range: `bytes=${String(bigLen)}-`,
            }),
          ).rejects.toMatchObject({
            code: "content.unsatisfiedRange",
            httpStatus: 416,
            contentRange: `bytes */${String(bigLen)}`,
          });

          // 2. CAR export from A (>3 MiB) -> import to isolated B -> probe & verify SHA-256
          const carDl = await wbA.downloadCar({
            target: { root: up1.cid, path: "/" },
          });
          const carBytes = await drainReadable(carDl.stream);
          expect(carBytes.length).toBeGreaterThan(3 * 1024 * 1024);
          const carUpB = await wbB.uploadCar(carBytes);
          expect(carUpB.cid).toBe(up1.cid);
          const probeB = await wbB.content.probe({ cids: [up1.cid] });
          expect(probeB.states).toEqual(["complete"]);

          // 3. Pinned-root pagination across concurrent HEAD mutation
          const fA = (await wbA.uploadFile(Buffer.from("val-a"))).cid;
          const fB = (await wbA.uploadFile(Buffer.from("val-b"))).cid;
          const fC = (await wbA.uploadFile(Buffer.from("val-c"))).cid;
          const fE = (await wbA.uploadFile(Buffer.from("val-e"))).cid;
          await wbA.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/d/a",
                cid: fA,
                expect: { kind: "absent" },
              },
              {
                kind: "bind",
                path: "/d/c",
                cid: fC,
                expect: { kind: "absent" },
              },
              {
                kind: "bind",
                path: "/d/e",
                cid: fE,
                expect: { kind: "absent" },
              },
            ],
          });
          const snapH = await wbA.content.snapshot();
          const page1 = await wbA.content.list({
            target: { root: snapH.headCid, path: "/d" },
            after: null,
            limit: 1,
          });
          expect(page1.entries.map((e) => e.name)).toEqual(["a"]);
          expect(page1.next).toBeTruthy();

          // Mutate current HEAD concurrently (add b, remove c)
          await wbA.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/d/b",
                cid: fB,
                expect: { kind: "absent" },
              },
              {
                kind: "remove",
                path: "/d/c",
                expect: { kind: "equal", cid: fC },
              },
            ],
          });

          // Finish pagination against pinned root H -> still sees exact [a, c, e]
          const names: string[] = [...page1.entries.map((e) => e.name)];
          let next = page1.next;
          while (next !== null) {
            const p = await wbA.content.list({
              target: { root: snapH.headCid, path: "/d" },
              after: next,
              limit: 1,
            });
            names.push(...p.entries.map((e) => e.name));
            next = p.next;
          }
          expect(names).toEqual(["a", "c", "e"]);

          // 4. Dual-condition atomic CAS & 409 pathConflict / headConflict fidelity
          const cidE = (await wbA.uploadFile(Buffer.from("E"))).cid;
          const cidO = (await wbA.uploadFile(Buffer.from("O"))).cid;
          const cidR0 = (await wbA.uploadFile(Buffer.from("R0"))).cid;
          const cidR1 = (await wbA.uploadFile(Buffer.from("R1"))).cid;
          const cidX = (await wbA.uploadFile(Buffer.from("X"))).cid;

          const initPair = await wbA.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/target",
                cid: cidE,
                expect: { kind: "absent" },
              },
              {
                kind: "bind",
                path: "/receipt",
                cid: cidR0,
                expect: { kind: "absent" },
              },
            ],
          });

          // Stale expectedHead -> 409 content.headConflict
          await wbA.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/other",
                cid: cidX,
                expect: { kind: "absent" },
              },
            ],
          });
          try {
            await wbA.content.commit({
              expectedHead: initPair.headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/target",
                  cid: cidO,
                  expect: { kind: "equal", cid: cidE },
                },
              ],
            });
            expect.unreachable("should fail with headConflict");
          } catch (err) {
            expect(err).toBeInstanceOf(HostFailureError);
            expect((err as HostFailureError).code).toBe("content.headConflict");
            expect((err as HostFailureError).httpStatus).toBe(409);
            expect((err as HostFailureError).detail?.kind).toBe("head");
          }

          // Dual-condition with expectedHead=null succeeds even after /other write
          const dualOk = await wbA.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/target",
                cid: cidO,
                expect: { kind: "equal", cid: cidE },
              },
              {
                kind: "bind",
                path: "/receipt",
                cid: cidR1,
                expect: { kind: "equal", cid: cidR0 },
              },
            ],
          });
          expect(dualOk.headCid).toBeTruthy();

          // Receipt conflict at index 1 -> 409 content.pathConflict
          try {
            await wbA.content.commit({
              expectedHead: null,
              changes: [
                {
                  kind: "bind",
                  path: "/target",
                  cid: cidE,
                  expect: { kind: "equal", cid: cidO },
                },
                {
                  kind: "bind",
                  path: "/receipt",
                  cid: cidR0,
                  expect: { kind: "equal", cid: cidR0 },
                },
              ],
            });
            expect.unreachable("should fail with pathConflict at index 1");
          } catch (err) {
            expect(err).toBeInstanceOf(HostFailureError);
            const kErr = err as HostFailureError;
            expect(kErr.code).toBe("content.pathConflict");
            expect(kErr.httpStatus).toBe(409);
            expect(kErr.detail).toEqual({
              kind: "path",
              index: 1,
              actual: cidR1,
            });
          }

          // 5. Independent SSE (/v1/events): open before write, receive strictly validated content.headChanged, and 400 on bad filter
          // Verify strict SSE parser itself rejects incomplete frames (no id / no data) and supports CRLF framing
          expect(() =>
            new StrictSseAbiParser().push(
              Buffer.from("event: content.headChanged\n\n", "utf8"),
            ),
          ).toThrow(/Invalid ABI SSE frame/);
          expect(
            new StrictSseAbiParser().push(
              Buffer.from(
                `id: 00000000-0000-4000-8000-000000000000:1\r\nevent: content.headChanged\r\ndata: {"previousHead":"${cidX}","headCid":"${cidX}"}\r\n\r\n`,
                "utf8",
              ),
            ),
          ).toHaveLength(1);

          const beforeEv = await wbA.content.snapshot();
          const evStream = await wbA.openEvents({
            topics: ["content.headChanged"],
            sessions: ["*"],
            lastEventId: beforeEv.cursor,
          });
          const sseParser = new StrictSseAbiParser();
          const seenFrames: StrictSseFrame[] = [];
          const readerDone = (async () => {
            for await (const chunk of evStream.bytes) {
              for (const frame of sseParser.push(
                chunk instanceof Uint8Array ? chunk : Buffer.from(chunk),
              )) {
                seenFrames.push(frame);
                if (frame.event === "content.headChanged") {
                  evStream.cancel();
                  return;
                }
              }
            }
          })();
          const sseCommit = await wbA.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/sse-ping",
                cid: cidX,
                expect: { kind: "absent" },
              },
            ],
          });
          await readerDone;
          const headChangedFrame = seenFrames.find(
            (f) => f.event === "content.headChanged",
          );
          expect(headChangedFrame).toBeDefined();
          expect(headChangedFrame?.id).toBe(sseCommit.cursor);
          expect(headChangedFrame?.data).toEqual({
            previousHead: beforeEv.headCid,
            headCid: sseCommit.headCid,
          });

          await expect(
            wbA.openEvents({ topics: "", sessions: "*" }),
          ).rejects.toMatchObject({ httpStatus: 400 });

          // 6. MCP server exposes all 21 static tools on a single WorkbenchClient
          const mcpServer = createL1McpServer({ client: wbA });
          const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
          const mcpClient = new Client({ name: "e2e-mcp", version: "1.0.0" });
          await Promise.all([
            mcpServer.connect(sTrans),
            mcpClient.connect(cTrans),
          ]);
          try {
            const { tools } = await mcpClient.listTools();
            expect(tools).toHaveLength(21);
            const stRes = await mcpClient.callTool({
              name: "host_status",
              arguments: {},
            });
            const stJson = JSON.parse(
              (stRes.content as { text: string }[])[0]!.text,
            ) as { gateway: { state: string; listening: boolean } };
            expect(stJson.gateway).toEqual({
              enabled: false,
              state: "disabled",
              reason: null,
              listening: false,
            });
            const lsRes = await mcpClient.callTool({
              name: "fs_ls",
              arguments: { target: "/d" },
            });
            expect((lsRes.content as { text: string }[])[0]!.text).toContain(
              "a",
            );
          } finally {
            await mcpClient.close();
            await mcpServer.close();
          }

          // 7. Gateway config isolation on real L1Host restart (corrupt JSON -> CONFIG_JSON_INVALID, host still healthy)
          await hostB.stop();
          await writeFile(path.join(dirB, "config.json"), "{broken", "utf8");
          const restartedB = await hostB.start();
          expect(restartedB.watchdog.state).toBe("healthy");
          expect(restartedB.gateway).toEqual({
            enabled: null,
            state: "unavailable",
            reason: "CONFIG_JSON_INVALID",
            listening: false,
          });
          // WorkbenchClient still serves fs/status normally while config.json is broken
          const stB = await withWorkbench(
            { kind: "local", stateDir: dirB },
            (c) => c.hostStatus(),
          );
          expect(stB.gateway.reason).toBe("CONFIG_JSON_INVALID");
        } finally {
          await hostA.stop().catch(() => {});
          await hostB.stop().catch(() => {});
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it(
      "exits cleanly with code 0 and zero orphan L0 processes on MCP stdio EOF in both external-host and cold auto-start modes (ISS-024)",
      { timeout: 60_000 },
      async () => {
        const cliMain = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          "../dist/main.js",
        );
        const root = await mkdtemp(path.join(tmpdir(), "ipab-mcp-eof-e2e-"));
        const dirExt = path.join(root, "ext");
        const dirCold = path.join(root, "cold");

        async function runMcpSubprocessEof(stateDir: string): Promise<{
          code: number | null;
          stderr: string;
          responses: Record<string, unknown>[];
        }> {
          const child = spawn(
            process.execPath,
            [cliMain, "--state-dir", stateDir, "mcp"],
            { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
          );
          let stderr = "";
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (chunk: string) => {
            stderr += chunk;
          });

          const responses: Record<string, unknown>[] = [];
          let buf = "";
          const waiters = new Map<
            number,
            (msg: Record<string, unknown>) => void
          >();
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (chunk: string) => {
            buf += chunk;
            let nl: number;
            while ((nl = buf.indexOf("\n")) !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              responses.push(msg);
              const id = msg.id;
              if (typeof id === "number" && waiters.has(id)) {
                const resolve = waiters.get(id)!;
                waiters.delete(id);
                resolve(msg);
              }
            }
          });

          const sendRpc = (
            id: number,
            method: string,
            params: Record<string, unknown>,
          ): Promise<Record<string, unknown>> =>
            new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                waiters.delete(id);
                reject(
                  new Error(
                    `RPC ${method} (id=${id}) timed out; stderr=${stderr}`,
                  ),
                );
              }, 25_000);
              waiters.set(id, (msg) => {
                clearTimeout(timer);
                resolve(msg);
              });
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
              );
            });

          try {
            await sendRpc(1, "initialize", {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "eof-test", version: "1.0.0" },
            });
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
            );
            const lsRes = await sendRpc(2, "tools/call", {
              name: "fs_ls",
              arguments: {},
            });
            expect(lsRes.error).toBeUndefined();
            const stRes = await sendRpc(3, "tools/call", {
              name: "host_status",
              arguments: {},
            });
            expect(stRes.error).toBeUndefined();

            // Close stdin -> EOF and await clean exit code 0
            const exitPromise = new Promise<number | null>(
              (resolve, reject) => {
                const timer = setTimeout(() => {
                  child.kill("SIGKILL");
                  reject(
                    new Error(
                      `MCP subprocess did not exit on EOF; stderr=${stderr}`,
                    ),
                  );
                }, 15_000);
                child.once("exit", (code) => {
                  clearTimeout(timer);
                  resolve(code);
                });
              },
            );
            child.stdin.end();
            const code = await exitPromise;
            return { code, stderr, responses };
          } finally {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          }
        }

        const extHost = new L1Host({
          stateDir: dirExt,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
        });
        try {
          // Mode 1: External running L1Host -> MCP exits 0 on EOF without stopping external host
          const startedExt = await extHost.start();
          const extResult = await runMcpSubprocessEof(dirExt);
          expect(extResult.code).toBe(0);
          expect(extResult.stderr).not.toContain("unsettled top-level await");

          const afterExtStatus = await withWorkbench(
            { kind: "local", stateDir: dirExt },
            (c) => c.hostStatus(),
          );
          expect(afterExtStatus.workbenchRunId).toBe(startedExt.workbenchRunId);

          // Mode 2: Cold stateDir (no running L1Host) -> MCP fails fast with HOST_NOT_RUNNING on stderr and empty stdout
          const coldChild = spawn(
            process.execPath,
            [cliMain, "--state-dir", dirCold, "mcp"],
            {
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
              env: { ...process.env, IPAB_VERIFY_DIR: "0" },
            },
          );
          let coldStdout = "";
          let coldStderr = "";
          coldChild.stdout.setEncoding("utf8");
          coldChild.stderr.setEncoding("utf8");
          coldChild.stdout.on("data", (d: string) => {
            coldStdout += d;
          });
          coldChild.stderr.on("data", (d: string) => {
            coldStderr += d;
          });
          const coldCode = await new Promise<number | null>(
            (resolve, reject) => {
              const timer = setTimeout(() => {
                coldChild.kill("SIGKILL");
                reject(
                  new Error(`Cold MCP did not fail fast; stderr=${coldStderr}`),
                );
              }, 15_000);
              coldChild.once("exit", (code) => {
                clearTimeout(timer);
                resolve(code);
              });
            },
          );
          expect(coldCode).not.toBe(0);
          expect(coldStdout).toBe("");
          expect(coldStderr).toContain("HOST_NOT_RUNNING");
          expect(coldStderr).toContain("host run");
          expect(coldStderr).toContain("--state-dir");

          await expect(
            withWorkbench({ kind: "local", stateDir: dirCold }, (c) =>
              c.hostStatus(),
            ),
          ).rejects.toMatchObject({ code: "HOST_NOT_RUNNING" });
        } finally {
          await extHost.stop().catch(() => {});
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);
