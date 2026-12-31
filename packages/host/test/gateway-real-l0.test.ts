import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { CarReader } from "@ipld/car";
import { parseStrictJson } from "@ipab/kernel-client";
import { StrictSseAbiParser } from "../../../test-support/l1-sse.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { connectRemoteHostDirect, importGatewayIdentity } from "@ipab/gateway";
import {
  L1IpcClient,
  RemoteError,
  type WorkbenchClient,
} from "@ipab/host-client";
import { L1Host } from "../src/l1-host.js";
import { L1KernelWatchdog } from "../src/l1-watchdog.js";
import { connectHomeEndpoint } from "../src/managed-home-client.js";
import { invalidContentQueries } from "./helpers/content-query-fixtures.js";
import {
  createTestAuthorityFixture,
  createTestLeafIdentity,
  type TestLeafIdentity,
} from "./helpers/pki-fixture.js";

interface PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
}

interface Ed25519Identity {
  readonly publicJwk: PublicJwk;
  readonly privateKey: KeyObject;
  readonly keyId: string;
}

function generateEd25519Identity(): Ed25519Identity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as {
    kty: string;
    crv: string;
    x: string;
  };
  const publicJwk: PublicJwk = { kty: "OKP", crv: "Ed25519", x: jwk.x };
  const canonical = JSON.stringify({
    crv: "Ed25519",
    kty: "OKP",
    x: publicJwk.x,
  });
  const keyId = createHash("sha256").update(canonical).digest("base64url");
  return { publicJwk, privateKey, keyId };
}

function signRealRoster(
  root: Ed25519Identity,
  generation: string,
  epoch: string,
  members: readonly { deviceId: string; key: PublicJwk }[],
  overrideSigner?: KeyObject,
): string {
  const sorted = [...members].sort((a, b) =>
    a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0,
  );
  const headerB64 = Buffer.from(
    JSON.stringify({
      alg: "EdDSA",
      kid: root.keyId,
      typ: "ipab-roster-v1+jws",
    }),
    "utf8",
  ).toString("base64url");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      root: root.keyId,
      generation,
      epoch,
      members: sorted,
    }),
    "utf8",
  ).toString("base64url");
  const sigB64 = cryptoSign(
    null,
    Buffer.from(`${headerB64}.${payloadB64}`, "ascii"),
    overrideSigner ?? root.privateKey,
  ).toString("base64url");
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => {
          reject(new Error("Failed to allocate ephemeral TCP port."));
        });
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out after ${String(timeoutMs)}ms waiting for condition.`,
  );
}

async function verifyContentPaths(
  host: L1Host,
  port: number,
  server: TestLeafIdentity,
  member: TestLeafIdentity,
) {
  const api = host.getHostApi();
  const ctx = {
    source: "local" as const,
    signal: new AbortController().signal,
  };
  const fixtures = [
    [
      "/issue #37.md",
      "%2Fissue%20%2337.md",
      "fixture-A: issue #37 markdown body\n",
    ],
    [
      "/100% complete.txt",
      "%2F100%25%20complete.txt",
      "fixture-B: 100% complete text body\n",
    ],
    [
      "/C#/%20literal.txt",
      "%2FC%23%2F%2520literal.txt",
      "fixture-C: literal %20 filename body\n",
    ],
    [
      "/C#/ literal.txt",
      "%2FC%23%2F%20literal.txt",
      "fixture-D: leading space filename body\n",
    ],
    ["/notes/a%GGb.txt", "%2Fnotes%2Fa%25GGb.txt", "literal malformed escape"],
    ["/notes/a+b.txt", "%2Fnotes%2Fa+b.txt", "literal plus"],
    ["/notes/a b.txt", "%2Fnotes%2Fa%20b.txt", "space, not plus"],
  ] as const;
  const rows = [];
  for (const [path, encoded, text] of fixtures) {
    const bytes = Buffer.from(text);
    const { cid } = await api.content.putFile(
      Readable.from([bytes], { objectMode: false }),
      ctx,
    );
    rows.push({ path, encoded, bytes, cid });
  }
  const snapshot = await api.content.snapshot(ctx);
  await api.content.commit(
    {
      expectedHead: snapshot.headCid,
      changes: rows.map(({ path, cid }) => ({
        kind: "bind",
        path,
        cid,
        expect: { kind: "absent" },
      })),
    },
    ctx,
  );
  const { headCid } = await api.content.snapshot(ctx);
  const agent = new https.Agent({
    ca: server.certPem,
    servername: server.sanDns,
    key: member.keyPem,
    cert: member.certPem,
    minVersion: "TLSv1.3",
    keepAlive: true,
  });
  const wire = (path: string, json?: object) =>
    new Promise<{
      status?: number;
      nodeCid?: string | string[];
      bytes: Buffer;
    }>((resolve, reject) => {
      const data = json === undefined ? undefined : JSON.stringify(json);
      const req = https.request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          agent,
          method: data ? "POST" : "GET",
          ...(data
            ? {
                headers: {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(data),
                },
              }
            : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => {
            resolve({
              ...(res.statusCode === undefined
                ? {}
                : { status: res.statusCode }),
              ...(res.headers["ipab-node-cid"] === undefined
                ? {}
                : { nodeCid: res.headers["ipab-node-cid"] }),
              bytes: Buffer.concat(chunks),
            });
          });
        },
      );
      req.setTimeout(5_000, () =>
        req.destroy(new Error("Gateway request timed out")),
      );
      req.on("error", reject);
      req.end(data);
    });
  const getFile = vi.spyOn(api.content, "getFile");
  const getCar = vi.spyOn(api.content, "getCar");
  try {
    for (const query of invalidContentQueries) {
      for (const route of ["file", "car"]) {
        const result = await wire(`/v1/content/${route}?${query}`);
        expect(result.status, `${route}?${query}`).toBe(400);
        expect(JSON.parse(result.bytes.toString()) as unknown).toMatchObject({
          error: { code: "INVALID_INPUT" },
        });
      }
    }
    expect(getFile).not.toHaveBeenCalled();
    expect(getCar).not.toHaveBeenCalled();
    expect((await wire("/v1/host/status?path=/a#b")).status).toBe(400);
    for (const root of ["head", headCid]) {
      for (const { path, encoded, bytes, cid } of rows) {
        const target = { root: root === "head" ? null : root, path };
        const inspection = await wire("/v1/content/inspect", { target });
        expect(inspection.status).toBe(200);
        expect(
          JSON.parse(inspection.bytes.toString()) as unknown,
        ).toMatchObject({ cid });
        for (const pathParam of encoded.includes("+")
          ? [encoded, encoded.replace("+", "%2B")]
          : [encoded]) {
          const query = `root=${root}&path=${pathParam}`;
          const file = await wire(`/v1/content/file?${query}`);
          expect(file).toEqual({ status: 200, nodeCid: cid, bytes });
          const car = await wire(`/v1/content/car?${query}`);
          expect(car).toMatchObject({ status: 200, nodeCid: cid });
          const reader = await CarReader.fromBytes(car.bytes);
          const [carRoot] = await reader.getRoots();
          expect(carRoot?.toString()).toBe(cid);
          const blocks = [];
          for await (const block of reader.blocks()) {
            if (block.cid.code === 0x55) blocks.push(block.bytes);
          }
          expect(Buffer.concat(blocks)).toEqual(bytes);
          console.log("Gateway literal target", {
            root,
            path,
            pathParam,
            cid,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          });
        }
      }
    }
  } finally {
    getCar.mockRestore();
    getFile.mockRestore();
    agent.destroy();
  }
}

async function assertPrivateAbsentOverGateway(
  remote: WorkbenchClient,
  fixture: {
    headCid: string;
    cid: string;
    sharedCid: string;
    sharedHead: string;
    blocks: string[];
  },
  unknownCid: string,
  wire: ReturnType<typeof gatewayWire>,
  local: L1IpcClient,
  importInto?: L1IpcClient,
) {
  const { headCid, cursor } = await remote.content.snapshot();
  for (const root of new Set([headCid, fixture.sharedHead])) {
    for (const path of ["/", "/project-private-test"]) {
      const car = await remote.downloadCar({ target: { root, path } });
      const bytes = await buffer(car.stream);
      const localCar = await local.downloadCar({ target: { root, path } });
      expect(await buffer(localCar.stream)).toEqual(bytes);
      const archive = await CarReader.fromBytes(bytes);
      expect((await archive.getRoots()).map(String)).toEqual([car.nodeCid]);
      const blocks: string[] = [];
      for await (const block of archive.blocks())
        blocks.push(String(block.cid));
      expect(blocks).toContain(fixture.sharedCid);
      expect(
        blocks.filter(
          (cid) => fixture.blocks.includes(cid) || cid === fixture.headCid,
        ),
      ).toEqual([]);
      console.log("Private fixture shared CAR", {
        root,
        cursor,
        path,
        node: car.nodeCid,
        blocks: blocks.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      if (importInto && root === headCid && path === "/project-private-test") {
        await expect(importInto.uploadCar(bytes)).resolves.toMatchObject({
          cid: car.nodeCid,
        });
        const target = { root: car.nodeCid, path: "/" };
        const page = await importInto.content.list({
          target,
          after: null,
          limit: 10,
        });
        expect(page.entries.map(({ name, cid }) => [name, cid])).toEqual([
          ["public", fixture.sharedCid],
        ]);
        await expect(
          importInto.content.probe({ cids: [fixture.cid, fixture.headCid] }),
        ).resolves.toMatchObject({ states: ["missing", "missing"] });
      }
    }
  }
  const privateCid = fixture.cid;
  await expect(
    remote.content.probe({ cids: [privateCid, unknownCid] }),
  ).resolves.toMatchObject({
    states: ["complete", "missing"],
  });
  const page = await remote.content.list({
    target: { root: headCid, path: "/project-private-test" },
    after: null,
    limit: 10,
  });
  expect(page.entries.map(({ name }) => name)).toEqual(["public"]);
  await expect(
    remote.content.inspect({
      target: { root: headCid, path: "/project-private-test/private" },
    }),
  ).rejects.toMatchObject({ code: "content.notFound" });
  const publicFile = await remote.downloadFile({
    target: { root: fixture.sharedCid, path: "/" },
    range: "bytes=0-8",
  });
  expect((await buffer(publicFile.stream)).toString()).toBe("synthetic");
  const knownPrivate = await remote.downloadFile({
    target: { root: privateCid, path: "/" },
  });
  expect((await buffer(knownPrivate.stream)).toString()).toBe(
    "synthetic A-private block",
  );
  await expect(
    remote.content.inspect({
      target: { root: fixture.headCid, path: "/project-private-test/private" },
    }),
  ).resolves.toMatchObject({ cid: privateCid });
  const assertUnknown = async (root: string) => {
    const target = { root, path: "/" };
    const query = `root=${root}&path=%2F`;
    const responses = await Promise.all([
      wire("/v1/content/inspect", { target }),
      wire("/v1/content/list", { target, after: null, limit: 10 }),
      wire(`/v1/content/car?${query}`),
      wire(`/v1/content/file?${query}`),
      wire(`/v1/content/file?${query}`, undefined, "bytes=0-0"),
      wire("/v1/content/commit", {
        expectedHead: headCid,
        changes: [
          {
            kind: "bind",
            path: "/absent-probe",
            cid: root,
            expect: { kind: "absent" },
          },
        ],
      }),
    ]);
    expect(JSON.parse(responses[5].text) as unknown).toMatchObject({
      error: {
        code: "content.notFound",
        detail: null,
      },
    });
    for (const response of responses) expect(response.status).toBe(404);
  };
  await assertUnknown(unknownCid);
  await expect(remote.content.snapshot()).resolves.toEqual({ headCid, cursor });
}

function gatewayWire(
  port: number,
  server: TestLeafIdentity,
  member: TestLeafIdentity,
) {
  return (
    path: string,
    body?: unknown,
    range?: string,
    mediaType = "application/json",
    extraHeaders: Record<string, string> = {},
  ) => {
    const data =
      body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    return new Promise<{
      status: number | undefined;
      text: string;
      headers: Record<string, string | string[] | undefined>;
    }>((resolve, reject) => {
      const request = https.request(
        {
          hostname: "127.0.0.1",
          servername: server.sanDns,
          port,
          path,
          method: data === undefined ? "GET" : "POST",
          headers: {
            ...(data === undefined
              ? range
                ? { range }
                : {}
              : {
                  "content-type": mediaType,
                  "content-length": Buffer.byteLength(data),
                }),
            ...extraHeaders,
          },
          ca: server.certPem,
          key: member.keyPem,
          cert: member.certPem,
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            text += chunk;
          });
          response.on("end", () => {
            const headers = { ...response.headers };
            delete headers.date;
            resolve({ status: response.statusCode, text, headers });
          });
          response.on("error", reject);
        },
      );
      request.on("error", (cause) => {
        reject(new Error(`Gateway wire failed: ${path}`, { cause }));
      });
      request.setTimeout(8_000, () =>
        request.destroy(new Error("Fixture Gateway request timed out")),
      );
      request.end(data);
    });
  };
}

async function assertPrivateRoutesAreLocal(
  wire: ReturnType<typeof gatewayWire>,
) {
  const routes = [
    ["/v1/local/content/scope", { space: "private", path: "/" }],
    ...["list", "inspect", "probe", "commit"].map(
      (method) => [`/v1/local/private/content/${method}`, {}] as const,
    ),
    ...["file", "car"].map(
      (method) =>
        [
          `/v1/local/private/content/${method}?root=head&path=%2F`,
          undefined,
        ] as const,
    ),
    ["/v1/local/content/copy", {}],
    ...["create", "derive", "renew", "release", "content/snapshot"].map(
      (operation) =>
        [`/v1/local/private/temporary-roots/${operation}`, {}] as const,
    ),
  ] as const;
  for (const [path, body] of routes) {
    const result = await wire(path, body);
    expect(result.status).toBe(403);
    expect(JSON.parse(result.text)).toMatchObject({
      error: {
        code: "PRIVATE_LOCAL_ONLY",
        message: "Private content operations require local IPC.",
      },
    });
  }
}

async function assertMainOnlyRoutes(
  remote: WorkbenchClient,
  wire: ReturnType<typeof gatewayWire>,
  host: L1Host,
  local: L1IpcClient,
  existingPath: string,
) {
  const before = await remote.content.snapshot();
  const api = host.getHostApi();
  const status = vi.spyOn(api.host, "status");
  const list = vi.spyOn(api.services, "list");
  const enable = vi.spyOn(api.services, "enable");
  const setNote = vi.spyOn(api.notes, "set").mockImplementation((note) =>
    Promise.resolve({
      note: { ...note, version: 1, author: null, updatedAt: null },
      idempotentReplay: false,
    }),
  );
  try {
    const sentinel = "private.fixture-selector";
    for (const [route, body] of [
      ["/v1/host/status?rootId=main", undefined],
      [`/v1/host/status?%72oot-id=${sentinel}&owner=main`, undefined],
      ["/v1/services/list", { rootId: "main" }],
      ["/v1/services/list", { homeId: sentinel }],
      [
        "/v1/services/enable",
        { serviceId: "fixture-not-registered", roots: [sentinel] },
      ],
    ] as const) {
      const result = await wire(route, body);
      expect.soft(result.status, route).toBe(400);
      expect.soft(result.text).not.toContain(sentinel);
      const error: unknown = await local
        .requestJson(body ? "POST" : "GET", route, body)
        .then(
          () => null,
          (cause: unknown) => cause,
        );
      expect.soft(error, route).toMatchObject({
        statusCode: 400,
        code: "INVALID_INPUT",
        message: "Unexpected root selector.",
      });
      expect.soft(JSON.stringify(error)).not.toContain(sentinel);
    }
    expect.soft(status).not.toHaveBeenCalled();
    expect.soft(list).not.toHaveBeenCalled();
    expect.soft(enable).not.toHaveBeenCalled();
    await local.requestJson("GET", "/v1/host/status?label=rootId%3Dmain");
    expect((await wire("/v1/host/status?label=rootId%3Dmain")).status).toBe(
      200,
    );
    await local.requestJson("POST", "/v1/services/list", {});
    expect((await wire("/v1/services/list", {})).status).toBe(200);
    const note = {
      activityId: "fixture-activity",
      operationId: "fixture-operation",
      expectedVersion: 0,
      text: '{"rootId":"main","owner":"sample"}',
    };
    await local.requestJson("POST", "/v1/notes/set", note);
    expect((await wire("/v1/notes/set", note)).status).toBe(200);
    expect(setNote.mock.calls.map(([input]) => input.text)).toEqual([
      note.text,
      note.text,
    ]);
    expect(status).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    status.mockRestore();
    list.mockRestore();
    enable.mockRestore();
    setNote.mockRestore();
  }
  for (const header of [
    "ipab-root-id",
    "ipab-roots",
    "ipab-owner",
    "ipab-home-id",
    "ipab-temporary-root",
  ]) {
    const sentinel = "private.fixture-selector";
    const result = await wire(
      "/v1/content/snapshot",
      {},
      undefined,
      undefined,
      { [header]: sentinel },
    );
    expect.soft(result.status).toBe(400);
    expect.soft(result.text).not.toContain(sentinel);
  }
  const kernel = host.getKernelClient();
  const commit = vi.spyOn(kernel.content, "commit");
  const uploadFile = vi.spyOn(kernel, "uploadFile");
  const uploadCar = vi.spyOn(kernel, "uploadCar");
  try {
    const body = {
      expectedHead: before.headCid,
      changes: [
        { kind: "remove", path: existingPath, expect: { kind: "any" } },
      ],
    };
    for (const query of [
      "rootId=main",
      "rootId=other",
      "roots=main&roots=other",
      "path=a&%70ath=b",
    ]) {
      const route = `/v1/content/commit?${query}`;
      await expect
        .soft(local.requestJson("POST", route, body))
        .rejects.toMatchObject({ statusCode: 400 });
      expect.soft((await wire(route, body)).status).toBe(400);
    }
    for (const [operation, mediaType] of [
      ["file", "application/octet-stream"],
      ["car", "application/vnd.ipld.car; version=1"],
    ]) {
      const route = `/v1/content/${operation}?rootId=main`;
      expect
        .soft(
          (await wire(route, Buffer.from("test"), undefined, mediaType)).status,
        )
        .toBe(400);
    }
    expect.soft(commit).not.toHaveBeenCalled();
    expect.soft(uploadFile).not.toHaveBeenCalled();
    expect.soft(uploadCar).not.toHaveBeenCalled();
  } finally {
    commit.mockRestore();
    uploadFile.mockRestore();
    uploadCar.mockRestore();
  }
  for (const [route, body] of [
    ["/v1/events?topics=*&sessions=*&roots=main", undefined],
    ["/v1/content/file?root=head&rootId=main&path=%2F", undefined],
    [
      "/v1/content/inspect",
      { target: { root: null, rootId: "main", path: "/" } },
    ],
    ["/v1/content/commit", { rootId: "main", expectedHead: null, changes: [] }],
  ] as const) {
    expect((await wire(route, body)).status).toBe(400);
  }
  for (const route of ["/v2/kernel/inspect", "/v2/root/list", "/v2/gc/run"]) {
    expect((await wire(route, {})).status).toBe(404);
  }
  expect((await remote.content.snapshot()).headCid).toBe(before.headCid);
}

async function assertOnlySharedEvent(
  remote: WorkbenchClient,
  sharedCid: string,
  path: string,
  mutatePrivate: () => Promise<unknown>,
  forbidden: string[] = [],
) {
  const before = await remote.content.snapshot();
  const project = { root: null, path: "/project-private-test" };
  const ancestor = await remote.content.inspect({ target: project });
  const subscribe = () =>
    remote.openEvents({
      topics: "content.headChanged",
      sessions: "*",
      lastEventId: before.cursor,
      signal: AbortSignal.timeout(8_000),
    });
  const receive = async (
    stream: Awaited<ReturnType<typeof subscribe>>,
    first: string,
    last: string,
    watermark: string,
  ) => {
    const parser = new StrictSseAbiParser((text) =>
      parseStrictJson(text, 256 * 1024),
    );
    const changes: unknown[] = [];
    try {
      for await (const chunk of stream.bytes) {
        for (const event of parser.push(chunk)) {
          expect(
            forbidden.every((value) => !JSON.stringify(event).includes(value)),
          ).toBe(true);
          if (event.event === "content.headChanged") changes.push(event.data);
          if (event.id !== watermark) continue;
          expect(changes).toEqual([
            expect.objectContaining({
              headCid: first,
              previousHead: before.headCid,
            }),
            expect.objectContaining({ headCid: last, previousHead: first }),
          ]);
          return;
        }
      }
      throw new Error("Missing shared content watermark.");
    } finally {
      stream.cancel();
    }
  };
  const stream = await subscribe();
  try {
    const update = (expectedHead: string, address: string) =>
      remote.content.commit({
        expectedHead,
        changes: [
          {
            kind: "bind",
            path: address,
            cid: sharedCid,
            expect: { kind: "absent" },
          },
        ],
      });
    const first = await update(before.headCid, path);
    await mutatePrivate();
    await expect(remote.content.snapshot()).resolves.toMatchObject({
      headCid: first.headCid,
    });
    await expect(
      remote.content.inspect({ target: project }),
    ).resolves.toMatchObject({ cid: ancestor.cid });
    const last = await update(first.headCid, `${path}-after`);
    const { cursor } = await remote.content.snapshot();
    await receive(stream, first.headCid, last.headCid, cursor);
    await receive(await subscribe(), first.headCid, last.headCid, cursor);
    console.log("H6 Gateway SSE", {
      path,
      first: first.headCid,
      last: last.headCid,
      cursor,
    });
  } finally {
    stream.cancel();
  }
}

async function assertH6LiveRootSelectors(
  host: L1Host,
  local: L1IpcClient,
  remote: WorkbenchClient,
  wire: ReturnType<typeof gatewayWire>,
  privateCid: string,
  sharedCid: string,
) {
  const homeClient = await connectHomeEndpoint(
    host.getEndpoint(),
    host.getStatus(),
  );
  const prefix = "/v1/local/private/temporary-roots";
  let release: (() => Promise<unknown>) | undefined;
  try {
    const home = await homeClient.initialize("h6-gateway-home", randomUUID());
    const { handle } = await local.requestJson<{ handle: string }>(
      "POST",
      `${prefix}/create`,
      { cid: null },
    );
    const draft = new L1IpcClient(
      { endpoint: local.endpoint },
      handle,
      "private",
    );
    release = () => draft.requestJson("POST", `${prefix}/release`, {});
    const homePath = "/h6-gateway-home-secret";
    const draftPath = "/h6-gateway-lease-secret";
    const forbidden = [
      home.identity.rootId,
      home.identity.homeId,
      handle,
      homePath,
      draftPath,
    ];
    await assertOnlySharedEvent(
      remote,
      sharedCid,
      "/h6-gateway-fence",
      async () => {
        const { cid: draftCid } = await draft.uploadFile(
          Buffer.from("synthetic lease-only sentinel"),
        );
        const change = (path: string, cid: string) =>
          ({ kind: "bind", path, cid, expect: { kind: "absent" } }) as const;
        const homeUpdate = await home.commit({
          expectedHead: (await home.snapshot()).headCid,
          changes: [change(homePath, privateCid)],
        });
        const draftUpdate = await draft.content.commit({
          expectedHead: (await draft.content.snapshot()).headCid,
          changes: [change(draftPath, draftCid)],
        });
        forbidden.push(homeUpdate.headCid, draftUpdate.headCid, draftCid);
      },
      forbidden,
    );
    const before = await remote.content.snapshot();
    for (const rootId of ["main", home.identity.rootId, handle]) {
      for (const [route, body] of [
        [
          `/v1/content/file?path=/&rootId=${encodeURIComponent(rootId)}`,
          undefined,
        ],
        ["/v1/content/inspect", { target: { root: null, path: "/", rootId } }],
        [
          "/v1/content/commit",
          { rootId, expectedHead: before.headCid, changes: [] },
        ],
        [
          `/v1/events?topics=content.headChanged&sessions=*&rootId=${encodeURIComponent(rootId)}`,
          undefined,
        ],
      ] as const) {
        const result = await wire(route, body);
        expect(result.status).toBe(400);
        expect(
          forbidden.every((value) => !JSON.stringify(result).includes(value)),
        ).toBe(true);
      }
    }
    for (const [route, expected] of [
      ["/v1/host/status", 200],
      ["/v1/content/snapshot", 200],
      ["/v2/root/list", 404],
      ["/v2/gc/run", 404],
      [`${prefix}/content/snapshot`, 403],
    ] as const) {
      const result = await wire(
        route,
        route.endsWith("/status") ? undefined : {},
      );
      expect(result.status).toBe(expected);
      expect(
        forbidden.every((value) => !JSON.stringify(result).includes(value)),
      ).toBe(true);
    }
    const page = await wire("/v1/content/list", {
      target: { root: null, path: "/" },
      after: null,
      limit: 1,
    });
    expect(page.status, page.text).toBe(200);
    expect(
      forbidden.every((value) => !JSON.stringify(page).includes(value)),
    ).toBe(true);
    expect((await remote.content.snapshot()).headCid).toBe(before.headCid);
  } finally {
    try {
      await release?.();
    } finally {
      homeClient.close();
    }
  }
}

describe(
  "Gateway real L0 ipab-kernel integration (GW-08, GW-14)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "GW-08 + GW-14: real L0 roster shrink terminates active mTLS SSE and remote trust.apply({ roster }) enforces serialized revalidation and awaited cleanup",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(path.join(tmpdir(), "ipab-gw-real-l0-"));
        const stateDir = path.join(workDir, "state");
        const envDir = path.join(workDir, "gw-home");
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          IPAB_GATEWAY_CONFIG_DIR: envDir,
          XDG_CONFIG_HOME: envDir,
          APPDATA: envDir,
          HOME: envDir,
          USERPROFILE: envDir,
        };

        const root = generateEd25519Identity();
        const rogue = generateEd25519Identity();
        const hostHotKey = generateEd25519Identity();
        const memberBHotKey = generateEd25519Identity();
        const memberCHotKey = generateEd25519Identity();

        const rootPath = path.join(workDir, "trust-root.jwk.json");
        await writeFile(rootPath, JSON.stringify(root.publicJwk), "utf8");
        await chmod(rootPath, 0o400);

        const peer = new L1Host({
          stateDir: path.join(workDir, "state-b"),
          maintenanceIntervalMs: 0,
          env,
        });
        onTestFinished(() => peer.stop());
        const peerStatus = await peer.start();
        const peerIpc = new L1IpcClient({ endpoint: peerStatus.endpoint });
        const memberBId = (await peerIpc.hostStatus()).deviceId;
        const unknown = await peerIpc.uploadFile(
          Buffer.from("synthetic B-only block"),
        );
        const memberCId = randomUUID();
        const localCtx = {
          source: "local" as const,
          signal: new AbortController().signal,
        };

        // Phase 1: Boot real L0 kernel to persist deviceId & install gen=1 roster {A, B, C}.
        let hostDeviceId: string;
        const bootstrapHost = new L1Host({
          stateDir,
          trustRoot: rootPath,
          initTrust: true,
          maintenanceIntervalMs: 0,
        });
        try {
          const bootStatus = await bootstrapHost.start();
          expect(bootStatus.kernel?.implementation.version).toBe("0.4.0-rc.1");
          hostDeviceId = bootStatus.deviceId;
          const gen1Roster = signRealRoster(root, "1", "1", [
            { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
            { deviceId: memberBId, key: memberBHotKey.publicJwk },
            { deviceId: memberCId, key: memberCHotKey.publicJwk },
          ]);
          await bootstrapHost
            .getHostApi()
            .trust.install({ roster: gen1Roster }, localCtx);
        } finally {
          await bootstrapHost.stop();
        }

        // Phase 2: Provision dedicated P-256 mTLS leaf certs & signed Gateway directory.
        const dirAuth = createTestAuthorityFixture();
        const hostLeaf = createTestLeafIdentity({ deviceId: hostDeviceId });
        const memberBLeaf = createTestLeafIdentity({ deviceId: memberBId });
        const memberCLeaf = createTestLeafIdentity({ deviceId: memberCId });

        const memberKeys: Readonly<Record<string, string>> = {
          [hostDeviceId]: hostHotKey.publicJwk.x,
          [memberBId]: memberBHotKey.publicJwk.x,
          [memberCId]: memberCHotKey.publicJwk.x,
        };
        const rawDirectory = dirAuth.signDirectory({
          serial: 1,
          members: [hostLeaf, memberBLeaf, memberCLeaf],
          memberKeys,
          overrideRoot: root.keyId,
        });

        await mkdir(path.join(stateDir, "gateway"), { recursive: true });
        const directoryPath = path.join(stateDir, "gateway", "directory.json");
        await writeFile(directoryPath, rawDirectory);

        await importGatewayIdentity({
          alias: "host-a",
          deviceId: hostDeviceId,
          keyPem: hostLeaf.keyPem,
          leafDer: hostLeaf.certDer,
          directoryJson: rawDirectory,
          directoryPublicKeyPem: dirAuth.directoryPublicKeyPem,
          expectedRoot: root.keyId,
          expectedDirectoryKeyFingerprint: dirAuth.directoryKeyFingerprint,
          env,
        });

        const port = await allocateFreePort();
        await writeFile(
          path.join(stateDir, "config.json"),
          JSON.stringify(
            {
              "gateway.enabled": true,
              "gateway.host": "127.0.0.1",
              "gateway.port": port,
              "gateway.identityRef": "ref:host-a",
            },
            null,
            2,
          ),
          "utf8",
        );

        // Phase 3: Boot real L1Host + real L0 ipab-kernel + real embedded Gateway (zero mocks).
        const host = new L1Host({
          stateDir,
          trustRoot: rootPath,
          maintenanceIntervalMs: 0,
          trustMonitorOptions: { fullSweepIntervalMs: 30_000 },
          env,
        });

        try {
          const liveStatus = await host.start();
          expect(liveStatus.gateway.state).toBe("listening");
          expect(liveStatus.gateway.listening).toBe(true);

          const origin = `https://127.0.0.1:${String(port)}`;
          const connB = connectRemoteHostDirect({
            origin,
            targetDeviceId: hostDeviceId,
            targetLeafPem: hostLeaf.certPem,
            targetLeafSha256: hostLeaf.certSha256,
            clientIdentity: {
              keyPem: memberBLeaf.keyPem,
              certPem: memberBLeaf.certPem,
            },
          });
          const connC = connectRemoteHostDirect({
            origin,
            targetDeviceId: hostDeviceId,
            targetLeafPem: hostLeaf.certPem,
            targetLeafSha256: hostLeaf.certSha256,
            clientIdentity: {
              keyPem: memberCLeaf.keyPem,
              certPem: memberCLeaf.certPem,
            },
          });
          const clientB = connB.client;
          const clientC = connC.client;
          let nextGen = 4;
          const sharedPid = host.getStatus().watchdog.pid;
          let privateHistory: {
            headCid: string;
            cid: string;
            sharedCid: string;
            sharedHead: string;
            blocks: string[];
          };

          try {
            // Both B and C succeed over real mTLS against real L0/L1.
            // GW-21: Remote host.status blanks local stateDir and local IPC endpoint,
            // while local host.status retains real local values.
            const localStatus = host.getStatus();
            expect(localStatus.stateDir).toBe(stateDir);
            expect(localStatus.endpoint.length).toBeGreaterThan(0);

            const bStatus = await clientB.hostStatus();
            expect(bStatus.deviceId).toBe(hostDeviceId);
            expect(memberBId).not.toBe(hostDeviceId);
            expect(bStatus.stateDir).toBe("");
            expect(bStatus.endpoint).toBe("");
            expect(bStatus.gateway.endpoint).toBe(origin);
            const cAuth1 = await clientC.trustInspect();
            expect(cAuth1.generation).toBe("1");
            await verifyContentPaths(host, port, hostLeaf, memberBLeaf);

            const project = "/project-private-test";
            const local = new L1IpcClient({ endpoint: localStatus.endpoint });
            const privateSpace = local.localContent.private;
            const { cid: sharedCid } = await clientB.uploadFile(
              Buffer.from("synthetic shared block"),
            );
            const started = vi.spyOn(L1KernelWatchdog.prototype, "start");
            try {
              const x = await privateSpace.uploadFile(
                Buffer.from("synthetic shared block"),
              );
              expect(x.cid).toBe(sharedCid);
              expect(started).not.toHaveBeenCalled();
              expect(host.getStatus().watchdog.pid).toBe(sharedPid);
            } finally {
              started.mockRestore();
            }
            for (const space of [local, privateSpace]) {
              const file = await space.downloadFile({
                target: { root: sharedCid, path: "/" },
              });
              expect((await buffer(file.stream)).toString()).toBe(
                "synthetic shared block",
              );
            }
            const beforeSeed = await clientB.content.snapshot();
            await clientB.content.commit({
              expectedHead: beforeSeed.headCid,
              changes: [
                {
                  kind: "bind",
                  path: `${project}/public`,
                  cid: sharedCid,
                  expect: { kind: "absent" },
                },
              ],
            });
            const publicState = await clientB.content.snapshot();
            const { cid: privateCid } = await privateSpace.uploadFile(
              Buffer.from("synthetic A-private block"),
            );
            const initialPrivate = await privateSpace.content.snapshot();
            await assertOnlySharedEvent(
              clientB,
              sharedCid,
              "/public-sse-control",
              () =>
                privateSpace.content.commit({
                  expectedHead: initialPrivate.headCid,
                  changes: [
                    {
                      kind: "bind",
                      path: `${project}/private`,
                      cid: privateCid,
                      expect: { kind: "absent" },
                    },
                  ],
                }),
            );
            const privateState = await privateSpace.content.snapshot();
            console.log("Private fixture initial write", {
              before: initialPrivate,
              after: privateState,
            });
            const privateCar = await privateSpace.downloadCar({
              target: { root: privateCid, path: "/" },
            });
            const privateArchive = await CarReader.fromIterable(
              privateCar.stream,
            );
            const blocks: string[] = [];
            for await (const block of privateArchive.blocks())
              blocks.push(String(block.cid));
            privateHistory = {
              headCid: privateState.headCid,
              cid: privateCid,
              sharedCid,
              sharedHead: publicState.headCid,
              blocks,
            };
            const wire = gatewayWire(port, hostLeaf, memberBLeaf);
            await assertPrivateAbsentOverGateway(
              clientB,
              privateHistory,
              unknown.cid,
              wire,
              local,
              peerIpc,
            );
            await assertPrivateRoutesAreLocal(wire);
            await assertMainOnlyRoutes(
              clientB,
              wire,
              host,
              local,
              "/project-private-test",
            );
            await assertH6LiveRootSelectors(
              host,
              local,
              clientB,
              wire,
              privateCid,
              sharedCid,
            );
            await expect(
              clientB.content.inspect({
                target: { root: sharedCid, path: "/" },
              }),
            ).resolves.toMatchObject({ cid: sharedCid });
            // Open real SSE event streams for both B and C.
            const acB1 = new AbortController();
            const acC = new AbortController();
            let bStreamEnded = false;
            let cStreamEnded = false;

            const bSse1 = await clientB.openEvents({
              topics: "*",
              sessions: "*",
              signal: acB1.signal,
            });
            const cSse = await clientC.openEvents({
              topics: "*",
              sessions: "*",
              signal: acC.signal,
            });

            const bStreamTask = (async () => {
              try {
                for await (const chunk of bSse1.bytes) {
                  void chunk;
                  // Keep reading until server terminates B on revocation.
                }
              } catch {
                // Expected connection close / reset on revocation.
              } finally {
                bStreamEnded = true;
              }
            })();

            const cStreamTask = (async () => {
              try {
                for await (const chunk of cSse.bytes) {
                  void chunk;
                  // Keep reading.
                }
              } catch {
                // Only expected on explicit abort at cleanup.
              } finally {
                cStreamEnded = true;
              }
            })();

            // Allow SSE streams to establish cleanly before shrinking roster.
            await new Promise((r) => setTimeout(r, 200));
            expect(bStreamEnded).toBe(false);
            expect(cStreamEnded).toBe(false);

            // ── GW-08: Real L0 roster shrink (gen=2, epoch=2, {A, C}) revoking B (<= 1s bound) ──
            const gen2Roster = signRealRoster(root, "2", "2", [
              { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
              { deviceId: memberCId, key: memberCHotKey.publicJwk },
            ]);
            const shrinkStartMs = performance.now();
            await host
              .getHostApi()
              .trust.install({ roster: gen2Roster }, localCtx);

            // Active SSE stream for revoked B must be terminated within GW-08 <= 1s bound.
            await waitFor(() => bStreamEnded, 1_000, 10);
            const shrinkElapsedMs = performance.now() - shrinkStartMs;
            expect(shrinkElapsedMs).toBeLessThanOrEqual(1_000);
            await bStreamTask;

            // Subsequent mTLS calls by B must fail closed.
            await expect(clientB.hostStatus()).rejects.toThrow();

            // Non-revoked member C remains connected and operational.
            expect(cStreamEnded).toBe(false);
            const cAuth2 = await clientC.trustInspect();
            expect(cAuth2.generation).toBe("2");
            expect(cAuth2.epoch).toBe("2");

            // GW-06: Host must have atomically refreshed localVerifiedProjection on
            // local L0 shrink (removing B without any manual projection replacement).
            const { loadGatewayIdentity } = await import("#gateway");
            const refreshedHostIdentity = await loadGatewayIdentity({
              alias: "host-a",
              env,
            });
            expect(
              refreshedHostIdentity.localVerifiedProjection,
            ).not.toBeNull();
            expect(
              refreshedHostIdentity.localVerifiedProjection?.generation,
            ).toBe("2");
            expect(
              refreshedHostIdentity.localVerifiedProjection?.members[
                hostDeviceId
              ],
            ).toBe(hostHotKey.publicJwk.x);
            expect(
              refreshedHostIdentity.localVerifiedProjection?.members[memberCId],
            ).toBe(memberCHotKey.publicJwk.x);
            expect(
              refreshedHostIdentity.localVerifiedProjection?.members[memberBId],
            ).toBeUndefined();

            // ── GW-14: Real L0 remote trust.apply({ roster }) ──
            // 1. Bad signature rejected by real L0 (Authority stays at gen=2).
            const badSigRoster = signRealRoster(
              root,
              "3",
              "2",
              [
                { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
                { deviceId: memberCId, key: memberCHotKey.publicJwk },
              ],
              rogue.privateKey,
            );
            await expect(
              clientC.trustApply({ roster: badSigRoster }),
            ).rejects.toThrow();
            expect((await clientC.trustInspect()).generation).toBe("2");

            // 2. Replay (gen=2 <= current gen=2) rejected (403).
            await expect(
              clientC.trustApply({ roster: gen2Roster }),
            ).rejects.toThrow();
            expect((await clientC.trustInspect()).generation).toBe("2");

            // 3. Concurrent same-generation (gen=3) fork serialized: exactly one wins, one fails closed.
            const gen3RosterA = signRealRoster(root, "3", "2", [
              { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
              { deviceId: memberBId, key: memberBHotKey.publicJwk },
              { deviceId: memberCId, key: memberCHotKey.publicJwk },
            ]);
            const gen3RosterB = signRealRoster(root, "3", "2", [
              { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
              { deviceId: memberCId, key: memberCHotKey.publicJwk },
            ]);
            const [r1, r2] = await Promise.allSettled([
              clientC.trustApply({ roster: gen3RosterA }),
              clientC.trustApply({ roster: gen3RosterB }),
            ]);
            const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
            const rejected = [r1, r2].filter((r) => r.status === "rejected");
            expect(fulfilled).toHaveLength(1);
            expect(rejected).toHaveLength(1);
            expect((await clientC.trustInspect()).generation).toBe("3");

            // Ensure B is reinstated (if gen3RosterB won the race, install gen=4 with B).
            const authAfterGen3 = await clientC.trustInspect();
            const decodedGen3Payload = authAfterGen3.roster
              ? (JSON.parse(
                  Buffer.from(
                    authAfterGen3.roster.split(".")[1] ?? "",
                    "base64url",
                  ).toString("utf8"),
                ) as { members: readonly { deviceId: string }[] })
              : { members: [] };
            const hasBAtGen3 = decodedGen3Payload.members.some(
              (m) => m.deviceId === memberBId,
            );
            if (!hasBAtGen3) {
              const reinstate = signRealRoster(root, String(nextGen), "2", [
                { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
                { deviceId: memberBId, key: memberBHotKey.publicJwk },
                { deviceId: memberCId, key: memberCHotKey.publicJwk },
              ]);
              await clientC.trustApply({ roster: reinstate });
              nextGen += 1;
            }

            // 4. Re-endorsement continuity: B was revoked under directory serial=1, so
            //    even though B is back in the L0 roster, B MUST remain rejected under the
            //    unchanged serial=1 directory!
            await expect(clientB.hostStatus()).rejects.toThrow();

            acB1.abort();
            acC.abort();
            await cStreamTask;
          } finally {
            connB.close();
            connC.close();
          }

          // Phase 4: Re-endorse B with a fresh serial=2 directory, restart host,
          // verify B IS admitted, then C revokes B via remote trust.apply({ roster })
          // and verify post-install cleanup is AWAITED before reply returns.
          await host.stop();
          if (sharedPid === null)
            throw new Error("Missing fixture kernel PID.");
          expect(() => process.kill(sharedPid, 0)).toThrow(
            expect.objectContaining({ code: "ESRCH" }),
          );
          console.log(
            "Private fixture restart: B disconnected; A Host and its kernel stopped",
          );

          const rawDirectory2 = dirAuth.signDirectory({
            serial: 2,
            minGeneration: 1,
            members: [hostLeaf, memberBLeaf, memberCLeaf],
            memberKeys,
            overrideRoot: root.keyId,
          });
          await writeFile(directoryPath, rawDirectory2);
          await importGatewayIdentity({
            alias: "host-a",
            deviceId: hostDeviceId,
            keyPem: hostLeaf.keyPem,
            leafDer: hostLeaf.certDer,
            directoryJson: rawDirectory2,
            directoryPublicKeyPem: dirAuth.directoryPublicKeyPem,
            expectedRoot: root.keyId,
            expectedDirectoryKeyFingerprint: dirAuth.directoryKeyFingerprint,
            env,
          });

          const host2 = new L1Host({
            stateDir,
            trustRoot: rootPath,
            maintenanceIntervalMs: 0,
            trustMonitorOptions: { fullSweepIntervalMs: 30_000 },
            env,
          });
          try {
            const liveStatus2 = await host2.start();
            expect(liveStatus2.gateway.state).toBe("listening");
            const connB2 = connectRemoteHostDirect({
              origin,
              targetDeviceId: hostDeviceId,
              targetLeafPem: hostLeaf.certPem,
              targetLeafSha256: hostLeaf.certSha256,
              clientIdentity: {
                keyPem: memberBLeaf.keyPem,
                certPem: memberBLeaf.certPem,
              },
            });
            const connC2 = connectRemoteHostDirect({
              origin,
              targetDeviceId: hostDeviceId,
              targetLeafPem: hostLeaf.certPem,
              targetLeafSha256: hostLeaf.certSha256,
              clientIdentity: {
                keyPem: memberCLeaf.keyPem,
                certPem: memberCLeaf.certPem,
              },
            });
            try {
              // B is now admitted under serial=2!
              const bStatus2 = await connB2.client.hostStatus();
              expect(bStatus2.deviceId).toBe(hostDeviceId);
              const restartedIpc = new L1IpcClient({
                endpoint: liveStatus2.endpoint,
              });
              const restartedPrivate = restartedIpc.localContent.private;
              const privatePath = "/project-private-test/private";
              await expect(
                restartedPrivate.content.inspect({
                  target: { root: privateHistory.headCid, path: privatePath },
                }),
              ).resolves.toMatchObject({ cid: privateHistory.cid });
              await assertOnlySharedEvent(
                connB2.client,
                privateHistory.sharedCid,
                "/public-sse-reconnected",
                () =>
                  restartedIpc.localContent.move({
                    from: { space: "private", root: null, path: privatePath },
                    to: {
                      space: "private",
                      path: "/project-private-test/moved",
                    },
                    expectedHead: privateHistory.headCid,
                    expect: { kind: "absent" },
                  }),
              );
              const wire = gatewayWire(port, hostLeaf, memberBLeaf);
              await assertPrivateAbsentOverGateway(
                connB2.client,
                privateHistory,
                unknown.cid,
                wire,
                restartedIpc,
              );
              await assertPrivateRoutesAreLocal(wire);
              console.log(
                "Private fixture restart: A reused its state; B reauthenticated, resubscribed and repeated isolation checks",
              );

              const acB2 = new AbortController();
              let bStream2Ended = false;
              const bSse2 = await connB2.client.openEvents({
                topics: "*",
                sessions: "*",
                signal: acB2.signal,
              });
              const bStream2Task = (async () => {
                try {
                  for await (const chunk of bSse2.bytes) {
                    void chunk;
                  }
                } catch {
                  // Expected on revocation.
                } finally {
                  bStream2Ended = true;
                }
              })();
              await new Promise((r) => setTimeout(r, 200));
              expect(bStream2Ended).toBe(false);

              const revokeEpoch = String(nextGen);
              const revokeRoster = signRealRoster(
                root,
                String(nextGen),
                revokeEpoch,
                [
                  { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
                  { deviceId: memberCId, key: memberCHotKey.publicJwk },
                ],
              );
              const revokeStartMs = performance.now();
              const applyResult = await connC2.client.trustApply({
                roster: revokeRoster,
              });
              expect(applyResult.changed).toBe(true);

              // B's active SSE must already be terminated within GW-08 <= 1s bound.
              await waitFor(() => bStream2Ended, 1_000, 10);
              expect(performance.now() - revokeStartMs).toBeLessThanOrEqual(
                1_000,
              );
              await bStream2Task;

              // Revoked B cannot call remote trust.apply or host.status.
              const futureRoster = signRealRoster(
                root,
                String(nextGen + 1),
                revokeEpoch,
                [
                  { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
                  { deviceId: memberBId, key: memberBHotKey.publicJwk },
                  { deviceId: memberCId, key: memberCHotKey.publicJwk },
                ],
              );
              await expect(
                connB2.client.trustApply({ roster: futureRoster }),
              ).rejects.toThrow();

              // Real L0 Authority reflects exact final generation/epoch.
              const finalAuth = await connC2.client.trustInspect();
              expect(finalAuth.generation).toBe(String(nextGen));
              expect(finalAuth.epoch).toBe(revokeEpoch);
              acB2.abort();
            } finally {
              connB2.close();
              connC2.close();
            }
          } finally {
            await host2.stop();
          }
        } finally {
          await host.stop().catch(() => {});
          await peer.stop();
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );

    it(
      "GW-09: real L0 host self-revocation records self removal tuple before rejecting and drops all remote peers",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-gw-real-l0-selfrev-"),
        );
        const stateDir = path.join(workDir, "state");
        const envDir = path.join(workDir, "gw-home");
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          IPAB_GATEWAY_CONFIG_DIR: envDir,
          XDG_CONFIG_HOME: envDir,
          APPDATA: envDir,
          HOME: envDir,
          USERPROFILE: envDir,
        };

        const root = generateEd25519Identity();
        const hostHotKey = generateEd25519Identity();
        const memberBHotKey = generateEd25519Identity();
        const rootPath = path.join(workDir, "trust-root.jwk.json");
        await writeFile(rootPath, JSON.stringify(root.publicJwk), "utf8");
        await chmod(rootPath, 0o400);

        const memberBId = randomUUID();
        const localCtx = {
          source: "local" as const,
          signal: new AbortController().signal,
        };

        let hostDeviceId: string;
        const bootHost = new L1Host({
          stateDir,
          trustRoot: rootPath,
          initTrust: true,
          maintenanceIntervalMs: 0,
        });
        try {
          const bootStatus = await bootHost.start();
          hostDeviceId = bootStatus.deviceId;
          const gen1 = signRealRoster(root, "1", "1", [
            { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
            { deviceId: memberBId, key: memberBHotKey.publicJwk },
          ]);
          await bootHost.getHostApi().trust.install({ roster: gen1 }, localCtx);
        } finally {
          await bootHost.stop();
        }

        const dirAuth = createTestAuthorityFixture();
        const hostLeaf = createTestLeafIdentity({ deviceId: hostDeviceId });
        const memberBLeaf = createTestLeafIdentity({ deviceId: memberBId });
        const rawDir = dirAuth.signDirectory({
          serial: 1,
          members: [hostLeaf, memberBLeaf],
          memberKeys: {
            [hostDeviceId]: hostHotKey.publicJwk.x,
            [memberBId]: memberBHotKey.publicJwk.x,
          },
          overrideRoot: root.keyId,
        });

        await mkdir(path.join(stateDir, "gateway"), { recursive: true });
        await writeFile(
          path.join(stateDir, "gateway", "directory.json"),
          rawDir,
        );
        await importGatewayIdentity({
          alias: "host-selfrev",
          deviceId: hostDeviceId,
          keyPem: hostLeaf.keyPem,
          leafDer: hostLeaf.certDer,
          directoryJson: rawDir,
          directoryPublicKeyPem: dirAuth.directoryPublicKeyPem,
          expectedRoot: root.keyId,
          expectedDirectoryKeyFingerprint: dirAuth.directoryKeyFingerprint,
          env,
        });

        const port = await allocateFreePort();
        await writeFile(
          path.join(stateDir, "config.json"),
          JSON.stringify(
            {
              "gateway.enabled": true,
              "gateway.host": "127.0.0.1",
              "gateway.port": port,
              "gateway.identityRef": "ref:host-selfrev",
            },
            null,
            2,
          ),
          "utf8",
        );

        const host = new L1Host({
          stateDir,
          trustRoot: rootPath,
          maintenanceIntervalMs: 0,
          trustMonitorOptions: { fullSweepIntervalMs: 30_000 },
          env,
        });

        try {
          const st = await host.start();
          expect(st.gateway.state).toBe("listening");

          const connB = connectRemoteHostDirect({
            origin: `https://127.0.0.1:${String(port)}`,
            targetDeviceId: hostDeviceId,
            targetLeafPem: hostLeaf.certPem,
            targetLeafSha256: hostLeaf.certSha256,
            clientIdentity: {
              keyPem: memberBLeaf.keyPem,
              certPem: memberBLeaf.certPem,
            },
          });

          try {
            const bStatus = await connB.client.hostStatus();
            expect(bStatus.deviceId).toBe(hostDeviceId);

            const acB = new AbortController();
            let bEnded = false;
            const sse = await connB.client.openEvents({
              topics: "*",
              sessions: "*",
              signal: acB.signal,
            });
            const sseTask = (async () => {
              try {
                for await (const chunk of sse.bytes) {
                  void chunk;
                }
              } catch {
                // Expected on self-revocation.
              } finally {
                bEnded = true;
              }
            })();
            await new Promise((r) => setTimeout(r, 150));
            expect(bEnded).toBe(false);

            // Install real L0 roster gen=2 removing host A itself ({B} only)
            const gen2NoSelf = signRealRoster(root, "2", "2", [
              { deviceId: memberBId, key: memberBHotKey.publicJwk },
            ]);
            await host
              .getHostApi()
              .trust.install({ roster: gen2NoSelf }, localCtx);

            // Active peer SSE must terminate and Gateway must reject subsequent calls
            await waitFor(() => bEnded, 1_500, 10);
            await sseTask;
            await expect(connB.client.hostStatus()).rejects.toThrow();

            // Verify self removal tuple was persisted in roster-watermark.json BEFORE rejection
            const wmRaw = await readFile(
              path.join(stateDir, "gateway", "roster-watermark.json"),
              "utf8",
            );
            const wm = JSON.parse(wmRaw) as {
              revokedTupleMinSerials?: Record<string, string>;
            };
            const selfTupleKey = `${root.keyId}|${hostDeviceId}|${hostHotKey.publicJwk.x}`;
            expect(wm.revokedTupleMinSerials?.[selfTupleKey]).toBe("1");
            acB.abort();
          } finally {
            connB.close();
          }
        } finally {
          await host.stop();
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );

    it(
      "GW-27: real L0 content.commit transport drop after bytes sent returns REMOTE_COMMIT_OUTCOME_UNKNOWN without retry",
      { timeout: 60_000 },
      async () => {
        const workDir = await mkdtemp(
          path.join(tmpdir(), "ipab-gw-real-l0-gw27-"),
        );
        const stateDir = path.join(workDir, "state");
        const envDir = path.join(workDir, "gw-home");
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          IPAB_GATEWAY_CONFIG_DIR: envDir,
          XDG_CONFIG_HOME: envDir,
          APPDATA: envDir,
          HOME: envDir,
          USERPROFILE: envDir,
        };

        const root = generateEd25519Identity();
        const hostHotKey = generateEd25519Identity();
        const memberBHotKey = generateEd25519Identity();
        const rootPath = path.join(workDir, "trust-root.jwk.json");
        await writeFile(rootPath, JSON.stringify(root.publicJwk), "utf8");
        await chmod(rootPath, 0o400);

        const memberBId = randomUUID();
        const localCtx = {
          source: "local" as const,
          signal: new AbortController().signal,
        };

        let hostDeviceId: string;
        const bootHost = new L1Host({
          stateDir,
          trustRoot: rootPath,
          initTrust: true,
          maintenanceIntervalMs: 0,
        });
        try {
          const bootStatus = await bootHost.start();
          hostDeviceId = bootStatus.deviceId;
          const gen1 = signRealRoster(root, "1", "1", [
            { deviceId: hostDeviceId, key: hostHotKey.publicJwk },
            { deviceId: memberBId, key: memberBHotKey.publicJwk },
          ]);
          await bootHost.getHostApi().trust.install({ roster: gen1 }, localCtx);
        } finally {
          await bootHost.stop();
        }

        const dirAuth = createTestAuthorityFixture();
        const hostLeaf = createTestLeafIdentity({ deviceId: hostDeviceId });
        const memberBLeaf = createTestLeafIdentity({ deviceId: memberBId });
        const rawDir = dirAuth.signDirectory({
          serial: 1,
          members: [hostLeaf, memberBLeaf],
          memberKeys: {
            [hostDeviceId]: hostHotKey.publicJwk.x,
            [memberBId]: memberBHotKey.publicJwk.x,
          },
          overrideRoot: root.keyId,
        });

        await mkdir(path.join(stateDir, "gateway"), { recursive: true });
        await writeFile(
          path.join(stateDir, "gateway", "directory.json"),
          rawDir,
        );
        await importGatewayIdentity({
          alias: "host-gw27",
          deviceId: hostDeviceId,
          keyPem: hostLeaf.keyPem,
          leafDer: hostLeaf.certDer,
          directoryJson: rawDir,
          directoryPublicKeyPem: dirAuth.directoryPublicKeyPem,
          expectedRoot: root.keyId,
          expectedDirectoryKeyFingerprint: dirAuth.directoryKeyFingerprint,
          env,
        });

        const gwPort = await allocateFreePort();
        await writeFile(
          path.join(stateDir, "config.json"),
          JSON.stringify(
            {
              "gateway.enabled": true,
              "gateway.host": "127.0.0.1",
              "gateway.port": gwPort,
              "gateway.identityRef": "ref:host-gw27",
            },
            null,
            2,
          ),
          "utf8",
        );

        const host = new L1Host({
          stateDir,
          trustRoot: rootPath,
          maintenanceIntervalMs: 0,
          trustMonitorOptions: { fullSweepIntervalMs: 30_000 },
          env,
        });

        // Transparent TCP proxy in front of real mTLS Gateway that drops the response
        // on the first commit request after forwarding client bytes, proving zero retry
        // and REMOTE_COMMIT_OUTCOME_UNKNOWN against real L0.
        let dropOnUpstreamResponse = false;
        let proxyConnections = 0;
        const proxyServer = net.createServer((clientSock) => {
          proxyConnections += 1;
          const upstreamSock = net.connect(gwPort, "127.0.0.1");
          clientSock.on("data", (chunk) => {
            upstreamSock.write(chunk);
          });
          upstreamSock.on("data", (chunk) => {
            if (dropOnUpstreamResponse) {
              dropOnUpstreamResponse = false;
              clientSock.destroy();
              upstreamSock.destroy();
              return;
            }
            clientSock.write(chunk);
          });
          clientSock.on("error", () => upstreamSock.destroy());
          upstreamSock.on("error", () => clientSock.destroy());
          clientSock.on("close", () => upstreamSock.destroy());
          upstreamSock.on("close", () => clientSock.destroy());
        });

        try {
          const st = await host.start();
          expect(st.gateway.state).toBe("listening");

          const proxyPort = await new Promise<number>((resolve, reject) => {
            proxyServer.listen(0, "127.0.0.1", () => {
              const addr = proxyServer.address();
              if (!addr || typeof addr === "string") {
                reject(new Error("Failed to bind proxy"));
              } else {
                resolve(addr.port);
              }
            });
          });

          const connB = connectRemoteHostDirect({
            origin: `https://127.0.0.1:${String(proxyPort)}`,
            targetDeviceId: hostDeviceId,
            targetLeafPem: hostLeaf.certPem,
            targetLeafSha256: hostLeaf.certSha256,
            clientIdentity: {
              keyPem: memberBLeaf.keyPem,
              certPem: memberBLeaf.certPem,
            },
          });

          try {
            const putRes = await connB.client.uploadFile(
              Buffer.from("gw27-real-l0-payload\n", "utf8"),
            );
            const snap = await connB.client.content.snapshot();
            const connectionsBeforeCommit = proxyConnections;

            // Arm proxy to sever the TLS stream on the commit response after request bytes are sent.
            dropOnUpstreamResponse = true;
            let caught: unknown;
            try {
              await connB.client.content.commit({
                expectedHead: snap.headCid,
                changes: [
                  {
                    kind: "bind",
                    path: "/gw27.txt",
                    cid: putRes.cid,
                    expect: { kind: "absent" },
                  },
                ],
              });
            } catch (err) {
              caught = err;
            }

            expect(caught).toBeInstanceOf(RemoteError);
            expect((caught as RemoteError).code).toBe(
              "REMOTE_COMMIT_OUTCOME_UNKNOWN",
            );
            // Must NOT retry the commit!
            expect(
              proxyConnections - connectionsBeforeCommit,
            ).toBeLessThanOrEqual(1);

            // Re-inspect real L0 head over a clean call to confirm state is readable
            const afterSnap = await connB.client.content.snapshot();
            expect(afterSnap.headCid).toBeTruthy();
          } finally {
            connB.close();
          }
        } finally {
          await new Promise<void>((resolve) => {
            proxyServer.close(() => {
              resolve();
            });
          });
          await host.stop();
          await rm(workDir, { recursive: true, force: true });
        }
      },
    );
  },
);
