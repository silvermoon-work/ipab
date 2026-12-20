import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it } from "vitest";
import { bundleLimits } from "@ipab/bundle";
import { IPAB_CHANNEL_MAX_IN_FLIGHT } from "@ipab/app-protocol/protocol";
import { IpfsStore } from "@ipab/ipfs-store";
import { HostError } from "../src/errors.js";
import { SessionRegistryError } from "../src/daemon-session-registry.js";
import {
  canonicalLocalPath,
  createBridgedRunChannel,
  errorToPayload,
  inspectBundleEntry,
  normalizeLocalPathForDraft,
  normalizeStoreConfig,
  readExportedBundleManifest,
  readJsonBody,
  readSmallUnixfsFile,
  resolveOpenDraftTarget,
  sanitizeDraftSegment,
} from "../src/daemon-service/helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

function createMockResponse(options: {
  writeReturns?: boolean;
  writableEnded?: boolean;
  destroyed?: boolean;
}) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const written: string[] = [];
  let ended = options.writableEnded ?? false;
  const res = Object.assign(emitter, {
    writableEnded: ended,
    destroyed: options.destroyed ?? false,
    writeHead: () => res,
    flushHeaders: () => {},
    write: (chunk: string) => {
      written.push(chunk);
      return options.writeReturns ?? true;
    },
    end: () => {
      ended = true;
      res.writableEnded = true;
      return res;
    },
  });
  return { res: res as unknown as ServerResponse, written, emitter };
}

describe(
  "daemon-service helpers edge branches (channels, paths, payloads, unixfs)",
  { tags: ["unit"] },
  () => {
    it("enforces channel outbound buffer backpressure, in-flight drain backpressure, and abort/close stream paths", async () => {
      const ch = createBridgedRunChannel({
        channelId: "ch-1",
        name: "ipab.mcp",
        maxFrameBytes: 4096,
      });
      const msg = { jsonrpc: "2.0" as const, method: "ping" };

      // Fill outbound buffer before attaching stream
      for (let i = 0; i < IPAB_CHANNEL_MAX_IN_FLIGHT; i += 1) {
        await ch.endpoint.send(msg);
      }
      await expect(ch.endpoint.send(msg)).rejects.toMatchObject({
        code: "CHANNEL_BACKPRESSURE",
      });

      // Attach stream that aborts immediately during flushBuffered
      const ac1 = new AbortController();
      ac1.abort();
      const mock1 = createMockResponse({ writeReturns: true });
      await ch.attachStream(mock1.res, ac1.signal);
      expect(mock1.res.writableEnded).toBe(true);

      // Attach a live stream where write() returns false to trigger in-flight backpressure
      const ch2 = createBridgedRunChannel({
        channelId: "ch-2",
        name: "ipab.mcp",
        maxFrameBytes: 4096,
      });
      const ac2 = new AbortController();
      const mock2 = createMockResponse({ writeReturns: false });
      const streamPromise = ch2.attachStream(mock2.res, ac2.signal);
      const pendingWrites: Promise<void>[] = [];
      for (let i = 0; i < IPAB_CHANNEL_MAX_IN_FLIGHT; i += 1) {
        pendingWrites.push(ch2.endpoint.send(msg));
      }
      await expect(ch2.endpoint.send(msg)).rejects.toMatchObject({
        code: "CHANNEL_BACKPRESSURE",
      });
      // Drain resolves all pending writes
      mock2.emitter.emit("drain");
      await Promise.all(pendingWrites);
      // Close without reason hits reason === undefined branch
      await ch2.endpoint.close();
      await streamPromise;

      // Inbound buffered messages stop delivering if listener closes the channel mid-loop
      const ch3 = createBridgedRunChannel({
        channelId: "ch-3",
        name: "ipab.mcp",
        maxFrameBytes: 4096,
      });
      ch3.deliverInbound(msg);
      ch3.deliverInbound(msg);
      let seen = 0;
      ch3.endpoint.onMessage(() => {
        seen += 1;
        void ch3.endpoint.close("stop");
      });
      expect(seen).toBe(1);

      // Flush buffered with backpressure that errors during drain
      const ch4 = createBridgedRunChannel({
        channelId: "ch-4",
        name: "ipab.mcp",
        maxFrameBytes: 4096,
      });
      await ch4.endpoint.send(msg);
      const mock4 = createMockResponse({ writeReturns: false });
      const ac4 = new AbortController();
      const p4 = ch4.attachStream(mock4.res, ac4.signal);
      mock4.emitter.emit("error", new Error("broken pipe"));
      await ch4.endpoint.close("done");
      await p4;
    });

    it("normalizes local paths, draft segments, and open draft targets", () => {
      expect(sanitizeDraftSegment("")).toBe("_");
      expect(sanitizeDraftSegment("..")).toBe("_");
      expect(sanitizeDraftSegment(".")).toBe("_");
      expect(sanitizeDraftSegment("a:b/c")).toBe("a_b_c");

      expect(normalizeLocalPathForDraft("///")).toBe("_root");
      expect(canonicalLocalPath(resolve("."))).toBeTruthy();

      const rootTarget = resolveOpenDraftTarget({
        openTarget: {
          swarmUrl: "https://hub.example",
          path: "",
          uri: "ipab://hub/",
          writable: true,
          initialCid: "",
        },
        localPath: null,
        bundleCid: null,
      });
      expect(rootTarget?.draftPath).toContain("/_root");
      expect(rootTarget?.targetKey).toBe("uri:https://hub.example:/");

      const slashTarget = resolveOpenDraftTarget({
        openTarget: {
          swarmUrl: "https://hub.example",
          path: "///",
          uri: "ipab://hub///",
          writable: true,
          initialCid: "",
        },
        localPath: null,
        bundleCid: null,
      });
      expect(slashTarget?.draftPath).toContain("/_root");
    });

    it("normalizes store config with coordinationDir and limits", () => {
      const json = normalizeStoreConfig({
        backend: "local",
        dataDir: "/data",
        coordinationDir: "/coord",
        limits: { maxBlockBytes: 1024 },
      } as unknown as Parameters<typeof normalizeStoreConfig>[0]);
      expect(json).toContain("coordinationDir");
      expect(json).toContain("limits");
    });

    it("reads string chunks in readJsonBody, enforces exact UTF-8 byte ceiling, and maps PAYLOAD_TOO_LARGE to 413", async () => {
      const reqOk = Readable.from([
        '{"hello":"world"}',
      ]) as unknown as IncomingMessage;
      expect(await readJsonBody(reqOk, 64)).toEqual({ hello: "world" });

      // Multibyte UTF-8 boundary: '{"a":"你"}' is 9 UTF-16 code units but 11 UTF-8 bytes
      const multibyte = '{"a":"你"}';
      expect(Buffer.byteLength(multibyte, "utf8")).toBe(11);
      const reqExact = Readable.from([
        multibyte.slice(0, 6),
        multibyte.slice(6),
      ]) as unknown as IncomingMessage;
      expect(await readJsonBody(reqExact, 11)).toEqual({ a: "你" });

      const reqOverMultibyte = Readable.from([
        multibyte.slice(0, 6),
        multibyte.slice(6),
      ]) as unknown as IncomingMessage;
      let multibyteError: unknown;
      try {
        await readJsonBody(reqOverMultibyte, 10);
      } catch (cause) {
        multibyteError = cause;
      }
      expect(multibyteError).toBeInstanceOf(HostError);
      expect(multibyteError).toMatchObject({
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body exceeds maximum allowed size.",
        exitCode: 2,
        phase: "daemon",
      });
      expect(errorToPayload(multibyteError)).toEqual({
        status: 413,
        payload: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds maximum allowed size.",
          exitCode: 2,
          phase: "daemon",
        },
      });

      const reqBig = Readable.from([
        Buffer.alloc(100, 65),
      ]) as unknown as IncomingMessage;
      let bigError: unknown;
      try {
        await readJsonBody(reqBig, 32);
      } catch (cause) {
        bigError = cause;
      }
      expect(bigError).toBeInstanceOf(HostError);
      expect(errorToPayload(bigError)).toEqual({
        status: 413,
        payload: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds maximum allowed size.",
          exitCode: 2,
          phase: "daemon",
        },
      });

      // Same exitCode (2) invalid JSON remains HTTP 400
      const reqInvalidJson = Readable.from([
        "{not-json",
      ]) as unknown as IncomingMessage;
      let jsonError: unknown;
      try {
        await readJsonBody(reqInvalidJson, 64);
      } catch (cause) {
        jsonError = cause;
      }
      expect(jsonError).toBeInstanceOf(HostError);
      expect(errorToPayload(jsonError)).toMatchObject({
        status: 400,
        payload: {
          code: "INVALID_ARGUMENT",
          exitCode: 2,
          phase: "arguments",
        },
      });
    });

    it("maps DAEMON_SHUTDOWN_REJECTED details for both SessionRegistryError and HostError", () => {
      const srErr = new SessionRegistryError(
        "DAEMON_SHUTDOWN_REJECTED",
        "shutdown rejected",
        {
          rejectedSessions: ["s1"],
          timedOutSessions: ["s2"],
        },
      );
      const srMapped = errorToPayload(srErr);
      expect(srMapped.status).toBe(409);
      expect(srMapped.payload).toMatchObject({
        rejectedSessions: ["s1"],
        timedOutSessions: ["s2"],
      });

      const srNoArrays = new SessionRegistryError(
        "DAEMON_SHUTDOWN_REJECTED",
        "shutdown rejected",
        { other: true },
      );
      expect(errorToPayload(srNoArrays).status).toBe(409);

      const hostErr = new HostError(
        "shutdown rejected",
        1,
        "DAEMON_SHUTDOWN_REJECTED",
        "daemon",
        {
          rejectedSessions: ["h1"],
          timedOutSessions: ["h2"],
        },
      );
      const hostMapped = errorToPayload(hostErr);
      expect(hostMapped.status).toBe(409);
      expect(hostMapped.payload).toMatchObject({
        rejectedSessions: ["h1"],
        timedOutSessions: ["h2"],
      });

      const hostNoArrays = new HostError(
        "shutdown rejected",
        1,
        "DAEMON_SHUTDOWN_REJECTED",
        "daemon",
        { other: true },
      );
      expect(errorToPayload(hostNoArrays).status).toBe(409);
    });

    it("handles readSmallUnixfsFile size/kind limits, inspectBundleEntry edge cases, and oversized exported manifests", async () => {
      mkdirSync(resolve(".test-work"), { recursive: true });
      const workDir = await mkdtemp(
        join(resolve(".test-work"), "cov-daemon-helpers-"),
      );
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));

      const store = new IpfsStore({ dataDir: join(workDir, "store") });
      cleanups.push(() => store.close());

      // Raw block exceeding maxBytes -> null
      const bigBytes = new Uint8Array(64).fill(97);
      const bigCid = CID.createV1(0x55, await sha256.digest(bigBytes));
      await store.put(bigCid, bigBytes);
      expect(
        await readSmallUnixfsFile(store, bigCid.toString(), 16),
      ).toBeNull();

      // DAG-CBOR block (not file/raw) -> null
      const cborBytes = new Uint8Array([0xa0]); // empty CBOR map
      const cborCid = CID.createV1(0x71, await sha256.digest(cborBytes));
      await store.put(cborCid, cborBytes);
      expect(
        await readSmallUnixfsFile(store, cborCid.toString(), 64),
      ).toBeNull();

      // inspectBundleEntry with invalid CID -> null
      expect(await inspectBundleEntry(store, "not-a-cid")).toBeNull();

      // inspectBundleEntry with raw block (no .bundle.yaml) -> null
      expect(await inspectBundleEntry(store, bigCid.toString())).toBeNull();

      // Oversized .bundle.yaml in readExportedBundleManifest -> null
      await writeFile(
        join(workDir, ".bundle.yaml"),
        "x".repeat(bundleLimits.manifestBytes + 10),
        "utf8",
      );
      expect(await readExportedBundleManifest(workDir)).toBeNull();
    });
  },
);
