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
import { connectRemoteHost } from "../src/client.js";
import {
  computeCertSha256,
  verifyDirectoryEnvelope,
} from "../src/directory.js";
import { importGatewayIdentity, loadGatewayIdentity } from "../src/identity.js";
import { startGatewayServer, type GatewayServerHandle } from "../src/server.js";
import {
  createTestAuthorityFixture,
  createTestLeafIdentity,
} from "./helpers/pki-fixture.js";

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
      return Promise.resolve({
        root: auth.rootKeyId,
        generation,
        epoch,
        members: new Set(members),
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
});
