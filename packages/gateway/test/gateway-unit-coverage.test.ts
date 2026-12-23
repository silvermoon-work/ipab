import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  HostApiError,
  HostError,
  L1IpcError,
  RemoteError,
  type HostApi,
  type MembershipSource,
  type OpenBytes,
} from "@ipab/host-client";
import {
  connectRemoteHost,
  connectRemoteHostDirect,
  createRemoteWorkbenchConnector,
  probeRemoteHost,
} from "../src/client.js";
import { GatewayConnectionManager } from "../src/connections.js";
import type { DirectoryMemberEntry } from "../src/directory.js";
import {
  assertGatewayMediaType,
  MAX_GATEWAY_JSON_BYTES,
  MAX_HEADERS_BYTES,
  MAX_HEADERS_COUNT,
  MAX_REQUEST_TARGET_BYTES,
  parseRawOriginTarget,
  pumpGatewayStream,
  readGatewayJsonBody,
  sendGatewayJson,
  validateGatewayRequestHeaders,
} from "../src/http-stream.js";
import {
  checkOpenSsl3,
  importGatewayIdentity,
  initGatewayIdentity,
  loadGatewayIdentity,
  resolveGatewayCredentialsRoot,
  rotateGatewayIdentity,
  showGatewayIdentity,
  updateRemoteRosterWatermark,
  validateIdentityAlias,
  writeLocalVerifiedProjection,
} from "../src/identity.js";
import {
  computeCertSha256,
  decodeBase64Url,
  parseU64,
  verifyDirectoryEnvelope,
  verifyLeafCertificate,
  verifyRootJwkMatchesId,
  verifyRosterJws,
} from "../src/directory.js";
import { GatewayHttpError, sendGatewayError } from "../src/errors.js";
import { RemoteHostTransport } from "../src/remote-transport.js";
import {
  addRemote,
  getRemote,
  listRemotes,
  normalizeGatewayOrigin,
  removeRemote,
  resolveRemotesFilePath,
  validateRemoteAlias,
} from "../src/remotes.js";
import { createGatewayController, startGatewayServer } from "../src/server.js";
import { spawnFile } from "../src/spawn-helper.js";
import {
  authenticatePeerSocket,
  createGatewayClientAgent,
} from "../src/tls.js";
import {
  createTestAuthorityFixture,
  createTestLeafIdentity,
} from "./helpers/pki-fixture.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-gw-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createMockResponse(): {
  res: ServerResponse;
  statusCode: () => number;
  bodyText: () => string;
  headers: () => Record<string, string>;
} {
  let code = 0;
  let hdrs: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const resObj = {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    writeHead(status: number, headers: Record<string, string>) {
      code = status;
      hdrs = headers;
      resObj.headersSent = true;
      return resObj;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      resObj.writableEnded = true;
      return resObj;
    },
  };
  const res = resObj as unknown as ServerResponse;

  return {
    res,
    statusCode: () => code,
    bodyText: () => Buffer.concat(chunks).toString("utf8"),
    headers: () => hdrs,
  };
}

describe("Gateway unit coverage: errors, spawnFile, tls, remotes, directory, identity, server, client", () => {
  it("sendGatewayError maps all error types, sanitizes sensitive messages, and caps size", () => {
    // Already ended -> no-op
    const ended = createMockResponse();
    (ended.res as unknown as { writableEnded: boolean }).writableEnded = true;
    sendGatewayError(ended.res, new Error("ignored"));
    expect(ended.statusCode()).toBe(0);

    // HostApiError with detail
    const r1 = createMockResponse();
    sendGatewayError(
      r1.res,
      new HostApiError("NOT_FOUND", "missing", 404, { id: "x" }),
    );
    expect(r1.statusCode()).toBe(404);
    expect(r1.bodyText()).toContain("NOT_FOUND");

    // GatewayHttpError with details & path sanitization
    const r2 = createMockResponse();
    sendGatewayError(
      r2.res,
      new GatewayHttpError(
        "INVALID_INPUT",
        "Failed reading C:\\secret\\key.pem",
        400,
        { field: "x" },
      ),
    );
    expect(r2.statusCode()).toBe(400);
    expect(r2.bodyText()).not.toContain("C:\\secret");

    // GatewayHttpError with PEM & stack trace & POSIX path & empty & long message
    for (const msg of [
      "-----BEGIN PRIVATE KEY-----",
      "err\n    at foo (bar.js:1:1)",
      "cannot open /etc/passwd",
      "   \r\n  ",
      "a".repeat(600),
    ]) {
      const r = createMockResponse();
      sendGatewayError(r.res, new GatewayHttpError("INVALID_INPUT", msg, 400));
      expect(r.statusCode()).toBe(400);
      expect(r.bodyText()).not.toContain("-----BEGIN");
      expect(r.bodyText()).not.toContain("/etc/passwd");
    }

    // L1IpcError
    const r3 = createMockResponse();
    sendGatewayError(r3.res, new L1IpcError("CONFLICT", "conflict", 409));
    expect(r3.statusCode()).toBe(409);

    // RemoteError (REMOTE_FORBIDDEN -> 403, INVALID_ARGUMENT -> 400, other -> 500)
    const r4 = createMockResponse();
    sendGatewayError(r4.res, new RemoteError("denied", "REMOTE_FORBIDDEN"));
    expect(r4.statusCode()).toBe(403);

    const r5 = createMockResponse();
    sendGatewayError(r5.res, new RemoteError("bad arg", "INVALID_ARGUMENT"));
    expect(r5.statusCode()).toBe(400);

    const r6 = createMockResponse();
    sendGatewayError(r6.res, new HostError("host fail", 500));
    expect(r6.statusCode()).toBe(500);

    // Unknown non-Error
    const r7 = createMockResponse();
    sendGatewayError(r7.res, "plain-string");
    expect(r7.statusCode()).toBe(500);

    // Oversized error response fallback (> MAX_ERROR_RESPONSE_BYTES)
    const r8 = createMockResponse();
    sendGatewayError(
      r8.res,
      new GatewayHttpError("INVALID_INPUT", "small", 400, {
        huge: "x".repeat(80_000),
      }),
    );
    expect(r8.statusCode()).toBe(400);
    expect(r8.bodyText()).toContain("exceeded maximum size");
  });

  it("spawnFile handles success, non-zero exit, ENOENT, stdout/stderr overflow, and timeout", async () => {
    const ok = await spawnFile(process.execPath, ["-e", "console.log('hi')"], {
      timeoutMs: 5_000,
      maxOutputBytes: 4096,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.trim()).toBe("hi");

    const nonZero = await spawnFile(
      process.execPath,
      ["-e", "console.error('oops'); process.exit(3)"],
      { timeoutMs: 5_000, maxOutputBytes: 4096 },
    );
    expect(nonZero.exitCode).toBe(3);
    expect(nonZero.stderr).toContain("oops");

    await expect(
      spawnFile("nonexistent-binary-ipab-gw-test-12345", [], {
        timeoutMs: 5_000,
        maxOutputBytes: 4096,
      }),
    ).rejects.toThrow();

    await expect(
      spawnFile(
        process.execPath,
        ["-e", "process.stdout.write('x'.repeat(200))"],
        {
          timeoutMs: 5_000,
          maxOutputBytes: 32,
        },
      ),
    ).rejects.toThrow(/stdout exceeded/);

    await expect(
      spawnFile(
        process.execPath,
        ["-e", "process.stderr.write('y'.repeat(200))"],
        {
          timeoutMs: 5_000,
          maxOutputBytes: 32,
        },
      ),
    ).rejects.toThrow(/stderr exceeded/);

    await expect(
      spawnFile(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
        timeoutMs: 80,
        maxOutputBytes: 4096,
      }),
    ).rejects.toThrow(/timed out/);
  });

  it("authenticatePeerSocket rejects unauthorized, non-TLS1.3, bad ALPN, missing raw cert, and unknown cert", () => {
    const raw = Buffer.from("cert-bytes");
    const sha = computeCertSha256(raw);
    const map = new Map([
      [
        sha,
        {
          deviceId: "dev-1",
          certDer: raw,
          certPem: "",
          certSha256: sha,
          sanDns: "d-x.ipab.invalid",
          notBeforeMs: 0,
          notAfterMs: 1,
        } as unknown as DirectoryMemberEntry,
      ],
    ]);

    const mkSock = (overrides: Record<string, unknown>) =>
      ({
        authorized: true,
        alpnProtocol: "http/1.1",
        getProtocol: () => "TLSv1.3",
        getPeerCertificate: () => ({ raw }),
        ...overrides,
      }) as unknown as TLSSocket;

    expect(
      authenticatePeerSocket(mkSock({ authorized: false }), map),
    ).toBeNull();
    expect(
      authenticatePeerSocket(mkSock({ getProtocol: () => "TLSv1.2" }), map),
    ).toBeNull();
    expect(
      authenticatePeerSocket(mkSock({ alpnProtocol: "h2" }), map),
    ).toBeNull();
    expect(
      authenticatePeerSocket(
        mkSock({ getPeerCertificate: () => ({ raw: Buffer.alloc(0) }) }),
        map,
      ),
    ).toBeNull();
    expect(
      authenticatePeerSocket(
        mkSock({ getPeerCertificate: () => ({ raw: Buffer.from("other") }) }),
        map,
      ),
    ).toBeNull();
    expect(authenticatePeerSocket(mkSock({}), map)?.deviceId).toBe("dev-1");
  });

  it("remotes.ts validates aliases, normalizes origins, manages CRUD, and fails closed on corrupt JSON", async () => {
    const dir = await makeTempDir();
    const remotesPath = join(dir, "remotes.json");

    expect(validateRemoteAlias("lab-1_a.b")).toBe("lab-1_a.b");
    expect(() => validateRemoteAlias("")).toThrow(RemoteError);
    expect(() => validateRemoteAlias("..")).toThrow(RemoteError);
    expect(() => validateRemoteAlias("bad/alias")).toThrow(RemoteError);

    expect(normalizeGatewayOrigin("https://127.0.0.1:9443")).toBe(
      "https://127.0.0.1:9443",
    );
    expect(normalizeGatewayOrigin("https://[::1]:9443/")).toBe(
      "https://[::1]:9443",
    );
    expect(() => normalizeGatewayOrigin("http://127.0.0.1:9443")).toThrow(
      RemoteError,
    );
    expect(() => normalizeGatewayOrigin("https://127.0.0.1:9443/sub")).toThrow(
      RemoteError,
    );
    expect(() => normalizeGatewayOrigin("https://127.0.0.1:9443/?q=1")).toThrow(
      RemoteError,
    );
    expect(() =>
      normalizeGatewayOrigin("https://user:pass@127.0.0.1:9443"),
    ).toThrow(RemoteError);
    expect(() => normalizeGatewayOrigin("not-a-url")).toThrow(RemoteError);

    expect(await listRemotes({ remotesPath })).toEqual([]);
    expect(await getRemote("missing", { remotesPath })).toBeNull();

    await addRemote(
      {
        alias: "lab",
        origin: "https://127.0.0.1:9443",
        deviceId: "dev-1",
        identityRef: "id-1",
      },
      { remotesPath },
    );
    expect(await listRemotes({ remotesPath })).toHaveLength(1);
    expect((await getRemote("lab", { remotesPath }))?.deviceId).toBe("dev-1");
    expect(await removeRemote("lab", { remotesPath })).toBe(true);
    expect(await removeRemote("lab", { remotesPath })).toBe(false);

    await writeFile(remotesPath, "{bad-json", "utf8");
    await expect(listRemotes({ remotesPath })).rejects.toThrow();
  });

  it("directory.ts and identity.ts validate edge cases and error paths", async () => {
    const dir = await makeTempDir();
    const auth = createTestAuthorityFixture();
    const leaf = createTestLeafIdentity({ deviceId: "dev-1" });

    // Oversized / empty leaf DER
    expect(() => verifyLeafCertificate(Buffer.alloc(0), "dev-1")).toThrow(
      RemoteError,
    );
    expect(() => verifyLeafCertificate(Buffer.alloc(20_000), "dev-1")).toThrow(
      RemoteError,
    );

    // Invalid directory JSON / wrong version / serial rollback / wrong root
    expect(() =>
      verifyDirectoryEnvelope(Buffer.from("{bad"), {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      }),
    ).toThrow(RemoteError);

    const validDir = auth.signDirectory({
      serial: 2,
      members: [{ deviceId: "dev-1", certDer: leaf.certDer }],
    });
    expect(() =>
      verifyDirectoryEnvelope(validDir, {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: "wrong-root",
      }),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(validDir, {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
        minSerial: 3n,
      }),
    ).toThrow(RemoteError);

    // Identity alias validation
    expect(() => validateIdentityAlias("..")).toThrow(RemoteError);

    // Import, show, load, and missing alias
    await importGatewayIdentity({
      alias: "my-id",
      deviceId: "dev-1",
      keyPem: leaf.keyPem,
      leafDer: leaf.certDer,
      directoryJson: validDir,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      credentialsDir: dir,
    });
    const shown = await showGatewayIdentity({
      alias: "my-id",
      credentialsDir: dir,
    });
    expect(shown.deviceId).toBe("dev-1");
    expect(shown.hasDirectory).toBe(true);

    const loaded = await loadGatewayIdentity({
      alias: "my-id",
      credentialsDir: dir,
    });
    expect(loaded.deviceId).toBe("dev-1");

    await expect(
      loadGatewayIdentity({ alias: "missing", credentialsDir: dir }),
    ).rejects.toThrow();
  });

  it("createGatewayController, connectRemoteHost (alias/errors), createRemoteWorkbenchConnector, and probeRemoteHost", async () => {
    const dir = await makeTempDir();
    const remotesPath = join(dir, "remotes.json");
    const auth = createTestAuthorityFixture();
    const srvLeaf = createTestLeafIdentity({ deviceId: "dev-srv" });
    const cliLeaf = createTestLeafIdentity({ deviceId: "dev-cli" });
    const dirRaw = auth.signDirectory({
      serial: 1,
      members: [
        { deviceId: "dev-srv", certDer: srvLeaf.certDer },
        { deviceId: "dev-cli", certDer: cliLeaf.certDer },
      ],
    });
    const verifiedDir = verifyDirectoryEnvelope(dirRaw, {
      directorySigningPublicKey: auth.directoryPublicKeyPem,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
    });

    const dirMemberKeys = (vDir: typeof verifiedDir) =>
      new Map(
        [...vDir.membersByDeviceId.values()].map((m) => [
          m.deviceId,
          m.memberX,
        ]),
      );
    const signedRoster1 = auth.signRoster({
      generation: 1,
      epoch: 1,
      members: ["dev-srv", "dev-cli"],
    });
    const membership: MembershipSource = {
      readCurrent: () =>
        Promise.resolve({
          root: auth.rootKeyId,
          generation: 1n,
          epoch: 1n,
          members: new Set(["dev-srv", "dev-cli"]),
          memberKeys: dirMemberKeys(verifiedDir),
          rawRosterJws: signedRoster1,
          rosterDigest: "d",
        }),
      onInvalidate: () => () => {},
    };

    const hostApi = {
      host: {
        status: () =>
          Promise.resolve({
            deviceId: "dev-srv",
            stateDir: dir,
            trustUnavailable: false,
            shutdownFence: false,
          }),
      },
      trust: {
        inspect: () =>
          Promise.resolve({
            root: auth.rootKeyId,
            generation: "1",
            epoch: "1",
            roster: signedRoster1,
          }),
      },
    } as unknown as HostApi;

    // 1. Controller lifecycle: before start, start, idempotent start, stop, stop again
    const ctrl = createGatewayController({
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
      membershipReadTimeoutMs: 2_000,
      fallbackPollIntervalMs: 60_000,
      nowFn: () => Date.now(),
    });
    expect(ctrl.getStatus().state).toBe("starting");
    const st1 = await ctrl.start({
      stateDir: dir,
      signal: new AbortController().signal,
      hostApi,
      membership,
      deviceId: "dev-srv",
    });
    expect(st1.listening).toBe(true);
    const st2 = await ctrl.start({
      stateDir: dir,
      signal: new AbortController().signal,
      hostApi,
      membership,
      deviceId: "dev-srv",
    });
    expect(st2.endpoint).toBe(st1.endpoint);

    // 2. Import client identity & add remote alias
    const cliLocalProj = {
      root: auth.rootKeyId,
      generation: "1",
      epoch: "1",
      rosterDigest: createHash("sha256")
        .update(signedRoster1, "utf8")
        .digest("hex"),
      members: {
        "dev-srv": verifiedDir.membersByDeviceId.get("dev-srv")!.memberX,
        "dev-cli": verifiedDir.membersByDeviceId.get("dev-cli")!.memberX,
      },
    };
    await importGatewayIdentity({
      alias: "cli",
      deviceId: "dev-cli",
      keyPem: cliLeaf.keyPem,
      leafDer: cliLeaf.certDer,
      directoryJson: dirRaw,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      rootPublicJwk: auth.rootPublicJwk,
      localVerifiedProjection: cliLocalProj,
      credentialsDir: dir,
    });
    await addRemote(
      {
        alias: "srv-alias",
        origin: st1.endpoint!,
        deviceId: "dev-srv",
        identityRef: "cli",
      },
      { remotesPath },
    );

    // probeRemoteHost via alias
    const probed = await probeRemoteHost({
      descriptor: { name: "srv-alias" },
      credentialsDir: dir,
      remotesPath,
    });
    expect(probed.targetDeviceId).toBe("dev-srv");

    // createRemoteWorkbenchConnector
    const connector = createRemoteWorkbenchConnector({
      credentialsDir: dir,
      remotesPath,
    });
    const statusRes = await connector.connect(
      { name: "srv-alias" },
      "existing",
      (client) => client.hostStatus(),
    );
    expect(statusRes.deviceId).toBe("dev-srv");

    // Error paths: unknown alias, target not in directory, identity without directory
    await expect(
      connectRemoteHost({
        descriptor: { name: "no-such-alias" },
        credentialsDir: dir,
        remotesPath,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });

    await expect(
      connectRemoteHost({
        descriptor: {
          name: "srv-alias",
          origin: st1.endpoint!,
          deviceId: "dev-ghost",
          identityRef: "cli",
        },
        credentialsDir: dir,
        remotesPath,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_TARGET_NOT_IN_DIRECTORY" });

    await importGatewayIdentity({
      alias: "cli-nodir",
      deviceId: "dev-cli",
      keyPem: cliLeaf.keyPem,
      leafDer: cliLeaf.certDer,
      credentialsDir: dir,
    });
    await expect(
      connectRemoteHost({
        descriptor: {
          name: "srv-alias",
          origin: st1.endpoint!,
          deviceId: "dev-srv",
          identityRef: "cli-nodir",
        },
        credentialsDir: dir,
        remotesPath,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_DIRECTORY_MISSING" });

    await ctrl.stop({ deadlineMs: 500 });
    expect(ctrl.getStatus().state).toBe("disabled");
    await ctrl.stop();

    // Controller start failure (invalid bind host)
    const badCtrl = createGatewayController({
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      bindHost: "256.256.256.256",
      bindPort: 0,
    });
    const badStatus = await badCtrl.start({
      stateDir: dir,
      signal: new AbortController().signal,
      hostApi,
      membership,
      deviceId: "dev-srv",
    });
    expect(badStatus.state).toBe("unavailable");

    // startGatewayServer handle methods (getSnapshot, invalidateMembership, getStatus)
    const handle = await startGatewayServer({
      hostApi,
      membership,
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
    });
    expect(handle.getSnapshot()?.members.has("dev-cli")).toBe(true);
    handle.invalidateMembership();
    expect(handle.getStatus().listening).toBe(true);
    await handle.close();
  });

  it("http-stream.ts validates origin target, headers, media types, JSON bodies, and stream pumping", async () => {
    expect(parseRawOriginTarget("/v1/status?a=1")).toEqual({
      rawPath: "/v1/status",
      rawSearch: "?a=1",
    });
    expect(() => parseRawOriginTarget(undefined)).toThrow(GatewayHttpError);
    expect(() => parseRawOriginTarget("https://example.com/v1")).toThrow(
      GatewayHttpError,
    );
    expect(() =>
      parseRawOriginTarget("/" + "a".repeat(MAX_REQUEST_TARGET_BYTES)),
    ).toThrow(GatewayHttpError);
    expect(() => parseRawOriginTarget("/v1#frag")).toThrow(GatewayHttpError);
    expect(() => parseRawOriginTarget("/v1/\x07")).toThrow(GatewayHttpError);
    expect(() => parseRawOriginTarget("/v1/a\\b")).toThrow(GatewayHttpError);
    expect(() => parseRawOriginTarget("/v1//a")).toThrow(GatewayHttpError);
    expect(() => parseRawOriginTarget("/v1/%2fa")).toThrow(GatewayHttpError);
    expect(() => parseRawOriginTarget("/v1/../etc")).toThrow(GatewayHttpError);
    expect(() => parseRawOriginTarget("/v1/./a")).toThrow(GatewayHttpError);

    // Header validation
    const makeReq = (
      headers: Record<string, string | string[] | undefined>,
      rawHeaders: string[] = [],
    ) => ({ headers, rawHeaders }) as unknown as IncomingMessage;

    expect(() => {
      validateGatewayRequestHeaders(
        makeReq({ "content-encoding": "identity" }, ["Host", "x"]),
      );
    }).not.toThrow();

    const tooMany: string[] = [];
    for (let i = 0; i <= MAX_HEADERS_COUNT; i++) {
      tooMany.push(`X-${String(i)}`, "v");
    }
    expect(() => {
      validateGatewayRequestHeaders(makeReq({}, tooMany));
    }).toThrow(GatewayHttpError);

    expect(() => {
      validateGatewayRequestHeaders(
        makeReq({}, ["X-Big", "a".repeat(MAX_HEADERS_BYTES)]),
      );
    }).toThrow(GatewayHttpError);

    expect(() => {
      validateGatewayRequestHeaders(makeReq({ expect: "100-continue" }));
    }).toThrow(GatewayHttpError);

    expect(() => {
      validateGatewayRequestHeaders(makeReq({ upgrade: "websocket" }));
    }).toThrow(GatewayHttpError);

    expect(() => {
      validateGatewayRequestHeaders(makeReq({ "content-encoding": "gzip" }));
    }).toThrow(GatewayHttpError);

    // Media type checks
    expect(() => {
      assertGatewayMediaType(makeReq({}), "json");
    }).toThrow(GatewayHttpError);
    expect(() => {
      assertGatewayMediaType(
        makeReq({ "content-type": "application/json; charset=utf-8" }),
        "json",
      );
    }).not.toThrow();
    expect(() => {
      assertGatewayMediaType(makeReq({ "content-type": "text/plain" }), "json");
    }).toThrow(GatewayHttpError);
    expect(() => {
      assertGatewayMediaType(
        makeReq({ "content-type": "application/vnd.ipld.car; version=1" }),
        "car",
      );
    }).not.toThrow();
    expect(() => {
      assertGatewayMediaType(
        makeReq({ "content-type": "application/vnd.ipld.car; version=2" }),
        "car",
      );
    }).toThrow(GatewayHttpError);
    expect(() => {
      assertGatewayMediaType(
        makeReq({ "content-type": "application/octet-stream" }),
        "octet-stream",
      );
    }).not.toThrow();

    // readGatewayJsonBody
    const makeBodyReq = (
      chunks: (Buffer | Uint8Array)[],
      headers: Record<string, string> = {},
    ) => {
      const r = Readable.from(chunks) as unknown as IncomingMessage;
      (r as { headers: Record<string, string> }).headers = headers;
      return r;
    };

    await expect(
      readGatewayJsonBody(makeBodyReq([], { "content-length": "-1" })),
    ).rejects.toThrow(GatewayHttpError);
    await expect(
      readGatewayJsonBody(
        makeBodyReq([], {
          "content-length": String(MAX_GATEWAY_JSON_BYTES + 1),
        }),
      ),
    ).rejects.toThrow(GatewayHttpError);
    await expect(
      readGatewayJsonBody(
        makeBodyReq([Buffer.alloc(MAX_GATEWAY_JSON_BYTES + 1)]),
      ),
    ).rejects.toThrow(GatewayHttpError);
    expect(await readGatewayJsonBody(makeBodyReq([]))).toEqual({});
    await expect(
      readGatewayJsonBody(makeBodyReq([Buffer.from("{bad", "utf8")])),
    ).rejects.toThrow(GatewayHttpError);
    await expect(
      readGatewayJsonBody(makeBodyReq([Buffer.from("[1,2]", "utf8")])),
    ).rejects.toThrow(GatewayHttpError);
    expect(
      await readGatewayJsonBody(
        makeBodyReq([new Uint8Array(Buffer.from('{"ok":true}', "utf8"))]),
      ),
    ).toEqual({ ok: true });

    // sendGatewayJson
    const rOk = createMockResponse();
    sendGatewayJson(rOk.res, 200, { hello: "world" });
    expect(rOk.statusCode()).toBe(200);
    expect(rOk.bodyText()).toContain('"hello":"world"');

    // Already ended response is a no-op
    sendGatewayJson(rOk.res, 201, { ignored: true });
    expect(rOk.statusCode()).toBe(200);

    // Oversized JSON response throws 502
    const rBig = createMockResponse();
    expect(() => {
      sendGatewayJson(rBig.res, 200, {
        pad: "x".repeat(MAX_GATEWAY_JSON_BYTES),
      });
    }).toThrow(GatewayHttpError);

    // pumpGatewayStream: normal, backpressure drain, already aborted, mid-stream abort
    let cancelled = 0;
    const mkSource = (parts: Uint8Array[]): OpenBytes => ({
      bytes: (async function* () {
        await Promise.resolve();
        for (const p of parts) yield p;
      })(),
      cancel() {
        cancelled += 1;
      },
    });

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const ptAborted = new PassThrough();
    await pumpGatewayStream(
      mkSource([Buffer.from("x")]),
      ptAborted as unknown as ServerResponse,
      abortedCtrl.signal,
    );
    expect(cancelled).toBeGreaterThanOrEqual(1);

    const ptNormal = new PassThrough();
    const collected: Buffer[] = [];
    ptNormal.on("data", (c: Buffer) => collected.push(c));
    let firstWrite = true;
    const origWrite = ptNormal.write.bind(ptNormal);
    ptNormal.write = ((chunk: Buffer) => {
      origWrite(chunk);
      if (firstWrite) {
        firstWrite = false;
        setImmediate(() => ptNormal.emit("drain"));
        return false;
      }
      return true;
    }) as typeof ptNormal.write;
    await pumpGatewayStream(
      mkSource([Buffer.from("a"), Buffer.from("b")]),
      ptNormal as unknown as ServerResponse,
      new AbortController().signal,
    );
    expect(Buffer.concat(collected).toString("utf8")).toBe("ab");
  });

  it("identity.ts covers credentials root, init/rotate/import error paths, and malformed instance.json", async () => {
    const dir = await makeTempDir();
    expect(resolveGatewayCredentialsRoot({}, dir)).toBe(dir);
    expect(
      resolveGatewayCredentialsRoot({ IPAB_GATEWAY_CREDENTIALS_DIR: dir }),
    ).toBe(dir);
    expect(
      resolveGatewayCredentialsRoot({ HOME: dir, USERPROFILE: dir }),
    ).toContain(".ipab");

    await expect(
      checkOpenSsl3({ opensslBin: "nonexistent-openssl-xyz-999" }),
    ).rejects.toMatchObject({ code: "OPENSSL_3_REQUIRED" });

    await expect(
      initGatewayIdentity({
        alias: "bad/alias",
        deviceId: "dev-1",
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_INVALID" });

    await expect(
      initGatewayIdentity({
        alias: "good-alias",
        deviceId: "   ",
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_INVALID" });

    await expect(
      initGatewayIdentity({
        alias: "init-fail",
        deviceId: "dev-1",
        credentialsDir: dir,
        opensslBin: "nonexistent-openssl-xyz-999",
      }),
    ).rejects.toMatchObject({ code: "OPENSSL_3_REQUIRED" });

    const leaf1 = createTestLeafIdentity({ deviceId: "dev-1" });
    const leaf2 = createTestLeafIdentity({ deviceId: "dev-2" });

    // Empty deviceId on import
    await expect(
      importGatewayIdentity({
        alias: "imp-empty",
        deviceId: " ",
        keyPem: leaf1.keyPem,
        leafDer: leaf1.certDer,
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_INVALID" });

    // Key mismatch on import
    await expect(
      importGatewayIdentity({
        alias: "imp-mismatch",
        deviceId: "dev-1",
        keyPem: leaf2.keyPem,
        leafDer: leaf1.certDer,
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_INVALID" });

    // Directory without publicKey / expectedRoot
    await expect(
      importGatewayIdentity({
        alias: "imp-nodirkey",
        deviceId: "dev-1",
        keyPem: leaf1.keyPem,
        leafDer: leaf1.certDer,
        directoryJson: "{}",
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_DIRECTORY_INVALID" });

    // Valid import v1, then initGatewayIdentity rejects existing, then rotateGatewayIdentity fails on openssl
    const auth = createTestAuthorityFixture();
    const dir1 = auth.signDirectory({
      serial: 1,
      members: [{ deviceId: "dev-1", certDer: leaf1.certDer }],
    });
    const dir2 = auth.signDirectory({
      serial: 2,
      members: [{ deviceId: "dev-1", certDer: leaf1.certDer }],
    });
    const s1 = await importGatewayIdentity({
      alias: "imp-ok",
      deviceId: "dev-1",
      keyPem: leaf1.keyPem,
      leafDer: leaf1.certDer,
      directoryJson: dir1,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      credentialsDir: dir,
    });
    expect(s1.version).toBe("v1");
    expect(s1.hasDirectory).toBe(true);

    // Re-import bumps to v2
    const s2 = await importGatewayIdentity({
      alias: "imp-ok",
      deviceId: "dev-1",
      keyPem: leaf1.keyPem,
      leafDer: leaf1.certDer,
      directoryJson: dir2,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      credentialsDir: dir,
    });
    expect(s2.version).toBe("v2");
    expect(s2.lastDirectorySerial).toBe("2");

    await expect(
      initGatewayIdentity({
        alias: "imp-ok",
        deviceId: "dev-1",
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_EXISTS" });

    await expect(
      rotateGatewayIdentity({
        alias: "imp-ok",
        deviceId: "dev-1",
        credentialsDir: dir,
        opensslBin: "nonexistent-openssl-xyz-999",
      }),
    ).rejects.toMatchObject({ code: "OPENSSL_3_REQUIRED" });

    // Rotate missing identity
    const missingAliasDir = join(dir, "empty-alias");
    await mkdir(missingAliasDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(missingAliasDir, 0o700);
    }
    await expect(
      rotateGatewayIdentity({
        alias: "empty-alias",
        deviceId: "dev-1",
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_NOT_FOUND" });
    await expect(
      loadGatewayIdentity({ alias: "empty-alias", credentialsDir: dir }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_NOT_FOUND" });

    // Malformed instance.json (array & bad schema)
    await writeFile(join(missingAliasDir, "instance.json"), "[]", "utf8");
    await expect(
      loadGatewayIdentity({ alias: "empty-alias", credentialsDir: dir }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_INVALID" });

    await writeFile(
      join(missingAliasDir, "instance.json"),
      JSON.stringify({ v: 2, alias: "x" }),
      "utf8",
    );
    await expect(
      loadGatewayIdentity({ alias: "empty-alias", credentialsDir: dir }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_INVALID" });
  });

  it("directory.ts covers verifyRosterJws and verifyDirectoryEnvelope edge cases", () => {
    const auth = createTestAuthorityFixture();
    const leaf1 = createTestLeafIdentity({ deviceId: "dev-1" });

    // verifyDirectoryEnvelope: expired, >90d TTL, duplicate deviceId, duplicate cert
    const expiredDir = auth.signDirectory({
      serial: 1,
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      members: [{ deviceId: "dev-1", certDer: leaf1.certDer }],
    });
    expect(() =>
      verifyDirectoryEnvelope(expiredDir, {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      }),
    ).toThrow(RemoteError);

    const tooLongDir = auth.signDirectory({
      serial: 1,
      expiresAt: new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString(),
      members: [{ deviceId: "dev-1", certDer: leaf1.certDer }],
    });
    expect(() =>
      verifyDirectoryEnvelope(tooLongDir, {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      }),
    ).toThrow(RemoteError);

    const dupDeviceDir = auth.signDirectory({
      serial: 1,
      members: [
        { deviceId: "dev-1", certDer: leaf1.certDer },
        { deviceId: "dev-1", certDer: leaf1.certDer },
      ],
    });
    expect(() =>
      verifyDirectoryEnvelope(dupDeviceDir, {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      }),
    ).toThrow(RemoteError);

    // verifyRosterJws edge cases
    const validJws = auth.signRoster({
      generation: 3,
      epoch: 1,
      members: [
        "dev-1",
        { deviceId: "dev-2" },
        { id: "dev-3" },
        { keyId: "dev-4" },
      ] as unknown as string[],
    });
    const verified = verifyRosterJws(
      validJws,
      auth.rootKeyId,
      auth.rootPublicKey,
    );
    expect(verified.members.has("dev-1")).toBe(true);
    expect(verified.members.has("dev-2")).toBe(true);
    expect(verified.members.has("dev-3")).toBe(true);
    expect(verified.members.has("dev-4")).toBe(true);

    expect(() => verifyRosterJws("only.two", auth.rootKeyId)).toThrow(
      RemoteError,
    );
    const badJson = `${Buffer.from("notjson").toString("base64url")}.${Buffer.from("{}").toString("base64url")}.${Buffer.from("sig").toString("base64url")}`;
    expect(() => verifyRosterJws(badJson, auth.rootKeyId)).toThrow(RemoteError);

    const mkJws = (h: unknown, p: unknown) =>
      `${Buffer.from(JSON.stringify(h)).toString("base64url")}.${Buffer.from(JSON.stringify(p)).toString("base64url")}.${Buffer.alloc(64).toString("base64url")}`;

    expect(() => verifyRosterJws(mkJws([], {}), auth.rootKeyId)).toThrow(
      RemoteError,
    );
    expect(() =>
      verifyRosterJws(
        mkJws({ alg: "HS256", typ: "ipab-roster-v1+jws" }, {}),
        auth.rootKeyId,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyRosterJws(
        mkJws({ alg: "EdDSA", typ: "wrong" }, {}),
        auth.rootKeyId,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyRosterJws(
        mkJws(
          { alg: "EdDSA", typ: "ipab-roster-v1+jws", kid: "other-root" },
          {},
        ),
        auth.rootKeyId,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyRosterJws(
        mkJws(
          { alg: "EdDSA", typ: "ipab-roster-v1+jws", kid: auth.rootKeyId },
          {},
        ),
        auth.rootKeyId,
        auth.rootPublicKey,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyRosterJws(
        mkJws(
          { alg: "EdDSA", typ: "ipab-roster-v1+jws" },
          { root: "wrong", generation: 1, members: [] },
        ),
        auth.rootKeyId,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyRosterJws(
        mkJws(
          { alg: "EdDSA", typ: "ipab-roster-v1+jws", kid: auth.rootKeyId },
          { generation: 1 },
        ),
        auth.rootKeyId,
      ),
    ).toThrow(RemoteError);
  });

  it("connections.ts enforces quotas, directory expiry fence, and stopping state", async () => {
    const auth = createTestAuthorityFixture();
    const cliLeaf = createTestLeafIdentity({ deviceId: "dev-cli" });
    const dirRaw = auth.signDirectory({
      serial: 1,
      members: [{ deviceId: "dev-cli", certDer: cliLeaf.certDer }],
    });
    const verifiedDir = verifyDirectoryEnvelope(dirRaw, {
      directorySigningPublicKey: auth.directoryPublicKeyPem,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
    });

    const cliMemberKeys = new Map(
      [...verifiedDir.membersByDeviceId.values()].map((m) => [
        m.deviceId,
        m.memberX,
      ]),
    );
    const membership: MembershipSource = {
      readCurrent() {
        return Promise.resolve({
          root: auth.rootKeyId,
          generation: 1n,
          epoch: 1n,
          members: new Set(["dev-cli"]),
          memberKeys: cliMemberKeys,
          rosterDigest: "d1",
          rawRosterJws: "",
        });
      },
      onInvalidate() {
        return () => {};
      },
    };

    let fakeNow = Date.now();
    const mgr = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
      membership,
      limits: {
        maxInFlightRequests: 2,
        maxActiveStreams: 1,
        maxStreamsPerMember: 1,
        maxSsePerMember: 1,
      },
      nowFn: () => fakeNow,
    });
    await mgr.refreshNow();

    const sock = {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: cliLeaf.certDer }),
      destroy: () => {},
    } as unknown as TLSSocket;

    // Stream quota & SSE quota
    const s1 = await mgr.beginRequest(sock, { isStream: true, isSse: true });
    await expect(
      mgr.beginRequest(sock, { isStream: true, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 429 });
    await expect(
      mgr.beginRequest(sock, { isStream: false, isSse: true }),
    ).rejects.toMatchObject({ statusCode: 429 });

    // In-flight quota (1 + 1 = 2, 3rd rejects 429)
    const r2 = await mgr.beginRequest(sock, { isStream: false, isSse: false });
    await expect(
      mgr.beginRequest(sock, { isStream: false, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 429 });

    s1.release();
    s1.release(); // idempotent
    r2.release();

    // Directory expiry fence
    fakeNow = verifiedDir.expiresAtMs + 1000;
    await expect(
      mgr.beginRequest(sock, { isStream: false, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 503 });

    // Stopping state
    await mgr.drainAndClose(200);
    await expect(
      mgr.beginRequest(sock, { isStream: false, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 503 });

    // Failure modes in readAndApplySnapshot: read throws, root mismatch, generation too low
    const failingMembership: MembershipSource = {
      readCurrent() {
        return Promise.reject(new Error("boom"));
      },
      onInvalidate() {
        return () => {};
      },
    };
    const mgrFail = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
      membership: failingMembership,
    });
    await mgrFail.refreshNow();
    await expect(
      mgrFail.beginRequest(sock, { isStream: false, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 503 });
    await mgrFail.drainAndClose(50);

    const rootMismatchMembership: MembershipSource = {
      readCurrent() {
        return Promise.resolve({
          root: "wrong-root",
          generation: 1n,
          epoch: 1n,
          members: new Set(["dev-cli"]),
          rosterDigest: "d1",
          rawRosterJws: "",
        });
      },
      onInvalidate() {
        return () => {};
      },
    };
    const mgrRoot = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
      membership: rootMismatchMembership,
    });
    await mgrRoot.refreshNow();
    await expect(
      mgrRoot.beginRequest(sock, { isStream: false, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 503 });
    await mgrRoot.drainAndClose(50);

    const dirMinGen = verifyDirectoryEnvelope(
      auth.signDirectory({
        serial: 2,
        minGeneration: 5,
        members: [{ deviceId: "dev-cli", certDer: cliLeaf.certDer }],
      }),
      {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      },
    );
    const lowGenMembership: MembershipSource = {
      readCurrent() {
        return Promise.resolve({
          root: auth.rootKeyId,
          generation: 2n,
          epoch: 1n,
          members: new Set(["dev-cli"]),
          rosterDigest: "d2",
          rawRosterJws: "",
        });
      },
      onInvalidate() {
        return () => {};
      },
    };
    const mgrLow = new GatewayConnectionManager({
      directory: { ...dirMinGen, minGeneration: 5n },
      identity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
      membership: lowGenMembership,
    });
    await mgrLow.refreshNow();
    await expect(
      mgrLow.beginRequest(sock, { isStream: false, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 503 });

    // Self-membership removal, generation/epoch rollback, and same-generation divergence fail closed
    const reasons: (string | null)[] = [];
    let dynamicSnap = {
      root: auth.rootKeyId,
      generation: 3n,
      epoch: 2n,
      members: new Set(["dev-cli"]),
      memberKeys: cliMemberKeys,
      rosterDigest: "digest-gen3-a",
      rawRosterJws: "",
    };
    const dynamicMembership: MembershipSource = {
      readCurrent: () => Promise.resolve(dynamicSnap),
      onInvalidate: () => () => {},
    };
    const mgrMono = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
      membership: dynamicMembership,
      onAvailabilityChanged: (_ok, reason) => {
        reasons.push(reason);
      },
    });
    await mgrMono.refreshNow();
    expect(reasons.at(-1)).toBeNull();

    // 1. Same-generation digest divergence -> ROSTER_DIVERGENCE_DETECTED
    dynamicSnap = { ...dynamicSnap, rosterDigest: "digest-gen3-fork" };
    await mgrMono.refreshNow();
    expect(reasons.at(-1)).toBe("ROSTER_DIVERGENCE_DETECTED");

    // 2. Generation rollback -> ROSTER_ROLLBACK_DETECTED
    dynamicSnap = {
      ...dynamicSnap,
      generation: 2n,
      rosterDigest: "digest-gen2",
    };
    await mgrMono.refreshNow();
    expect(reasons.at(-1)).toBe("ROSTER_ROLLBACK_DETECTED");

    // 3. Host self removed from roster -> SELF_NOT_MEMBER (records self tuple invalidation)
    dynamicSnap = {
      ...dynamicSnap,
      generation: 4n,
      epoch: 3n,
      members: new Set(["dev-other"]),
      rosterDigest: "digest-gen4-no-self",
    };
    await mgrMono.refreshNow();
    expect(reasons.at(-1)).toBe("SELF_NOT_MEMBER");

    const cliDirMemberX = verifiedDir.membersByDeviceId.get("dev-cli")!.memberX;
    // 4. Self re-added at same directory serial -> SELF_REENDORSEMENT_REQUIRED
    dynamicSnap = {
      ...dynamicSnap,
      generation: 5n,
      epoch: 3n,
      members: new Set(["dev-cli"]),
      memberKeys: new Map([["dev-cli", cliDirMemberX]]),
      rosterDigest: "digest-gen5-self-back",
    };
    await mgrMono.refreshNow();
    expect(reasons.at(-1)).toBe("SELF_REENDORSEMENT_REQUIRED");
    await mgrMono.drainAndClose(50);

    // 5. Epoch continuity gap (> +1) without covering directory.minGeneration -> DIRECTORY_MIN_GENERATION_BELOW_EPOCH_GAP
    const gapReasons: (string | null)[] = [];
    let gapSnap = {
      root: auth.rootKeyId,
      generation: 1n,
      epoch: 1n,
      members: new Set(["dev-cli"]),
      memberKeys: new Map([["dev-cli", cliDirMemberX]]),
      rosterDigest: "gap-g1",
      rawRosterJws: "",
    };
    const mgrGap = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
      membership: {
        readCurrent: () => Promise.resolve(gapSnap),
        onInvalidate: () => () => {},
      },
      onAvailabilityChanged: (_ok, reason) => {
        gapReasons.push(reason);
      },
    });
    await mgrGap.refreshNow();
    expect(gapReasons.at(-1)).toBeNull();
    gapSnap = {
      ...gapSnap,
      generation: 5n,
      epoch: 4n,
      rosterDigest: "gap-g5",
    };
    await mgrGap.refreshNow();
    expect(gapReasons.at(-1)).toBe("DIRECTORY_MIN_GENERATION_BELOW_EPOCH_GAP");
    await mgrGap.drainAndClose(50);

    // 6. Persisted revokedTupleMinSerials & requiredDirectoryMinGeneration from MembershipSource
    const persistedReasons: (string | null)[] = [];
    const mgrPersisted = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
      membership: {
        readCurrent: () =>
          Promise.resolve({
            root: auth.rootKeyId,
            generation: 2n,
            epoch: 2n,
            members: new Set(["dev-cli"]),
            memberKeys: new Map([["dev-cli", cliDirMemberX]]),
            revokedTupleMinSerials: new Map([
              [
                `${auth.rootKeyId}|dev-cli|${cliDirMemberX}`,
                verifiedDir.serial,
              ],
            ]),
            requiredDirectoryMinGeneration: 10n,
            rosterDigest: "persisted-g2",
            rawRosterJws: "",
          }),
        onInvalidate: () => () => {},
      },
      onAvailabilityChanged: (_ok, reason) => {
        persistedReasons.push(reason);
      },
    });
    await mgrPersisted.refreshNow();
    expect(persistedReasons.at(-1)).toBe("SELF_REENDORSEMENT_REQUIRED");
    await mgrPersisted.drainAndClose(50);
    await mgrLow.drainAndClose(50);
  });

  it("client.ts, routes.ts, and directory.ts cover error propagation, 206 partial content, 404/400 routes, and parser helpers", async () => {
    // directory.ts helper edge cases
    expect(() => decodeBase64Url("", "x")).toThrow(RemoteError);
    expect(() => decodeBase64Url("===", "x")).toThrow(RemoteError);
    expect(() => decodeBase64Url("AB", "x")).toThrow(RemoteError); // non-canonical
    expect(parseU64(0, "n")).toBe(0n);
    expect(parseU64("42", "n")).toBe(42n);
    expect(parseU64(7n, "n")).toBe(7n);
    expect(() => parseU64(-1, "n")).toThrow(RemoteError);
    expect(() => parseU64("01", "n")).toThrow(RemoteError);
    expect(() => parseU64({}, "n")).toThrow(RemoteError);
    expect(() => parseU64(-1n, "n")).toThrow(RemoteError);
    expect(() => verifyLeafCertificate(Buffer.alloc(0), "d")).toThrow(
      RemoteError,
    );
    expect(() => verifyLeafCertificate(Buffer.from("not-der"), "d")).toThrow(
      RemoteError,
    );

    // Live server returning HostApiError on stream methods + 206 partial content + 400 parse error + 404
    const auth = createTestAuthorityFixture();
    const srvLeaf = createTestLeafIdentity({ deviceId: "dev-srv" });
    const cliLeaf = createTestLeafIdentity({ deviceId: "dev-cli" });
    const verifiedDir = verifyDirectoryEnvelope(
      auth.signDirectory({
        serial: 1,
        members: [
          { deviceId: "dev-srv", certDer: srvLeaf.certDer },
          { deviceId: "dev-cli", certDer: cliLeaf.certDer },
        ],
      }),
      {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      },
    );

    let failStreams = true;
    const hostApi = {
      host: {
        status: () => Promise.resolve({ ok: true }),
      },
      services: {
        inspect: () => Promise.resolve({ ok: true }),
      },
      content: {
        putFile: () =>
          Promise.reject(new HostApiError("CONFLICT", "upload rejected", 409)),
        putCar: () =>
          Promise.reject(new HostApiError("CONFLICT", "car rejected", 409)),
        getFile: () => {
          if (failStreams) {
            return Promise.reject(
              new HostApiError("NOT_FOUND", "file missing", 404),
            );
          }
          return Promise.resolve({
            status: 206 as const,
            rootCid: "bafyroot",
            nodeCid: "bafynode",
            etag: '"e1"',
            acceptRanges: "bytes" as const,
            contentLength: 3,
            contentRange: "bytes 0-2/10",
            bytes: (async function* () {
              await Promise.resolve();
              yield Buffer.from("abc");
            })(),
            cancel() {},
          });
        },
        getCar: () =>
          Promise.reject(new HostApiError("NOT_FOUND", "car missing", 404)),
      },
      openEvents: () =>
        Promise.reject(new HostApiError("INTERNAL_ERROR", "events down", 500)),
    } as unknown as HostApi;

    const membership: MembershipSource = {
      readCurrent() {
        return Promise.resolve({
          root: auth.rootKeyId,
          generation: 1n,
          epoch: 1n,
          members: new Set(["dev-srv", "dev-cli"]),
          memberKeys: new Map(
            [...verifiedDir.membersByDeviceId.values()].map((m) => [
              m.deviceId,
              m.memberX,
            ]),
          ),
          rosterDigest: "d1",
          rawRosterJws: "",
        });
      },
      onInvalidate() {
        return () => {};
      },
    };

    const handle = await startGatewayServer({
      hostApi,
      membership,
      identity: { keyPem: srvLeaf.keyPem, certPem: srvLeaf.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
    });

    const conn = connectRemoteHostDirect({
      origin: handle.origin,
      targetDeviceId: "dev-srv",
      targetLeafPem: srvLeaf.certPem,
      targetLeafSha256: srvLeaf.certSha256,
      clientIdentity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
    });

    try {
      // With explicit AbortSignal
      await conn.client.hostStatus({ signal: new AbortController().signal });

      // Protocol/Host errors on all 5 stream methods
      await expect(conn.client.uploadFile(Buffer.from("hi"))).rejects.toThrow();
      await expect(conn.client.uploadCar(Buffer.from("hi"))).rejects.toThrow();
      await expect(
        conn.client.downloadFile({
          target: { root: "bafyroot", path: "a.txt" },
        }),
      ).rejects.toThrow();
      await expect(
        conn.client.downloadCar({
          target: { root: "bafyroot", path: "a.txt" },
        }),
      ).rejects.toThrow();
      await expect(
        conn.client.openEvents({ topics: [], sessions: [] }),
      ).rejects.toThrow();

      // 206 Partial Content with Content-Range header
      failStreams = false;
      const dl = await conn.client.downloadFile({
        target: { root: "bafyroot", path: "a.txt" },
        range: "bytes=0-2",
      });
      const chunks: Uint8Array[] = [];
      for await (const c of dl.stream) {
        chunks.push(c instanceof Uint8Array ? c : Buffer.from(String(c)));
      }
      expect(Buffer.concat(chunks).toString("utf8")).toBe("abc");

      // Invalid input -> 400 (hits wrapInputParse catch)
      await expect(conn.client.serviceInspect("")).rejects.toThrow();
    } finally {
      conn.close();
      await handle.close();
    }

    // Closed-port transport errors on all 5 stream methods + JSON
    const deadConn = connectRemoteHostDirect({
      origin: handle.origin,
      targetDeviceId: "dev-srv",
      targetLeafPem: srvLeaf.certPem,
      targetLeafSha256: srvLeaf.certSha256,
      clientIdentity: { keyPem: cliLeaf.keyPem, certPem: cliLeaf.certPem },
    });
    try {
      await expect(deadConn.client.hostStatus()).rejects.toThrow(RemoteError);
      await expect(
        deadConn.client.uploadFile(Buffer.from("hi")),
      ).rejects.toThrow(RemoteError);
      await expect(
        deadConn.client.uploadCar(Buffer.from("hi")),
      ).rejects.toThrow(RemoteError);
      await expect(
        deadConn.client.downloadFile({
          target: { root: "bafyroot", path: "a.txt" },
        }),
      ).rejects.toThrow(RemoteError);
      await expect(
        deadConn.client.downloadCar({
          target: { root: "bafyroot", path: "a.txt" },
        }),
      ).rejects.toThrow(RemoteError);
      await expect(
        deadConn.client.openEvents({ topics: [], sessions: [] }),
      ).rejects.toThrow(RemoteError);
    } finally {
      deadConn.close();
    }
  });

  it("covers remaining branches in directory.ts, remotes.ts, connections.ts, client.ts, routes.ts, server.ts, and identity.ts", async () => {
    const dir = await makeTempDir();
    const auth = createTestAuthorityFixture();
    const leaf1 = createTestLeafIdentity({ deviceId: "dev-1" });
    const leaf2 = createTestLeafIdentity({ deviceId: "dev-2" });

    const signRawPayload = (
      payloadObj: unknown,
      key = auth.directoryPrivateKey,
    ) => {
      const payloadB64 = Buffer.from(
        JSON.stringify(payloadObj),
        "utf8",
      ).toString("base64url");
      const signingInput = Buffer.concat([
        Buffer.from("ipab.gateway.members.v1\n", "utf8"),
        Buffer.from(payloadB64, "ascii"),
      ]);
      const sigB64 = sign(null, signingInput, key).toString("base64url");
      return Buffer.from(
        JSON.stringify({ payload: payloadB64, signature: sigB64 }),
        "utf8",
      );
    };
    const baseOpts = {
      directorySigningPublicKey: auth.directoryPublicKey,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
    };

    // directory.ts envelope & payload validation branches
    expect(() => verifyDirectoryEnvelope("", baseOpts)).toThrow(RemoteError);
    expect(() => verifyDirectoryEnvelope("{bad", baseOpts)).toThrow(
      RemoteError,
    );
    expect(() => verifyDirectoryEnvelope("[]", baseOpts)).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        JSON.stringify({ payload: "a", signature: "b", extra: 1 }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(JSON.stringify({ payload: "a" }), baseOpts),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        JSON.stringify({ payload: 1, signature: 2 }),
        baseOpts,
      ),
    ).toThrow(RemoteError);

    // Non-Ed25519 directory signing key
    const ecKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect(() =>
      verifyDirectoryEnvelope(signRawPayload({ v: 1 }), {
        ...baseOpts,
        directorySigningPublicKey: ecKey.publicKey,
      }),
    ).toThrow(RemoteError);

    // Wrong fingerprint
    expect(() =>
      verifyDirectoryEnvelope(signRawPayload({ v: 1 }), {
        ...baseOpts,
        expectedDirectoryKeyFingerprint: "00".repeat(32),
      }),
    ).toThrow(RemoteError);

    // Key-purpose isolation N === R
    expect(() =>
      verifyDirectoryEnvelope(signRawPayload({ v: 1 }), {
        ...baseOpts,
        expectedRoot: auth.directoryKeyFingerprint,
      }),
    ).toThrow(RemoteError);

    // Short signature (<64 bytes) & invalid signature
    expect(() =>
      verifyDirectoryEnvelope(
        JSON.stringify({
          payload: Buffer.from("{}").toString("base64url"),
          signature: Buffer.alloc(16).toString("base64url"),
        }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        JSON.stringify({
          payload: Buffer.from("{}").toString("base64url"),
          signature: Buffer.alloc(64).toString("base64url"),
        }),
        baseOpts,
      ),
    ).toThrow(RemoteError);

    // Malformed payload JSON & non-object payload
    {
      const badPayloadB64 = Buffer.from("{bad", "utf8").toString("base64url");
      const sig = sign(
        null,
        Buffer.concat([
          Buffer.from("ipab.gateway.members.v1\n", "utf8"),
          Buffer.from(badPayloadB64, "ascii"),
        ]),
        auth.directoryPrivateKey,
      ).toString("base64url");
      expect(() =>
        verifyDirectoryEnvelope(
          JSON.stringify({ payload: badPayloadB64, signature: sig }),
          baseOpts,
        ),
      ).toThrow(RemoteError);
    }
    expect(() => verifyDirectoryEnvelope(signRawPayload([]), baseOpts)).toThrow(
      RemoteError,
    );

    const futureIso = new Date(Date.now() + 3600_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");
    const validPayload = {
      v: 1,
      root: auth.rootKeyId,
      serial: "5",
      minGeneration: "1",
      expiresAt: futureIso,
      members: [],
    };
    expect(() =>
      verifyDirectoryEnvelope(
        signRawPayload({ ...validPayload, v: 2 }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        signRawPayload({ ...validPayload, root: "other" }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(signRawPayload(validPayload), {
        ...baseOpts,
        minSerial: 10n,
      }),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        signRawPayload({ ...validPayload, expiresAt: "2026-01-01" }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        signRawPayload({ ...validPayload, members: "not-array" }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        signRawPayload({ ...validPayload, members: [null] }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        signRawPayload({
          ...validPayload,
          members: [{ deviceId: "", memberX: "x", certDer: "a" }],
        }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyDirectoryEnvelope(
        signRawPayload({
          ...validPayload,
          members: [
            {
              deviceId: "dev-1",
              memberX: auth.directoryKeyFingerprint,
              certDer: leaf1.certDer.toString("base64url"),
            },
          ],
        }),
        baseOpts,
      ),
    ).toThrow(RemoteError);
    // Duplicate leaf cert under two different deviceIds -> SAN check rejects or dup cert
    expect(() => verifyLeafCertificate(leaf1.certDer, "wrong-device")).toThrow(
      RemoteError,
    );
    expect(() => verifyLeafCertificate(leaf1.certDer, "dev-1", 0)).toThrow(
      RemoteError,
    );

    // remotes.ts branches
    expect(
      resolveRemotesFilePath({ IPAB_REMOTES_PATH: join(dir, "r.json") }),
    ).toBe(join(dir, "r.json"));
    expect(resolveRemotesFilePath({ USERPROFILE: dir })).toContain(
      "remotes.json",
    );
    expect(resolveRemotesFilePath({})).toContain("remotes.json");
    const rPath = join(dir, "bad-remotes.json");
    await writeFile(rPath, "[]", "utf8");
    await expect(listRemotes({ remotesPath: rPath })).rejects.toThrow(
      RemoteError,
    );
    await writeFile(rPath, JSON.stringify({ v: 2, remotes: {} }), "utf8");
    await expect(listRemotes({ remotesPath: rPath })).rejects.toThrow(
      RemoteError,
    );
    const rPath2 = join(dir, "ok-remotes.json");
    await expect(
      addRemote(
        {
          alias: "r1",
          origin: "https://127.0.0.1:4443",
          deviceId: "   ",
          identityRef: "id1",
        },
        { remotesPath: rPath2 },
      ),
    ).rejects.toThrow(RemoteError);
    expect(await removeRemote("missing", { remotesPath: rPath2 })).toBe(false);

    // identity.ts: checkOpenSsl3 non-zero exit & unsupported version + credentials root default
    expect(resolveGatewayCredentialsRoot({})).toContain(".ipab");
    await expect(
      checkOpenSsl3({ opensslBin: process.execPath, env: process.env }),
    ).rejects.toMatchObject({ code: "OPENSSL_3_REQUIRED" });

    // connections.ts: attachServer + socket eviction on member removal + invalidateNow + drainAndClose
    const verifiedDir = verifyDirectoryEnvelope(
      auth.signDirectory({
        serial: 1,
        members: [
          { deviceId: "dev-1", certDer: leaf1.certDer },
          { deviceId: "dev-2", certDer: leaf2.certDer },
        ],
      }),
      baseOpts,
    );
    let currentMembers = new Set(["dev-1", "dev-2"]);
    let invalidateCb: (() => void) | null = null;
    let currentGen = 1n;
    const dynMemberKeys = new Map(
      [...verifiedDir.membersByDeviceId.values()].map((m) => [
        m.deviceId,
        m.memberX,
      ]),
    );
    const dynMembership: MembershipSource = {
      readCurrent() {
        return Promise.resolve({
          root: auth.rootKeyId,
          generation: currentGen,
          epoch: 1n,
          members: new Set(currentMembers),
          memberKeys: dynMemberKeys,
          rosterDigest: [...currentMembers].join(","),
          rawRosterJws: "",
        });
      },
      onInvalidate(cb) {
        invalidateCb = cb;
        return () => {
          invalidateCb = null;
        };
      },
    };
    const mgr = new GatewayConnectionManager({
      directory: verifiedDir,
      membership: dynMembership,
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
    });
    const fakeServer = Object.assign(new EventEmitter(), {
      setSecureContext: () => {},
      close: (cb?: () => void) => cb?.(),
    });
    mgr.attachServer(fakeServer as never);
    await mgr.refreshNow();

    let destroyed = false;
    const fakeSock = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf2.certDer }),
      destroy: () => {
        destroyed = true;
      },
    }) as unknown as TLSSocket;
    fakeServer.emit("secureConnection", fakeSock);

    // Hold a short request & SSE request for dev-2, then evict dev-2 via invalidate callback
    const req1 = await mgr.beginRequest(fakeSock, {
      isStream: true,
      isSse: true,
    });
    currentGen = 2n;
    currentMembers = new Set(["dev-1"]);
    (invalidateCb as (() => void) | null)?.();
    await mgr.refreshNow();
    expect(destroyed).toBe(true);
    expect(req1.tracked.controller.signal.aborted).toBe(true);
    req1.release();

    // Drain with an active non-stream request
    const fakeSock1 = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf1.certDer }),
      destroy: () => {},
    }) as unknown as TLSSocket;
    const shortReq = await mgr.beginRequest(fakeSock1, {
      isStream: false,
      isSse: false,
    });
    setTimeout(() => {
      shortReq.release();
    }, 20);
    await mgr.drainAndClose(300);

    // server.ts + routes.ts + client.ts: LOCAL_ONLY_ROUTES (hostShutdown, trustInstall) & env/nowMs options
    const srvHostApi = {
      host: { status: () => Promise.resolve({ deviceId: "dev-1" }) },
    } as unknown as HostApi;
    const ctrl = createGatewayController({
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
      limits: { maxInFlightRequests: 16 },
    });
    const stStart = await ctrl.start({
      stateDir: dir,
      signal: new AbortController().signal,
      hostApi: srvHostApi,
      membership: {
        readCurrent() {
          return Promise.resolve({
            root: auth.rootKeyId,
            generation: 1n,
            epoch: 1n,
            members: new Set(["dev-1", "dev-2"]),
            memberKeys: dynMemberKeys,
            rosterDigest: "r",
            rawRosterJws: "",
          });
        },
        onInvalidate() {
          return () => {};
        },
      },
      deviceId: "dev-1",
    });
    // Second start returns current status without re-binding
    const stAgain = await ctrl.start({
      stateDir: dir,
      signal: new AbortController().signal,
      hostApi: srvHostApi,
      membership: dynMembership,
      deviceId: "dev-1",
    });
    expect(stAgain.endpoint).toBe(stStart.endpoint);

    const conn2 = connectRemoteHostDirect({
      origin: stStart.endpoint!,
      targetDeviceId: "dev-1",
      targetLeafPem: leaf1.certPem,
      targetLeafSha256: leaf1.certSha256,
      clientIdentity: { keyPem: leaf2.keyPem, certPem: leaf2.certPem },
    });
    try {
      await expect(conn2.client.hostShutdown()).rejects.toThrow();
      await expect(
        conn2.client.trustInstall({ kind: "decision", raw: "x" } as never),
      ).rejects.toThrow();
    } finally {
      conn2.close();
      await ctrl.stop({ deadlineMs: 300 });
    }
  });

  it("closes final branch gaps in connections, client, server, identity, and tls", async () => {
    const dir = await makeTempDir();
    const remotesPath = join(dir, "remotes.json");
    const auth = createTestAuthorityFixture();
    const leaf1 = createTestLeafIdentity({ deviceId: "dev-1" });
    const leaf2 = createTestLeafIdentity({ deviceId: "dev-2" });
    const leaf3 = createTestLeafIdentity({ deviceId: "dev-3" });
    const dirRaw = auth.signDirectory({
      serial: 1,
      members: [
        { deviceId: "dev-1", certDer: leaf1.certDer },
        { deviceId: "dev-2", certDer: leaf2.certDer },
      ],
    });
    const verifiedDir = verifyDirectoryEnvelope(dirRaw, {
      directorySigningPublicKey: auth.directoryPublicKey,
      expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
      expectedRoot: auth.rootKeyId,
    });

    // identity.ts: empty env sanitization + default openssl binary (resolves 3.x or fails closed)
    await expect(
      checkOpenSsl3({ opensslBin: "nonexistent-bin", env: {} }),
    ).rejects.toMatchObject({ code: "OPENSSL_3_REQUIRED" });
    try {
      const res = await checkOpenSsl3({ env: process.env });
      expect(res).toMatchObject({ available: true, major: 3 });
    } catch (err) {
      expect(err).toMatchObject({ code: "OPENSSL_3_REQUIRED" });
    }

    // connections.ts: connection / secureConnection limits, close cleanup, unauthorized peer, getters, stopped no-ops
    const finalMemberKeys = new Map(
      [...verifiedDir.membersByDeviceId.values()].map((m) => [
        m.deviceId,
        m.memberX,
      ]),
    );
    const finalRoster1 = auth.signRoster({
      generation: 1,
      epoch: 1,
      members: ["dev-1", "dev-2"],
    });
    const membership: MembershipSource = {
      readCurrent() {
        return Promise.resolve({
          root: auth.rootKeyId,
          generation: 1n,
          epoch: 1n,
          members: new Set(["dev-1", "dev-2"]),
          memberKeys: finalMemberKeys,
          rosterDigest: "d1",
          rawRosterJws: finalRoster1,
        });
      },
      onInvalidate() {
        return () => {};
      },
    };
    const mgr = new GatewayConnectionManager({
      directory: verifiedDir,
      membership,
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      limits: {
        maxTcpConnections: 1,
        maxConnectionsPerMember: 1,
      },
    });
    const fakeServer = Object.assign(new EventEmitter(), {
      setSecureContext: () => {},
      close: (cb?: () => void) => cb?.(),
    });
    mgr.attachServer(fakeServer as never);

    // secureConnection while frozen -> destroyed
    let dFrozen = false;
    const frozenSock = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf2.certDer }),
      destroy: () => {
        dFrozen = true;
      },
    }) as unknown as TLSSocket;
    fakeServer.emit("secureConnection", frozenSock);
    expect(dFrozen).toBe(true);

    await mgr.refreshNow();
    expect(mgr.getAuthorizedLeafPems().length).toBe(2);
    expect(mgr.isFrozen()).toBe(false);
    expect(mgr.getUnavailableReason()).toBeNull();

    // Raw TCP connection limit (max 1) + close cleanup
    let dTcp = false;
    const tcp1 = Object.assign(new EventEmitter(), { destroy: () => {} });
    const tcp2 = Object.assign(new EventEmitter(), {
      destroy: () => {
        dTcp = true;
      },
    });
    fakeServer.emit("connection", tcp1);
    fakeServer.emit("connection", tcp2);
    expect(dTcp).toBe(true);
    tcp1.emit("close");

    // Unauthorized secureConnection -> destroyed
    let dUnauth = false;
    const unauthSock = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf3.certDer }),
      destroy: () => {
        dUnauth = true;
      },
    }) as unknown as TLSSocket;
    fakeServer.emit("secureConnection", unauthSock);
    expect(dUnauth).toBe(true);
    await expect(
      mgr.beginRequest(unauthSock, { isStream: false, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Per-member TLS connection limit (max 1) + close cleanup
    let dPerMember = false;
    const tls1 = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf2.certDer }),
      destroy: () => {},
    }) as unknown as TLSSocket;
    const tls2 = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf2.certDer }),
      destroy: () => {
        dPerMember = true;
      },
    }) as unknown as TLSSocket;
    fakeServer.emit("secureConnection", tls1);
    fakeServer.emit("secureConnection", tls2);
    expect(dPerMember).toBe(true);
    tls1.emit("close");

    // Stopped no-ops
    await mgr.drainAndClose(100);
    mgr.invalidateNow();
    await mgr.refreshNow();

    // tls.ts: non-TLSv1.3 & missing peer cert
    const badProtoSock = {
      authorized: true,
      getProtocol: () => "TLSv1.2",
      getPeerCertificate: () => ({ raw: leaf2.certDer }),
    } as unknown as TLSSocket;
    expect(
      authenticatePeerSocket(badProtoSock, verifiedDir.membersByCertSha256),
    ).toBeNull();
    const emptyCertSock = {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({}),
    } as unknown as TLSSocket;
    expect(
      authenticatePeerSocket(emptyCertSock, verifiedDir.membersByCertSha256),
    ).toBeNull();

    // server.ts + client.ts: optional spreads (env, nowMs, membershipReadTimeoutMs, fallbackPollIntervalMs, IPv6 bindHost)
    const ctrl = createGatewayController({
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
      membershipReadTimeoutMs: 500,
      fallbackPollIntervalMs: 500,
      nowFn: () => Date.now(),
    });
    const st = await ctrl.start({
      stateDir: dir,
      signal: new AbortController().signal,
      hostApi: {
        host: {
          status: () =>
            Promise.resolve({
              deviceId: "dev-1",
              trustUnavailable: false,
              shutdownFence: false,
            }),
        },
        trust: {
          inspect: () =>
            Promise.resolve({
              root: auth.rootKeyId,
              generation: "1",
              epoch: "1",
              roster: finalRoster1,
            }),
        },
      } as unknown as HostApi,
      membership,
      deviceId: "dev-1",
    });

    await importGatewayIdentity({
      alias: "cli-env",
      deviceId: "dev-2",
      keyPem: leaf2.keyPem,
      leafDer: leaf2.certDer,
      directoryJson: dirRaw,
      directoryPublicKeyPem: auth.directoryPublicKeyPem,
      expectedRoot: auth.rootKeyId,
      rootPublicJwk: auth.rootPublicJwk,
      localVerifiedProjection: {
        root: auth.rootKeyId,
        generation: "1",
        epoch: "1",
        rosterDigest: createHash("sha256")
          .update(finalRoster1, "utf8")
          .digest("hex"),
        members: {
          "dev-1": verifiedDir.membersByDeviceId.get("dev-1")!.memberX,
          "dev-2": verifiedDir.membersByDeviceId.get("dev-2")!.memberX,
        },
      },
      credentialsDir: dir,
    });
    await addRemote(
      {
        alias: "srv-env",
        origin: st.endpoint!,
        deviceId: "dev-1",
        identityRef: "cli-env",
      },
      { remotesPath },
    );
    const customEnv = {
      ...process.env,
      IPAB_GATEWAY_CREDENTIALS_DIR: dir,
      IPAB_REMOTES_PATH: remotesPath,
    };

    const connectorEnv = createRemoteWorkbenchConnector({
      env: customEnv,
      nowMs: Date.now(),
    });
    const res = await connectorEnv.connect(
      { name: "srv-env" },
      "existing",
      (c) => c.hostStatus(),
    );
    expect(res.deviceId).toBe("dev-1");

    const probed = await probeRemoteHost({
      descriptor: { name: "srv-env" },
      env: customEnv,
      nowMs: Date.now(),
    });
    expect(probed.status.deviceId).toBe("dev-1");

    await ctrl.stop();

    // Extra branch coverage: connections.ts (multi-conn close, double invalidate, expired refresh,
    // concurrent beginRequest during refresh, kept vs removed request eviction, stream/SSE decrements)
    let releaseRead!: () => void;
    let slowRead = false;
    let mSet = new Set(["dev-1", "dev-2"]);
    let nowClock = Date.now();
    let mGen = 1n;
    const mgr2 = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      limits: {
        maxConnectionsPerMember: 2,
        maxActiveStreams: 4,
        maxStreamsPerMember: 2,
        maxSsePerMember: 2,
      },
      nowFn: () => nowClock,
      membership: {
        async readCurrent() {
          if (slowRead) {
            await new Promise<void>((r) => {
              releaseRead = r;
            });
          }
          return {
            root: auth.rootKeyId,
            generation: mGen,
            epoch: 1n,
            members: new Set(mSet),
            memberKeys: finalMemberKeys,
            rosterDigest: [...mSet].join(","),
            rawRosterJws: "",
          };
        },
        onInvalidate() {
          return () => {};
        },
      },
    });
    const fakeSrv2 = Object.assign(new EventEmitter(), {
      setSecureContext: () => {},
      close: (cb?: () => void) => cb?.(),
    });
    mgr2.attachServer(fakeSrv2 as never);
    await mgr2.refreshNow();

    // 2 TLS sockets for dev-2, close one (set still non-empty -> hits 149:if[1] & 159:if[1])
    const sA = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf2.certDer }),
      destroy: () => {},
    }) as unknown as TLSSocket;
    const sB = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf2.certDer }),
      destroy: () => {},
    }) as unknown as TLSSocket;
    const s1 = Object.assign(new EventEmitter(), {
      authorized: true,
      getProtocol: () => "TLSv1.3",
      getPeerCertificate: () => ({ raw: leaf1.certDer }),
      destroy: () => {},
    }) as unknown as TLSSocket;
    fakeSrv2.emit("secureConnection", sA);
    fakeSrv2.emit("secureConnection", sB);
    sA.emit("close");

    // 2 streams + 2 SSEs for dev-1 (per-member stream limit & non-zero decrement branches)
    const stA = await mgr2.beginRequest(s1, { isStream: true, isSse: true });
    const stB = await mgr2.beginRequest(s1, { isStream: true, isSse: true });
    await expect(
      mgr2.beginRequest(s1, { isStream: true, isSse: false }),
    ).rejects.toMatchObject({ statusCode: 429 });
    stA.release();
    stB.release();

    // Hold 1 request for dev-1 (kept) and 1 for dev-2 (evicted, with cancel()) during member shrinkage
    let cancelCalled = false;
    const keptReq = await mgr2.beginRequest(s1, {
      isStream: false,
      isSse: false,
    });
    const evictedReq = await mgr2.beginRequest(sB, {
      isStream: false,
      isSse: false,
    });
    evictedReq.tracked.cancel = () => {
      cancelCalled = true;
    };

    // Double invalidate + beginRequest waiting on refreshInFlight
    slowRead = true;
    mGen = 2n;
    mSet = new Set(["dev-1"]);
    mgr2.invalidateNow();
    mgr2.invalidateNow();
    const pendingBegin = mgr2.beginRequest(s1, {
      isStream: false,
      isSse: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    slowRead = false;
    releaseRead();
    const afterRefreshReq = await pendingBegin;
    expect(cancelCalled).toBe(true);
    keptReq.release();
    evictedReq.release();
    afterRefreshReq.release();

    // Expired directory during refreshNow
    nowClock = verifiedDir.expiresAtMs + 10_000;
    await mgr2.refreshNow();
    expect(mgr2.getUnavailableReason()).toBe("DIRECTORY_EXPIRED");
    await mgr2.drainAndClose(100);

    // server.ts defaults (no bindHost/bindPort, getStatus before start) + IPv6 host
    const defCtrl = createGatewayController({
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      directory: verifiedDir,
    });
    expect(defCtrl.getStatus().state).toBe("starting");
    defCtrl.beginTrustMutationBarrier?.();
    await defCtrl.endTrustMutationBarrier?.();
    await defCtrl.stop();
    const defSt = await defCtrl.start({
      stateDir: dir,
      signal: new AbortController().signal,
      hostApi: {
        host: { status: () => Promise.resolve({ deviceId: "dev-1" }) },
      } as unknown as HostApi,
      membership,
      deviceId: "dev-1",
    });
    expect(defSt.listening).toBe(true);
    defCtrl.beginTrustMutationBarrier?.();
    defCtrl.beginTrustMutationBarrier?.();
    await defCtrl.endTrustMutationBarrier?.();
    await defCtrl.endTrustMutationBarrier?.();
    await defCtrl.stop();

    const v6Handle = await startGatewayServer({
      hostApi: {
        host: { status: () => Promise.resolve({ deviceId: "dev-1" }) },
      } as unknown as HostApi,
      membership,
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      directory: verifiedDir,
      bindHost: "::1",
      bindPort: 0,
    });
    expect(v6Handle.origin).toContain("[::1]:");
    await v6Handle.close();

    // remote-transport.ts + tls.ts + errors.ts + http-stream.ts + directory.ts final branches
    const rt = new RemoteHostTransport({
      origin: "https://127.0.0.1:4443",
      targetDeviceId: "dev-1",
      targetLeafPem: leaf1.certPem,
      targetLeafSha256: leaf1.certSha256,
      clientIdentity: { keyPem: leaf2.keyPem, certPem: leaf2.certPem },
    });
    const commitErr = rt.mapTransportError("raw-string-err", {
      method: "POST",
      path: "/v1/content/commit",
      bytesSent: true,
    }) as RemoteError;
    expect(commitErr.outcome).toBe("unknown");
    const preSendErr = rt.mapTransportError(new Error("econnrefused"), {
      method: "POST",
      path: "/v1/content/commit",
      bytesSent: false,
    }) as RemoteError;
    expect(preSendErr.outcome).toBe("failed");
    const nonCommitSentErr = rt.mapTransportError(new Error("econnreset"), {
      method: "GET",
      path: "/v1/host/status",
      bytesSent: true,
    }) as RemoteError;
    expect(nonCommitSentErr.outcome).toBe("failed");
    const existingRemoteErr = new RemoteError(
      "already",
      "REMOTE_TRANSPORT_ERROR",
    );
    expect(
      rt.mapTransportError(existingRemoteErr, {
        method: "GET",
        path: "/v1/host/status",
        bytesSent: false,
      }),
    ).toBe(existingRemoteErr);
    rt.close();

    const clientAgent = createGatewayClientAgent({
      targetDeviceId: "dev-1",
      targetLeafPem: leaf1.certPem,
      targetLeafSha256: leaf1.certSha256,
      clientIdentity: { keyPem: leaf2.keyPem, certPem: leaf2.certPem },
    });
    const checkId = (
      clientAgent.options as {
        checkServerIdentity?: (
          host: string,
          cert: { raw?: Buffer },
        ) => Error | undefined;
      }
    ).checkServerIdentity;
    expect(checkId?.("localhost", { raw: leaf2.certDer })).toBeInstanceOf(
      Error,
    );
    expect(checkId?.("localhost", {})).toBeInstanceOf(Error);
    expect(checkId?.("localhost", { raw: leaf1.certDer })).toBeInstanceOf(
      Error,
    );
    expect(
      checkId?.("localhost", {
        raw: leaf1.certDer,
        subjectaltname: `DNS:${leaf1.sanDns}`,
      } as never),
    ).toBeUndefined();
    clientAgent.destroy();

    // http-stream array Content-Encoding + errors.ts already-ended & non-Error
    expect(() => {
      validateGatewayRequestHeaders({
        headers: { "content-encoding": ["gzip", "br"] },
        rawHeaders: [],
      } as unknown as IncomingMessage);
    }).toThrow(GatewayHttpError);

    const endedRes = createMockResponse();
    sendGatewayError(
      endedRes.res,
      new GatewayHttpError("BAD", "bad msg", 400, { extra: 1 }),
    );
    expect(endedRes.statusCode()).toBe(400);
    // Calling again when writableEnded is true is a no-op
    sendGatewayError(endedRes.res, new Error("ignored"));
    const strRes = createMockResponse();
    sendGatewayError(strRes.res, "plain-string-error");
    expect(strRes.statusCode()).toBe(500);
    const hfRes1 = createMockResponse();
    sendGatewayError(
      hfRes1.res,
      Object.assign(new Error("conflict"), {
        code: "protocol.invalidRequest",
        httpStatus: 400,
        detail: { key: "k" },
      }),
    );
    expect(hfRes1.statusCode()).toBe(400);
    const hfRes2 = createMockResponse();
    sendGatewayError(
      hfRes2.res,
      Object.assign(new Error("bad"), {
        code: "protocol.invalidRequest",
        httpStatus: 400,
        detail: undefined,
      }),
    );
    expect(hfRes2.statusCode()).toBe(400);

    // directory.ts verifyRosterJws with `devices` array and unknown object entries
    const devicesJws = `${Buffer.from(
      JSON.stringify({
        alg: "EdDSA",
        typ: "ipab-roster-v1+jws",
        kid: auth.rootKeyId,
      }),
    ).toString("base64url")}.${Buffer.from(
      JSON.stringify({
        generation: 1,
        devices: ["", "dev-1", { other: true }],
      }),
    ).toString("base64url")}.${Buffer.alloc(64).toString("base64url")}`;
    const parsedDevices = verifyRosterJws(devicesJws, auth.rootKeyId);
    expect(parsedDevices.members.has("dev-1")).toBe(true);
    expect(parsedDevices.members.size).toBe(1);

    // directory.ts verifyRootJwkMatchesId & verifyRosterJws requireSignature fail-closed branches
    expect(() => verifyRootJwkMatchesId(null, auth.rootKeyId)).toThrow(
      RemoteError,
    );
    expect(() => verifyRootJwkMatchesId([], auth.rootKeyId)).toThrow(
      RemoteError,
    );
    expect(() =>
      verifyRootJwkMatchesId(
        { kty: "RSA", crv: "Ed25519", x: auth.rootPublicJwk.x },
        auth.rootKeyId,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyRootJwkMatchesId(
        { kty: "OKP", crv: "P-256", x: auth.rootPublicJwk.x },
        auth.rootKeyId,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyRootJwkMatchesId(
        { kty: "OKP", crv: "Ed25519", x: "AAAA" },
        auth.rootKeyId,
      ),
    ).toThrow(RemoteError);
    expect(() =>
      verifyRosterJws(devicesJws, auth.rootKeyId, undefined, {
        requireSignature: true,
      }),
    ).toThrow(RemoteError);

    // identity.ts updateRemoteRosterWatermark & writeLocalVerifiedProjection error/monotonic branches
    const emptyAliasDir = join(dir, "empty-alias");
    await mkdir(emptyAliasDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(emptyAliasDir, 0o700);
    }
    await expect(
      writeLocalVerifiedProjection({
        alias: "empty-alias",
        projection: {
          root: auth.rootKeyId,
          generation: "1",
          epoch: "1",
          rosterDigest: "a".repeat(64),
          members: {},
        },
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_NOT_FOUND" });
    await expect(
      updateRemoteRosterWatermark({
        alias: "no-such-wm",
        watermark: {
          root: auth.rootKeyId,
          generation: "1",
          epoch: "1",
          rosterDigest: "abc",
        },
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_NOT_FOUND" });
    await expect(
      updateRemoteRosterWatermark({
        alias: "empty-alias",
        watermark: {
          root: auth.rootKeyId,
          generation: "1",
          epoch: "1",
          rosterDigest: "abc",
        },
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_IDENTITY_NOT_FOUND" });

    // Advance watermark on cli-env then test mismatch, rollback, and divergence
    await updateRemoteRosterWatermark({
      alias: "cli-env",
      watermark: {
        root: auth.rootKeyId,
        generation: "3",
        epoch: "2",
        rosterDigest: "digest-3",
      },
      credentialsDir: dir,
    });
    await expect(
      updateRemoteRosterWatermark({
        alias: "cli-env",
        watermark: {
          root: "other-root",
          generation: "4",
          epoch: "2",
          rosterDigest: "digest-4",
        },
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROOT_MISMATCH" });
    await expect(
      updateRemoteRosterWatermark({
        alias: "cli-env",
        watermark: {
          root: auth.rootKeyId,
          generation: "2",
          epoch: "2",
          rosterDigest: "digest-2",
        },
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_ROLLBACK" });
    await expect(
      updateRemoteRosterWatermark({
        alias: "cli-env",
        watermark: {
          root: auth.rootKeyId,
          generation: "3",
          epoch: "2",
          rosterDigest: "diverged-3",
        },
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROSTER_DIVERGENCE" });
    // Idempotent same watermark succeeds
    await updateRemoteRosterWatermark({
      alias: "cli-env",
      watermark: {
        root: auth.rootKeyId,
        generation: "3",
        epoch: "2",
        rosterDigest: "digest-3",
      },
      credentialsDir: dir,
    });

    // importGatewayIdentity: mismatched localVerifiedProjection root fails closed, and re-import preserves existing fields
    await expect(
      importGatewayIdentity({
        alias: "cli-env",
        deviceId: "dev-2",
        keyPem: leaf2.keyPem,
        leafDer: leaf2.certDer,
        expectedRoot: auth.rootKeyId,
        localVerifiedProjection: {
          root: `ed25519:${"f".repeat(64)}`,
          generation: "1",
          epoch: "1",
          rosterDigest: "b".repeat(64),
          members: { "dev-2": auth.rootPublicJwk.x },
        },
        credentialsDir: dir,
      }),
    ).rejects.toMatchObject({ code: "REMOTE_ROOT_MISMATCH" });

    await importGatewayIdentity({
      alias: "cli-env",
      deviceId: "dev-2",
      keyPem: leaf2.keyPem,
      leafDer: leaf2.certDer,
      credentialsDir: dir,
    });
    const reloaded = await loadGatewayIdentity({
      alias: "cli-env",
      credentialsDir: dir,
    });
    expect(reloaded.rootPublicJwk?.x).toBe(auth.rootPublicJwk.x);
    expect(reloaded.localVerifiedProjection?.root).toBe(auth.rootKeyId);
    expect(reloaded.remoteRosterWatermark?.generation).toBe("3");

    // http-stream.ts: pumpGatewayStream post-drain gate failure aborts cleanly
    let drainGateCalls = 0;
    let drainCancelled = false;
    const drainEmitter = new EventEmitter();
    const drainRes = Object.assign(drainEmitter, {
      destroyed: false,
      writableEnded: false,
      write: () => {
        setTimeout(() => {
          drainEmitter.emit("drain");
        }, 5);
        return false;
      },
      end: () => {
        drainRes.writableEnded = true;
      },
      destroy: () => {
        drainRes.destroyed = true;
      },
    });
    await pumpGatewayStream(
      {
        bytes: (async function* () {
          await Promise.resolve();
          yield Buffer.from("chunk-1");
          yield Buffer.from("chunk-2");
        })(),
        cancel: () => {
          drainCancelled = true;
        },
      },
      drainRes as unknown as ServerResponse,
      new AbortController().signal,
      () => {
        drainGateCalls += 1;
        // Allow pre-write gate, deny post-drain gate
        return Promise.resolve(drainGateCalls === 1);
      },
    );
    expect(drainGateCalls).toBe(2);
    expect(drainCancelled).toBe(true);
    expect(drainRes.destroyed).toBe(true);

    // connections.ts: gateStreamStep aborts while waiting on mutation barrier and while waiting on refreshInFlight
    let releaseSlow!: () => void;
    let slowEnabled = false;
    const mgrGate = new GatewayConnectionManager({
      directory: verifiedDir,
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      membership: {
        async readCurrent() {
          if (slowEnabled) {
            await new Promise<void>((r) => {
              releaseSlow = r;
            });
          }
          return {
            root: auth.rootKeyId,
            generation: 1n,
            epoch: 1n,
            members: new Set(["dev-1", "dev-2"]),
            memberKeys: finalMemberKeys,
            rosterDigest: "g1",
            rawRosterJws: "",
          };
        },
        onInvalidate: () => () => {},
      },
    });
    await mgrGate.refreshNow();
    mgrGate.beginMutationBarrier();
    const acBarrier = new AbortController();
    const barrierGateP = mgrGate.gateStreamStep("dev-2", acBarrier.signal);
    acBarrier.abort();
    expect(await barrierGateP).toBe(false);
    await mgrGate.endMutationBarrierAndRefresh();

    slowEnabled = true;
    const slowRefreshP = mgrGate.refreshNow();
    const acRefresh = new AbortController();
    const refreshGateP = mgrGate.gateStreamStep("dev-2", acRefresh.signal);
    acRefresh.abort();
    expect(await refreshGateP).toBe(false);
    releaseSlow();
    await slowRefreshP;
    await mgrGate.drainAndClose(100);

    // remotes.ts malformed JSON & invalid schema + sorted listRemotes
    const badRemotes1 = join(dir, "bad-remotes-1.json");
    await writeFile(badRemotes1, "[]", "utf8");
    await expect(listRemotes({ remotesPath: badRemotes1 })).rejects.toThrow(
      /malformed/i,
    );
    const badRemotes2 = join(dir, "bad-remotes-2.json");
    await writeFile(badRemotes2, JSON.stringify({ v: 2, remotes: {} }), "utf8");
    await expect(listRemotes({ remotesPath: badRemotes2 })).rejects.toThrow(
      /invalid schema/i,
    );
    const sortRemotes = join(dir, "sort-remotes.json");
    await addRemote(
      {
        alias: "zeta",
        origin: "https://127.0.0.1:4443",
        deviceId: "dev-1",
        identityRef: "id-2",
      },
      { remotesPath: sortRemotes },
    );
    await addRemote(
      {
        alias: "alpha",
        origin: "https://127.0.0.1:4444",
        deviceId: "dev-2",
        identityRef: "id-2",
      },
      { remotesPath: sortRemotes },
    );
    const sorted = await listRemotes({ remotesPath: sortRemotes });
    expect(sorted.map((r) => r.alias)).toEqual(["alpha", "zeta"]);

    // directory.ts >256 members
    const bigEnv = auth.signDirectory({
      serial: 1,
      minGeneration: 1,
      members: Array.from({ length: 257 }, () => leaf1),
    });
    expect(() =>
      verifyDirectoryEnvelope(bigEnv, {
        directorySigningPublicKey: auth.directoryPublicKeyPem,
        expectedDirectoryKeyFingerprint: auth.directoryKeyFingerprint,
        expectedRoot: auth.rootKeyId,
      }),
    ).toThrow(/256/);

    // routes.ts 404 unknown route via real TLS server
    const notFoundHandle = await startGatewayServer({
      hostApi: {
        host: { status: () => Promise.resolve({ deviceId: "dev-1" }) },
      } as unknown as HostApi,
      membership,
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
    });
    const nfTransport = new RemoteHostTransport({
      origin: notFoundHandle.origin,
      targetDeviceId: "dev-1",
      targetLeafPem: leaf1.certPem,
      targetLeafSha256: leaf1.certSha256,
      clientIdentity: { keyPem: leaf2.keyPem, certPem: leaf2.certPem },
    });
    const nfStatus = await new Promise<number>((resolve, reject) => {
      const r = nfTransport.createRequest(
        { method: "GET", path: "/v1/does-not-exist", headers: {} },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      r.on("error", reject);
      r.end();
    });
    expect(nfStatus).toBe(404);
    nfTransport.close();
    expect(() =>
      nfTransport.createRequest({
        method: "GET",
        path: "/v1/host/status",
        headers: {},
      }),
    ).toThrow(/closed/i);
    await notFoundHandle.close();

    // identity.ts loadGatewayIdentity, initGatewayIdentity, rotateGatewayIdentity, checkOpenSsl3 branches
    const emptyIdDir = join(dir, "empty-id");
    await mkdir(emptyIdDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(emptyIdDir, 0o700);
    }
    await expect(
      loadGatewayIdentity({
        alias: "missing-alias",
        credentialsDir: emptyIdDir,
      }),
    ).rejects.toThrow();
    await expect(
      importGatewayIdentity({
        alias: "with-now",
        deviceId: "dev-1",
        keyPem: leaf1.keyPem,
        leafDer: leaf1.certDer,
        credentialsDir: emptyIdDir,
        nowMs: Date.now(),
      }),
    ).resolves.toMatchObject({ alias: "with-now", deviceId: "dev-1" });
    await expect(
      initGatewayIdentity({
        alias: "init-fail",
        deviceId: "dev-1",
        credentialsDir: emptyIdDir,
        env: customEnv,
        opensslBin: process.execPath,
      }),
    ).rejects.toThrow();
    await expect(
      rotateGatewayIdentity({
        alias: "with-now",
        deviceId: "dev-1",
        credentialsDir: emptyIdDir,
        env: customEnv,
        opensslBin: process.execPath,
      }),
    ).rejects.toThrow();

    // routes.ts: aborted stream/SSE handlers + file without contentRange
    const validCid =
      "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
    const abortHandle = await startGatewayServer({
      hostApi: {
        host: { status: () => Promise.resolve({ deviceId: "dev-1" }) },
        content: {
          getFile: async (_t: unknown, range: string | undefined) => {
            if (range === "bytes=0-0") {
              await new Promise((r) => setTimeout(r, 80));
            }
            const r = Readable.from([Buffer.from("ok")]);
            return Object.assign(r, {
              status: 200,
              rootCid: validCid,
              nodeCid: validCid,
              etag: '"ok"',
              acceptRanges: "bytes",
              contentLength: 2,
              contentRange: null,
              cancel: () => r.destroy(),
            });
          },
          getCar: async () => {
            await new Promise((r) => setTimeout(r, 80));
            const r = Readable.from([Buffer.from("car")]);
            return Object.assign(r, {
              rootCid: validCid,
              cancel: () => r.destroy(),
            });
          },
        },
        events: {
          subscribe: async () => {
            await new Promise((r) => setTimeout(r, 80));
            return (async function* () {
              await Promise.resolve();
              yield { id: "1", type: "ping", data: {} };
            })();
          },
        },
      } as unknown as HostApi,
      membership,
      identity: { keyPem: leaf1.keyPem, certPem: leaf1.certPem },
      directory: verifiedDir,
      bindHost: "127.0.0.1",
      bindPort: 0,
    });
    const abortTransport = new RemoteHostTransport({
      origin: abortHandle.origin,
      targetDeviceId: "dev-1",
      targetLeafPem: leaf1.certPem,
      targetLeafSha256: leaf1.certSha256,
      clientIdentity: { keyPem: leaf2.keyPem, certPem: leaf2.certPem },
    });
    // Non-range getFile (contentRange === null -> hits 361:if[1])
    const okFileStatus = await new Promise<number>((resolve, reject) => {
      const r = abortTransport.createRequest(
        {
          method: "GET",
          path: "/v1/content/file?path=/hello.txt",
          headers: {},
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      r.on("error", reject);
      r.end();
    });
    expect(okFileStatus).toBe(200);
    // Abort getFile, getCar, and events mid-flight (hits 348, 379, 401)
    for (const reqSpec of [
      {
        path: "/v1/content/file?path=/hello.txt",
        headers: { range: "bytes=0-0" } as Record<string, string>,
      },
      {
        path: "/v1/content/car?path=/hello.txt",
        headers: {} as Record<string, string>,
      },
      { path: "/v1/events", headers: {} as Record<string, string> },
    ]) {
      const ac = new AbortController();
      const r = abortTransport.createRequest({
        method: "GET",
        path: reqSpec.path,
        headers: reqSpec.headers,
        signal: ac.signal,
      });
      r.on("error", () => {});
      r.end();
      await new Promise((res) => setTimeout(res, 15));
      ac.abort();
      await new Promise((res) => setTimeout(res, 100));
    }
    abortTransport.close();
    await abortHandle.close();
  });
});
