import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KernelChannelHandler } from "@ipab/app-protocol/protocol";
import { ContextServer } from "../src/ipc.js";
import { Ownership } from "../src/history.js";
import { appSchemaCid, OutputSpace } from "../src/space.js";
import { State } from "../src/state.js";
import { builtinContent } from "../src/builtins.js";
import { fixture, importFiles } from "./helpers.js";

const CHILD_JS = fileURLToPath(new URL("../dist/child.js", import.meta.url));
const APP_SDK_ENTRY = fileURLToPath(import.meta.resolve("@ipab/app-sdk"));

describe(
  "Phase 1 E2E loopback App over real child.js + ContextServer (TC-17 & TC-16 signal)",
  { tags: ["mock"] },
  () => {
    let work: Awaited<ReturnType<typeof fixture>>;
    let state: State;
    let owner: Ownership;
    let output: OutputSpace;
    const appCid = appSchemaCid.toString();

    beforeEach(async () => {
      work = await fixture();
      state = new State(work.stateDir, (await builtinContent()).apps);
      owner = await Ownership.create(state, work.store, "e2e-abi", "e2e-stage");
      output = new OutputSpace(work.store, owner, "e2e-stage");
    });

    afterEach(async () => {
      await owner.release();
      state.close();
      await work.cleanup();
    });

    it("TC-17: runs minimal non-MCP loopback App with get, put, ipab.test.echo channel, keepalive, and natural exit", async () => {
      const inputDirCid = await importFiles(work.store, {
        "greeting.txt": "Hello from Layer 0 VFS!",
      });
      const inputFileCid = (
        await work.store.read(`${inputDirCid}/greeting.txt`)
      ).cid
        .toV1()
        .toString();

      // 1. Negative check: default ContextServer without channels rejects ipab.test.echo
      const negAppPath = join(work.root, "neg-app.cjs");
      await writeFile(
        negAppPath,
        `
const sdkUrl = ${JSON.stringify(new URL(`file:///${APP_SDK_ENTRY.replace(/\\/g, "/")}`).href)};
(async () => {
  const { getAppContext } = await import(sdkUrl);
  const { IpabAbiError } = await import(${JSON.stringify(import.meta.resolve("@ipab/app-protocol"))});
  const ctx = getAppContext({ minAbiVersion: 1 });
  let rejectedCode = null;
  try {
    await ctx.openChannel("ipab.test.echo");
  } catch (err) {
    if (err instanceof IpabAbiError) rejectedCode = err.code;
  }
  if (rejectedCode !== "CHANNEL_UNSUPPORTED") {
    throw new Error("Expected CHANNEL_UNSUPPORTED, got " + String(rejectedCode));
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
`,
      );
      const negChild = spawn(process.execPath, [CHILD_JS, negAppPath], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        serialization: "advanced",
        shell: false,
      });
      const negFatal = vi.fn();
      const negServer = new ContextServer({
        child: negChild,
        store: work.store,
        owner,
        output,
        fatal: negFatal,
        appCid,
      });
      const negExit = await new Promise<{
        code: number | null;
        stderr: string;
      }>((resolve, reject) => {
        let stderr = "";
        negChild.stderr?.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        negChild.once("error", reject);
        negChild.once("close", (code) => {
          resolve({ code, stderr });
        });
      });
      await negServer.close();
      expect(negExit.stderr).toBe("");
      expect(negExit.code).toBe(0);
      expect(negFatal).not.toHaveBeenCalled();

      // 2. Positive E2E: real loopback test App with injected ipab.test.echo handler
      const echoAppPath = join(work.root, "echo-app.cjs");
      await writeFile(
        echoAppPath,
        `
const sdkUrl = ${JSON.stringify(new URL(`file:///${APP_SDK_ENTRY.replace(/\\/g, "/")}`).href)};
const inputDirCid = ${JSON.stringify(inputDirCid)};
const inputFileCid = ${JSON.stringify(inputFileCid)};
const expectedAppCid = ${JSON.stringify(appCid)};

(async () => {
  const { getAppContext, readBoundedStream } = await import(sdkUrl);
  const ctx = getAppContext({ minAbiVersion: 1 });
  if (ctx.abiVersion !== 1) throw new Error("abiVersion mismatch");
  if (ctx.appCid !== expectedAppCid) throw new Error("appCid mismatch");
  if (!ctx.capabilities.has("channels")) throw new Error("missing channels capability");

  // VFS get directory + lazy file stream
  const dir = await ctx.get(inputDirCid);
  if (dir.type !== "directory" || dir.entries.length !== 1) {
    throw new Error("unexpected dir result");
  }
  const file = await ctx.get(inputDirCid, "greeting.txt");
  if (file.type !== "file") throw new Error("expected file");
  const text = new TextDecoder().decode(await readBoundedStream(file.content, 1024));
  if (text !== "Hello from Layer 0 VFS!") throw new Error("unexpected content: " + text);

  // Output put streaming + zero-copy { cid }
  const outBytes = new TextEncoder().encode(text.toUpperCase());
  const writtenCid = await ctx.put(
    "out/upper.txt",
    new ReadableStream({
      start(controller) {
        controller.enqueue(outBytes);
        controller.close();
      },
    }),
  );
  const linkedCid = await ctx.put("out/original.txt", { cid: inputFileCid });
  if (linkedCid !== inputFileCid) throw new Error("linked CID mismatch");

  // Open ipab.test.echo channel (keeps event loop alive with NO timers)
  const ch = await ctx.openChannel("ipab.test.echo", {
    metadata: { writtenCid },
  });
  const received = [];
  await new Promise((resolve, reject) => {
    ch.onMessage((msg) => {
      received.push(msg);
      if (msg.id === 1) {
        ch.send({ jsonrpc: "2.0", id: 2, method: "echo", params: { msg: "second" } }).catch(reject);
      } else if (msg.id === 2) {
        resolve(undefined);
      }
    });
    ch.send({ jsonrpc: "2.0", id: 1, method: "echo", params: { msg: "first" } }).catch(reject);
  });

  if (received.length < 3) {
    throw new Error("Expected server push + 2 echo responses, got " + String(received.length));
  }
  process.stdout.write(JSON.stringify({ ok: true, count: received.length, writtenCid }));

  // Close channel and let process exit naturally WITHOUT calling process.exit()
  await ch.close("done");
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
`,
      );

      let serverClosedReason: string | undefined;
      let serverSawAppCid: string | undefined;
      const channels = new Map<string, KernelChannelHandler>([
        [
          "ipab.test.echo",
          {
            onOpen(endpoint, ctx) {
              serverSawAppCid = ctx.appCid;
              // Push server notification immediately
              void endpoint.send({
                jsonrpc: "2.0",
                method: "server.ready",
                params: { ok: true },
              });
              endpoint.onMessage((msg) => {
                // Delay response slightly to prove event loop stays alive via channel ref
                setTimeout(() => {
                  if (!endpoint.closed) {
                    void endpoint.send({
                      jsonrpc: "2.0",
                      id: msg.id ?? null,
                      result: { echoed: msg.params ?? null },
                    });
                  }
                }, 30);
              });
              endpoint.onClose((reason) => {
                serverClosedReason = reason;
              });
            },
          },
        ],
      ]);

      const child = spawn(process.execPath, [CHILD_JS, echoAppPath], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        serialization: "advanced",
        shell: false,
      });
      const fatal = vi.fn();
      const server = new ContextServer({
        child,
        store: work.store,
        owner,
        output,
        fatal,
        appCid,
        channels,
      });

      const runResult = await new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr?.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        child.once("error", reject);
        child.once("close", (code) => {
          resolve({ code, stdout, stderr });
        });
      });

      await server.close();
      expect(runResult.stderr).toBe("");
      expect(runResult.code).toBe(0);
      expect(fatal).not.toHaveBeenCalled();
      expect(serverSawAppCid).toBe(appCid);
      expect(serverClosedReason).toBe("done");
      expect(server.activeChannelCount).toBe(0);

      const parsedOut = JSON.parse(runResult.stdout) as {
        ok: boolean;
        count: number;
        writtenCid: string;
      };
      expect(parsedOut.ok).toBe(true);
      expect(parsedOut.count).toBe(3);

      const finalOutputCid = await output.finalize();
      const upperNode = await work.store.read(
        `${finalOutputCid}/out/upper.txt`,
      );
      expect(upperNode.cid.toV1().toString()).toBe(parsedOut.writtenCid);
      const origNode = await work.store.read(
        `${finalOutputCid}/out/original.txt`,
      );
      expect(origNode.cid.toV1().toString()).toBe(inputFileCid);
    }, 25000);

    it("TC-16 signal: child.ts does not hijack SIGTERM so ordinary batch Apps terminate immediately", async () => {
      const sleeperPath = join(work.root, "sleeper.cjs");
      await writeFile(
        sleeperPath,
        `
process.stdout.write("READY\\n");
setTimeout(() => {}, 30000);
`,
      );
      const child = spawn(process.execPath, [CHILD_JS, sleeperPath], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        serialization: "advanced",
        shell: false,
      });
      const server = new ContextServer({
        child,
        store: work.store,
        owner,
        output,
        fatal: vi.fn(),
        appCid,
      });

      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.stdout?.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes("READY")) resolve();
        });
      });

      const startedAt = Date.now();
      child.kill("SIGTERM");
      const exitResult = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("close", (code, signal) => {
          resolve({ code, signal });
        });
      });
      const elapsedMs = Date.now() - startedAt;
      await server.close();

      expect(elapsedMs).toBeLessThan(1500);
      expect(exitResult.code !== 0 || exitResult.signal !== null).toBe(true);
    }, 15000);
  },
);
