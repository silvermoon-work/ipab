import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSchema, openBundle } from "@ipab/bundle";
import { initHub, startHubServer } from "@ipab/hub";
import type { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { DaemonClient, type PreparedRun } from "../src/daemon-client.js";
import { serveDaemon, type DaemonClientEndpointInfo } from "../src/daemon.js";
import { accountIdentity } from "../src/identity.js";
import { artifactType, jsonBundle, type Artifact } from "../src/swarm.js";
import { app, content, schemaCar } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

const NOTE_SCHEMA = {
  type: "object",
  properties: { title: { type: "string" } },
  required: ["title"],
} as const;

const SAVE_TARGET_APP_SOURCE = `
const inputCid = process.argv[2];
async function main() {
  await globalThis.ipab.beginOpenSession(inputCid);
  globalThis.ipab.onShutdownRequest(() => ({
    accepted: true,
    finalize: () => {
      setTimeout(() => process.exit(0), 10);
    },
  }));
  const ch = await globalThis.ipab.openChannel("ipab.mcp", {
    metadata: { lifecycle: { kind: "open-v1" } },
  });
  let currentCid = inputCid;
  let revision = 0;
  ch.onMessage(async (msg) => {
    if (!msg || typeof msg !== "object" || msg.id === undefined) return;
    if (msg.method === "initialize") {
      await ch.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "artifact-save-test-app", version: "1.0.0" },
        },
      });
    } else if (msg.method === "tools/list") {
      await ch.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "inspect_target", description: "Inspect open target", inputSchema: { type: "object", properties: {} } },
            { name: "save_title", description: "Derive and save to open target", inputSchema: { type: "object", properties: { title: { type: "string" }, expectCid: { type: "string" } }, required: ["title"] } },
            { name: "save_draft", description: "Derive and save Hot Exit draft", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
            { name: "get_draft", description: "Get pending Hot Exit draft", inputSchema: { type: "object", properties: {} } },
          ],
        },
      });
    } else if (msg.method === "resources/list") {
      await ch.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
    } else if (msg.method === "tools/call" && msg.params?.name === "inspect_target") {
      const target = await globalThis.ipab.getOpenTarget();
      await ch.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify(target) }], structuredContent: target },
      });
    } else if (msg.method === "tools/call" && msg.params?.name === "save_title") {
      const args = msg.params.arguments || {};
      const target = await globalThis.ipab.getOpenTarget();
      const derived = await globalThis.ipab.deriveBundle(currentCid, {
        "data.json": new TextEncoder().encode(JSON.stringify({ title: args.title })),
      });
      const saved = await globalThis.ipab.saveOpenTarget({
        cid: derived,
        expectCid: args.expectCid ?? target.baseCid,
      });
      if (saved.status === "saved") {
        currentCid = derived;
      }
      await ch.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ ...saved, derivedCid: derived }) }],
          structuredContent: { ...saved, derivedCid: derived },
        },
      });
    } else if (msg.method === "tools/call" && msg.params?.name === "save_draft") {
      const args = msg.params.arguments || {};
      const target = await globalThis.ipab.getOpenTarget();
      const derived = await globalThis.ipab.deriveBundle(currentCid, {
        "data.json": new TextEncoder().encode(JSON.stringify({ title: args.title })),
      });
      revision += 1;
      const draftRes = await globalThis.ipab.saveOpenDraft({
        baseCid: target.baseCid,
        draftCid: derived,
        revision,
      });
      await ch.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ ...draftRes, draftCid: derived, baseCid: target.baseCid }) }],
          structuredContent: { ...draftRes, draftCid: derived, baseCid: target.baseCid },
        },
      });
    } else if (msg.method === "tools/call" && msg.params?.name === "get_draft") {
      const pending = await globalThis.ipab.getOpenDraft();
      await ch.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify(pending) }], structuredContent: { pending } },
      });
    } else {
      await ch.send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  });
  setInterval(() => {}, 1000);
}
main().catch((err) => {
  process.stderr.write(String(err) + "\\n");
  process.exit(1);
});
`;

async function readArtifactFromStore(
  store: IpfsStore,
  artifactCid: string,
): Promise<Artifact> {
  const bundle = await openBundle(CID.parse(artifactCid), {
    resolveCid: (key) => store.block.get(key.toString()),
  });
  const artifactSchemaKey = (await encodeSchema(artifactType)).cid.toString();
  expect(bundle.schemaKey).toBe(artifactSchemaKey);
  const chunks: Uint8Array[] = [];
  for await (const chunk of await bundle.readFile(bundle.manifest.entry)) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Artifact;
}

async function setupLocalDaemon() {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-artifact-cas-"),
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));

  const homeDir = join(root, "home");
  const stateDir = join(root, "state");
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
  };

  const service = await DaemonService.create({ stateDir, env });
  cleanups.push(() => service.close());

  let endpoint!: DaemonClientEndpointInfo;
  const closeServer = await serveDaemon(stateDir, {
    port: 0,
    env,
    publishEndpoint: false,
    onEndpoint: (info) => {
      endpoint = info;
      service.setDaemonPort(info.port);
    },
    apiHandler: createDaemonApiHandler(service),
  });
  cleanups.push(() => closeServer());

  const client = new DaemonClient({
    stateDir,
    env,
    endpoint,
    autoStart: false,
  });

  const store = await service.getStore();
  const sample = await content(store, { title: "sample" }, NOTE_SCHEMA);
  const encodedSchema = await encodeSchema(sample.definition);
  const appCid = await app(
    store,
    SAVE_TARGET_APP_SOURCE,
    schemaCar(
      [encodedSchema.cid],
      [{ cid: encodedSchema.cid, bytes: encodedSchema.bytes }],
    ),
  );
  await client.request("POST", "/v1/swarms/fs/set", {
    kind: "register",
    swarm: LOCAL_SWARM_URL,
    schema: sample.schema,
    app: appCid,
    replace: true,
  });

  return { root, env, stateDir, service, client, store, appCid };
}

async function setupDaemonAndHub() {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-artifact-hub-cas-"),
  );
  cleanups.push(() => rm(root, { recursive: true, force: true }));

  const ownerHome = join(root, "owner-home");
  const memberHome = join(root, "member-home");
  const memberState = join(root, "member-state");
  const hubDir = join(root, "hub-data");
  const ownerEnv: NodeJS.ProcessEnv = {
    HOME: ownerHome,
    USERPROFILE: ownerHome,
  };
  const memberEnv: NodeJS.ProcessEnv = {
    HOME: memberHome,
    USERPROFILE: memberHome,
  };

  const ownerIdentity = await accountIdentity(ownerEnv, true);
  const initialized = await initHub({
    hubDir,
    name: "Artifact Hub Test",
    ownerIdentity,
  });
  const hub = await startHubServer({
    hubDir,
    host: "127.0.0.1",
    port: 0,
  });
  cleanups.push(() => hub.close());

  const service = await DaemonService.create({
    stateDir: memberState,
    env: memberEnv,
  });
  cleanups.push(() => service.close());

  let endpoint!: DaemonClientEndpointInfo;
  const closeServer = await serveDaemon(memberState, {
    port: 0,
    env: memberEnv,
    publishEndpoint: false,
    onEndpoint: (info) => {
      endpoint = info;
      service.setDaemonPort(info.port);
    },
    apiHandler: createDaemonApiHandler(service),
  });
  cleanups.push(() => closeServer());

  const client = new DaemonClient({
    stateDir: memberState,
    env: memberEnv,
    endpoint,
    autoStart: false,
  });

  const joined = await client.swarms.hubJoin({
    url: hub.url,
    owner: initialized.owner,
    name: "ArtifactAgent",
    alias: "team",
  });
  await hub.engine.reviewJoinRequest(initialized.owner, {
    requestId: joined.requestId,
    decision: "approve",
  });
  await client.swarms.hubConnect({
    url: hub.url,
    owner: initialized.owner,
    alias: "team",
  });

  const store = await service.getStore();
  const sample = await content(store, { title: "sample" }, NOTE_SCHEMA);
  const encodedSchema = await encodeSchema(sample.definition);
  const appCid = await app(
    store,
    SAVE_TARGET_APP_SOURCE,
    schemaCar(
      [encodedSchema.cid],
      [{ cid: encodedSchema.cid, bytes: encodedSchema.bytes }],
    ),
  );
  await client.request("POST", "/v1/swarms/fs/set", {
    kind: "register",
    swarm: LOCAL_SWARM_URL,
    schema: sample.schema,
    app: appCid,
    replace: true,
  });

  return { root, initialized, hub, service, client, store, appCid };
}

describe("BUG-009: Artifact path session_open -> save CAS semantics", () => {
  it("local Swarm: fs publish Artifact -> session_open -> consecutive saves preserve Artifact wrapper, previous chain, and Hot Exit drafts", async () => {
    const { service, client, store } = await setupLocalDaemon();
    const v1 = await content(store, { title: "initial" }, NOTE_SCHEMA);

    const published1 = await client.request<{
      cid: string;
      contentCid: string;
    }>("POST", "/v1/swarms/fs/set", {
      kind: "publish",
      swarm: LOCAL_SWARM_URL,
      name: "towers/hetero-reeval",
      source: v1.root,
    });
    const artV1 = published1.cid;
    expect(artV1).not.toBe(v1.root);

    // Also verify runs/prepare fallback path records outer Artifact CID & isArtifact.
    const prepared = await client.request<PreparedRun>(
      "POST",
      "/v1/runs/prepare",
      {
        origin: "open",
        target: "ipab://local/towers/hetero-reeval",
      },
    );
    expect(prepared.targetCid).toBe(v1.root);
    expect(prepared.openTarget).toEqual({
      uri: "ipab://local/towers/hetero-reeval",
      swarmUrl: LOCAL_SWARM_URL,
      path: "towers/hetero-reeval",
      writable: true,
      initialCid: artV1,
      isArtifact: true,
    });

    // Open via session_open.
    const opened = await client.request<{
      session: { sessionId: string; bundleCid: string };
    }>("POST", "/v1/sessions/open", {
      target: "ipab://local/towers/hetero-reeval",
    });
    expect(opened.session.bundleCid).toBe(v1.root);

    // getOpenTarget exposes the outer Artifact CID as baseCid.
    const targetRes = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "inspect_target",
      {},
    );
    expect(targetRes.result.structuredContent).toEqual({
      uri: "ipab://local/towers/hetero-reeval",
      writable: true,
      baseCid: artV1,
    });

    // Save Hot Exit draft and verify baseCid === remoteCid === artV1.
    const draftSaved = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_draft",
      { title: "draft-1" },
    );
    const draftInfo = draftSaved.result.structuredContent as {
      status: string;
      draftCid: string;
      baseCid: string;
    };
    expect(draftInfo.status).toBe("saved");
    expect(draftInfo.baseCid).toBe(artV1);

    const draftCheck = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "get_draft",
      {},
    );
    const pendingBefore = (
      draftCheck.result.structuredContent as {
        pending: { baseCid: string; draftCid: string; remoteCid: string };
      }
    ).pending;
    expect(pendingBefore.baseCid).toBe(artV1);
    expect(pendingBefore.remoteCid).toBe(artV1);
    expect(pendingBefore.draftCid).toBe(draftInfo.draftCid);

    // First save succeeds without false CAS conflict and publishes a new Artifact wrapping v2.
    const save1Call = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "saved-v2" },
    );
    const save1 = save1Call.result.structuredContent as {
      status: string;
      uri: string;
      cid: string;
      previousCid: string;
      derivedCid: string;
    };
    expect(save1.status).toBe("saved");
    expect(save1.uri).toBe("ipab://local/towers/hetero-reeval");
    expect(save1.previousCid).toBe(artV1);
    expect(save1.cid).not.toBe(artV1);
    expect(save1.cid).not.toBe(save1.derivedCid);

    const artV2 = await readArtifactFromStore(store, save1.cid);
    expect(artV2.value).toBe(save1.derivedCid);
    expect(artV2.previous).toBe(artV1);

    const stat1 = await client.swarms.fsStat({
      target: "ipab://local/towers/hetero-reeval",
    });
    expect(stat1.cid).toBe(save1.cid);

    // Session state reflects outer targetBaseCid and inner confirmedCid, and draft is cleared.
    const snap1 = service.sessionRegistry.snapshotSession(
      opened.session.sessionId,
    );
    expect(snap1?.targetBaseCid).toBe(save1.cid);
    expect(snap1?.confirmedCid).toBe(save1.derivedCid);

    const draftAfterSave = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "get_draft",
      {},
    );
    expect(
      (draftAfterSave.result.structuredContent as { pending: unknown }).pending,
    ).toBeNull();

    // Second consecutive save in the same session also succeeds cleanly!
    const save2Call = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "saved-v3" },
    );
    const save2 = save2Call.result.structuredContent as {
      status: string;
      cid: string;
      previousCid: string;
      derivedCid: string;
    };
    expect(save2.status).toBe("saved");
    expect(save2.previousCid).toBe(save1.cid);
    expect(save2.cid).not.toBe(save1.cid);
    expect(save2.cid).not.toBe(save2.derivedCid);

    const artV3 = await readArtifactFromStore(store, save2.cid);
    expect(artV3.value).toBe(save2.derivedCid);
    expect(artV3.previous).toBe(save1.cid);
  }, 30_000);

  it("local Swarm: concurrent external fs publish on Artifact path triggers accurate CAS conflict and retry", async () => {
    const { service, client, store } = await setupLocalDaemon();
    const v1 = await content(store, { title: "v1" }, NOTE_SCHEMA);
    const vExternal = await content(store, { title: "external" }, NOTE_SCHEMA);

    const pub1 = await client.request<{ cid: string }>(
      "POST",
      "/v1/swarms/fs/set",
      {
        kind: "publish",
        swarm: LOCAL_SWARM_URL,
        name: "towers/conflict-art",
        source: v1.root,
      },
    );
    const artV1 = pub1.cid;

    const opened = await client.request<{
      session: { sessionId: string; bundleCid: string };
    }>("POST", "/v1/sessions/open", {
      target: "ipab://local/towers/conflict-art",
    });

    // External concurrent publish updates the same path to artExternal.
    const pubExt = await client.request<{ cid: string }>(
      "POST",
      "/v1/swarms/fs/set",
      {
        kind: "publish",
        swarm: LOCAL_SWARM_URL,
        name: "towers/conflict-art",
        source: vExternal.root,
        expect: artV1,
      },
    );
    const artExternal = pubExt.cid;

    // Session save with stale baseCid (artV1) must report CAS conflict and preserve remote state.
    const conflictCall = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "local-conflict" },
    );
    const conflict = conflictCall.result.structuredContent as {
      status: string;
      uri: string;
      baseCid: string;
      localCid: string;
      remoteCid: string | null;
      derivedCid: string;
    };
    expect(conflict.status).toBe("conflict");
    expect(conflict.uri).toBe("ipab://local/towers/conflict-art");
    expect(conflict.baseCid).toBe(artV1);
    expect(conflict.localCid).toBe(conflict.derivedCid);
    expect(conflict.remoteCid).toBe(artExternal);

    // Remote path must still point to artExternal, and session confirmedCid must not advance.
    const statAfterConflict = await client.swarms.fsStat({
      target: "ipab://local/towers/conflict-art",
    });
    expect(statAfterConflict.cid).toBe(artExternal);
    const snapAfterConflict = service.sessionRegistry.snapshotSession(
      opened.session.sessionId,
    );
    expect(snapAfterConflict?.targetBaseCid).toBe(artV1);
    expect(snapAfterConflict?.confirmedCid).toBe(v1.root);

    // Explicit retry with conflict.remoteCid succeeds and links previous -> artExternal.
    const retryCall = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "resolved", expectCid: conflict.remoteCid },
    );
    const retry = retryCall.result.structuredContent as {
      status: string;
      cid: string;
      previousCid: string;
      derivedCid: string;
    };
    expect(retry.status).toBe("saved");
    expect(retry.previousCid).toBe(artExternal);
    const artRetry = await readArtifactFromStore(store, retry.cid);
    expect(artRetry.value).toBe(retry.derivedCid);
    expect(artRetry.previous).toBe(artExternal);
  }, 30_000);

  it("Hub Swarm: Artifact path session_open -> consecutive saves & CAS conflict detection", async () => {
    const { service, client, store } = await setupDaemonAndHub();
    const v1 = await content(store, { title: "hub-v1" }, NOTE_SCHEMA);
    const vExternal = await content(
      store,
      { title: "hub-external" },
      NOTE_SCHEMA,
    );

    const artV1 = await jsonBundle(store, artifactType, {
      value: v1.root,
      timestamp: new Date().toISOString(),
    });
    // Upload inner content bundle and outer Artifact bundle to Hub, then mount artV1 at notes/hub-art.
    await client.swarms.fsSet({
      swarm: "team",
      path: "notes/.seed-content",
      cid: v1.root,
    });
    await client.swarms.fsSet({
      swarm: "team",
      path: "notes/hub-art",
      cid: artV1,
    });

    const opened = await client.request<{
      session: { sessionId: string; bundleCid: string };
    }>("POST", "/v1/sessions/open", {
      target: "ipab://team/notes/hub-art",
    });
    expect(opened.session.bundleCid).toBe(v1.root);

    const targetRes = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "inspect_target",
      {},
    );
    expect(targetRes.result.structuredContent).toEqual({
      uri: "ipab://team/notes/hub-art",
      writable: true,
      baseCid: artV1,
    });

    // First save on Hub Swarm publishes a new Artifact version wrapping v2 with previous = artV1.
    const save1Call = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "hub-v2" },
    );
    const save1 = save1Call.result.structuredContent as {
      status: string;
      cid: string;
      previousCid: string;
      derivedCid: string;
    };
    expect(save1.status).toBe("saved");
    expect(save1.previousCid).toBe(artV1);
    expect(save1.cid).not.toBe(artV1);
    expect(save1.cid).not.toBe(save1.derivedCid);

    const artV2 = await readArtifactFromStore(store, save1.cid);
    expect(artV2.value).toBe(save1.derivedCid);
    expect(artV2.previous).toBe(artV1);

    // Second consecutive save on Hub Swarm succeeds cleanly.
    const save2Call = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "hub-v3" },
    );
    const save2 = save2Call.result.structuredContent as {
      status: string;
      cid: string;
      previousCid: string;
      derivedCid: string;
    };
    expect(save2.status).toBe("saved");
    expect(save2.previousCid).toBe(save1.cid);

    const artV3 = await readArtifactFromStore(store, save2.cid);
    expect(artV3.value).toBe(save2.derivedCid);
    expect(artV3.previous).toBe(save1.cid);

    // External concurrent update on Hub triggers CAS conflict with accurate remoteCid.
    const artExternal = await jsonBundle(store, artifactType, {
      value: vExternal.root,
      previous: save2.cid,
      timestamp: new Date().toISOString(),
    });
    await client.swarms.fsSet({
      swarm: "team",
      path: "notes/.seed-ext",
      cid: vExternal.root,
    });
    await client.swarms.fsSet({
      swarm: "team",
      path: "notes/hub-art",
      cid: artExternal,
      expect: save2.cid,
    });

    const conflictCall = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "hub-local-conflict" },
    );
    const conflict = conflictCall.result.structuredContent as {
      status: string;
      baseCid: string;
      remoteCid: string | null;
    };
    expect(conflict.status).toBe("conflict");
    expect(conflict.baseCid).toBe(save2.cid);
    expect(conflict.remoteCid).toBe(artExternal);

    // Retry with remoteCid succeeds.
    const retryCall = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "hub-resolved", expectCid: conflict.remoteCid },
    );
    const retry = retryCall.result.structuredContent as {
      status: string;
      cid: string;
      previousCid: string;
      derivedCid: string;
    };
    expect(retry.status).toBe("saved");
    expect(retry.previousCid).toBe(artExternal);
    const artRetry = await readArtifactFromStore(store, retry.cid);
    expect(artRetry.value).toBe(retry.derivedCid);
    expect(artRetry.previous).toBe(artExternal);
  }, 30_000);

  it("local Swarm: direct (non-Artifact fs set) Content Bundle path saves directly without Artifact wrapping and preserves CAS conflict", async () => {
    const { service, client, store } = await setupLocalDaemon();
    const v1 = await content(store, { title: "direct-v1" }, NOTE_SCHEMA);
    const vExternal = await content(
      store,
      { title: "direct-external" },
      NOTE_SCHEMA,
    );

    await client.swarms.fsSet({
      swarm: LOCAL_SWARM_URL,
      path: "notes/direct-doc",
      cid: v1.root,
    });

    const opened = await client.request<{
      session: { sessionId: string; bundleCid: string };
    }>("POST", "/v1/sessions/open", {
      target: "ipab://local/notes/direct-doc",
    });
    expect(opened.session.bundleCid).toBe(v1.root);

    const targetRes = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "inspect_target",
      {},
    );
    expect(targetRes.result.structuredContent).toEqual({
      uri: "ipab://local/notes/direct-doc",
      writable: true,
      baseCid: v1.root,
    });

    // Save writes the derived Content Bundle CID directly (no Artifact wrapping).
    const save1Call = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "direct-v2" },
    );
    const save1 = save1Call.result.structuredContent as {
      status: string;
      cid: string;
      previousCid: string;
      derivedCid: string;
    };
    expect(save1.status).toBe("saved");
    expect(save1.cid).toBe(save1.derivedCid);
    expect(save1.previousCid).toBe(v1.root);

    const stat1 = await client.swarms.fsStat({
      target: "ipab://local/notes/direct-doc",
    });
    expect(stat1.cid).toBe(save1.derivedCid);

    // Concurrent external fsSet causes accurate CAS conflict.
    await client.swarms.fsSet({
      swarm: LOCAL_SWARM_URL,
      path: "notes/direct-doc",
      cid: vExternal.root,
      expect: save1.cid,
    });
    const conflictCall = await service.sessionRegistry.callTool(
      opened.session.sessionId,
      "save_title",
      { title: "direct-conflict" },
    );
    const conflict = conflictCall.result.structuredContent as {
      status: string;
      baseCid: string;
      remoteCid: string | null;
    };
    expect(conflict.status).toBe("conflict");
    expect(conflict.baseCid).toBe(save1.cid);
    expect(conflict.remoteCid).toBe(vExternal.root);
  }, 30_000);
});
