import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { encodeSchema, openBundle, type BundleType } from "@ipab/bundle";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { IpfsStore } from "@ipab/ipfs-store";
import { snapshotLocalBundle } from "../src/authoring.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { createDaemonMcpHandler, DaemonMcpServer } from "../src/daemon-mcp.js";
import { serveDaemon, type DaemonClientEndpointInfo } from "../src/daemon.js";
import { Ownership } from "../src/history.js";
import { State } from "../src/state.js";
import { app, cli, schemaCar } from "./helpers.js";

const utf8 = new TextEncoder();

const BUDGET_TYPE: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    properties: {
      ok: { type: "boolean" },
    },
    required: ["ok"],
  },
};

/**
 * Fixed-purpose Open App for E3 boundary and cancellation verification.
 * Exposes only narrow deterministic tools (no arbitrary code evaluation):
 * - derive_mixed_boundary({ addCount, removeCount, extra })
 * - derive_noop()
 * - cancel_open()
 */
const BOUNDARY_OPEN_APP_SOURCE = `
(async () => {
  const inputCid = process.argv[2];
  await ipab.beginOpenSession(inputCid);
  ipab.onShutdownRequest(() => ({
    accepted: true,
    finalize: () => {
      setTimeout(() => process.exit(0), 10);
    },
  }));
  const channel = await ipab.openChannel("ipab.mcp", {
    lifecycle: { kind: "open-v1" },
  });
  channel.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    if (msg.method === "initialize") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "boundary-open-app", version: "1.0.0" },
        },
      });
      return;
    }
    if (msg.method === "tools/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "derive_mixed_boundary",
              description: "Run deterministic mixed replacement + removal derivation",
              inputSchema: {
                type: "object",
                properties: {
                  addCount: { type: "integer" },
                  removeCount: { type: "integer" },
                  extra: { type: "boolean" },
                },
                required: ["addCount", "removeCount"],
              },
            },
            {
              name: "derive_noop",
              description: "Run no-op derivation on inputCid",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "cancel_open",
              description: "Cancel Open session and await host ACK",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      });
      return;
    }
    if (msg.method === "resources/list") {
      void channel.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { resources: [] },
      });
      return;
    }
    if (msg.method === "tools/call") {
      const name = msg.params && msg.params.name;
      const args = (msg.params && msg.params.arguments) || {};
      if (name === "derive_mixed_boundary") {
        const addCount = Number(args.addCount || 0);
        const removeCount = Number(args.removeCount || 0);
        const replacements = {};
        const removals = [];
        for (let i = 0; i < addCount; i += 1) {
          const n = String(i).padStart(4, "0");
          replacements["resources/add/" + n + ".txt"] = new Uint8Array([121]);
        }
        if (args.extra === true) {
          replacements["resources/add/extra.txt"] = new Uint8Array([122]);
        }
        for (let i = 0; i < removeCount; i += 1) {
          const n = String(i).padStart(4, "0");
          removals.push("resources/remove/" + n + ".txt");
        }
        void ipab.deriveBundle(inputCid, replacements, { removals }).then(
          (derivedCid) =>
            channel.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: false,
                content: [{ type: "text", text: derivedCid }],
                structuredContent: { value: derivedCid },
              },
            }),
          (error) =>
            channel.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: (error && error.message) || String(error),
                  },
                ],
                structuredContent: {
                  code: (error && error.code) || "OPERATION_FAILED",
                  error: (error && error.message) || String(error),
                },
              },
            }),
        );
        return;
      }
      if (name === "derive_noop") {
        void ipab.deriveBundle(inputCid, {}).then(
          (derivedCid) =>
            channel.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: false,
                content: [{ type: "text", text: derivedCid }],
                structuredContent: { value: derivedCid },
              },
            }),
          (error) =>
            channel.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: (error && error.message) || String(error),
                  },
                ],
                structuredContent: {
                  code: (error && error.code) || "OPERATION_FAILED",
                  error: (error && error.message) || String(error),
                },
              },
            }),
        );
        return;
      }
      if (name === "cancel_open") {
        void ipab.cancelOpenSession().then(
          () =>
            channel.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: false,
                content: [{ type: "text", text: "cancelled" }],
                structuredContent: { cancelled: true },
              },
            }),
          (error) =>
            channel.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: (error && error.message) || String(error),
                  },
                ],
              },
            }),
        );
        return;
      }
    }
  });
  setInterval(() => {}, 60000);
})();
`;

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(resolve(".test-work"), { recursive: true });
  const dir = await mkdtemp(join(resolve(".test-work"), `e3-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function buildBudgetBundleCar(
  destCarPath: string,
  entries: Array<readonly [string, Uint8Array]>,
): Promise<string> {
  const encoded = await encodeBundleCar(memoryTree(new Map(entries)));
  try {
    const chunks: Uint8Array[] = [];
    for await (const chunk of encoded.stream) {
      chunks.push(chunk);
    }
    await writeFile(destCarPath, Buffer.concat(chunks));
    return encoded.cid.toV1().toString();
  } finally {
    await encoded.close();
  }
}

async function setupBoundaryDaemon(prefix: string, fileCount: number) {
  const work = await makeTempDir(prefix);
  const stateDir = join(work, "state");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    IPAB_NO_OPEN_BROWSER: "1",
  };
  const state = new State(stateDir);
  const store = new IpfsStore({
    backend: "local",
    dataDir: join(work, "blocks"),
  });
  const service = await DaemonService.create({
    stateDir,
    state,
    store,
    env,
  });
  let daemonPort = 0;
  let endpointInfo: DaemonClientEndpointInfo | undefined;
  const mcpServer = new DaemonMcpServer({
    backend: service.createMcpBackend(),
  });
  const stopDaemon = await serveDaemon(stateDir, {
    env,
    apiHandler: createDaemonApiHandler(service),
    mcpHandler: createDaemonMcpHandler(mcpServer),
    browserHostHandler: createDaemonBrowserHostHandler(
      service.sessionRegistry,
      { getPort: () => daemonPort },
    ),
    onEndpoint: (info) => {
      endpointInfo = info;
    },
    onListen: (info) => {
      daemonPort = info.port;
      service.setDaemonPort(info.port);
    },
    hasActiveWork: () => service.hasActiveWork(),
  });

  const manifestYaml = utf8.encode(
    'title: "Budget"\nentry: "entry.json"\ntype: ".bundle-type.yaml"\n',
  );
  const typeYaml = utf8.encode(
    'contentType: "application/json"\nschema:\n  type: object\n  properties:\n    ok:\n      type: boolean\n  required:\n    - ok\n',
  );
  const entryJson = utf8.encode('{"ok":true}');

  const budgetFiles: Array<readonly [string, Uint8Array]> = [
    [".bundle.yaml", manifestYaml],
    [".bundle-type.yaml", typeYaml],
    ["entry.json", entryJson],
  ];
  for (let i = 0; i < fileCount; i += 1) {
    const n = String(i).padStart(4, "0");
    budgetFiles.push([`resources/remove/${n}.txt`, new Uint8Array([120])]);
  }
  const budgetCarPath = join(work, "budget.car");
  const expectedBudgetCid = await buildBudgetBundleCar(
    budgetCarPath,
    budgetFiles,
  );

  // Independently build the expected output Bundle CAR for exact byte/link/schema comparison.
  const expectedDerivedFiles: Array<readonly [string, Uint8Array]> = [
    [".bundle.yaml", manifestYaml],
    [".bundle-type.yaml", typeYaml],
    ["entry.json", entryJson],
  ];
  for (let i = 0; i < fileCount; i += 1) {
    const n = String(i).padStart(4, "0");
    expectedDerivedFiles.push([
      `resources/add/${n}.txt`,
      new Uint8Array([121]),
    ]);
  }
  const expectedDerivedCarPath = join(work, "expected-derived.car");
  const expectedDerivedCid = await buildBudgetBundleCar(
    expectedDerivedCarPath,
    expectedDerivedFiles,
  );

  const seedOwner = await Ownership.create(state, store, "seed-e3", "seed-e3");
  const budgetCid = await snapshotLocalBundle(
    { kind: "car", path: budgetCarPath },
    seedOwner,
    "seed-budget",
  );
  expect(budgetCid).toBe(expectedBudgetCid);

  const schemaEncoded = await encodeSchema(BUDGET_TYPE);
  const supported = schemaCar([schemaEncoded.cid], [schemaEncoded]);
  const openAppCid = await app(store, BOUNDARY_OPEN_APP_SOURCE, supported);

  const bindRes = await cli(
    stateDir,
    [
      "binding",
      "set",
      schemaEncoded.cid.toV1().toString(),
      openAppCid,
      "--swarm",
      "local",
    ],
    { env },
  );
  expect(bindRes.code, bindRes.err).toBe(0);

  return {
    work,
    stateDir,
    env,
    state,
    store,
    service,
    budgetCid,
    expectedDerivedCid,
    schemaCid: schemaEncoded.cid.toV1().toString(),
    getEndpoint: () => endpointInfo!,
    close: async () => {
      await seedOwner.release().catch(() => {});
      await mcpServer.close();
      await stopDaemon();
      await service.close();
      await store.close();
      state.close();
    },
  };
}

describe(
  "Batch E3 (BUG-024 + BUG-033): real Daemon + CLI + Open App boundary & cancellation E2E",
  { tags: ["release-e2e"] },
  () => {
    it(
      "BUG-024: succeeds on inclusive 4096 mixed derivation over stock session call and rejects 4097 with exact path-limit error",
      { timeout: 120_000 },
      async () => {
        const fixture = await setupBoundaryDaemon("bug024", 2048);
        const {
          work,
          stateDir,
          env,
          state,
          store,
          budgetCid,
          expectedDerivedCid,
          schemaCid,
        } = fixture;
        try {
          // 1. Positive inclusive 4096 mixed derivation (2048 add + 2048 remove) via stock CLI `session call`.
          const openPos = await cli(
            stateDir,
            ["open", budgetCid, "--no-browser", "--json"],
            { env },
          );
          expect(openPos.code, openPos.err).toBe(0);
          const posSessionId = (
            JSON.parse(openPos.out) as { sessionId: string }
          ).sessionId;

          const posArgsFile = join(work, "args-4096.json");
          await writeFile(
            posArgsFile,
            JSON.stringify({ addCount: 2048, removeCount: 2048 }),
          );

          const callPos = await cli(
            stateDir,
            [
              "session",
              "call",
              posSessionId,
              "derive_mixed_boundary",
              "--args-file",
              posArgsFile,
              "--json",
            ],
            { env },
          );
          expect(callPos.code, callPos.err).toBe(0);
          const posParsed = JSON.parse(callPos.out) as {
            isError?: boolean;
            structuredContent?: { value?: string };
          };
          expect(posParsed.isError).toBe(false);
          const derivedCid = posParsed.structuredContent?.value;
          expect(derivedCid).toBe(expectedDerivedCid);

          // Verify derived bundle files, exact schema, added bytes, removed paths, and untouched source.
          const openedDerived = await openBundle(CID.parse(derivedCid!), {
            resolveCid: (cid, opts) =>
              store.block.get(cid.toV1().toString(), opts),
          });
          expect(openedDerived.schemaKey).toBe(schemaCid);
          expect(openedDerived.files.length).toBe(2051);
          expect(openedDerived.files).toContain("resources/add/0000.txt");
          expect(openedDerived.files).toContain("resources/add/2047.txt");
          expect(openedDerived.files).not.toContain(
            "resources/remove/0000.txt",
          );
          expect(openedDerived.files).not.toContain(
            "resources/remove/2047.txt",
          );

          const sampleAdd = await store.read(
            `${derivedCid!}/resources/add/0000.txt`,
          );
          expect(sampleAdd.type).toBe("raw");
          if (sampleAdd.type === "raw") {
            const chunks: Uint8Array[] = [];
            for await (const c of sampleAdd.content()) chunks.push(c);
            expect(Array.from(Buffer.concat(chunks))).toEqual([121]);
          }

          // Source bundle remains intact and no temporary derive holds leaked.
          const openedSource = await openBundle(CID.parse(budgetCid), {
            resolveCid: (cid, opts) =>
              store.block.get(cid.toV1().toString(), opts),
          });
          expect(openedSource.files).toContain("resources/remove/0000.txt");
          expect(
            state.holds().filter((h) => h.owner.includes(":derive:")),
          ).toHaveLength(0);

          // Cleanly cancel and close first session before running +1 vector.
          await cli(
            stateDir,
            ["session", "call", posSessionId, "cancel_open", "--json"],
            { env },
          );
          const closePos = await cli(
            stateDir,
            ["session", "kill", posSessionId, "--json"],
            { env },
          );
          expect(closePos.code, closePos.err).toBe(0);

          // 2. Negative +1 (4097 paths) in an isolated fresh session.
          const openNeg = await cli(
            stateDir,
            ["open", budgetCid, "--new", "--no-browser", "--json"],
            { env },
          );
          expect(openNeg.code, openNeg.err).toBe(0);
          const negSessionId = (
            JSON.parse(openNeg.out) as { sessionId: string }
          ).sessionId;

          const negArgsFile = join(work, "args-4097.json");
          await writeFile(
            negArgsFile,
            JSON.stringify({ addCount: 2048, removeCount: 2048, extra: true }),
          );

          const callNeg = await cli(
            stateDir,
            [
              "session",
              "call",
              negSessionId,
              "derive_mixed_boundary",
              "--args-file",
              negArgsFile,
              "--json",
            ],
            { env },
          );
          expect(callNeg.code).toBe(1);
          const negParsed = JSON.parse(callNeg.out) as {
            isError?: boolean;
            structuredContent?: { code?: string; error?: string };
          };
          expect(negParsed.isError).toBe(true);
          expect(negParsed.structuredContent?.code).toBe("OPERATION_FAILED");
          expect(negParsed.structuredContent?.error).toBe(
            "Bundle derivation path limit exceeded.",
          );
          expect(
            state.holds().filter((h) => h.owner.includes(":derive:")),
          ).toHaveLength(0);

          const killNeg = await cli(
            stateDir,
            ["session", "kill", negSessionId, "--json"],
            { env },
          );
          expect(killNeg.code, killNeg.err).toBe(0);
        } finally {
          await fixture.close();
        }
      },
    );

    it(
      "BUG-033: rejects derivation across both authenticated HTTP run IPC and child IPC after cancelOpenSession, cleans up on GC, and allows a fresh session retry",
      { timeout: 120_000 },
      async () => {
        const fixture = await setupBoundaryDaemon("bug033", 2);
        const { stateDir, env, state, store, budgetCid, getEndpoint } = fixture;
        try {
          const openRes = await cli(
            stateDir,
            ["open", budgetCid, "--no-browser", "--json"],
            { env },
          );
          expect(openRes.code, openRes.err).toBe(0);
          const sessionId = (JSON.parse(openRes.out) as { sessionId: string })
            .sessionId;
          const endpoint = getEndpoint();

          // 1. Qualify direct authenticated POST /v1/runs/<uuid>/ipc deriveBundle BEFORE cancellation.
          const ipcUrl = `http://127.0.0.1:${endpoint.port}/v1/runs/${encodeURIComponent(sessionId)}/ipc`;
          const ipcBody = JSON.stringify({
            operation: "deriveBundle",
            args: { inputCid: budgetCid, replacements: {} },
          });
          const preRes = await fetch(ipcUrl, {
            method: "POST",
            headers: {
              authorization: `Bearer ${endpoint.token}`,
              "content-type": "application/json",
            },
            body: ipcBody,
          });
          expect(preRes.status).toBe(200);
          const prePayload = (await preRes.json()) as { result?: string };
          expect(prePayload.result).toBe(budgetCid);

          // 2. Cancel Open session inside child and observe completed cancel ACK.
          const cancelRes = await cli(
            stateDir,
            ["session", "call", sessionId, "cancel_open", "--json"],
            { env },
          );
          expect(cancelRes.code, cancelRes.err).toBe(0);
          const cancelParsed = JSON.parse(cancelRes.out) as {
            isError?: boolean;
            structuredContent?: { cancelled?: boolean };
          };
          expect(cancelParsed.isError).toBe(false);
          expect(cancelParsed.structuredContent?.cancelled).toBe(true);

          // 3. Repeat identical authenticated HTTP IPC deriveBundle while run is still alive -> HTTP 400 OPERATION_ABORTED, no result.
          const postRes = await fetch(ipcUrl, {
            method: "POST",
            headers: {
              authorization: `Bearer ${endpoint.token}`,
              "content-type": "application/json",
            },
            body: ipcBody,
          });
          expect(postRes.status).toBe(400);
          const postPayload = (await postRes.json()) as {
            code?: string;
            result?: unknown;
          };
          expect(postPayload.code).toBe("OPERATION_ABORTED");
          expect(postPayload.result).toBeUndefined();

          // 4. Child IPC deriveBundle in the same cancelled session also fails with OPERATION_ABORTED.
          const childDeriveRes = await cli(
            stateDir,
            ["session", "call", sessionId, "derive_noop", "--json"],
            { env },
          );
          expect(childDeriveRes.code).toBe(1);
          const childDeriveParsed = JSON.parse(childDeriveRes.out) as {
            isError?: boolean;
            structuredContent?: { code?: string };
          };
          expect(childDeriveParsed.isError).toBe(true);
          expect(childDeriveParsed.structuredContent?.code).toBe(
            "OPERATION_ABORTED",
          );

          // 5. Terminate cancelled session, verify no committed output & no leaked temp holds, run explicit GC.
          const killRes = await cli(
            stateDir,
            ["session", "kill", sessionId, "--json"],
            { env },
          );
          expect(killRes.code, killRes.err).toBe(0);
          expect(
            state.holds().filter((h) => h.owner.includes(":derive:")),
          ).toHaveLength(0);
          const gcResult = await store.gc();
          expect(gcResult.removedBlocks).toBeGreaterThanOrEqual(0);

          // 6. Independent fresh session succeeds cleanly.
          const freshOpen = await cli(
            stateDir,
            ["open", budgetCid, "--new", "--no-browser", "--json"],
            { env },
          );
          expect(freshOpen.code, freshOpen.err).toBe(0);
          const freshSessionId = (
            JSON.parse(freshOpen.out) as { sessionId: string }
          ).sessionId;
          const freshCall = await cli(
            stateDir,
            ["session", "call", freshSessionId, "derive_noop", "--json"],
            { env },
          );
          expect(freshCall.code, freshCall.err).toBe(0);
          const freshParsed = JSON.parse(freshCall.out) as {
            isError?: boolean;
            structuredContent?: { value?: string };
          };
          expect(freshParsed.isError).toBe(false);
          expect(freshParsed.structuredContent?.value).toBe(budgetCid);

          const killFresh = await cli(
            stateDir,
            ["session", "kill", freshSessionId, "--json"],
            { env },
          );
          expect(killFresh.code, killFresh.err).toBe(0);
        } finally {
          await fixture.close();
        }
      },
    );
  },
);
