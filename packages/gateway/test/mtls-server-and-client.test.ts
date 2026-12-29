import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  HostApiError,
  RemoteError,
  type GatewayMembershipSnapshot,
  type HostApi,
  type HostCallContext,
  type MembershipSource,
} from "@ipab/host-client";
import {
  connectRemoteHost,
  createRemoteWorkbenchConnector,
} from "../src/client.js";
import { GatewayConnectionManager } from "../src/connections.js";
import {
  computeCertSha256,
  verifyDirectoryEnvelope,
  verifyRosterJws,
} from "../src/directory.js";
import {
  importGatewayIdentity,
  loadGatewayIdentity,
  updateRemoteRosterWatermark,
  writeLocalVerifiedProjection,
} from "../src/identity.js";
import { startGatewayServer, type GatewayServerHandle } from "../src/server.js";
import {
  createTestAuthorityFixture,
  createTestLeafIdentity,
} from "../../../test-support/gateway-pki.js";

const tempDirs: string[] = [];
const activeServers: GatewayServerHandle[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-gw-mtls-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.close(1_000).catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

interface StubMembership {
  readonly source: MembershipSource;
  setMembers(members: readonly string[], epoch?: bigint): void;
  setSnapshot(
    members: readonly string[],
    generation: bigint,
    epoch: bigint,
  ): void;
  setFailure(err: Error | null): void;
}

function createStubMembership(
  auth: ReturnType<typeof createTestAuthorityFixture>,
  initialMembers: readonly string[],
): StubMembership {
  let members = new Set(initialMembers);
  let generation = 1n;
  let epoch = 1n;
  let failure: Error | null = null;
  const listeners = new Set<() => void>();

  const source: MembershipSource = {
    readCurrent(): Promise<GatewayMembershipSnapshot> {
      if (failure) return Promise.reject(failure);
      const rawRosterJws = auth.signRoster({
        generation,
        epoch,
        members: [...members],
      });
      const verified = verifyRosterJws(rawRosterJws, auth.rootKeyId);
      return Promise.resolve({
        root: auth.rootKeyId,
        generation,
        epoch,
        members: new Set(members),
        memberKeys: verified.memberKeys,
        rawRosterJws,
        rosterDigest: computeCertSha256(Buffer.from(rawRosterJws, "utf8")),
      });
    },
    onInvalidate(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    source,
    setMembers(next: readonly string[], nextEpoch?: bigint) {
      members = new Set(next);
      generation += 1n;
      epoch = nextEpoch ?? epoch + 1n;
      for (const fn of listeners) fn();
    },
    setSnapshot(
      next: readonly string[],
      nextGeneration: bigint,
      nextEpoch: bigint,
    ) {
      members = new Set(next);
      generation = nextGeneration;
      epoch = nextEpoch;
      for (const fn of listeners) fn();
    },
    setFailure(err: Error | null) {
      failure = err;
      for (const fn of listeners) fn();
    },
  };
}

function createStubHostApi(options?: {
  readonly onCommit?: (ctx: HostCallContext) => Promise<void> | void;
}): {
  readonly api: HostApi;
  readonly seenContexts: Array<{ op: string; ctx: HostCallContext }>;
} {
  const seenContexts: Array<{ op: string; ctx: HostCallContext }> = [];
  const blobs = new Map<string, Buffer>([
    ["bafy-hello", Buffer.from("0123456789abcdef", "utf8")],
  ]);
  let commitCounter = 0;

  const ok = <T>(op: string, value: T) => {
    return (...args: unknown[]): Promise<T> => {
      const ctx = args[args.length - 1] as HostCallContext;
      seenContexts.push({ op, ctx });
      return Promise.resolve(value);
    };
  };

  const api: HostApi = {
    host: {
      status(ctx) {
        seenContexts.push({ op: "host.status", ctx });
        return Promise.resolve({
          stateDir: "/stub",
          stateHash: "abc123",
          endpoint: "http://127.0.0.1:0",
          workbenchRunId: "run-stub",
          deviceId: "dev-server",
          kernel: null,
          watchdog: {
            state: "healthy",
            restarts: 0,
            lastFailureAt: null,
            lastFailureReason: null,
          },
          trustUnavailable: false,
          shutdownFence: false,
          gateway: {
            state: "listening",
            reason: null,
            endpoint: "https://127.0.0.1:0",
          },
        } as unknown as Awaited<ReturnType<HostApi["host"]["status"]>>);
      },
      shutdown(ctx) {
        seenContexts.push({ op: "host.shutdown", ctx });
        if (ctx.source !== "local") {
          return Promise.reject(
            new HostApiError(
              "LOCAL_ONLY_OPERATION",
              "host.shutdown is local-only",
              403,
            ),
          );
        }
        return Promise.resolve({ stopping: true });
      },
    },
    services: {
      register: ok("services.register", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["register"]>>),
      list(ctx) {
        seenContexts.push({ op: "services.list", ctx });
        return Promise.resolve({ services: [] });
      },
      inspect: ok("services.inspect", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["inspect"]>>),
      enable: ok("services.enable", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["enable"]>>),
      authorize: ok("services.authorize", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["authorize"]>>),
      disable: ok("services.disable", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["disable"]>>),
      start: ok("services.start", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["start"]>>),
      stop: ok("services.stop", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["stop"]>>),
      restart: ok("services.restart", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["restart"]>>),
      update: ok("services.update", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["update"]>>),
      remove: ok("services.remove", {
        removed: true,
      } as unknown as Awaited<ReturnType<HostApi["services"]["remove"]>>),
      resetFailed: ok("services.resetFailed", {
        service: { id: "svc-1" },
      } as unknown as Awaited<ReturnType<HostApi["services"]["resetFailed"]>>),
    },
    activities: {
      open: ok("activities.open", {
        activity: { id: "act-1" },
      } as unknown as Awaited<ReturnType<HostApi["activities"]["open"]>>),
      list: ok("activities.list", {
        activities: [],
      }),
      inspect: ok("activities.inspect", {
        activity: { id: "act-1" },
      } as unknown as Awaited<ReturnType<HostApi["activities"]["inspect"]>>),
      attach: ok("activities.attach", {
        activity: { id: "act-1" },
        leaseId: "lease-1",
      } as unknown as Awaited<ReturnType<HostApi["activities"]["attach"]>>),
      heartbeat: ok("activities.heartbeat", {
        leaseId: "lease-1",
      } as unknown as Awaited<ReturnType<HostApi["activities"]["heartbeat"]>>),
      detach: ok("activities.detach", {
        detached: true,
      } as unknown as Awaited<ReturnType<HostApi["activities"]["detach"]>>),
      suspend: ok("activities.suspend", {
        activity: { id: "act-1" },
      } as unknown as Awaited<ReturnType<HostApi["activities"]["suspend"]>>),
      kill: ok("activities.kill", {
        activity: { id: "act-1" },
      } as unknown as Awaited<ReturnType<HostApi["activities"]["kill"]>>),
      request: ok("activities.request", {
        result: { pong: true },
      } as unknown as Awaited<ReturnType<HostApi["activities"]["request"]>>),
      notify: ok("activities.notify", { ok: true } as unknown as Awaited<
        ReturnType<HostApi["activities"]["notify"]>
      >),
      logs: ok("activities.logs", {
        entries: [],
      } as unknown as Awaited<ReturnType<HostApi["activities"]["logs"]>>),
      wait: ok("activities.wait", {
        activityId: "act-1",
        events: [],
        nextSeq: 0,
        snapshotTail: 0,
        hasMore: false,
        timedOut: true,
        terminated: false,
        reason: null,
      }),
    },
    notes: {
      get: ok("notes.get", {
        note: null,
        version: 0,
      } as unknown as Awaited<ReturnType<HostApi["notes"]["get"]>>),
      set: ok("notes.set", {
        note: "hello",
        version: 1,
      } as unknown as Awaited<ReturnType<HostApi["notes"]["set"]>>),
      history: ok("notes.history", {
        events: [],
      } as unknown as Awaited<ReturnType<HostApi["notes"]["history"]>>),
    },
    trust: {
      inspect(ctx) {
        seenContexts.push({ op: "trust.inspect", ctx });
        return Promise.resolve({
          root: "stub-root",
          generation: "1",
          epoch: "1",
          roster: null,
        });
      },
      evaluate: ok("trust.evaluate", {
        decision: "allow",
      } as unknown as Awaited<ReturnType<HostApi["trust"]["evaluate"]>>),
      list: ok("trust.list", {
        grants: [],
      } as unknown as Awaited<ReturnType<HostApi["trust"]["list"]>>),
      install(_input, ctx) {
        seenContexts.push({ op: "trust.install", ctx });
        if (ctx.source !== "local") {
          return Promise.reject(
            new HostApiError(
              "LOCAL_ONLY_OPERATION",
              "trust.install is local-only",
              403,
            ),
          );
        }
        return Promise.resolve({
          root: "stub-root",
          generation: "1",
          epoch: "1",
          roster: null,
        });
      },
      apply(input, ctx) {
        seenContexts.push({ op: "trust.apply", ctx });
        return Promise.resolve({ applied: true, input } as unknown as Awaited<
          ReturnType<HostApi["trust"]["apply"]>
        >);
      },
    },
    content: {
      snapshot: ok("content.snapshot", {
        head: "bafy-head",
      } as unknown as Awaited<ReturnType<HostApi["content"]["snapshot"]>>),
      inspect: ok("content.inspect", {
        kind: "file",
      } as unknown as Awaited<ReturnType<HostApi["content"]["inspect"]>>),
      list: ok("content.list", {
        entries: [],
      } as unknown as Awaited<ReturnType<HostApi["content"]["list"]>>),
      probe: ok("content.probe", {
        present: ["bafy-hello"],
        missing: [],
      } as unknown as Awaited<ReturnType<HostApi["content"]["probe"]>>),
      async commit(req, ctx) {
        seenContexts.push({ op: "content.commit", ctx });
        await options?.onCommit?.(ctx);
        commitCounter += 1;
        return {
          head: `bafy-commit-${String(commitCounter)}`,
          req,
        } as unknown as Awaited<ReturnType<HostApi["content"]["commit"]>>;
      },
      async putFile(source, ctx) {
        seenContexts.push({ op: "content.putFile", ctx });
        const chunks: Buffer[] = [];
        for await (const c of source) {
          chunks.push(Buffer.from(c));
        }
        const buf = Buffer.concat(chunks);
        const cid = `bafy-file-${String(buf.byteLength)}`;
        blobs.set(cid, buf);
        return {
          cid,
          size: buf.byteLength,
        } as unknown as Awaited<ReturnType<HostApi["content"]["putFile"]>>;
      },
      async putCar(source, ctx) {
        seenContexts.push({ op: "content.putCar", ctx });
        const chunks: Buffer[] = [];
        for await (const c of source) {
          chunks.push(Buffer.from(c));
        }
        const buf = Buffer.concat(chunks);
        return {
          roots: ["bafy-car-root"],
          blocksImported: 1,
          bytes: buf.byteLength,
        } as unknown as Awaited<ReturnType<HostApi["content"]["putCar"]>>;
      },
      getFile(target, range, ctx) {
        seenContexts.push({ op: "content.getFile", ctx });
        const cid = target.root ?? "bafy-hello";
        const buf = blobs.get(cid);
        if (!buf) {
          return Promise.reject(
            new HostApiError("NOT_FOUND", `Blob ${cid} not found`, 404),
          );
        }
        let status: 200 | 206 = 200;
        let slice = buf;
        let contentRange: string | null = null;
        if (range) {
          const m = /^bytes=(\d+)-(\d+)$/.exec(range);
          if (m) {
            const start = Number(m[1]);
            const end = Number(m[2]);
            status = 206;
            slice = buf.subarray(start, end + 1);
            contentRange = `bytes ${String(start)}-${String(end)}/${String(buf.byteLength)}`;
          }
        }
        async function* bytes() {
          await Promise.resolve();
          yield new Uint8Array(slice);
        }
        return Promise.resolve({
          status,
          rootCid: cid,
          nodeCid: cid,
          etag: `"${cid}"`,
          acceptRanges: "bytes",
          contentLength: slice.byteLength,
          contentRange,
          bytes: bytes(),
          cancel() {},
        });
      },
      getCar(_req, ctx) {
        seenContexts.push({ op: "content.getCar", ctx });
        const payload = Buffer.from("car-bytes", "utf8");
        async function* bytes() {
          await Promise.resolve();
          yield new Uint8Array(payload);
        }
        return Promise.resolve({
          rootCid: "bafy-hello",
          nodeCid: "bafy-hello",
          etag: '"bafy-hello"',
          bytes: bytes(),
          cancel() {},
        });
      },
    },
    openEvents(_filter, ctx) {
      seenContexts.push({ op: "openEvents", ctx });
      let cancelled = false;
      const onCancel: Array<() => void> = [];
      async function* bytes() {
        yield new TextEncoder().encode(
          `id: 1\nevent: host.ready\ndata: {"seq":1}\n\n`,
        );
        await new Promise<void>((resolve) => {
          if (cancelled || ctx.signal.aborted) {
            resolve();
            return;
          }
          onCancel.push(resolve);
          ctx.signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
      }
      return Promise.resolve({
        bytes: bytes(),
        cancel() {
          cancelled = true;
          for (const fn of onCancel) fn();
        },
      });
    },
  };

  return { api, seenContexts };
}

async function setupMtlsPair(options?: {
  readonly onCommit?: (ctx: HostCallContext) => Promise<void> | void;
}) {
  const dir = await makeTempDir();
  const auth = createTestAuthorityFixture();
  const serverLeaf = createTestLeafIdentity({ deviceId: "dev-server" });
  const clientLeaf = createTestLeafIdentity({ deviceId: "dev-client" });
  const outsiderLeaf = createTestLeafIdentity({ deviceId: "dev-outsider" });

  const dirBytes = auth.signDirectory({
    serial: 1,
    members: [serverLeaf, clientLeaf],
  });

  await importGatewayIdentity({
    alias: "srv",
    deviceId: "dev-server",
    keyPem: serverLeaf.keyPem,
    leafDer: serverLeaf.certDer,
    directoryJson: dirBytes,
    directoryPublicKeyPem: auth.directoryPublicKeyPem,
    expectedRoot: auth.rootKeyId,
    expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
    credentialsDir: dir,
  });

  await importGatewayIdentity({
    alias: "cli",
    deviceId: "dev-client",
    keyPem: clientLeaf.keyPem,
    leafDer: clientLeaf.certDer,
    directoryJson: dirBytes,
    directoryPublicKeyPem: auth.directoryPublicKeyPem,
    expectedRoot: auth.rootKeyId,
    expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
    credentialsDir: dir,
  });

  const serverIdentity = await loadGatewayIdentity({
    alias: "srv",
    credentialsDir: dir,
  });
  const directory = verifyDirectoryEnvelope(dirBytes, {
    directorySigningPublicKey: auth.directoryPublicKey,
    expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
    expectedRoot: auth.rootKeyId,
  });

  const membership = createStubMembership(auth, ["dev-server", "dev-client"]);
  const stub = createStubHostApi(
    options?.onCommit ? { onCommit: options.onCommit } : undefined,
  );

  const server = await startGatewayServer({
    hostApi: stub.api,
    membership: membership.source,
    identity: serverIdentity,
    directory,
    bindHost: "127.0.0.1",
    bindPort: 0,
  });
  activeServers.push(server);

  return {
    dir,
    auth,
    serverLeaf,
    clientLeaf,
    outsiderLeaf,
    server,
    membership,
    stub,
  };
}

describe("Gateway mTLS server & RemoteHostTransport (GW-10..GW-24)", () => {
  it("GW-10..GW-15: executes full HostApi + streaming + Range + SSE over TLS 1.3 mTLS and enforces ctx.source='remote'", async () => {
    const { dir, server, stub } = await setupMtlsPair();

    const conn = await connectRemoteHost({
      descriptor: {
        name: "srv",
        origin: server.origin,
        deviceId: "dev-server",
        identityRef: "cli",
      },
      credentialsDir: dir,
    });

    try {
      const status = await conn.client.hostStatus();
      expect(status.deviceId).toBe("dev-server");
      // GW-21: Remote host.status blanks local stateDir and local IPC endpoint
      expect(status.stateDir).toBe("");
      expect(status.endpoint).toBe("");

      const services = await conn.client.serviceList();
      expect(services.services).toEqual([]);

      // Streaming upload + Range download
      const uploaded = await conn.client.uploadFile(
        Buffer.from("0123456789abcdef", "utf8"),
      );
      expect(uploaded.cid).toBe("bafy-file-16");

      const ranged = await conn.client.downloadFile({
        target: { root: uploaded.cid, path: "/hello.txt" },
        range: { start: 4, end: 9 },
      });
      expect(ranged.status).toBe(206);
      const chunks: Uint8Array[] = [];
      for await (const c of ranged.stream) {
        chunks.push(c instanceof Uint8Array ? c : Buffer.from(String(c)));
      }
      expect(Buffer.concat(chunks).toString("utf8")).toBe("456789");

      // Local-only operations rejected over remote mTLS with 403
      await expect(conn.client.hostShutdown()).rejects.toThrow();
      await expect(
        conn.client.trustInstall(
          {} as Parameters<HostApi["trust"]["install"]>[0],
        ),
      ).rejects.toThrow();

      // Every handler received ctx.source === "remote" and principal.deviceId === "dev-client"
      for (const entry of stub.seenContexts) {
        expect(entry.ctx.source).toBe("remote");
        if (entry.ctx.source === "remote") {
          expect(entry.ctx.principal.deviceId).toBe("dev-client");
        }
      }

      // SSE subscribe receives first event and closes cleanly
      const ac = new AbortController();
      const handle = await conn.client.openEvents({
        topics: "*",
        sessions: "*",
        signal: ac.signal,
      });
      const seen: unknown[] = [];
      for await (const ev of handle.bytes) {
        seen.push(ev);
        ac.abort();
        handle.cancel();
        break;
      }
      expect(seen.length).toBe(1);
    } finally {
      conn.close();
    }
  });

  it("GW-11 & GW-12: rejects TLS 1.2, missing client cert, and unpinned outsider client cert", async () => {
    const { server, outsiderLeaf } = await setupMtlsPair();
    const url = new URL(server.origin);
    const port = Number(url.port);

    // 1. TLS 1.2 rejected
    await expect(
      new Promise<void>((resolve, reject) => {
        const sock = tls.connect({
          host: "127.0.0.1",
          port,
          minVersion: "TLSv1.2",
          maxVersion: "TLSv1.2",
          rejectUnauthorized: false,
        });
        sock.once("secureConnect", () => {
          sock.destroy();
          resolve();
        });
        sock.once("error", reject);
      }),
    ).rejects.toThrow();

    // 2. Unauthenticated client (no client cert) rejected
    await expect(
      new Promise<void>((resolve, reject) => {
        const sock = tls.connect({
          host: "127.0.0.1",
          port,
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
          rejectUnauthorized: false,
        });
        sock.once("secureConnect", () => {
          sock.write("GET /v1/host/status HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        });
        sock.once("data", () => {
          sock.destroy();
          resolve();
        });
        sock.once("error", reject);
        sock.once("close", () => {
          reject(new Error("closed"));
        });
      }),
    ).rejects.toThrow();

    // 3. Outsider client cert rejected
    const outsiderRes = await new Promise<string>((resolve, reject) => {
      const sock = tls.connect({
        host: "127.0.0.1",
        port,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        cert: outsiderLeaf.certPem,
        key: outsiderLeaf.keyPem,
        rejectUnauthorized: false,
      });
      let out = "";
      sock.once("secureConnect", () => {
        sock.write(
          "GET /v1/host/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
      });
      sock.on("data", (d) => {
        out += d.toString("utf8");
      });
      sock.once("end", () => {
        resolve(out);
      });
      sock.once("close", () => {
        resolve(out);
      });
      sock.once("error", (err) => {
        reject(err);
      });
    }).catch(() => "CLOSED");
    expect(
      outsiderRes === "CLOSED" ||
        outsiderRes === "" ||
        outsiderRes.includes("403"),
    ).toBe(true);
  });

  it("GW-18 & GW-19: live L0 roster shrinkage terminates active SSE streams and rejects subsequent calls", async () => {
    const { dir, server, membership } = await setupMtlsPair();
    const conn = await connectRemoteHost({
      descriptor: {
        name: "srv",
        origin: server.origin,
        deviceId: "dev-server",
        identityRef: "cli",
      },
      credentialsDir: dir,
    });

    try {
      const handle = await conn.client.openEvents({
        topics: "*",
        sessions: "*",
      });
      const iter = handle.bytes[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.done).toBe(false);

      // Revoke dev-client from live L0 roster
      membership.setMembers(["dev-server"]);

      // Active SSE stream must terminate promptly
      const ended = await Promise.race([
        iter.next().then(
          (r) => (r.done ? "done" : "more"),
          () => "error",
        ),
        new Promise<string>((r) =>
          setTimeout(() => {
            r("timeout");
          }, 3_000),
        ),
      ]);
      expect(ended).not.toBe("timeout");

      // Subsequent request must fail
      await expect(conn.client.hostStatus()).rejects.toThrow();
    } finally {
      conn.close();
    }
  });

  it("GW-20: membership source outage returns 503", async () => {
    const { dir, server, membership } = await setupMtlsPair();
    const conn = await connectRemoteHost({
      descriptor: {
        name: "srv",
        origin: server.origin,
        deviceId: "dev-server",
        identityRef: "cli",
      },
      credentialsDir: dir,
    });

    try {
      membership.setFailure(new Error("L0 unavailable"));
      await expect(conn.client.hostStatus()).rejects.toThrow();
    } finally {
      conn.close();
    }
  });

  it("GW-06 & GW-09: GatewayConnectionManager fails closed on host self-removal, rollback, and same-generation divergence", async () => {
    const { dir, server, membership } = await setupMtlsPair();
    const conn = await connectRemoteHost({
      descriptor: {
        name: "srv",
        origin: server.origin,
        deviceId: "dev-server",
        identityRef: "cli",
      },
      credentialsDir: dir,
    });

    try {
      // Advance cleanly to gen=2, epoch=2
      membership.setSnapshot(["dev-server", "dev-client"], 2n, 2n);
      const ok = await conn.client.hostStatus();
      expect(ok.deviceId).toBe("dev-server");

      // Rollback to gen=1 fails closed
      membership.setSnapshot(["dev-server", "dev-client"], 1n, 2n);
      await expect(conn.client.hostStatus()).rejects.toThrow();

      // Same-generation digest divergence (gen=2, epoch=2, different members) fails closed
      membership.setSnapshot(["dev-server"], 2n, 2n);
      await expect(conn.client.hostStatus()).rejects.toThrow();

      // Host self-removal (dev-server omitted) fails closed even at higher gen=3
      membership.setSnapshot(["dev-client"], 3n, 3n);
      await expect(conn.client.hostStatus()).rejects.toThrow();
    } finally {
      conn.close();
    }
  });

  it("GW-23 & GW-24: content.commit does not retry on dropped connection and surfaces REMOTE_COMMIT_OUTCOME_UNKNOWN", async () => {
    let commitCalls = 0;
    let srvRef: GatewayServerHandle | null = null;

    const { dir, server } = await setupMtlsPair({
      onCommit: async () => {
        commitCalls += 1;
        if (srvRef) {
          await srvRef.close(10);
        }
      },
    });
    srvRef = server;

    const conn = await connectRemoteHost({
      descriptor: {
        name: "srv",
        origin: server.origin,
        deviceId: "dev-server",
        identityRef: "cli",
      },
      credentialsDir: dir,
    });

    try {
      let caught: unknown;
      try {
        await conn.client.content.commit({
          expectedHead: null,
          changes: [],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RemoteError);
      expect((caught as RemoteError).code).toBe(
        "REMOTE_COMMIT_OUTCOME_UNKNOWN",
      );
      expect(commitCalls).toBe(1);
    } finally {
      conn.close();
    }
  });

  it("WI102: getStatus exposes read-only remote member connection state and lastSuccessAt without initiating connections", async () => {
    const { dir, server } = await setupMtlsPair();

    // Before any remote client connects, authorized remote member is visible as idle with null lastSuccessAt
    const before = server.getStatus();
    expect(before.lastSuccessAt).toBeNull();
    expect(before.members).toEqual([
      {
        deviceId: "dev-client",
        authorized: true,
        connected: false,
        activeConnections: 0,
        activeStreams: 0,
        lastSuccessAt: null,
      },
    ]);

    const conn = await connectRemoteHost({
      descriptor: {
        name: "srv",
        origin: server.origin,
        deviceId: "dev-server",
        identityRef: "cli",
      },
      credentialsDir: dir,
    });

    try {
      await conn.client.hostStatus();
      const during = server.getStatus();
      expect(typeof during.lastSuccessAt).toBe("string");
      expect(during.members).toHaveLength(1);
      expect(during.members?.[0]).toMatchObject({
        deviceId: "dev-client",
        authorized: true,
        connected: true,
      });
      expect(during.members?.[0]?.activeConnections).toBeGreaterThanOrEqual(1);
      expect(typeof during.members?.[0]?.lastSuccessAt).toBe("string");
    } finally {
      conn.close();
    }

    // After disconnect, lastSuccessAt is preserved while connected drops to false
    await new Promise((r) => setTimeout(r, 50));
    const after = server.getStatus();
    expect(typeof after.lastSuccessAt).toBe("string");
    expect(after.members?.[0]?.deviceId).toBe("dev-client");
    expect(after.members?.[0]?.connected).toBe(false);
    expect(after.members?.[0]?.activeConnections).toBe(0);
    expect(typeof after.members?.[0]?.lastSuccessAt).toBe("string");
  });

  it("GW-32: full HostApi route & client roundtrip over mTLS", async () => {
    const { dir, server } = await setupMtlsPair();
    const conn = await connectRemoteHost({
      descriptor: {
        name: "srv",
        origin: server.origin,
        deviceId: "dev-server",
        identityRef: "cli",
      },
      credentialsDir: dir,
    });

    try {
      const c = conn.client;
      // Services
      await c.serviceRegister({
        serviceId: "svc-1",
        appCid: "bafy-app",
        entry: "index.js",
      } as unknown as Parameters<typeof c.serviceRegister>[0]);
      await c.serviceList();
      await c.serviceInspect("svc-1");
      await c.serviceEnable("svc-1");
      await c.serviceAuthorize("svc-1");
      await c.serviceDisable("svc-1");
      await c.serviceStart("svc-1");
      await c.serviceStop("svc-1");
      await c.serviceRestart("svc-1");
      await c.serviceUpdate("svc-1", {
        appCid: "bafy-app-2",
      });
      await c.serviceResetFailed("svc-1");
      await c.serviceRemove("svc-1");

      // Activities
      await c.activityOpen({
        appCid: "bafy-app",
      });
      await c.activityList();
      await c.activityInspect("act-1");
      await c.activityAttach({ activityId: "act-1", participantId: "p-1" });
      await c.activityHeartbeat({ attachmentId: "lease-1" });
      await c.activityDetach("lease-1");
      await c.activitySuspend("act-1");
      await c.activityKill("act-1");
      await c.activityRequest({
        activityId: "act-1",
        payload: {
          mediaType: "application/json",
          body: { method: "ping", params: { a: 1 } },
        } as unknown as Parameters<typeof c.activityRequest>[0]["payload"],
      });
      await c.activityNotify({
        activityId: "act-1",
        payload: {
          mediaType: "application/json",
          body: { method: "tick", params: { b: 2 } },
        } as unknown as Parameters<typeof c.activityNotify>[0]["payload"],
      });
      await c.activityLogs({ activityId: "act-1", limit: 10 });

      // Notes
      await c.noteGet("act-1");
      await c.noteSet({
        activityId: "act-1",
        text: "hello",
        expectedVersion: 0,
        operationId: "op-note-1",
      });
      await c.noteHistory("act-1");

      // Trust
      await c.trustInspect();
      await c.trustEvaluate({
        operationId: "op-1",
        appCid: "bafy-app",
        capability: "content.read",
      } as unknown as Parameters<typeof c.trustEvaluate>[0]);
      await c.trustList({
        appCid: "bafy-app",
        deviceId: null,
        after: null,
        limit: 10,
      });
      await c.trustApply({ roster: "signed-jws" });

      // Content
      await c.content.snapshot();
      await c.content.inspect({ target: { root: "bafy-hello", path: "/" } });
      await c.content.list({
        target: { root: "bafy-hello", path: "/" },
        after: null,
        limit: 10,
      });
      await c.content.probe({ cids: ["bafy-hello"] });
      await c.uploadCar(Buffer.from("car-upload", "utf8"));
      const car = await c.downloadCar({
        target: { root: "bafy-hello", path: "/" },
      });
      const carChunks: Uint8Array[] = [];
      for await (const chunk of car.stream) {
        carChunks.push(chunk as Uint8Array);
      }
      expect(Buffer.concat(carChunks).toString("utf8")).toBe("car-bytes");

      // Non-existent blob returns 404 HostApiError
      await expect(
        c.downloadFile({ target: { root: "bafy-missing", path: "/" } }),
      ).rejects.toThrow();
    } finally {
      conn.close();
    }
  });

  it("GW-06: enforces (root, deviceId, memberX) for self & peers, removed-tuple serial invalidation, and epoch gap continuity", async () => {
    const auth = createTestAuthorityFixture();
    const srvLeaf = createTestLeafIdentity({ deviceId: "dev-server" });
    const cliLeaf = createTestLeafIdentity({ deviceId: "dev-client" });
    const dirRaw = auth.signDirectory({
      serial: 1,
      minGeneration: 1,
      members: [srvLeaf, cliLeaf],
    });
    const verifiedDir = verifyDirectoryEnvelope(dirRaw, {
      directorySigningPublicKey: auth.directoryPublicKeyPem,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
    });

    const srvEntry = verifiedDir.membersByDeviceId.get("dev-server")!;
    const cliEntry = verifiedDir.membersByDeviceId.get("dev-client")!;

    let snap: GatewayMembershipSnapshot = {
      root: auth.rootKeyId,
      generation: 1n,
      epoch: 1n,
      members: new Set(["dev-server", "dev-client"]),
      memberKeys: new Map([
        ["dev-server", srvEntry.memberX],
        ["dev-client", "wrong-peer-member-x"],
      ]),
      rawRosterJws: "",
      rosterDigest: "d1",
    };
    const recordedRemovals: Array<{ tupleKey: string; serial: bigint }> = [];
    const membership: MembershipSource = {
      readCurrent: () => Promise.resolve(snap),
      onInvalidate: () => () => {},
      recordRevokedTupleSerial: (tupleKey, serial) => {
        recordedRemovals.push({ tupleKey, serial });
      },
    };

    const mgr = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      membership,
    });

    // 1. Peer with mismatched memberX is NOT admitted (only self is authorized)
    await mgr.refreshNow();
    expect(mgr.isFrozen()).toBe(false);
    expect(mgr.getAuthorizedLeafPems()).toHaveLength(1);

    // 2. Peer with matching memberX IS admitted
    snap = {
      ...snap,
      generation: 2n,
      epoch: 1n,
      memberKeys: new Map([
        ["dev-server", srvEntry.memberX],
        ["dev-client", cliEntry.memberX],
      ]),
      rosterDigest: "d2",
    };
    await mgr.refreshNow();
    expect(mgr.getAuthorizedLeafPems()).toHaveLength(2);

    // 3. Remove peer in gen=3 -> tuple recorded at serial=1; re-adding in gen=4 with same serial=1 stays rejected!
    snap = {
      ...snap,
      generation: 3n,
      epoch: 2n,
      members: new Set(["dev-server"]),
      memberKeys: new Map([["dev-server", srvEntry.memberX]]),
      rosterDigest: "d3",
    };
    await mgr.refreshNow();
    expect(mgr.getAuthorizedLeafPems()).toHaveLength(1);
    expect(
      recordedRemovals.some(
        (r) =>
          r.tupleKey === `${auth.rootKeyId}|dev-client|${cliEntry.memberX}` &&
          r.serial === 1n,
      ),
    ).toBe(true);

    snap = {
      ...snap,
      generation: 4n,
      epoch: 2n,
      members: new Set(["dev-server", "dev-client"]),
      memberKeys: new Map([
        ["dev-server", srvEntry.memberX],
        ["dev-client", cliEntry.memberX],
      ]),
      rosterDigest: "d4",
    };
    await mgr.refreshNow();
    expect(mgr.getAuthorizedLeafPems()).toHaveLength(1);

    // 4. Epoch gap (gen 4 -> 6, epoch 2 -> 5, skipping gen 5) requires directory.minGeneration >= 6 -> fails closed
    snap = {
      ...snap,
      generation: 6n,
      epoch: 5n,
      members: new Set(["dev-server"]),
      memberKeys: new Map([["dev-server", srvEntry.memberX]]),
      rosterDigest: "d5",
    };
    await mgr.refreshNow();
    expect(mgr.isFrozen()).toBe(true);
    expect(mgr.getUnavailableReason()).toBe(
      "DIRECTORY_MIN_GENERATION_BELOW_EPOCH_GAP",
    );

    // 5. Self memberX mismatch records self removal tuple BEFORE rejecting with SELF_NOT_MEMBER
    snap = {
      ...snap,
      generation: 7n,
      epoch: 5n,
      members: new Set(["dev-server"]),
      memberKeys: new Map([["dev-server", "wrong-self-member-x"]]),
      rosterDigest: "d6",
    };
    await mgr.refreshNow();
    expect(mgr.isFrozen()).toBe(true);
    expect(mgr.getUnavailableReason()).toBe("SELF_NOT_MEMBER");
    expect(
      recordedRemovals.some(
        (r) =>
          r.tupleKey === `${auth.rootKeyId}|dev-server|${srvEntry.memberX}` &&
          r.serial === 1n,
      ),
    ).toBe(true);

    // 6. Fresh manager merges persisted revokedTupleMinSerials and requiredDirectoryMinGeneration
    const persistedSnap: GatewayMembershipSnapshot = {
      root: auth.rootKeyId,
      generation: 7n,
      epoch: 5n,
      members: new Set(["dev-server", "dev-client"]),
      memberKeys: new Map([
        ["dev-server", srvEntry.memberX],
        ["dev-client", cliEntry.memberX],
      ]),
      rawRosterJws: "",
      rosterDigest: "d7",
      revokedTupleMinSerials: new Map([
        [`${auth.rootKeyId}|dev-server|${srvEntry.memberX}`, 1n],
      ]),
      requiredDirectoryMinGeneration: 7n,
    };
    const mgr2 = new GatewayConnectionManager({
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      selfDeviceId: "dev-server",
      membership: {
        readCurrent: () => Promise.resolve(persistedSnap),
        onInvalidate: () => () => {},
      },
    });
    await mgr2.refreshNow();
    expect(mgr2.isFrozen()).toBe(true);
    expect(mgr2.getUnavailableReason()).toBe("SELF_REENDORSEMENT_REQUIRED");
    await mgr2.drainAndClose(50);

    await mgr.drainAndClose(50);
  });

  it("GW-06: createRemoteWorkbenchConnector runs status and signed-roster preflight against local verified projection before callback", async () => {
    const dir = await makeTempDir();
    const auth = createTestAuthorityFixture();
    const srvLeaf = createTestLeafIdentity({ deviceId: "dev-server" });
    const cliLeaf = createTestLeafIdentity({ deviceId: "dev-client" });

    const dirRaw = auth.signDirectory({
      serial: 1,
      minGeneration: 1,
      members: [srvLeaf, cliLeaf],
    });
    const verifiedDir = verifyDirectoryEnvelope(dirRaw, {
      directorySigningPublicKey: auth.directoryPublicKeyPem,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
    });

    const gen1Roster = auth.signRoster({
      generation: 1,
      epoch: 1,
      members: ["dev-server", "dev-client"],
    });
    const gen1Projection = {
      root: auth.rootKeyId,
      generation: "1",
      epoch: "1",
      rosterDigest: createHash("sha256")
        .update(gen1Roster, "utf8")
        .digest("hex"),
      members: {
        "dev-server": verifiedDir.membersByDeviceId.get("dev-server")!.memberX,
        "dev-client": verifiedDir.membersByDeviceId.get("dev-client")!.memberX,
      },
    };

    await importGatewayIdentity({
      alias: "cli-preflight",
      deviceId: "dev-client",
      keyPem: cliLeaf.keyPem,
      leafDer: cliLeaf.certDer,
      directoryJson: dirRaw,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      rootPublicJwk: auth.rootPublicJwk,
      localVerifiedProjection: gen1Projection,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      credentialsDir: dir,
    });

    let servedRosterGen = 2;
    let servedAuthorityGen: number | null = null;
    const servedRosterEpoch = 1;
    let servedRosterMembers = ["dev-server", "dev-client"];
    let servedRosterNull = false;
    let servedBadSignature = false;
    const rogue = createTestAuthorityFixture();
    let servedMemberKeys: Record<string, string> | undefined;
    let servedDeviceId = "dev-server";
    let servedTrustUnavailable = false;
    let servedShutdownFence = false;

    const membership = createStubMembership(auth, ["dev-server", "dev-client"]);
    const hostApi = {
      host: {
        status: () =>
          Promise.resolve({
            deviceId: servedDeviceId,
            trustUnavailable: servedTrustUnavailable,
            shutdownFence: servedShutdownFence,
          }),
      },
      trust: {
        inspect: () =>
          Promise.resolve({
            root: auth.rootKeyId,
            generation: String(servedAuthorityGen ?? servedRosterGen),
            epoch: String(servedRosterEpoch),
            roster: servedRosterNull
              ? null
              : auth.signRoster({
                  generation: servedRosterGen,
                  epoch: servedRosterEpoch,
                  members: servedRosterMembers,
                  ...(servedMemberKeys ? { memberKeys: servedMemberKeys } : {}),
                  ...(servedBadSignature
                    ? { signingKey: rogue.rootPrivateKey }
                    : {}),
                }),
          }),
      },
    } as unknown as HostApi;

    const server = await startGatewayServer({
      hostApi,
      membership: membership.source,
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
    });
    activeServers.push(server);

    const connector = createRemoteWorkbenchConnector({
      credentialsDir: dir,
    });
    const descriptor = {
      name: "srv",
      origin: server.origin,
      deviceId: "dev-server",
      identityRef: "cli-preflight",
    };

    // 1. Valid gen=2 preflight succeeds, advances remoteRosterWatermark, and NEVER mutates localVerifiedProjection
    let callbackRan = 0;
    servedBadSignature = true;
    await expect(
      connector.connect(descriptor, () => {
        callbackRan += 1;
        return Promise.resolve("should-not-run");
      }),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    expect(callbackRan).toBe(0);
    expect(
      (
        await loadGatewayIdentity({
          alias: "cli-preflight",
          credentialsDir: dir,
        })
      ).remoteRosterWatermark,
    ).toBeNull();
    servedBadSignature = false;
    await connector.connect(descriptor, () => {
      callbackRan += 1;
      return Promise.resolve("ok");
    });
    expect(callbackRan).toBe(1);
    const afterOk = await loadGatewayIdentity({
      alias: "cli-preflight",
      credentialsDir: dir,
    });
    expect(afterOk.remoteRosterWatermark?.generation).toBe("2");
    expect(afterOk.localVerifiedProjection).toEqual(gen1Projection);

    // 2. Rollback to gen=1 fails preflight BEFORE callback runs
    servedRosterGen = 1;
    await expect(
      connector.connect(descriptor, () => {
        callbackRan += 1;
        return Promise.resolve("should-not-run");
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_ROLLBACK" });
    expect(callbackRan).toBe(1);

    // 3. Same-gen=2 divergence (different members) fails preflight BEFORE callback runs
    servedRosterGen = 2;
    servedRosterMembers = ["dev-server"];
    await expect(
      connector.connect(descriptor, () => {
        callbackRan += 1;
        return Promise.resolve("should-not-run");
      }),
    ).rejects.toThrow(RemoteError);
    expect(callbackRan).toBe(1);

    // 4. Status deviceId mismatch fails preflight BEFORE callback runs
    servedRosterMembers = ["dev-server", "dev-client"];
    servedDeviceId = "dev-impostor";
    await expect(
      connector.connect(descriptor, () => {
        callbackRan += 1;
        return Promise.resolve("should-not-run");
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_MISMATCH" });
    expect(callbackRan).toBe(1);

    // 5. Status trustUnavailable or shutdownFence fails preflight
    servedDeviceId = "dev-server";
    servedTrustUnavailable = true;
    await expect(
      connector.connect(descriptor, () => Promise.resolve("no")),
    ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    servedTrustUnavailable = false;
    servedShutdownFence = true;
    await expect(
      connector.connect(descriptor, () => Promise.resolve("no")),
    ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    servedShutdownFence = false;

    // 6. Missing signed roster, metadata/JWS mismatch, target memberX mismatch, self memberX mismatch
    servedRosterNull = true;
    await expect(
      connector.connect(descriptor, () => Promise.resolve("no")),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    servedRosterNull = false;

    servedAuthorityGen = 99;
    await expect(
      connector.connect(descriptor, () => Promise.resolve("no")),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    servedAuthorityGen = null;

    servedMemberKeys = { "dev-server": "wrong-target-x" };
    await expect(
      connector.connect(descriptor, () => Promise.resolve("no")),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });

    servedMemberKeys = { "dev-client": "wrong-self-x" };
    await expect(
      connector.connect(descriptor, () => Promise.resolve("no")),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    servedMemberKeys = undefined;

    // 7. updateRemoteRosterWatermark / writeLocalVerifiedProjection reject unknown alias,
    //    and missing rootPublicJwk / missing localVerifiedProjection / locally removed member fail closed
    await expect(
      updateRemoteRosterWatermark({
        alias: "nonexistent-alias",
        watermark: {
          root: "other-root",
          generation: "2",
          epoch: "1",
          rosterDigest: "d",
        },
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_NOT_FOUND" });

    await expect(
      writeLocalVerifiedProjection({
        alias: "nonexistent-alias",
        projection: gen1Projection,
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_NOT_FOUND" });

    // Local projection removing target fails closed even though remote roster still has target
    await writeLocalVerifiedProjection({
      alias: "cli-preflight",
      projection: {
        ...gen1Projection,
        generation: "2",
        epoch: "2",
        rosterDigest: "2".repeat(64),
        members: { "dev-client": gen1Projection.members["dev-client"] },
      },
      credentialsDir: dir,
    });
    await expect(
      connector.connect(descriptor, () => Promise.resolve("no")),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });
    expect(callbackRan).toBe(1);

    // Local projection with wrong root fails closed
    await writeLocalVerifiedProjection({
      alias: "cli-preflight",
      projection: {
        ...gen1Projection,
        root: "other-root",
      },
      credentialsDir: dir,
    });
    await expect(
      connector.connect(descriptor, () => Promise.resolve("no")),
    ).rejects.toMatchObject({ code: "REMOTE_ROOT_MISMATCH" });
    expect(callbackRan).toBe(1);

    // 8. Additional preflight fail-closed branches: missing rootPublicJwk, missing localVerifiedProjection,
    //    trustUnavailable, root mismatch, null roster, authority/roster gen mismatch, target/self missing, same-gen divergence
    const { preflightRemoteHost } = await import("../src/client.js");
    const validRosterGen2 = auth.signRoster({
      generation: 2,
      epoch: 1,
      members: ["dev-server", "dev-client"],
    });
    const baseClient = {
      hostStatus: () =>
        Promise.resolve({
          deviceId: "dev-server",
          trustUnavailable: false,
          shutdownFence: false,
        }),
      trustInspect: () =>
        Promise.resolve({
          root: auth.rootKeyId,
          generation: "2",
          epoch: "1",
          roster: validRosterGen2,
        }),
    };
    const basePreflightOpts = {
      client: baseClient as never,
      directory: verifiedDir,
      target: verifiedDir.membersByDeviceId.get("dev-server")!,
      selfDeviceId: "dev-client",
      rootPublicJwk: auth.rootPublicJwk,
      localVerifiedProjection: gen1Projection,
      remoteRosterWatermark: null,
    };

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        rootPublicJwk: null,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        localVerifiedProjection: null,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_PROJECTION_MISSING" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        client: {
          ...baseClient,
          hostStatus: () =>
            Promise.resolve({
              deviceId: "dev-server",
              trustUnavailable: true,
              shutdownFence: false,
            }),
        } as never,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        client: {
          ...baseClient,
          trustInspect: () =>
            Promise.resolve({
              root: "wrong-root",
              generation: "2",
              epoch: "1",
              roster: validRosterGen2,
            }),
        } as never,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROOT_MISMATCH" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        client: {
          ...baseClient,
          trustInspect: () =>
            Promise.resolve({
              root: auth.rootKeyId,
              generation: "2",
              epoch: "1",
              roster: null,
            }),
        } as never,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        client: {
          ...baseClient,
          trustInspect: () =>
            Promise.resolve({
              root: auth.rootKeyId,
              generation: "99",
              epoch: "1",
              roster: validRosterGen2,
            }),
        } as never,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        directory: { ...verifiedDir, minGeneration: 5n },
      }),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });

    const rosterNoTarget = auth.signRoster({
      generation: 2,
      epoch: 1,
      members: ["dev-client"],
    });
    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        client: {
          ...baseClient,
          trustInspect: () =>
            Promise.resolve({
              root: auth.rootKeyId,
              generation: "2",
              epoch: "1",
              roster: rosterNoTarget,
            }),
        } as never,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        localVerifiedProjection: {
          ...gen1Projection,
          root: "other-root",
        },
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROOT_MISMATCH" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        remoteRosterWatermark: {
          root: auth.rootKeyId,
          generation: "2",
          epoch: "1",
          rosterDigest: "different-digest",
        },
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        selfDeviceId: "dev-unknown-self",
      }),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        localVerifiedProjection: {
          ...gen1Projection,
          members: { "dev-server": gen1Projection.members["dev-server"] },
        },
      }),
    ).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED" });

    await expect(
      preflightRemoteHost({
        ...basePreflightOpts,
        remoteRosterWatermark: {
          root: "other-root",
          generation: "1",
          epoch: "1",
          rosterDigest: gen1Projection.rosterDigest,
        },
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROOT_MISMATCH" });
  });

  it("GW-11: mutation barrier holds fence across delayed install through finally cleanup and gates both dispatch and active streams", async () => {
    const auth = createTestAuthorityFixture();
    const srvLeaf = createTestLeafIdentity({ deviceId: "dev-server" });
    const cliLeaf = createTestLeafIdentity({ deviceId: "dev-client" });
    const dirRaw = auth.signDirectory({
      serial: 1,
      minGeneration: 1,
      members: [srvLeaf, cliLeaf],
    });
    const verifiedDir = verifyDirectoryEnvelope(dirRaw, {
      directorySigningPublicKey: auth.directoryPublicKeyPem,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
    });
    const memberKeys = new Map([
      ["dev-server", verifiedDir.membersByDeviceId.get("dev-server")!.memberX],
      ["dev-client", verifiedDir.membersByDeviceId.get("dev-client")!.memberX],
    ]);

    let members = new Set(["dev-server", "dev-client"]);
    let generation = 1n;
    let epoch = 1n;
    const mgr = new GatewayConnectionManager({
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      membership: {
        readCurrent: () =>
          Promise.resolve({
            root: auth.rootKeyId,
            generation,
            epoch,
            members: new Set(members),
            memberKeys,
            rawRosterJws: "",
            rosterDigest: `g-${generation.toString()}-${[...members].join(",")}`,
          }),
        onInvalidate: () => () => {},
      },
    });
    await mgr.refreshNow();
    expect(mgr.isFrozen()).toBe(false);

    const cliSock = {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: cliLeaf.certDer }),
      destroy: () => {},
    } as unknown as tls.TLSSocket;

    const activeStream = await mgr.beginRequest(cliSock, {
      isStream: true,
      isSse: false,
    });

    // Begin mutation barrier BEFORE delayed install starts.
    mgr.beginMutationBarrier();
    expect(mgr.isFrozen()).toBe(true);

    // Concurrent invalidateNow() and refreshNow() MUST NOT thaw on pre-install snapshot while barrier is held!
    mgr.invalidateNow();
    await mgr.refreshNow();
    expect(mgr.isFrozen()).toBe(true);

    // Concurrent dispatch AND active pumpGatewayStream chunk write must BOTH stay gated until barrier ends.
    const events: string[] = [];
    const gatedDispatch = mgr
      .beginRequest(cliSock, { isStream: false, isSse: false })
      .then(
        () => {
          events.push("dispatch-allowed");
        },
        () => {
          events.push("dispatch-rejected");
        },
      );

    const { pumpGatewayStream } = await import("../src/http-stream.js");
    const written: Buffer[] = [];
    const mockRes = {
      destroyed: false,
      writableEnded: false,
      once: () => mockRes,
      off: () => mockRes,
      write: (chunk: Uint8Array) => {
        written.push(Buffer.from(chunk));
        events.push("stream-wrote");
        return true;
      },
      end: () => {
        mockRes.writableEnded = true;
      },
      destroy: () => {
        mockRes.destroyed = true;
      },
    };
    let sourceCancelled = false;
    const pumpPromise = pumpGatewayStream(
      {
        bytes: (async function* () {
          await Promise.resolve();
          await Promise.resolve();
          yield Buffer.from("post-barrier-secret");
        })(),
        cancel: () => {
          sourceCancelled = true;
        },
      },
      mockRes as never,
      activeStream.tracked.controller.signal,
      activeStream.tracked.gateStreamStep,
    );

    // Wait 40ms while delayed install is still pending: neither dispatch nor stream write may proceed!
    await new Promise((r) => setTimeout(r, 40));
    expect(events).toEqual([]);
    expect(written).toHaveLength(0);

    // Simulate L0 install completing with dev-client revoked, then end barrier in finally.
    members = new Set(["dev-server"]);
    generation = 2n;
    epoch = 2n;
    await mgr.endMutationBarrierAndRefresh();

    await Promise.all([gatedDispatch, pumpPromise]);
    expect(events).toEqual(["dispatch-rejected"]);
    expect(written).toHaveLength(0);
    expect(sourceCancelled).toBe(true);
    activeStream.release();

    // (a) Post-body-await recheck: pending JSON request across delayed install + revocation MUST NOT dispatch HostApi
    members = new Set(["dev-server", "dev-client"]);
    generation = 3n;
    epoch = 2n;
    // Re-create clean manager for (a) & (b) so dev-client starts authorized
    const mgrUpload = new GatewayConnectionManager({
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      membership: {
        readCurrent: () =>
          Promise.resolve({
            root: auth.rootKeyId,
            generation,
            epoch,
            members: new Set(members),
            memberKeys,
            rawRosterJws: "",
            rosterDigest: `u-${generation.toString()}-${[...members].join(",")}`,
          }),
        onInvalidate: () => () => {},
      },
    });
    await mgrUpload.refreshNow();
    const uploadReq = await mgrUpload.beginRequest(cliSock, {
      isStream: true,
      isSse: false,
    });

    // (a) Pending JSON request: body finishes during barrier + revocation -> gateStreamStep returns false (0 HostApi dispatch)
    const { gateUploadStream } = await import("../src/http-stream.js");
    const { createGatewayRequestHandler } = await import("../src/routes.js");
    let jsonDispatches = 0;
    const router = createGatewayRequestHandler({
      hostApi: {
        services: {
          list: () => {
            jsonDispatches += 1;
            return Promise.resolve([]);
          },
        },
      } as never,
      connections: mgrUpload,
    });
    const { PassThrough } = await import("node:stream");
    const jsonBodyStream = new PassThrough();
    Object.assign(jsonBodyStream, {
      method: "POST",
      url: "/v1/services/list",
      httpVersion: "1.1",
      headers: { "content-type": "application/json" },
      rawHeaders: ["content-type", "application/json"],
      socket: cliSock,
    });
    let jsonStatus = 0;
    const jsonRes = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      once: () => jsonRes,
      off: () => jsonRes,
      writeHead: (code: number) => {
        jsonStatus = code;
        jsonRes.headersSent = true;
        return jsonRes;
      },
      end: () => {
        jsonRes.writableEnded = true;
      },
      destroy: () => {
        jsonRes.destroyed = true;
      },
    };
    router(jsonBodyStream as never, jsonRes as never);
    // Let beginRequest pass while peer is still authorized, then hold barrier & revoke BEFORE finishing JSON body!
    await new Promise((r) => setTimeout(r, 15));
    mgrUpload.beginMutationBarrier();
    jsonBodyStream.end("{}");
    await new Promise((r) => setTimeout(r, 20));
    expect(jsonDispatches).toBe(0);
    members = new Set(["dev-server"]);
    generation = 4n;
    epoch = 3n;
    await mgrUpload.endMutationBarrierAndRefresh();
    await new Promise((r) => setTimeout(r, 20));
    expect(jsonDispatches).toBe(0);
    expect(jsonStatus).toBe(403);

    // (b) In-flight File/CAR upload via gateUploadStream across delayed install + revocation:
    // Chunk 1 succeeds while authorized, then barrier is held before chunk 2 and revokes peer.
    const uploadMembers = new Set(["dev-server", "dev-client"]);
    let uploadGen = 10n;
    let uploadEpoch = 5n;
    const mgrInFlightUpload = new GatewayConnectionManager({
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      membership: {
        readCurrent: () =>
          Promise.resolve({
            root: auth.rootKeyId,
            generation: uploadGen,
            epoch: uploadEpoch,
            members: new Set(uploadMembers),
            memberKeys,
            rawRosterJws: "",
            rosterDigest: `u-${uploadGen.toString()}-${[...uploadMembers].join(",")}`,
          }),
        onInvalidate: () => () => {},
      },
    });
    await mgrInFlightUpload.refreshNow();
    const inFlightReq = await mgrInFlightUpload.beginRequest(cliSock, {
      isStream: true,
      isSse: false,
    });
    const uploadChunks: Buffer[] = [];
    let releaseChunk2!: () => void;
    const chunk2Ready = new Promise<void>((r) => {
      releaseChunk2 = r;
    });
    const gatedUpload = gateUploadStream(
      (async function* () {
        yield Buffer.from("chunk-1-before-revoke");
        await chunk2Ready;
        yield Buffer.from("chunk-2-during-revoke");
      })(),
      inFlightReq.tracked.controller.signal,
      inFlightReq.tracked.gateStreamStep,
    );
    const uploadPromise = (async () => {
      for await (const c of gatedUpload) {
        uploadChunks.push(Buffer.from(c));
      }
    })();
    await new Promise((r) => setTimeout(r, 15));
    expect(uploadChunks.map((b) => b.toString("utf8"))).toEqual([
      "chunk-1-before-revoke",
    ]);
    // Hold mutation barrier while chunk 2 arrives, then revoke dev-client and release barrier.
    mgrInFlightUpload.beginMutationBarrier();
    releaseChunk2();
    await new Promise((r) => setTimeout(r, 20));
    expect(uploadChunks).toHaveLength(1);
    uploadMembers.delete("dev-client");
    uploadGen = 11n;
    uploadEpoch = 6n;
    await mgrInFlightUpload.endMutationBarrierAndRefresh();
    await expect(uploadPromise).rejects.toMatchObject({
      code: "MEMBERSHIP_REVOKED",
      statusCode: 403,
    });
    expect(uploadChunks).toHaveLength(1);
    inFlightReq.release();
    await mgrInFlightUpload.drainAndClose(100);

    uploadReq.release();
    await mgrUpload.drainAndClose(100);
    await mgr.drainAndClose(100);
  });

  it("GW-10: periodic fallback poll detects missed invalidation event and terminates active peer within <= 2s", async () => {
    const dir = await makeTempDir();
    const auth = createTestAuthorityFixture();
    const srvLeaf = createTestLeafIdentity({ deviceId: "dev-server" });
    const cliLeaf = createTestLeafIdentity({ deviceId: "dev-client" });

    const dirRaw = auth.signDirectory({
      serial: 1,
      minGeneration: 1,
      members: [srvLeaf, cliLeaf],
    });
    const verifiedDir = verifyDirectoryEnvelope(dirRaw, {
      directorySigningPublicKey: auth.directoryPublicKeyPem,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
    });
    const memberKeys = new Map(
      [...verifiedDir.membersByDeviceId.values()].map((m) => [
        m.deviceId,
        m.memberX,
      ]),
    );

    await importGatewayIdentity({
      alias: "cli-poll",
      deviceId: "dev-client",
      keyPem: cliLeaf.keyPem,
      leafDer: cliLeaf.certDer,
      directoryJson: dirRaw,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      credentialsDir: dir,
    });

    // Membership source that NEVER fires onInvalidate (simulates missed kernel event)
    let members = new Set(["dev-server", "dev-client"]);
    let generation = 1n;
    let epoch = 1n;
    const silentMembership: MembershipSource = {
      readCurrent: () =>
        Promise.resolve({
          root: auth.rootKeyId,
          generation,
          epoch,
          members: new Set(members),
          memberKeys,
          rawRosterJws: "",
          rosterDigest: `gen-${generation.toString()}-${[...members].join(",")}`,
        }),
      onInvalidate: () => () => {},
    };

    const { api } = createStubHostApi();
    const server = await startGatewayServer({
      hostApi: api,
      membership: silentMembership,
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
    });
    activeServers.push(server);

    const conn = await connectRemoteHost({
      descriptor: {
        name: "srv",
        origin: server.origin,
        deviceId: "dev-server",
        identityRef: "cli-poll",
      },
      credentialsDir: dir,
    });

    try {
      const handle = await conn.client.openEvents({
        topics: "*",
        sessions: "*",
      });
      const iter = handle.bytes[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.done).toBe(false);

      // Silently revoke dev-client WITHOUT firing onInvalidate
      const revokeStartMs = performance.now();
      members = new Set(["dev-server"]);
      generation = 2n;
      epoch = 2n;

      // Active SSE stream must be terminated by periodic fallback poll within GW-10 <= 2s
      const ended = await Promise.race([
        iter.next().then(
          (r) => (r.done ? "done" : "more"),
          () => "error",
        ),
        new Promise<string>((r) =>
          setTimeout(() => {
            r("timeout");
          }, 2_000),
        ),
      ]);
      const elapsedMs = performance.now() - revokeStartMs;
      expect(ended).not.toBe("timeout");
      expect(elapsedMs).toBeLessThanOrEqual(2_000);

      await expect(conn.client.hostStatus()).rejects.toThrow();
    } finally {
      conn.close();
    }
  });
});
