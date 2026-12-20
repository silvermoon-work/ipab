import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dagPb from "@ipld/dag-pb";
import { CarBlockIterator } from "@ipld/car/iterator";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as rawCodec from "multiformats/codecs/raw";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import type { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { resolveOpenDraftTarget } from "../src/daemon-service/helpers.js";
import { describeShutdownTimeoutPhase } from "../src/shutdown-negotiation.js";
import {
  beginShutdownSpan,
  endShutdownSpan,
  isShutdownTraceEnabled,
  recordShutdownTrace,
  resetShutdownTraceFileCounterForTest,
  setShutdownTraceSink,
  type ShutdownTraceEvent,
} from "../src/shutdown-trace.js";
import { appSchema } from "../src/space.js";
import { swarmRootType } from "../src/swarm-meta.js";
import { collectLocalSwarmRetentionRoots } from "../src/swarm.js";

const tempDirs: string[] = [];

afterEach(async () => {
  setShutdownTraceSink(null);
  delete process.env.IPAB_INTERNAL_SHUTDOWN_TRACE_FILE;
  resetShutdownTraceFileCounterForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

interface MemoryBlockStore {
  readonly blocks: Map<string, Uint8Array>;
  readonly readCounts: Map<string, number>;
  readonly store: IpfsStore;
  maxConcurrent: number;
  putBlock(cid: CID, bytes: Uint8Array): void;
  putBundle(
    files: ReadonlyArray<readonly [string, string | Uint8Array]>,
  ): Promise<CID>;
}

function createMemoryBlockStore(delayMs = 0): MemoryBlockStore {
  const blocks = new Map<string, Uint8Array>();
  const readCounts = new Map<string, number>();
  let inFlight = 0;
  const result: MemoryBlockStore = {
    blocks,
    readCounts,
    maxConcurrent: 0,
    putBlock(cid: CID, bytes: Uint8Array) {
      blocks.set(cid.toV1().toString(), bytes);
    },
    async putBundle(
      files: ReadonlyArray<readonly [string, string | Uint8Array]>,
    ): Promise<CID> {
      const enc = new TextEncoder();
      const encoded = await encodeBundleCar(
        memoryTree(
          new Map<string, Uint8Array>(
            files.map(([name, val]) => [
              name,
              typeof val === "string" ? enc.encode(val) : val,
            ]),
          ),
        ),
      );
      const iterator = await CarBlockIterator.fromIterable(
        streamChunks(encoded.stream),
      );
      const [rootCid] = await iterator.getRoots();
      for await (const block of iterator) {
        blocks.set(block.cid.toV1().toString(), block.bytes);
      }
      return rootCid!.toV1();
    },
    store: {
      block: {
        get: async (
          cidStr: string,
          opts?: { readonly signal?: AbortSignal },
        ): Promise<Uint8Array> => {
          opts?.signal?.throwIfAborted();
          inFlight += 1;
          if (inFlight > result.maxConcurrent) {
            result.maxConcurrent = inFlight;
          }
          readCounts.set(cidStr, (readCounts.get(cidStr) ?? 0) + 1);
          try {
            if (delayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              opts?.signal?.throwIfAborted();
            }
            const bytes = blocks.get(cidStr);
            if (!bytes) {
              throw new Error(`Missing block ${cidStr}`);
            }
            return bytes;
          } finally {
            inFlight -= 1;
          }
        },
      },
    } as unknown as IpfsStore,
  };
  return result;
}

async function encodeSwarmRoot(
  mem: MemoryBlockStore,
  links: Array<{ name: string; cid: CID; size?: number }>,
): Promise<CID> {
  const baseRootCid = await mem.putBundle([
    [
      ".bundle.yaml",
      "title: Local Swarm\ndescription: Test root\nentry: swarm.json\ntype: .bundle-type.yaml\n",
    ],
    [".bundle-type.yaml", JSON.stringify(swarmRootType)],
    [
      "swarm.json",
      JSON.stringify({
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        skillPath: "ipab/skills",
        templatePath: "ipab/templates",
      }),
    ],
  ]);
  const baseNode = dagPb.decode(mem.blocks.get(baseRootCid.toString())!);
  const extraLinks = links.map((l) => ({
    Name: l.name,
    Hash: l.cid,
    Tsize: l.size ?? mem.blocks.get(l.cid.toV1().toString())?.byteLength ?? 0,
  }));
  const allLinks = [...baseNode.Links, ...extraLinks].sort((a, b) =>
    (a.Name ?? "") < (b.Name ?? "")
      ? -1
      : (a.Name ?? "") > (b.Name ?? "")
        ? 1
        : 0,
  );
  const bytes = dagPb.encode({
    Data: baseNode.Data ?? new UnixFS({ type: "directory" }).marshal(),
    Links: allLinks,
  });
  const hash = await sha256.digest(bytes);
  const cid = CID.createV1(dagPb.code, hash);
  mem.putBlock(cid, bytes);
  return cid;
}

describe(
  "BUG-016 / BUG-026: Hot Exit target symmetry, retention scan queue, timeout phase projection, and opt-in trace",
  { tags: ["unit"] },
  () => {
    it("produces distinct symmetric draft namespaces for URI, bare CID, and local path referencing identical content", () => {
      const sampleCid =
        "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      const uriDraft = resolveOpenDraftTarget({
        openTarget: {
          uri: "ipab://local/notes/a",
          swarmUrl: LOCAL_SWARM_URL,
          path: "notes/a",
          initialCid: sampleCid,
          writable: true,
        },
        localPath: null,
        bundleCid: sampleCid,
      });
      const cidDraft = resolveOpenDraftTarget({
        openTarget: null,
        localPath: null,
        bundleCid: sampleCid,
      });
      const localDraft = resolveOpenDraftTarget({
        openTarget: null,
        localPath: join(tmpdir(), "corpus", "A"),
        bundleCid: sampleCid,
      });

      expect(uriDraft).toEqual({
        targetKey: `uri:${LOCAL_SWARM_URL}:notes/a`,
        draftPath: ".ipab/drafts/swarms/local/notes/a",
      });
      expect(cidDraft).toEqual({
        targetKey: `cid:${sampleCid}`,
        draftPath: `.ipab/drafts/cids/${sampleCid}`,
      });
      expect(localDraft?.draftPath).toMatch(/^\.ipab\/drafts\/local-fs\//);
      expect(
        new Set([
          uriDraft?.targetKey,
          cidDraft?.targetKey,
          localDraft?.targetKey,
        ]).size,
      ).toBe(3);
      expect(
        new Set([
          uriDraft?.draftPath,
          cidDraft?.draftPath,
          localDraft?.draftPath,
        ]).size,
      ).toBe(3);
      expect(
        resolveOpenDraftTarget({
          openTarget: null,
          localPath: null,
          bundleCid: null,
        }),
      ).toBeNull();
    });

    it("deduplicates repeated CIDs, bounds worker concurrency, follows cyclic App source chains, and produces deterministic roots", async () => {
      const mem = createMemoryBlockStore(4);

      const rawBytes = new TextEncoder().encode("raw-leaf-content");
      const rawCid = CID.createV1(rawCodec.code, await sha256.digest(rawBytes));
      mem.putBlock(rawCid, rawBytes);

      const docCid = await mem.putBundle([
        [
          ".bundle.yaml",
          "title: Doc\ndescription: D\nentry: doc.json\ntype: .bundle-type.yaml\n",
        ],
        [".bundle-type.yaml", "contentType: application/json\n"],
        ["doc.json", JSON.stringify({ hello: "world" })],
      ]);

      // Build an App bundle with a self-referential / cyclic source chain (appB -> rawCid, appA -> appB -> rawCid)
      const appTypeYaml = JSON.stringify(appSchema);
      const appBCid = await mem.putBundle([
        [
          ".bundle.yaml",
          "title: App B\ndescription: B\nentry: app.json\ntype: .bundle-type.yaml\n",
        ],
        [".bundle-type.yaml", appTypeYaml],
        [
          "app.json",
          JSON.stringify({
            name: "app-b",
            version: "1.0.0",
            entry: "resources/app.cjs",
            source: { cid: rawCid.toString() },
          }),
        ],
        ["resources/app.cjs", "console.log('b');"],
      ]);
      const appACid = await mem.putBundle([
        [
          ".bundle.yaml",
          "title: App A\ndescription: A\nentry: app.json\ntype: .bundle-type.yaml\n",
        ],
        [".bundle-type.yaml", appTypeYaml],
        [
          "app.json",
          JSON.stringify({
            name: "app-a",
            version: "1.0.0",
            entry: "resources/app.cjs",
            source: { cid: appBCid.toString() },
          }),
        ],
        ["resources/app.cjs", "console.log('a');"],
      ]);

      // Build a UnixFS root directory with duplicate links pointing to the same CIDs
      const emptyDirNode = new UnixFS({ type: "directory" });
      const missingCid = CID.createV1(
        rawCodec.code,
        await sha256.digest(emptyDirNode.marshal()),
      ); // intentionally NOT stored in mem.blocks

      const headCid = await encodeSwarmRoot(mem, [
        { name: "dup1", cid: docCid },
        { name: "dup2", cid: docCid },
        { name: "dup3", cid: docCid },
        { name: "raw1", cid: rawCid },
        { name: "raw2", cid: rawCid },
        { name: "appA", cid: appACid },
        { name: "appA-dup", cid: appACid },
        { name: "missing", cid: missingCid },
      ]);

      const traceEvents: ShutdownTraceEvent[] = [];
      setShutdownTraceSink((ev) => traceEvents.push(ev));
      const roots = await collectLocalSwarmRetentionRoots(
        mem.store,
        headCid.toString(),
        { concurrency: 2 },
      );

      // Head is always first; additional roots are sorted deterministically and include rawCid + appBCid (via appA.source).
      expect(roots[0]).toBe(headCid.toString());
      expect(roots).toContain(rawCid.toString());
      expect(roots).toContain(appBCid.toString());
      expect(roots).not.toContain(missingCid.toString());
      expect(roots.slice(1)).toEqual([...roots.slice(1)].sort());
      // Bounded concurrency was respected (openBundle reads sequentially per worker, so <= 2 workers)
      expect(mem.maxConcurrent).toBeLessThanOrEqual(2);
      // rawCid appeared via raw1, raw2, AND appB.source.cid: raw1/raw2 deduplicated to 1 inspectEntry (+1 source existence check)
      expect(mem.readCounts.get(rawCid.toString())).toBe(2);
      // 8 links across only 5 unique CIDs (docCid, rawCid, appACid, appBCid via source, missingCid)
      const inspectEv = traceEvents.find(
        (e) =>
          e.operation === "local_retention_roots" &&
          e.phase === "inspect_entries",
      );
      expect(inspectEv?.count).toBe(5);
    });

    it("honors AbortSignal during local Swarm retention root scan", async () => {
      const mem = createMemoryBlockStore(25);
      const docCid = await mem.putBundle([
        [
          ".bundle.yaml",
          "title: Doc\ndescription: D\nentry: doc.json\ntype: .bundle-type.yaml\n",
        ],
        [".bundle-type.yaml", "contentType: application/json\n"],
        ["doc.json", JSON.stringify({ a: 1 })],
      ]);
      const headCid = await encodeSwarmRoot(mem, [{ name: "a", cid: docCid }]);

      const preAborted = new AbortController();
      preAborted.abort(new Error("pre-aborted"));
      await expect(
        collectLocalSwarmRetentionRoots(mem.store, headCid.toString(), {
          signal: preAborted.signal,
        }),
      ).rejects.toThrow("pre-aborted");

      const midAbort = new AbortController();
      setTimeout(() => {
        midAbort.abort(new Error("mid-scan-abort"));
      }, 10);
      await expect(
        collectLocalSwarmRetentionRoots(mem.store, headCid.toString(), {
          signal: midAbort.signal,
          concurrency: 1,
        }),
      ).rejects.toThrow("mid-scan-abort");
    });

    it.each([
      {
        phase: "negotiation_response" as const,
        processExited: false,
        canForceKill: true,
        allowedActions: ["retry", "kill"],
        verifiedSubstr: "did not respond",
        httpSubstr: "ipab session kill sid-1",
        mcpSubstr: "session_kill",
      },
      {
        phase: "process_exit" as const,
        processExited: false,
        canForceKill: true,
        allowedActions: ["retry", "kill"],
        verifiedSubstr: "did not exit",
        httpSubstr: "ipab session kill sid-1",
        mcpSubstr: "session_kill",
      },
      {
        phase: "run_finalization" as const,
        processExited: true,
        canForceKill: false,
        allowedActions: ["status", "retry"],
        verifiedSubstr: "process exited",
        httpSubstr: "no force kill needed",
        mcpSubstr: "no force kill needed",
      },
      {
        phase: null,
        processExited: false,
        canForceKill: true,
        allowedActions: ["retry", "kill"],
        verifiedSubstr: "did not respond",
        httpSubstr: "unknown",
        mcpSubstr: "session_kill",
      },
    ])(
      "projects timeoutPhase=$phase accurately to allowed actions and diagnostics",
      ({
        phase,
        processExited,
        canForceKill,
        allowedActions,
        verifiedSubstr,
        httpSubstr,
        mcpSubstr,
      }) => {
        const proj = describeShutdownTimeoutPhase(phase);
        expect(proj.processExited).toBe(processExited);
        expect(proj.canForceKill).toBe(canForceKill);
        expect(proj.allowedActions).toEqual(allowedActions);
        expect(proj.verifiedError).toContain(verifiedSubstr);
        expect(proj.httpError("sid-1")).toContain(httpSubstr);
        expect(proj.mcpText("sid-1")).toContain(mcpSubstr);
        expect(proj.browserError("sid-1")).toContain("sid-1");
        if (phase === "run_finalization") {
          expect(proj.httpError("sid-1")).not.toContain("session kill");
          expect(proj.mcpText("sid-1")).not.toContain("session_kill");
        }
      },
    );

    it("keeps opt-in shutdown trace silent by default and records bounded monotonic events when enabled", async () => {
      expect(isShutdownTraceEnabled()).toBe(false);
      // No-op when disabled
      const disabledSpan = beginShutdownSpan();
      expect(disabledSpan).toBe(0);
      endShutdownSpan(disabledSpan, { operation: "noop", phase: "skip" });
      recordShutdownTrace({ operation: "noop", phase: "skip" });

      const captured: ShutdownTraceEvent[] = [];
      setShutdownTraceSink((ev) => {
        captured.push(ev);
      });
      expect(isShutdownTraceEnabled()).toBe(true);
      const enabledSpan = beginShutdownSpan();
      expect(enabledSpan).toBeGreaterThan(0);
      endShutdownSpan(enabledSpan, { operation: "span_test", phase: "done" });
      expect(captured).toHaveLength(1);
      expect(captured[0]).toMatchObject({
        operation: "span_test",
        phase: "done",
      });
      captured.length = 0;
      recordShutdownTrace({
        sessionId: "s-1",
        runId: "r-1",
        requestId: "req-1",
        operation: "shutdown",
        phase: "p1_dispatch",
        durationMs: 12.3456,
        count: 2,
        ok: true,
        detail: "accepted",
      });
      expect(captured).toHaveLength(1);
      expect(captured[0]).toMatchObject({
        pid: process.pid,
        sessionId: "s-1",
        runId: "r-1",
        requestId: "req-1",
        operation: "shutdown",
        phase: "p1_dispatch",
        durationMs: 12.346,
        count: 2,
        ok: true,
        detail: "accepted",
      });
      expect(typeof captured[0]?.tsMonoMs).toBe("number");

      // Throwing sink must never disrupt caller
      setShutdownTraceSink(() => {
        throw new Error("sink boom");
      });
      expect(() => {
        recordShutdownTrace({ operation: "test", phase: "throw" });
      }).not.toThrow();

      // Opt-in file sink writes valid NDJSON lines
      setShutdownTraceSink(null);
      const dir = await mkdtemp(join(tmpdir(), "ipab-trace-unit-"));
      tempDirs.push(dir);
      const tracePath = join(dir, "trace.ndjson");
      process.env.IPAB_INTERNAL_SHUTDOWN_TRACE_FILE = tracePath;
      expect(isShutdownTraceEnabled()).toBe(true);
      recordShutdownTrace({
        operation: "file_test",
        phase: "write",
        durationMs: 1.5,
      });
      const lines = (await readFile(tracePath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        operation: "file_test",
        phase: "write",
        durationMs: 1.5,
      });
    });
  },
);
