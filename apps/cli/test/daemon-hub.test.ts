import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CID } from "multiformats/cid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeSchema, openBundle } from "@ipab/bundle";
import { initHub, startHubServer } from "@ipab/hub";
import {
  decodeDagCborBlock,
  encodeDagCborBlock,
  HubError,
  type HubHead,
  type HubSnapshot,
} from "@ipab/hub-protocol";
import { createJsonBundle } from "@ipab/hub-protocol/unixfs";
import { IpfsStore } from "@ipab/ipfs-store";
import { runCli, type IO } from "../src/cli.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { DaemonClient } from "../src/daemon-client.js";
import { wrapHubError } from "../src/daemon-hub.js";
import { createDaemonMcpHandler, DaemonMcpServer } from "../src/daemon-mcp.js";
import { serveDaemon, type DaemonClientEndpointInfo } from "../src/daemon.js";
import {
  listHubHealthObservations,
  queryDiagnosticEvents,
} from "../src/diagnostics-journal.js";
import { HostError } from "../src/host-error.js";
import { HubClient } from "../src/hub-client.js";
import {
  getDefaultHubSwarmAlias,
  getHubSwarm,
  listHubSwarms,
  saveHubSwarm,
  setDefaultHubSwarmAlias,
} from "../src/hub-store.js";
import { accountIdentity } from "../src/identity.js";
import { createConsoleGrant } from "../src/system-console.js";
import {
  app,
  consoleFixtureApp,
  content,
  importFiles,
  schemaCar,
} from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function setupDaemonAndHub(options?: {
  readonly publishEndpoint?: boolean;
}) {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-daemon-hub-"),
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
    name: "Daemon Hub Test",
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

  const mcpServer = new DaemonMcpServer({
    backend: service.createMcpBackend(),
  });
  cleanups.push(() => mcpServer.close());

  let endpoint!: DaemonClientEndpointInfo;
  const closeServer = await serveDaemon(memberState, {
    port: 0,
    env: memberEnv,
    publishEndpoint: options?.publishEndpoint ?? false,
    onEndpoint: (info) => {
      endpoint = info;
      service.setDaemonPort(info.port);
    },
    apiHandler: createDaemonApiHandler(service),
    mcpHandler: createDaemonMcpHandler(mcpServer),
  });
  cleanups.push(() => closeServer());

  const client = new DaemonClient({
    stateDir: memberState,
    env: memberEnv,
    endpoint,
    autoStart: false,
  });

  return {
    root,
    ownerEnv,
    memberEnv,
    memberState,
    ownerIdentity,
    initialized,
    hub,
    service,
    mcpServer,
    endpoint,
    client,
  };
}

function makeCliIo() {
  const out: string[] = [];
  const err: string[] = [];
  const chunks: Buffer[] = [];
  const io: IO = {
    out: (text) => out.push(text),
    outBytes: (bytes) => {
      chunks.push(Buffer.from(bytes));
    },
    err: (text) => err.push(text),
    tty: false,
    stdoutIsTty: false,
    columns: () => 100,
    confirm: () => Promise.resolve(true),
    readSecret: () => Promise.resolve(""),
  };
  return { io, out, err, chunks };
}

function parseMcpToolJson(res: {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}): Record<string, unknown> {
  const text = res.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
  expect(res.isError, text).toBeFalsy();
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

describe(
  "Daemon unified Remote Hub Swarms (Idea 20261211062292ca)",
  { tags: ["unit"] },
  () => {
    it("handles full Daemon HTTP API lifecycle, Swarm neutrality, PATH_CONFLICT (exitCode 3), and offline verified read fallback", async () => {
      const { root, memberState, initialized, hub, service, client } =
        await setupDaemonAndHub();

      // 1. Join via Daemon API + approve on Hub.
      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "Alice",
        alias: "work",
      });
      expect(joined.alias).toBe("work");
      expect(joined.requestId).toBeTruthy();

      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });

      // 2. Connect verifies authority chain & persists metadata.
      const connected = await client.swarms.hubConnect({
        url: hub.url,
        owner: initialized.owner,
        alias: "work",
      });
      expect(connected.swarmId).toBe(initialized.swarmId);
      expect(connected.authorityEpoch).toBeGreaterThanOrEqual(1);

      // 3. GET /v1/swarms lists both local and Remote Hub.
      const listed = await client.swarms.list();
      expect(listed.swarms.some((s) => s.kind === "local")).toBe(true);
      expect(
        listed.swarms.some(
          (s) =>
            s.kind === "hub" &&
            s.alias === "work" &&
            s.url === hub.url &&
            s.swarmId === initialized.swarmId,
        ),
      ).toBe(true);

      // 4. Swarm neutrality: even after setting swarm.default = work, omitted swarm returns 400.
      await client.host.setConfig("swarm.default", "work");
      await expect(
        client.request("POST", "/v1/swarms/fs/ls", { path: "/" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT", exitCode: 2 });
      await expect(
        client.request("POST", "/v1/sessions/open", { target: "docs/note" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT", exitCode: 2 });

      // 5. Status, members, meta, sync, profile.
      const status = (await client.swarms.status({ swarm: "work" })) as {
        mode: string;
        alias: string;
        headCid: string;
      };
      expect(status.mode).toBe("hub");
      expect(status.alias).toBe("work");

      const profileRes = await client.swarms.hubProfile({
        swarm: "work",
        name: "Alice Daemon",
        description: "Builder",
      });
      expect(profileRes.name).toBe("Alice Daemon");

      const members = (await client.swarms.members({ swarm: "work" })) as {
        mode: string;
        members: Array<{ profile?: { name?: string } }>;
      };
      expect(members.mode).toBe("hub");
      expect(
        members.members.some((m) => m.profile?.name === "Alice Daemon"),
      ).toBe(true);

      const meta = (await client.swarms.meta("work")) as {
        swarmId: string;
        headCid: string;
      };
      expect(meta.swarmId).toBe(initialized.swarmId);

      const synced = (await client.swarms.sync({ swarm: "work" })) as {
        headCid: string;
        updated: boolean;
      };
      expect(synced.headCid).toBeTruthy();

      // 6. fs set, fs ls/stat/cat, get, and 409 PATH_CONFLICT (exitCode 3 + details).
      const srcFile = join(root, "hello.txt");
      await writeFile(srcFile, "Hello Daemon Hub!", "utf8");
      const published = await client.swarms.fsSet({
        swarm: "work",
        path: "docs/hello",
        source: srcFile,
      });
      expect(published.path).toBe("docs/hello");

      const lsRes = await client.swarms.fsLs({ swarm: "work", path: "docs" });
      expect(lsRes.entries.map((e) => e.name)).toEqual(["hello"]);

      const statRes = await client.swarms.fsStat({
        swarm: "work",
        path: "docs/hello",
      });
      expect(statRes.cid).toBe(published.cid);

      const catStream = await client.swarms.fsCat({
        target: "ipab://work/docs/hello",
      });
      const chunks: Uint8Array[] = [];
      for await (const c of catStream.stream) chunks.push(c);
      expect(Buffer.concat(chunks).toString("utf8")).toBe("Hello Daemon Hub!");

      const exportDir = join(root, "exported");
      const getRes = await client.request<{
        cid: string;
        targetCid: string;
        directory: string;
      }>("POST", "/v1/get", {
        ref: "ipab://work/docs/hello",
        destination: exportDir,
      });
      expect(getRes.targetCid).toBe(published.cid);
      expect(getRes.cid).toBe(published.cid);
      expect(await readFile(join(exportDir, "hello.txt"), "utf8")).toBe(
        "Hello Daemon Hub!",
      );

      // Conflict check: setting existing path without --replace/--expect -> 409 PATH_CONFLICT, exitCode 3.
      const srcFile2 = join(root, "hello2.txt");
      await writeFile(srcFile2, "Conflict content", "utf8");
      let conflictErr: unknown;
      try {
        await client.swarms.fsSet({
          swarm: "work",
          path: "docs/hello",
          source: srcFile2,
        });
      } catch (e) {
        conflictErr = e;
      }
      expect(conflictErr).toBeInstanceOf(HostError);
      expect((conflictErr as HostError).code).toBe("PATH_CONFLICT");
      expect((conflictErr as HostError).exitCode).toBe(3);
      expect((conflictErr as HostError).details).toBeDefined();

      // 7. Bridge verified blocks to Daemon IpfsStore & probe read-only semantics.
      const store = await service.getStore();
      const bridged = await service.hubManager.bridgeCidToStore(
        "work",
        published.cid,
        store,
      );
      expect(bridged.copiedBlocks).toBeGreaterThanOrEqual(1);
      const bridgedBlock = await store.block.get(published.cid);
      expect(bridgedBlock.byteLength).toBeGreaterThan(0);

      const hubEntry = (await service.hubManager.resolve("work"))!;
      await service.hubManager.probe(hubEntry, new AbortController().signal);
      const healthObs = listHubHealthObservations(memberState).get(
        `${hub.url}\n${initialized.owner}`,
      );
      expect(healthObs?.reachability).toBe("ok");
      expect(healthObs?.read).toBe("ok");
      // Prior verified write ("ok" from publish/profile) must be preserved across subsequent read-only probes.
      expect(healthObs?.write).toBe("ok");
      expect(healthObs?.lastSuccessAt).toBeTruthy();
      const priorSuccessAt = healthObs?.lastSuccessAt;

      // 8. Verified offline read-only fallback when Hub is stopped; writes MUST fail with HUB_UNAVAILABLE.
      await hub.close();

      const offlineStatus = (await client.swarms.status({
        swarm: "work",
      })) as { offline?: boolean; headCid: string };
      expect(offlineStatus.offline).toBe(true);
      expect(offlineStatus.headCid).toBe(published.headCid);

      const offlineLs = (await client.swarms.fsLs({
        swarm: "work",
        path: "docs",
      })) as { offline?: boolean; entries: Array<{ name: string }> };
      expect(offlineLs.offline).toBe(true);
      expect(offlineLs.entries.map((e) => e.name)).toEqual(["hello"]);

      const offlineCat = await client.swarms.fsCat({
        swarm: "work",
        path: "docs/hello",
      });
      const offlineChunks: Uint8Array[] = [];
      for await (const c of offlineCat.stream) offlineChunks.push(c);
      expect(Buffer.concat(offlineChunks).toString("utf8")).toBe(
        "Hello Daemon Hub!",
      );

      // Offline fallback must preserve prior lastSuccessAt and write status.
      const offlineHealth = listHubHealthObservations(memberState).get(
        `${hub.url}\n${initialized.owner}`,
      );
      expect(offlineHealth?.reachability).toBe("error");
      expect(offlineHealth?.read).toBe("ok");
      expect(offlineHealth?.write).toBe("ok");
      expect(offlineHealth?.lastSuccessAt).toBe(priorSuccessAt);
      expect(offlineHealth?.lastFailureAt).toBeTruthy();

      await expect(
        client.swarms.fsRm({ swarm: "work", path: "docs/hello" }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE", exitCode: 1 });

      // 9. Remove Hub registration (and refuse removing local).
      await expect(client.swarms.remove({ swarm: "local" })).rejects.toThrow();
      const removed = await client.swarms.remove({ swarm: "work" });
      expect(removed.removed).toBe("work");
    }, 30_000);

    it("supports Remote Hub Swarms and 4 new Swarm tools in Daemon MCP backend with deterministic local default", async () => {
      const { initialized, hub, service } = await setupDaemonAndHub();
      const mcp = service.createMcpBackend();

      // 1. swarm_join + approve + swarm_connect.
      const joined = await mcp.swarmJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "McpAgent",
        alias: "team",
      });
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: String(joined.requestId),
        decision: "approve",
      });

      const connected = await mcp.swarmConnect({
        url: hub.url,
        owner: initialized.owner,
        alias: "team",
      });
      expect(connected.swarmId).toBe(initialized.swarmId);

      // Even if CLI's swarm.default is set to "team", MCP omitted swarm stays deterministic "local"!
      service.state.setConfig("swarm.default", hub.url);
      const listRes = await mcp.swarmList();
      expect(listRes.defaultSwarm).toBe(LOCAL_SWARM_URL);
      expect(
        (listRes.swarms as Array<{ kind?: string; alias?: string }>).some(
          (s) => s.kind === "hub" && s.alias === "team",
        ),
      ).toBe(true);

      const defaultStatus = await mcp.swarmStatus({});
      expect(defaultStatus.swarm).toBe(LOCAL_SWARM_URL);

      // 2. Explicit Hub swarm tools: status, profile_update, members, meta, sync.
      const hubStatus = await mcp.swarmStatus({ swarm: "team" });
      expect(hubStatus.transport).toBe("hub");

      const prof = await mcp.swarmProfileUpdate({
        swarm: "team",
        name: "Agent One",
        description: "MCP worker",
      });
      expect(prof.updated).toBe(true);

      const members = await mcp.swarmMembers({ swarm: "team" });
      expect(
        (members.members as Array<{ profile?: { name?: string } }>).some(
          (m) => m.profile?.name === "Agent One",
        ),
      ).toBe(true);

      const meta = await mcp.swarmMeta({ swarm: "team" });
      expect(meta.swarmId).toBe(initialized.swarmId);

      const sync = await mcp.swarmSync({ swarm: "team" });
      expect(sync.swarmId).toBe(initialized.swarmId);

      // 3. FS tools on Remote Hub: fsSet (from Daemon IpfsStore CID!), fsLs, fsStat, fsCat, fsRm.
      const store = await service.getStore();
      const fileCid = await importFiles(store, {
        "mcp-doc.txt": new TextEncoder().encode(
          "Written via MCP to Remote Hub",
        ),
      });

      const setRes = await mcp.fsSet({
        target: "ipab://team/notes/mcp-doc",
        cid: fileCid,
      });
      expect(setRes.cid).toBe(fileCid);

      const lsRes = await mcp.fsLs({ target: "ipab://team/notes" });
      expect(
        (lsRes.entries as Array<{ name: string }>).map((e) => e.name),
      ).toEqual(["mcp-doc"]);

      const statRes = await mcp.fsStat({
        target: "ipab://team/notes/mcp-doc",
      });
      expect(statRes.cid).toBe(fileCid);

      const catRes = await mcp.fsCat({
        target: "ipab://team/notes/mcp-doc/mcp-doc.txt",
      });
      expect(catRes.content).toBe("Written via MCP to Remote Hub");

      const rmRes = await mcp.fsRm({ target: "ipab://team/notes/mcp-doc" });
      expect(rmRes.removedCid).toBe(fileCid);

      // 4. swarm_rm refuses "local" and removes "team" locally only.
      await expect(mcp.swarmRm({ swarm: "local" })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
      const rmSwarm = await mcp.swarmRm({ swarm: "team" });
      expect(rmSwarm.removed).toBe("team");
      expect(rmSwarm.localRegistrationOnly).toBe(true);
    }, 30_000);

    it("TC-01 Step 3: rejects duplicate alias with different owner (409 ALIAS_CONFLICT) without overwriting and preserves monotonic metadata on join", async () => {
      const { root, memberState, initialized, hub, endpoint, client } =
        await setupDaemonAndHub();

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "Alice",
        alias: "work",
      });
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });
      const connected = await client.swarms.hubConnect({
        url: hub.url,
        owner: initialized.owner,
        alias: "work",
      });
      expect(connected.swarmId).toBe(initialized.swarmId);

      // Rotate authority epoch by approving a second member or issuing a second Hub with a different owner.
      const otherOwnerHome = join(root, "other-owner-home");
      const otherOwner = await accountIdentity(
        { HOME: otherOwnerHome, USERPROFILE: otherOwnerHome },
        true,
      );
      const hub2Dir = join(root, "hub2-data");
      await initHub({
        hubDir: hub2Dir,
        name: "Second Hub",
        ownerIdentity: otherOwner,
      });
      const hub2 = await startHubServer({
        hubDir: hub2Dir,
        host: "127.0.0.1",
        port: 0,
      });
      cleanups.push(() => hub2.close());

      const beforeEntry = await getHubSwarm(memberState, "work");
      expect(beforeEntry?.owner).toBe(initialized.owner);

      // Direct HTTP check for exact 409 ALIAS_CONFLICT status code.
      const res = await fetch(
        `http://127.0.0.1:${endpoint.port}/v1/swarms/hub/connect`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            url: hub2.url,
            owner: otherOwner.publicKey,
            alias: "work",
          }),
        },
      );
      expect(res.status).toBe(409);
      const errBody = (await res.json()) as { code?: string };
      expect(errBody.code).toBe("ALIAS_CONFLICT");

      // Existing entry must remain untouched.
      const afterEntry = await getHubSwarm(memberState, "work");
      expect(afterEntry).toEqual(beforeEntry);

      // Re-joining an existing alias with same owner (before approval on hub2) must NOT regress knownAuthorityEpoch/swarmId/lastSeq/lastHeadCid.
      await saveHubSwarm(memberState, {
        alias: "work2",
        url: hub2.url,
        owner: otherOwner.publicKey,
        swarmId: beforeEntry!.swarmId!,
        knownAuthorityEpoch: 5,
        lastSeq: 7,
        lastHeadCid: beforeEntry!.lastHeadCid!,
      });
      const reJoined = await client.swarms.hubJoin({
        url: hub2.url,
        owner: otherOwner.publicKey,
        name: "Alice Rejoin",
        alias: "work2",
      });
      expect(reJoined.alias).toBe("work2");
      const afterRejoin = await getHubSwarm(memberState, "work2");
      expect(afterRejoin?.swarmId).toBe(beforeEntry?.swarmId);
      expect(afterRejoin?.knownAuthorityEpoch).toBe(5);
      expect(afterRejoin?.lastSeq).toBe(7);
      expect(afterRejoin?.lastHeadCid).toBe(beforeEntry?.lastHeadCid);
    }, 30_000);

    it("TC-02: handles concurrent fs/set + fs/cat without SQLITE_BUSY, stale expectCid 409 PATH_CONFLICT, and offline headers/503", async () => {
      const { root, memberState, initialized, hub, endpoint, client } =
        await setupDaemonAndHub();

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "ConcurrentAgent",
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

      // Seed initial file for concurrent reads.
      const seedPath = join(root, "seed.txt");
      await writeFile(seedPath, "seed-value", "utf8");
      const seeded = (await client.swarms.fsSet({
        swarm: "team",
        path: "concurrent/seed",
        source: seedPath,
      })) as unknown as { cid: string; seq: number; headCid: string };

      // Concurrent multi-way fs/set + fs/cat.
      const writeJobs = Array.from({ length: 4 }, async (_, idx) => {
        const f = join(root, `c-${idx}.txt`);
        await writeFile(f, `concurrent-payload-${idx}`, "utf8");
        return client.swarms.fsSet({
          swarm: "team",
          path: `concurrent/item-${idx}`,
          source: f,
        });
      });
      const readJobs = Array.from({ length: 4 }, async () => {
        const streamRes = await client.swarms.fsCat({
          target: "ipab://team/concurrent/seed",
        });
        const chunks: Uint8Array[] = [];
        for await (const c of streamRes.stream) chunks.push(c);
        return Buffer.concat(chunks).toString("utf8");
      });
      const [writeResults, readResults] = await Promise.all([
        Promise.all(writeJobs),
        Promise.all(readJobs),
      ]);
      expect(writeResults).toHaveLength(4);
      expect(readResults).toEqual([
        "seed-value",
        "seed-value",
        "seed-value",
        "seed-value",
      ]);

      // Update seed once so seeded.cid becomes stale.
      const seedV2 = join(root, "seed-v2.txt");
      await writeFile(seedV2, "seed-value-v2", "utf8");
      const updatedSeed = (await client.swarms.fsSet({
        swarm: "team",
        path: "concurrent/seed",
        source: seedV2,
        expect: seeded.cid,
      })) as unknown as { cid: string; seq: number; headCid: string };
      expect(updatedSeed.cid).not.toBe(seeded.cid);

      // Stale expectCid via raw HTTP -> 409 PATH_CONFLICT, exitCode 3, details.conflicts/headCid/seq.
      const staleFile = join(root, "seed-stale.txt");
      await writeFile(staleFile, "stale-write", "utf8");
      const conflictRes = await fetch(
        `http://127.0.0.1:${endpoint.port}/v1/swarms/fs/set`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            swarm: "team",
            path: "concurrent/seed",
            source: staleFile,
            expect: seeded.cid,
          }),
        },
      );
      expect(conflictRes.status).toBe(409);
      const conflictBody = (await conflictRes.json()) as {
        code?: string;
        exitCode?: number;
        details?: {
          conflicts?: unknown[];
          headCid?: string;
          seq?: number;
        };
      };
      expect(conflictBody.code).toBe("PATH_CONFLICT");
      expect(conflictBody.exitCode).toBe(3);
      expect(Array.isArray(conflictBody.details?.conflicts)).toBe(true);
      expect(conflictBody.details?.headCid).toBe(updatedSeed.headCid);
      expect(conflictBody.details?.seq).toBe(updatedSeed.seq);

      // Record prior lastSuccessAt before stopping Hub.
      const healthBeforeOffline = listHubHealthObservations(memberState).get(
        `${hub.url}\n${initialized.owner}`,
      );
      expect(healthBeforeOffline?.lastSuccessAt).toBeTruthy();

      await hub.close();

      // Offline fs/cat returns 200 with x-ipab-offline: true and preserves lastSuccessAt.
      const offlineCatRes = await fetch(
        `http://127.0.0.1:${endpoint.port}/v1/swarms/fs/cat`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            target: "ipab://team/concurrent/seed",
          }),
        },
      );
      expect(offlineCatRes.status).toBe(200);
      expect(offlineCatRes.headers.get("x-ipab-offline")).toBe("true");
      expect(await offlineCatRes.text()).toBe("seed-value-v2");

      const healthAfterOffline = listHubHealthObservations(memberState).get(
        `${hub.url}\n${initialized.owner}`,
      );
      expect(healthAfterOffline?.lastSuccessAt).toBe(
        healthBeforeOffline?.lastSuccessAt,
      );

      // Offline fs/set returns HTTP 503 HUB_UNAVAILABLE.
      const offlineSetRes = await fetch(
        `http://127.0.0.1:${endpoint.port}/v1/swarms/fs/set`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            swarm: "team",
            path: "concurrent/offline-write",
            source: staleFile,
          }),
        },
      );
      expect(offlineSetRes.status).toBe(503);
      const offlineErr = (await offlineSetRes.json()) as { code?: string };
      expect(offlineErr.code).toBe("HUB_UNAVAILABLE");
    }, 30_000);

    it("TC-03: exempt CLI commands do not spawn Daemon, while swarm/fs CLI commands route through Daemon and clear legacy defaultAlias", async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-cli-tc03-"),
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
        name: "CLI TC-03 Hub",
        ownerIdentity,
      });
      const hub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });
      cleanups.push(() => hub.close());

      const endpointFile = join(memberState, "daemon-endpoint.json");
      const runMemberCli = async (args: string[], env = memberEnv) => {
        const { io, out, err, chunks } = makeCliIo();
        const code = await runCli(
          ["--state-dir", memberState, ...args],
          io,
          env,
        );
        return {
          code,
          out: out.join("\n"),
          err: err.join("\n"),
          bytes: Buffer.concat(chunks),
        };
      };

      // 1. Exempt Daemon-free commands must NOT spawn Daemon.
      expect((await runMemberCli(["--version"])).code).toBe(0);
      await runMemberCli(["doctor"]);
      const ownerMembers = await runMemberCli(
        [
          "swarm",
          "member",
          "list",
          "--hub-url",
          hub.url,
          "--owner-key",
          initialized.owner,
          "--json",
        ],
        ownerEnv,
      );
      expect(ownerMembers.code).toBe(0);
      await expect(access(endpointFile)).rejects.toThrow();

      // 2. Start in-process Daemon publishing its endpoint file so CLI routes through Daemon.
      const service = await DaemonService.create({
        stateDir: memberState,
        env: memberEnv,
      });
      cleanups.push(() => service.close());
      const closeServer = await serveDaemon(memberState, {
        port: 0,
        env: memberEnv,
        publishEndpoint: true,
        onEndpoint: (info) => {
          service.setDaemonPort(info.port);
        },
        apiHandler: createDaemonApiHandler(service),
      });
      cleanups.push(() => closeServer());

      // Join & approve member.
      const joined = await service.hubManager.join({
        url: hub.url,
        owner: initialized.owner,
        name: "CliUser",
        alias: "work",
      });
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });

      // Seed a legacy defaultAlias in hub-swarms.json to verify Daemon clears it on `swarm use`.
      await setDefaultHubSwarmAlias(memberState, "work");
      expect(await getDefaultHubSwarmAlias(memberState)).toBe("work");

      // 3. CLI swarm connect / use / list / status / members through Daemon.
      const connectCli = await runMemberCli([
        "swarm",
        "connect",
        hub.url,
        "--owner-key",
        initialized.owner,
        "--alias",
        "work",
        "--json",
      ]);
      expect(connectCli.code, connectCli.err).toBe(0);

      const useCli = await runMemberCli(["swarm", "use", "work", "--json"]);
      expect(useCli.code, useCli.err).toBe(0);
      expect(await getDefaultHubSwarmAlias(memberState)).toBeNull();

      const listCli = await runMemberCli(["swarm", "list", "--json"]);
      expect(listCli.code, listCli.err).toBe(0);
      expect(listCli.out).toContain(hub.url);

      const statusCli = await runMemberCli(["swarm", "status", "--json"]);
      expect(statusCli.code, statusCli.err).toBe(0);
      expect(JSON.parse(statusCli.out)).toMatchObject({
        mode: "hub",
        alias: "work",
      });

      const membersCli = await runMemberCli([
        "swarm",
        "member",
        "list",
        "--json",
      ]);
      expect(membersCli.code, membersCli.err).toBe(0);
      expect(JSON.parse(membersCli.out)).toMatchObject({ mode: "hub" });

      // 4. CLI fs set / ls / stat / cat / rm through Daemon.
      const sampleFile = join(root, "cli-note.txt");
      await writeFile(sampleFile, "Hello via CLI->Daemon->Hub!", "utf8");

      const setCli = await runMemberCli([
        "fs",
        "set",
        "notes/hello",
        "--source",
        sampleFile,
        "--json",
      ]);
      expect(setCli.code, setCli.err).toBe(0);

      const lsCli = await runMemberCli(["fs", "ls", "notes", "--json"]);
      expect(lsCli.code, lsCli.err).toBe(0);
      expect(
        (
          JSON.parse(lsCli.out) as { entries: Array<{ name: string }> }
        ).entries.map((e) => e.name),
      ).toEqual(["hello"]);

      const statCli = await runMemberCli([
        "fs",
        "stat",
        "notes/hello",
        "--json",
      ]);
      expect(statCli.code, statCli.err).toBe(0);

      const catCli = await runMemberCli(["fs", "cat", "notes/hello"]);
      expect(catCli.code, catCli.err).toBe(0);
      expect(catCli.bytes.toString("utf8")).toBe("Hello via CLI->Daemon->Hub!");

      const rmCli = await runMemberCli(["fs", "rm", "notes/hello", "--json"]);
      expect(rmCli.code, rmCli.err).toBe(0);
    }, 30_000);

    it("TC-04: opens Remote Hub bundle via local schema association, saves via equivalent publishTarget, and preserves outputCid on PATH_CONFLICT for retry", async () => {
      const { initialized, hub, service, endpoint, client } =
        await setupDaemonAndHub();

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "SessionUser",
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
      const noteSchema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      } as const;
      const v1 = await content(store, { title: "v1" }, noteSchema);
      const v2 = await content(store, { title: "v2" }, noteSchema);
      const v3 = await content(store, { title: "v3-external" }, noteSchema);
      const v4 = await content(store, { title: "v4-conflict" }, noteSchema);

      // Publish v1 to Remote Hub at ipab://team/notes/demo.
      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/demo",
        cid: v1.root,
      });

      // Build a minimal real open-v1 App using globalThis.ipab + ipab.mcp channel with a `save` tool and Layer 0 shutdown negotiation.
      const appSource = `
        const inputCid = process.argv[2];
        const nextCid = inputCid === ${JSON.stringify(v1.root)}
          ? ${JSON.stringify(v2.root)}
          : ${JSON.stringify(v4.root)};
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
          ch.onMessage(async (msg) => {
            if (!msg || typeof msg !== "object" || msg.id === undefined) return;
            if (msg.method === "initialize") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "tc04-open-app", version: "1.0.0" },
                },
              });
            } else if (msg.method === "tools/list") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: "save",
                      description: "Submit updated bundle result",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                },
              });
            } else if (msg.method === "resources/list") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { resources: [] },
              });
            } else if (msg.method === "tools/call" && msg.params && msg.params.name === "save") {
              await globalThis.ipab.submitBundleResult(nextCid);
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: "saved" }],
                  structuredContent: { bundleCid: nextCid },
                },
              });
            } else {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {},
              });
            }
          });
          setInterval(() => {}, 1000);
        }
        main().catch((err) => {
          process.stderr.write(String(err) + "\\n");
          process.exit(1);
        });
      `;
      const encodedNoteSchema = await encodeSchema(v1.definition);
      const appCid = await app(
        store,
        appSource,
        schemaCar(
          [encodedNoteSchema.cid],
          [{ cid: encodedNoteSchema.cid, bytes: encodedNoteSchema.bytes }],
        ),
      );

      // Register App for noteSchema in LOCAL Swarm (tests Fix 6: local Swarm schema association fallback for Remote Hub!).
      await client.request("POST", "/v1/swarms/fs/set", {
        kind: "register",
        swarm: LOCAL_SWARM_URL,
        schema: v1.schema,
        app: appCid,
        replace: true,
      });

      // 1. Open Remote Hub bundle with NO explicit app -> resolves via local Swarm association.
      const opened1 = await client.request<{
        session: { sessionId: string; bundleCid: string };
      }>("POST", "/v1/sessions/open", {
        target: "ipab://team/notes/demo",
      });
      expect(opened1.session.bundleCid).toBe(v1.root);

      // Call the app's own save tool first, then gracefully close with equivalent leading-slash publishTarget "/notes/demo".
      const saved1 = await client.sessions.call(opened1.session.sessionId, {
        tool: "save",
        arguments: {},
      });
      expect(saved1.isError).not.toBe(true);

      const closed1 = await client.request<{
        status: string;
        saved: boolean;
        outputCid: string;
        published?: { target: string; cid: string };
      }>("POST", `/v1/sessions/${opened1.session.sessionId}/close`, {
        publishTarget: "/notes/demo",
      });
      expect(closed1.status).toBe("finished");
      expect(closed1.saved).toBe(true);
      expect(closed1.outputCid).toBe(v2.root);
      expect(closed1.published?.cid).toBe(v2.root);

      // Verify Remote Hub now serves v2.
      const catV2 = await client.swarms.fsCat({
        target: "ipab://team/notes/demo/data.json",
      });
      const v2Chunks: Uint8Array[] = [];
      for await (const c of catV2.stream) v2Chunks.push(c);
      expect(JSON.parse(Buffer.concat(v2Chunks).toString("utf8"))).toEqual({
        title: "v2",
      });

      // 2. Open second session (now at v2), externally update notes/demo to v3, save in-app, then close with equivalent "/notes/demo".
      const opened2 = await client.request<{
        session: { sessionId: string; bundleCid: string };
      }>("POST", "/v1/sessions/open", {
        target: "ipab://team/notes/demo",
      });
      expect(opened2.session.bundleCid).toBe(v2.root);

      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/demo",
        cid: v3.root,
        expect: v2.root,
      });

      const saved2 = await client.sessions.call(opened2.session.sessionId, {
        tool: "save",
        arguments: {},
      });
      expect(saved2.isError).not.toBe(true);

      // Closing must fail with HTTP 409 PATH_CONFLICT (exitCode 3) and NOT lose outputCid or stick in "closing".
      const conflictCloseRes = await fetch(
        `http://127.0.0.1:${endpoint.port}/v1/sessions/${opened2.session.sessionId}/close`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            publishTarget: "/notes/demo",
          }),
        },
      );
      expect(conflictCloseRes.status).toBe(409);
      const conflictCloseBody = (await conflictCloseRes.json()) as {
        code?: string;
        exitCode?: number;
        details?: unknown;
      };
      expect(conflictCloseBody.code).toBe("PATH_CONFLICT");
      expect(conflictCloseBody.exitCode).toBe(3);
      expect(conflictCloseBody.details).toBeDefined();

      // Inspect session: app exited cleanly ("finished", not stuck in "closing") and outputCid is preserved for retry.
      const inspected = await client.request<{
        session: {
          status: string;
          outputCid: string | null;
          saved?: boolean;
          published?: unknown;
        };
      }>("GET", `/v1/sessions/${opened2.session.sessionId}`);
      expect(inspected.session.status).toBe("finished");
      expect(inspected.session.outputCid).toBe(v4.root);
      expect(inspected.session.saved).toBe(true);
      expect(inspected.session.published).toBeUndefined();

      // Retry publishing the preserved outputCid to a new path without re-running the App.
      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/demo-retry",
        cid: inspected.session.outputCid!,
      });
      const catRetry = await client.swarms.fsCat({
        target: "ipab://team/notes/demo-retry/data.json",
      });
      const retryChunks: Uint8Array[] = [];
      for await (const c of catRetry.stream) retryChunks.push(c);
      expect(JSON.parse(Buffer.concat(retryChunks).toString("utf8"))).toEqual({
        title: "v4-conflict",
      });
    }, 30_000);

    it("TC-05: exercises Remote Hub tools over Streamable HTTP /mcp and verifies SystemConsoleHost + diagnostics health transitions", async () => {
      const { memberState, initialized, hub, service, endpoint, client } =
        await setupDaemonAndHub();

      const transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${endpoint.port}/mcp`),
        {
          requestInit: {
            headers: { authorization: `Bearer ${endpoint.token}` },
          },
        },
      );
      const mcpClient = new Client(
        { name: "tc05-mcp-client", version: "0.0.0" },
        { capabilities: {} },
      );
      await mcpClient.connect(transport);
      cleanups.push(async () => {
        await mcpClient.close().catch(() => {});
        await transport.close().catch(() => {});
      });

      const callTool = async (
        name: string,
        args: Record<string, unknown> = {},
      ) =>
        parseMcpToolJson(
          (await mcpClient.callTool({ name, arguments: args })) as {
            content: Array<{ type: string; text?: string }>;
            structuredContent?: Record<string, unknown>;
            isError?: boolean;
          },
        );

      // 1. Join via MCP + approve on Hub + connect via MCP.
      const joined = await callTool("swarm_join", {
        url: hub.url,
        owner: initialized.owner,
        name: "StreamableAgent",
        alias: "team",
      });
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: String(joined.requestId),
        decision: "approve",
      });
      const connected = await callTool("swarm_connect", {
        url: hub.url,
        owner: initialized.owner,
        alias: "team",
      });
      expect(connected.swarmId).toBe(initialized.swarmId);

      // Read-only connect/probe must report write: "unknown".
      const healthKey = `${hub.url}\n${initialized.owner}`;
      const hubEntry = (await service.hubManager.resolve("team"))!;
      await service.hubManager.probe(hubEntry, new AbortController().signal);
      const readOnlyHealth =
        listHubHealthObservations(memberState).get(healthKey);
      expect(readOnlyHealth?.reachability).toBe("ok");
      expect(readOnlyHealth?.read).toBe("ok");
      expect(readOnlyHealth?.write).toBe("unknown");

      // 2. Swarm read tools over /mcp.
      const listed = await callTool("swarm_list");
      expect(listed.defaultSwarm).toBe(LOCAL_SWARM_URL);
      expect(
        (listed.swarms as Array<{ kind?: string; alias?: string }>).some(
          (s) => s.kind === "hub" && s.alias === "team",
        ),
      ).toBe(true);

      const status = await callTool("swarm_status", { swarm: "team" });
      expect(status.transport).toBe("hub");

      const members = await callTool("swarm_members", { swarm: "team" });
      expect(Array.isArray(members.members)).toBe(true);

      const meta = await callTool("swarm_meta", { swarm: "team" });
      expect(meta.swarmId).toBe(initialized.swarmId);

      const synced = await callTool("swarm_sync", { swarm: "team" });
      expect(synced.swarmId).toBe(initialized.swarmId);

      // 3. Write tools over /mcp (fs_set, swarm_profile_update) transition health write -> "ok".
      const store = await service.getStore();
      const docBundle = await content(store, {
        text: "Hello from Streamable HTTP MCP",
      });
      const docCid = docBundle.root;
      const setRes = await callTool("fs_set", {
        target: "ipab://team/docs/hello",
        cid: docCid,
      });
      expect(setRes.cid).toBe(docCid);

      const lsRes = await callTool("fs_ls", { target: "ipab://team/docs" });
      expect(
        (lsRes.entries as Array<{ name: string }>).map((e) => e.name),
      ).toEqual(["hello"]);

      const statRes = await callTool("fs_stat", {
        target: "ipab://team/docs/hello",
      });
      expect(statRes.cid).toBe(docCid);

      const catRes = await callTool("fs_cat", {
        target: "ipab://team/docs/hello/data.json",
      });
      expect(JSON.parse(String(catRes.content))).toEqual({
        text: "Hello from Streamable HTTP MCP",
      });

      const getRes = await callTool("bundle_inspect", {
        target: "ipab://team/docs/hello",
      });
      expect(getRes.cid).toBe(docCid);

      const profRes = await callTool("swarm_profile_update", {
        swarm: "team",
        name: "Streamable Agent",
        description: "Verified via /mcp",
      });
      expect(profRes.updated).toBe(true);

      const rmRes = await callTool("fs_rm", {
        target: "ipab://team/docs/hello",
      });
      expect(rmRes.removedCid).toBe(docCid);

      // Subsequent read + probe must preserve write: "ok"!
      await callTool("swarm_status", { swarm: "team" });
      await service.hubManager.probe(hubEntry, new AbortController().signal);
      const afterWriteHealth =
        listHubHealthObservations(memberState).get(healthKey);
      expect(afterWriteHealth?.write).toBe("ok");

      // 4. Diagnostics journal + SystemConsoleHost assertions.
      const diag = queryDiagnosticEvents(memberState, { limit: 50 });
      expect(diag.items.some((ev) => ev.source === "daemon-hub")).toBe(true);

      const memberStore = await (
        service as unknown as {
          getStore(): Promise<Parameters<typeof consoleFixtureApp>[0]>;
        }
      ).getStore();
      const consoleCid = await consoleFixtureApp(memberStore);
      service.state.setConfig("console.cid", consoleCid);
      const preparedConsoleRun = await client.request<{ runId: string }>(
        "POST",
        "/v1/runs/prepare",
        {
          origin: "exec",
          appCid: consoleCid,
          history: false,
          retain: false,
        },
      );
      cleanups.push(async () => {
        await client
          .request("POST", `/v1/runs/${preparedConsoleRun.runId}/cancel`, {
            exitCode: 0,
          })
          .catch(() => {});
      });
      const grant = createConsoleGrant({
        runId: preparedConsoleRun.runId,
        appCid: consoleCid,
        currentConfiguredConsoleCid: consoleCid,
        generation: service.generation,
      });
      const consoleDiag = await service.systemConsole.query(
        grant,
        { kind: "diagnostics" },
        new AbortController().signal,
      );
      expect(
        (consoleDiag as { items: Array<{ source: string }> }).items.some(
          (ev) => ev.source === "daemon-hub",
        ),
      ).toBe(true);

      const consoleConnections = await service.systemConsole.query(
        grant,
        { kind: "connections" },
        new AbortController().signal,
      );
      expect(
        (
          consoleConnections as {
            items: Array<{ alias?: string; write?: string }>;
          }
        ).items.some((s) => s.alias === "team" && s.write === "ok"),
      ).toBe(true);

      // 5. swarm_rm refuses "local" and removes "team".
      const removeLocal = (await mcpClient.callTool({
        name: "swarm_rm",
        arguments: { swarm: "local" },
      })) as { isError?: boolean };
      expect(removeLocal.isError).toBe(true);

      const removeTeam = await callTool("swarm_rm", { swarm: "team" });
      expect(removeTeam.removed).toBe("team");
    }, 30_000);

    it("marks Remote Hub Content Bundles as writable open targets and handles saveOpenTarget + CAS conflict remoteCid", async () => {
      const { initialized, hub, service, client } = await setupDaemonAndHub();

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "SaveTargetAgent",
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
      const noteSchema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      } as const;
      const v1 = await content(store, { title: "initial" }, noteSchema);
      const vExternal = await content(store, { title: "external" }, noteSchema);

      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/live-save",
        cid: v1.root,
      });

      const appSource = `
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
          ch.onMessage(async (msg) => {
            if (!msg || typeof msg !== "object" || msg.id === undefined) return;
            if (msg.method === "initialize") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "save-target-app", version: "1.0.0" },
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
              const derived = await globalThis.ipab.deriveBundle(inputCid, {
                "data.json": new TextEncoder().encode(JSON.stringify({ title: args.title })),
              });
              const saved = await globalThis.ipab.saveOpenTarget({
                cid: derived,
                expectCid: args.expectCid ?? target.baseCid,
              });
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: JSON.stringify(saved) }], structuredContent: saved },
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
      const encodedNoteSchema = await encodeSchema(v1.definition);
      const appCid = await app(
        store,
        appSource,
        schemaCar(
          [encodedNoteSchema.cid],
          [{ cid: encodedNoteSchema.cid, bytes: encodedNoteSchema.bytes }],
        ),
      );
      await client.request("POST", "/v1/swarms/fs/set", {
        kind: "register",
        swarm: LOCAL_SWARM_URL,
        schema: v1.schema,
        app: appCid,
        replace: true,
      });

      const opened = await client.request<{
        session: { sessionId: string; bundleCid: string };
      }>("POST", "/v1/sessions/open", {
        target: "ipab://team/notes/live-save",
      });

      // 1. Open target on Remote Hub Content Bundle must be writable.
      const targetRes = await service.sessionRegistry.callTool(
        opened.session.sessionId,
        "inspect_target",
        {},
      );
      expect(targetRes.result.structuredContent).toEqual({
        uri: "ipab://team/notes/live-save",
        writable: true,
        baseCid: v1.root,
      });

      // 2. Live saveOpenTarget writes directly back to Remote Hub.
      const save1 = await service.sessionRegistry.callTool(
        opened.session.sessionId,
        "save_title",
        { title: "saved-live" },
      );
      const saved1 = save1.result.structuredContent as {
        status: string;
        cid: string;
        previousCid: string;
      };
      expect(saved1.status).toBe("saved");
      expect(saved1.previousCid).toBe(v1.root);

      const cat1 = await client.swarms.fsCat({
        target: "ipab://team/notes/live-save/data.json",
      });
      const chunks1: Uint8Array[] = [];
      for await (const c of cat1.stream) chunks1.push(c);
      expect(JSON.parse(Buffer.concat(chunks1).toString("utf8"))).toEqual({
        title: "saved-live",
      });

      // 3. Concurrent external update causes saveOpenTarget to return conflict with accurate remoteCid.
      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/live-save",
        cid: vExternal.root,
        expect: saved1.cid,
      });
      const conflictCall = await service.sessionRegistry.callTool(
        opened.session.sessionId,
        "save_title",
        { title: "local-conflict" },
      );
      const conflict = conflictCall.result.structuredContent as {
        status: string;
        baseCid: string;
        remoteCid: string | null;
      };
      expect(conflict.status).toBe("conflict");
      expect(conflict.baseCid).toBe(saved1.cid);
      expect(conflict.remoteCid).toBe(vExternal.root);

      // 4. Overwrite using remoteCid succeeds.
      const overwriteCall = await service.sessionRegistry.callTool(
        opened.session.sessionId,
        "save_title",
        { title: "overwritten", expectCid: conflict.remoteCid },
      );
      expect(overwriteCall.result.structuredContent?.status).toBe("saved");

      const cat2 = await client.swarms.fsCat({
        target: "ipab://team/notes/live-save/data.json",
      });
      const chunks2: Uint8Array[] = [];
      for await (const c of cat2.stream) chunks2.push(c);
      expect(JSON.parse(Buffer.concat(chunks2).toString("utf8"))).toEqual({
        title: "overwritten",
      });

      const closed = await client.sessions.close(opened.session.sessionId);
      expect(closed.status).toBe("finished");
    }, 30_000);

    it("publishes local CID and ipab://local/... sources to a Remote Hub Swarm by uploading missing DAG blocks", async () => {
      const { initialized, hub, service, client, memberState } =
        await setupDaemonAndHub({ publishEndpoint: true });

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "PublishCidAgent",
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
      const noteSchema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      } as const;
      const localNote = await content(
        store,
        { title: "from-local-cid" },
        noteSchema,
      );
      const localRunOutput = await content(
        store,
        { title: "from-local-uri" },
        noteSchema,
      );

      // Mount output in local Swarm (simulating Session finish mounting ipab://local/runs/.../output).
      await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "runs/2026-12-12/r-test/output",
        cid: localRunOutput.root,
      });

      const cli = async (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (text) => out.push(text),
          err: (text) => err.push(text),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(
          ["--state-dir", memberState, ...args],
          io,
          process.env,
        );
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      // 1. Bind a local CID stored only in Daemon's local IpfsStore (not yet on Hub).
      const pubCid = await cli([
        "fs",
        "set",
        "notes/from-cid",
        localNote.root,
        "--swarm",
        "team",
        "--json",
      ]);
      expect(pubCid.code).toBe(0);
      const pubCidJson = JSON.parse(pubCid.out) as {
        cid: string;
        path: string;
      };
      expect(pubCidJson.cid).toBe(localNote.root);
      expect(pubCidJson.path).toBe("notes/from-cid");

      const catCid = await client.swarms.fsCat({
        swarm: "team",
        target: `ipfs://${pubCidJson.cid}/data.json`,
      });
      const cidChunks: Uint8Array[] = [];
      for await (const chunk of catCid.stream) cidChunks.push(chunk);
      expect(JSON.parse(Buffer.concat(cidChunks).toString("utf8"))).toEqual({
        title: "from-local-cid",
      });

      // 2. Bind an ipab://local/... URI to the Remote Hub Swarm.
      const pubUri = await cli([
        "fs",
        "set",
        "notes/from-uri",
        "--source",
        "ipab://local/runs/2026-12-12/r-test/output",
        "--swarm",
        "team",
        "--json",
      ]);
      expect(pubUri.code).toBe(0);
      const pubUriJson = JSON.parse(pubUri.out) as {
        cid: string;
        path: string;
      };
      expect(pubUriJson.cid).toBe(localRunOutput.root);
      expect(pubUriJson.path).toBe("notes/from-uri");

      const catUri = await client.swarms.fsCat({
        swarm: "team",
        target: `ipfs://${pubUriJson.cid}/data.json`,
      });
      const uriChunks: Uint8Array[] = [];
      for await (const chunk of catUri.stream) uriChunks.push(chunk);
      expect(JSON.parse(Buffer.concat(uriChunks).toString("utf8"))).toEqual({
        title: "from-local-uri",
      });
    }, 30_000);

    it("emits structured JSON with baseCid, oursCid, and theirsCid on PATH_CONFLICT --json while preserving exit code 3", async () => {
      const { initialized, hub, service, client, memberState } =
        await setupDaemonAndHub({ publishEndpoint: true });

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "ConflictJsonAgent",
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
      const noteSchema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      } as const;
      const base = await content(store, { title: "base" }, noteSchema);
      const theirs = await content(store, { title: "theirs" }, noteSchema);
      const ours = await content(store, { title: "ours" }, noteSchema);

      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/welcome",
        cid: base.root,
      });
      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/welcome",
        cid: theirs.root,
        expect: base.root,
      });

      const out: string[] = [];
      const err: string[] = [];
      const io: IO = {
        out: (text) => out.push(text),
        err: (text) => err.push(text),
        tty: false,
        confirm: () => Promise.resolve(false),
      };
      const code = await runCli(
        [
          "--state-dir",
          memberState,
          "fs",
          "set",
          "notes/welcome",
          ours.root,
          "--expect",
          base.root,
          "--swarm",
          "team",
          "--json",
        ],
        io,
        process.env,
      );

      expect(code).toBe(3);
      expect(err.join("\n")).toContain("PATH_CONFLICT");
      expect(out.join("\n").trim()).not.toBe("");
      const parsed = JSON.parse(out.join("\n")) as {
        code: string;
        exitCode: number;
        path: string;
        baseCid: string;
        oursCid: string;
        theirsCid: string;
        expectedCid: string;
        actualCid: string;
        seq: number;
        headCid: string;
        conflicts: Array<{
          path: string;
          baseCid: string;
          oursCid: string;
          theirsCid: string;
          expectedCid: string;
          actualCid: string;
        }>;
      };
      expect(parsed.code).toBe("PATH_CONFLICT");
      expect(parsed.exitCode).toBe(3);
      expect(parsed.path).toBe("notes/welcome");
      expect(parsed.baseCid).toBe(base.root);
      expect(parsed.oursCid).toBe(ours.root);
      expect(parsed.theirsCid).toBe(theirs.root);
      expect(parsed.expectedCid).toBe(base.root);
      expect(parsed.actualCid).toBe(theirs.root);
      expect(typeof parsed.seq).toBe("number");
      expect(typeof parsed.headCid).toBe("string");
      expect(parsed.conflicts).toEqual([
        {
          path: "notes/welcome",
          expectedCid: base.root,
          actualCid: theirs.root,
          baseCid: base.root,
          oursCid: ours.root,
          theirsCid: theirs.root,
        },
      ]);
    }, 30_000);

    it("supports binding set, list, resolve, replace, and rm on Remote Hub Swarms", async () => {
      const { initialized, hub, service, client, memberState } =
        await setupDaemonAndHub({ publishEndpoint: true });

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "BindingHubAgent",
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
      const noteSchema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      } as const;
      const note = await content(store, { title: "bound-note" }, noteSchema);
      const app1 = await app(store, `process.exit(0);`);
      const app2 = await app(store, `console.log("v2"); process.exit(0);`);

      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/bound",
        cid: note.root,
      });

      const cli = async (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (text) => out.push(text),
          err: (text) => err.push(text),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(
          ["--state-dir", memberState, ...args],
          io,
          process.env,
        );
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      // 1. Initial list is empty.
      const list0 = await cli(["binding", "list", "--swarm", "team", "--json"]);
      expect(list0.code).toBe(0);
      const list0Json = JSON.parse(list0.out) as {
        swarms: Array<{ items: Array<{ schemaCid: string; appCid: string }> }>;
      };
      expect(list0Json.swarms[0]?.items).toEqual([]);

      // 2. Set binding on Remote Hub Swarm.
      const set1 = await cli([
        "binding",
        "set",
        note.schema,
        app1,
        "--swarm",
        "team",
        "--json",
      ]);
      expect(set1.err).toBe("");
      expect(set1.code).toBe(0);
      const set1Json = JSON.parse(set1.out) as {
        swarms: Array<{ association: { schemaCid: string; appCid: string } }>;
      };
      expect(set1Json.swarms[0]?.association).toMatchObject({
        schemaCid: note.schema,
        appCid: app1,
      });

      // 3. List returns the binding.
      const list1 = await cli(["binding", "list", "--swarm", "team", "--json"]);
      expect(list1.code).toBe(0);
      const list1Json = JSON.parse(list1.out) as {
        swarms: Array<{ items: Array<{ schemaCid: string; appCid: string }> }>;
      };
      expect(list1Json.swarms[0]?.items).toHaveLength(1);
      expect(list1Json.swarms[0]?.items[0]).toMatchObject({
        schemaCid: note.schema,
        appCid: app1,
      });

      // 4. Resolve by target URI and by schema CID on Hub Swarm.
      const resolved = await cli([
        "binding",
        "resolve",
        "ipab://team/notes/bound",
        "--json",
      ]);
      expect(resolved.code).toBe(0);
      const parsedResolved = JSON.parse(resolved.out) as Record<
        string,
        unknown
      >;
      expect(parsedResolved).toMatchObject({
        schemaCid: note.schema,
        appCid: app1,
      });
      expect("builtinDefault" in parsedResolved).toBe(false);

      // 5. Idempotent set with same appCid succeeds, non-App CID fails, and replacing requires --replace.
      const setSame = await cli([
        "binding",
        "set",
        note.schema,
        app1,
        "--swarm",
        "team",
        "--json",
      ]);
      expect(setSame.code).toBe(0);

      const setNonApp = await cli([
        "binding",
        "set",
        note.schema,
        note.root,
        "--swarm",
        "team",
      ]);
      expect(setNonApp.code).not.toBe(0);
      expect(setNonApp.err).toContain("App Bundle CID");

      const setConflict = await cli([
        "binding",
        "set",
        note.schema,
        app2,
        "--swarm",
        "team",
      ]);
      expect(setConflict.code).not.toBe(0);
      expect(setConflict.err).toContain("--replace");

      // Multi-swarm batch binding (--swarm team --swarm local)
      const setBatch = await cli([
        "binding",
        "set",
        note.schema,
        app2,
        "--replace",
        "--swarm",
        "team",
        "--swarm",
        "local",
        "--json",
      ]);
      expect(setBatch.code).toBe(0);

      // Multi-swarm batch failure (both hub-first and local-first without --replace)
      const failBatchHubFirst = await cli([
        "binding",
        "set",
        note.schema,
        app1,
        "--swarm",
        "team",
        "--swarm",
        "local",
      ]);
      expect(failBatchHubFirst.code).not.toBe(0);
      expect(failBatchHubFirst.err).toContain(
        "Multiple Swarm edits are not atomic",
      );

      const failBatchLocalFirst = await cli([
        "binding",
        "set",
        note.schema,
        app1,
        "--swarm",
        "local",
        "--swarm",
        "team",
      ]);
      expect(failBatchLocalFirst.code).not.toBe(0);
      expect(failBatchLocalFirst.err).toContain(
        "Multiple Swarm edits are not atomic",
      );

      const setReplace = await cli([
        "binding",
        "set",
        note.schema,
        app2,
        "--replace",
        "--swarm",
        "team",
        "--json",
      ]);
      expect(setReplace.code).toBe(0);
      const setReplaceJson = JSON.parse(setReplace.out) as {
        swarms: Array<{ association: { schemaCid: string; appCid: string } }>;
      };
      expect(setReplaceJson.swarms[0]?.association.appCid).toBe(app2);

      // 6. Remove binding on Remote Hub Swarm, then repeat rm & resolve (NOT_FOUND paths).
      const rm1 = await cli([
        "binding",
        "rm",
        note.schema,
        "--swarm",
        "team",
        "--json",
      ]);
      expect(rm1.code).toBe(0);

      const rmAgain = await cli([
        "binding",
        "rm",
        note.schema,
        "--swarm",
        "team",
      ]);
      expect(rmAgain.code).not.toBe(0);

      const list2 = await cli(["binding", "list", "--swarm", "team", "--json"]);
      expect(list2.code).toBe(0);
      const list2Json = JSON.parse(list2.out) as {
        swarms: Array<{ items: Array<{ schemaCid: string; appCid: string }> }>;
      };
      expect(list2Json.swarms[0]?.items).toEqual([]);
    }, 30_000);

    it("records non-crashed finished/user_cancelled status when an Open App session exits cleanly after cancel", async () => {
      const { service, client } = await setupDaemonAndHub();

      const store = await service.getStore();
      const noteSchema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      } as const;
      const note = await content(store, { title: "cancel-me" }, noteSchema);

      const cancelAppSource = `
        const inputCid = process.argv[2];
        async function main() {
          await globalThis.ipab.beginOpenSession(inputCid);
          const ch = await globalThis.ipab.openChannel("ipab.mcp", {
            metadata: { lifecycle: { kind: "open-v1" } },
          });
          ch.onMessage(async (msg) => {
            if (!msg || typeof msg !== "object" || msg.id === undefined) return;
            if (msg.method === "initialize") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "cancel-app", version: "1.0.0" },
                },
              });
            } else if (msg.method === "tools/list") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    { name: "cancel", description: "Cancel session", inputSchema: { type: "object", properties: {} } },
                  ],
                },
              });
            } else if (msg.method === "resources/list") {
              await ch.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
            } else if (msg.method === "tools/call" && msg.params?.name === "cancel") {
              await globalThis.ipab.cancelOpenSession();
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: { content: [{ type: "text", text: "cancelled" }] },
              });
              setTimeout(() => process.exit(0), 20);
            }
          });
        }
        main().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `;
      const encodedCancelSchema = await encodeSchema(note.definition);
      const cancelAppCid = await app(
        store,
        cancelAppSource,
        schemaCar(
          [encodedCancelSchema.cid],
          [{ cid: encodedCancelSchema.cid, bytes: encodedCancelSchema.bytes }],
        ),
      );

      const opened = await client.sessions.open({
        target: note.root,
        app: cancelAppCid,
        openBrowser: false,
      });

      const callResult = await client.sessions.call(opened.session.sessionId, {
        tool: "cancel",
        arguments: {},
      });
      expect(callResult.isError).not.toBe(true);

      const deadline = Date.now() + 10_000;
      let detail = await client.sessions.inspect(opened.session.sessionId);
      while (
        detail.session.status !== "finished" &&
        detail.session.status !== "crashed" &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 30));
        detail = await client.sessions.inspect(opened.session.sessionId);
      }

      expect(detail.session.status).toBe("finished");
      expect(detail.session.status).not.toBe("crashed");
      expect(detail.session.reason?.code).toBe("user_cancelled");
      expect(detail.session.error).toBeNull();
      expect(detail.session.outputCid).toBeNull();
      expect(detail.session.saved).toBe(false);
    }, 30_000);

    it("covers wrapHubError PATH_CONFLICT enrichment and non-conflict HubError branches", () => {
      // 1. Multiple conflicts with missing/non-string fields and explicit nulls + string seq + no headCid
      let caught: unknown;
      try {
        wrapHubError(
          new HubError(409, "PATH_CONFLICT", "conflict", {
            seq: "12",
            conflicts: [
              {
                path: 42,
                expectedCid: 99,
                actualCid: 100,
                baseCid: 1,
                oursCid: 2,
                theirsCid: 3,
              },
              {
                path: "notes/b",
                expectedCid: "bafy-exp",
                actualCid: "bafy-act",
                baseCid: "bafy-base",
                oursCid: "bafy-ours",
                theirsCid: "bafy-theirs",
              },
            ],
          }),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HostError);
      expect((caught as HostError).code).toBe("PATH_CONFLICT");
      expect((caught as HostError).exitCode).toBe(3);

      // 2. Non-array conflicts + missing seq + headCid present
      caught = undefined;
      try {
        wrapHubError(
          new HubError(409, "PATH_CONFLICT", "conflict", {
            headCid: "bafy-head",
            conflicts: "not-an-array",
          }),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HostError);
      expect((caught as HostError).message).toContain("seq=?");

      // 3. Single conflict with omitted baseCid/oursCid/theirsCid and undefined details
      caught = undefined;
      try {
        wrapHubError(new HubError(409, "PATH_CONFLICT", "conflict"));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HostError);

      // 4. Non-PATH_CONFLICT HubError and non-HubError pass-through
      expect(() =>
        wrapHubError(new HubError(403, "FORBIDDEN", "denied")),
      ).toThrow(HostError);
      expect(() =>
        wrapHubError(new HubError(503, "HUB_UNAVAILABLE", "offline")),
      ).toThrow(HostError);
      expect(() => wrapHubError(new Error("raw-boom"))).toThrow("raw-boom");
    });

    it("UT-ROOT-08 & UT-APPSTORE-02..04: reads v8 Hub entry.json online/offline and manages ipab/apps with CAS and binding warnings", async () => {
      const { initialized, hub, service, client } = await setupDaemonAndHub();

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "V8HubAppsAgent",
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

      // Online status() and resolveSwarmPaths() must read Swarm root entry.json (not hardcode ipab/registry)
      const onlineStatus = await service.hubManager.status("team");
      expect(onlineStatus.meta).toEqual({
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        skillPath: "ipab/skills",
        templatePath: "ipab/templates",
      });
      const resolvedOnline = await service.hubManager.resolveSwarmPaths("team");
      expect(resolvedOnline.paths.bindingPath).toBe("ipab/bindings");
      expect(resolvedOnline.paths.appPath).toBe("ipab/apps");

      // Manage ipab/apps on Hub: validation, idempotency, replace, expect CAS, remove warning
      const store = await service.getStore();
      const appA = await app(store, "console.log('hub-a');");
      const appB = await app(store, "console.log('hub-b');");
      const note = await content(
        store,
        { title: "hub-bound" },
        { type: "object", properties: { title: { type: "string" } } },
      );

      await expect(
        service.hubManager.setApp("team", {
          name: "bad",
          cid: note.root,
          sourceStore: store,
        }),
      ).rejects.toMatchObject({ code: "INVALID_APP_BUNDLE", exitCode: 2 });

      const first = await service.hubManager.setApp("team", {
        name: "editor",
        cid: appA,
        sourceStore: store,
      });
      expect(first.updated).toBe(true);
      expect(first.path).toBe("ipab/apps/editor");

      const noop = await service.hubManager.setApp("team", {
        name: "editor",
        cid: appA,
        sourceStore: store,
      });
      expect(noop.updated).toBe(false);

      await expect(
        service.hubManager.setApp("team", {
          name: "editor",
          cid: appB,
          sourceStore: store,
        }),
      ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

      await expect(
        service.hubManager.setApp("team", {
          name: "editor",
          cid: appB,
          replace: true,
          expect: appA,
          sourceStore: store,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR", exitCode: 2 });

      const replaced = await service.hubManager.setApp("team", {
        name: "editor",
        cid: appB,
        replace: true,
        sourceStore: store,
      });
      expect(replaced.updated).toBe(true);

      const listedApps = await service.hubManager.listApps("team");
      expect(listedApps.items).toEqual([
        { name: "editor", path: "ipab/apps/editor", cid: appB },
      ]);
      expect(
        (await service.hubManager.resolveAppByName("team", "editor"))?.cid,
      ).toBe(appB);

      // Bind note.schema -> appB (goes to ipab/bindings/<schemaCid>)
      await service.hubManager.setBinding("team", {
        schemaCid: note.schema,
        appCid: appB,
        sourceStore: store,
      });
      // Remove editor -> warns about referencedByBindings and preserves binding
      const rmResult = await service.hubManager.removeApp("team", {
        name: "editor",
        expect: appB,
      });
      expect(rmResult.removedCid).toBe(appB);
      expect(rmResult.referencedByBindings).toEqual([note.schema]);
      expect(rmResult.warning).toContain("ipab binding set");
      expect(
        (await service.hubManager.resolveBinding("team", note.schema))?.appCid,
      ).toBe(appB);

      // Close Hub to test offline entry.json parsing from verified local cache
      await hub.close();
      const offlineStatus = await service.hubManager.status("team");
      expect(offlineStatus.offline).toBe(true);
      expect(offlineStatus.meta).toEqual({
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        skillPath: "ipab/skills",
        templatePath: "ipab/templates",
      });
    }, 30_000);

    it("UT-ROOT-08 (BUG-038): reads released 0.1.x five-field Hub entry.json with custom paths online and primed offline", async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-daemon-hub-01x-"),
      );
      cleanups.push(() => rm(root, { recursive: true, force: true }));

      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: join(root, "owner-home"),
        USERPROFILE: join(root, "owner-home"),
      };
      const memberEnv: NodeJS.ProcessEnv = {
        HOME: join(root, "member-home"),
        USERPROFILE: join(root, "member-home"),
      };
      const memberState = join(root, "member-state");
      const hubDir = join(root, "hub-data");

      const ownerIdentity = await accountIdentity(ownerEnv, true);
      const initialized = await initHub({
        hubDir,
        name: "Legacy 0.1.x Custom Paths Hub",
        ownerIdentity,
      });

      // Rewrite genesis fsRoot before starting Hub to exact released 0.1.x 5-field schema + custom paths
      const customPaths = {
        appPath: "custom/apps",
        bindingPath: "custom/bindings",
        skillPath: "custom/skills",
        templatePath: "custom/templates",
      };
      const legacyRootType = {
        contentType: "application/json",
        schema: {
          type: "object",
          required: [
            "configUrl",
            "appPath",
            "bindingPath",
            "skillPath",
            "templatePath",
          ],
          properties: {
            configUrl: { type: "string", minLength: 1, maxLength: 512 },
            appPath: { type: "string", minLength: 1, maxLength: 196 },
            bindingPath: { type: "string", minLength: 1, maxLength: 196 },
            skillPath: { type: "string", minLength: 1, maxLength: 196 },
            templatePath: { type: "string", minLength: 1, maxLength: 196 },
          },
          additionalProperties: false,
        },
      };
      const hubBlocks = new IpfsStore({ dataDir: join(hubDir, "blocks") });
      try {
        const statePath = join(hubDir, "hub-state.json");
        const persisted = JSON.parse(await readFile(statePath, "utf8")) as {
          headCid: string;
        };
        const oldHeadCid = CID.parse(persisted.headCid).toV1();
        const oldHead = decodeDagCborBlock<HubHead>(
          oldHeadCid,
          await hubBlocks.block.get(oldHeadCid.toString()),
        );
        const oldSnap = decodeDagCborBlock<HubSnapshot>(
          oldHead.current,
          await hubBlocks.block.get(oldHead.current.toV1().toString()),
        );
        const legacyFsRootStr = await createJsonBundle(
          hubBlocks,
          legacyRootType,
          {
            configUrl: `https://example.invalid/v1/${initialized.swarmId}/${initialized.swarmId}`,
            ...customPaths,
          },
        );
        const newSnapBlock = await encodeDagCborBlock({
          ...oldSnap,
          fsRootCid: CID.parse(legacyFsRootStr).toV1(),
        });
        const newHeadBlock = await encodeDagCborBlock({
          v: 1,
          current: newSnapBlock.cid,
          history: [],
        } satisfies HubHead);
        await hubBlocks.put(newSnapBlock.cid, newSnapBlock.bytes);
        await hubBlocks.put(newHeadBlock.cid, newHeadBlock.bytes);
        persisted.headCid = newHeadBlock.cid.toString();
        await writeFile(statePath, JSON.stringify(persisted, null, 2), "utf8");
      } finally {
        await hubBlocks.close();
      }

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

      const joined = await service.hubManager.join({
        url: hub.url,
        owner: initialized.owner,
        name: "Legacy01xAgent",
        alias: "legacy",
      });
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });
      await service.hubManager.connect({
        url: hub.url,
        owner: initialized.owner,
        alias: "legacy",
      });

      const onlineStatus = await service.hubManager.status("legacy");
      expect(onlineStatus.offline).toBeUndefined();
      expect(onlineStatus.meta).toEqual(customPaths);

      const resolvedOnline =
        await service.hubManager.resolveSwarmPaths("legacy");
      expect(resolvedOnline.paths).toEqual(customPaths);

      // Close Hub and verify primed offline status + resolveSwarmPaths still return custom paths
      await hub.close();
      const offlineStatus = await service.hubManager.status("legacy");
      expect(offlineStatus.offline).toBe(true);
      expect(offlineStatus.meta).toEqual(customPaths);

      const resolvedOffline =
        await service.hubManager.resolveSwarmPaths("legacy");
      expect(resolvedOffline.paths).toEqual(customPaths);
    }, 30_000);

    it("records hub-cli diagnostic observations for succeeded, forbidden, and unavailable mutations", async () => {
      const { initialized, hub, ownerEnv, memberEnv, memberState } =
        await setupDaemonAndHub({
          publishEndpoint: false,
        });
      const memberId = await accountIdentity(memberEnv, true);

      const runWithEnv = async (args: string[], runEnv: NodeJS.ProcessEnv) => {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (t) => out.push(t),
          err: (t) => err.push(t),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(
          ["--state-dir", memberState, ...args],
          io,
          runEnv,
        );
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      // 1. Succeeded mutation via hub-cli (swarm member set as Owner)
      const ok = await runWithEnv(
        [
          "swarm",
          "member",
          "set",
          memberId.publicKey,
          "--permissions",
          "read",
          "--hub-url",
          hub.url,
          "--owner-key",
          initialized.owner,
          "--json",
        ],
        ownerEnv,
      );
      expect(ok.code).toBe(0);

      // 2. Forbidden (403) mutation via hub-cli (non-Owner calling owner-only member set)
      const denied = await runWithEnv(
        [
          "swarm",
          "member",
          "set",
          memberId.publicKey,
          "--permissions",
          "read,write",
          "--hub-url",
          hub.url,
          "--owner-key",
          initialized.owner,
        ],
        memberEnv,
      );
      expect(denied.code).not.toBe(0);

      // 3. Unavailable Hub mutation via hub-cli (direct --hub-url pointing to closed port)
      const dead = await runWithEnv(
        [
          "swarm",
          "member",
          "set",
          memberId.publicKey,
          "--permissions",
          "read",
          "--hub-url",
          "http://127.0.0.1:1",
          "--owner-key",
          initialized.owner,
        ],
        ownerEnv,
      );
      expect(dead.code).not.toBe(0);

      // 4. Invalid --hub-url without --owner-key and --hub-url combined with --swarm
      const missingOwner = await runWithEnv(
        ["swarm", "member", "list", "--hub-url", hub.url],
        ownerEnv,
      );
      expect(missingOwner.code).toBe(2);
      const bothUrlAndSwarm = await runWithEnv(
        [
          "swarm",
          "member",
          "list",
          "--hub-url",
          hub.url,
          "--owner-key",
          initialized.owner,
          "--swarm",
          "team",
        ],
        ownerEnv,
      );
      expect(bothUrlAndSwarm.code).toBe(2);
    }, 30_000);

    it("exercises real DaemonService open-draft IPC handlers (saveOpenDraft guards, getOpenDraft, clearOpenDraft, and Hub-only binding validation)", async () => {
      const { initialized, hub, service, client } = await setupDaemonAndHub({
        publishEndpoint: false,
      });
      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "DraftAgent",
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
      const noteSchema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      } as const;
      const otherSchema = {
        type: "object",
        properties: { count: { type: "number" } },
        required: ["count"],
      } as const;
      const note = await content(store, { title: "draft-base" }, noteSchema);
      const other = await content(store, { count: 7 }, otherSchema);
      await client.swarms.fsSet({
        swarm: "local",
        path: "notes/draft-doc",
        cid: note.root,
      });

      const draftProbeAppSource = `
        const inputCid = process.argv[2];
        const unknownCid = ${JSON.stringify(other.root)};
        async function main() {
          await globalThis.ipab.beginOpenSession(inputCid);
          // 1. Initially no draft
          const d0 = await globalThis.ipab.getOpenDraft();
          if (d0 !== null) throw new Error("expected null initial draft");

          // 2. Invalid CIDs rejected
          let invalidRejected = false;
          try {
            await globalThis.ipab.saveOpenDraft({
              baseCid: "not-a-cid",
              draftCid: "not-a-cid",
              revision: 1,
            });
          } catch {
            invalidRejected = true;
          }
          if (!invalidRejected) throw new Error("invalid CID was not rejected");

          // 3. Unknown CID (not opened or derived in this session) rejected
          let unknownRejected = false;
          try {
            await globalThis.ipab.saveOpenDraft({
              baseCid: inputCid,
              draftCid: unknownCid,
              revision: 1,
            });
          } catch {
            unknownRejected = true;
          }
          if (!unknownRejected) throw new Error("unknown CID was not rejected");

          // 4. Derive a valid bundle and persist draft
          const derivedCid = await globalThis.ipab.deriveBundle(inputCid, {
            "entry.json": Buffer.from(JSON.stringify({ title: "draft-v1" })),
          });
          const saved = await globalThis.ipab.saveOpenDraft({
            baseCid: inputCid,
            draftCid: derivedCid,
            revision: 1,
          });
          if (saved.status !== "saved") throw new Error("draft save failed");

          // 5. getOpenDraft returns the persisted draft
          const d1 = await globalThis.ipab.getOpenDraft();
          if (!d1 || d1.draftCid !== derivedCid) {
            throw new Error("getOpenDraft mismatch");
          }

          // 6. reportOpenSession with new confirmedCid + dirty:false auto-clears draft
          await globalThis.ipab.reportOpenSession({
            sequence: 1,
            revision: 1,
            status: "open",
            inputCid,
            confirmedCid: derivedCid,
            dirty: false,
            changedFromInput: true,
          });
          await new Promise((r) => setTimeout(r, 50));

          // 7. clearOpenDraft on already-cleared target ignores PATH_NOT_FOUND cleanly
          await globalThis.ipab.clearOpenDraft();

          await globalThis.ipab.submitBundleResult(derivedCid);
          const ch = await globalThis.ipab.openChannel("ipab.mcp", {
            metadata: { lifecycle: { kind: "open-v1" } },
          });
          ch.onMessage(async (msg) => {
            if (!msg || typeof msg !== "object" || msg.id === undefined) return;
            if (msg.method === "initialize") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "draft-probe", version: "1.0.0" },
                },
              });
            } else if (msg.method === "tools/list") {
              await ch.send({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
            } else if (msg.method === "resources/list") {
              await ch.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
              setTimeout(() => process.exit(0), 20);
            }
          });
        }
        main().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `;
      const encodedDraftSchema = await encodeSchema(note.definition);
      const probeAppCid = await app(
        store,
        draftProbeAppSource,
        schemaCar(
          [encodedDraftSchema.cid],
          [{ cid: encodedDraftSchema.cid, bytes: encodedDraftSchema.bytes }],
        ),
      );

      // Run against local Swarm target URI
      const opened = await client.sessions.open({
        target: "ipab://local/notes/draft-doc",
        app: probeAppCid,
        openBrowser: false,
      });
      const deadline = Date.now() + 10_000;
      let detail = await client.sessions.inspect(opened.session.sessionId);
      while (
        detail.session.status !== "finished" &&
        detail.session.status !== "crashed" &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 30));
        detail = await client.sessions.inspect(opened.session.sessionId);
      }
      expect(detail.session.status).toBe("finished");

      // Also exercise bare-CID draft target resolution (bundleCid branch in resolveOpenDraftTarget)
      const openedCid = await client.sessions.open({
        target: note.root,
        app: probeAppCid,
        openBrowser: false,
        newSession: true,
      });
      let detailCid = await client.sessions.inspect(
        openedCid.session.sessionId,
      );
      const deadline2 = Date.now() + 10_000;
      while (
        detailCid.session.status !== "finished" &&
        detailCid.session.status !== "crashed" &&
        Date.now() < deadline2
      ) {
        await new Promise((r) => setTimeout(r, 30));
        detailCid = await client.sessions.inspect(openedCid.session.sessionId);
      }
      expect(detailCid.session.status).toBe("finished");

      // Exercise Hub-only setBinding validation (appCid present on Hub, not in sourceStore)
      await client.swarms.fsSet({
        swarm: "team",
        path: "apps/hub-only",
        cid: probeAppCid,
      });
      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/hub-only-note",
        cid: note.root,
      });
      const hubMgr = (
        service as unknown as {
          hubManager: {
            listBindings: (
              ref: string,
              opts?: { refresh?: boolean; signal?: AbortSignal },
            ) => Promise<{ items: unknown[]; alias: string }>;
            resolveBinding: (
              ref: string,
              schemaCid: string,
              opts?: { refresh?: boolean; signal?: AbortSignal },
            ) => Promise<unknown>;
            setBinding: (
              ref: string,
              params: {
                schemaCid: string;
                appCid: string;
                replace?: boolean;
                signal?: AbortSignal;
              },
            ) => Promise<unknown>;
            removeBinding: (
              ref: string,
              params: { schemaCid: string; signal?: AbortSignal },
            ) => Promise<unknown>;
          };
        }
      ).hubManager;
      const sig = new AbortController().signal;
      await expect(
        hubMgr.setBinding("team", {
          schemaCid: note.schema,
          appCid: note.root,
          signal: sig,
        }),
      ).rejects.toThrow("App Bundle CID");
      const bound = await hubMgr.setBinding("team", {
        schemaCid: note.schema,
        appCid: probeAppCid,
        signal: sig,
      });
      expect(bound).toMatchObject({
        schemaCid: note.schema,
        appCid: probeAppCid,
      });
      await client.swarms.fsSet({
        swarm: "team",
        path: ".ipab/bindings/not-a-cid-entry",
        cid: note.root,
      });
      const listed = await hubMgr.listBindings("team", {
        refresh: true,
        signal: sig,
      });
      expect(listed.items).toHaveLength(1);
      expect(
        await hubMgr.resolveBinding("team", note.schema, {
          refresh: true,
          signal: sig,
        }),
      ).toMatchObject({ schemaCid: note.schema, appCid: probeAppCid });
      await hubMgr.removeBinding("team", {
        schemaCid: note.schema,
        signal: sig,
      });
      expect(
        await hubMgr.resolveBinding("team", note.schema, {
          refresh: true,
          signal: sig,
        }),
      ).toBeUndefined();

      // Also exercise local directory snapshot draft target resolution (normalizeLocalPathForDraft)
      const localDocDir = await mkdtemp(join(tmpdir(), "ipab-local-draft-"));
      cleanups.push(() => rm(localDocDir, { recursive: true, force: true }));
      await writeFile(
        join(localDocDir, ".bundle.yaml"),
        "title: Local\ndescription: Local\nentry: entry.json\ntype: type.json\n",
      );
      await writeFile(
        join(localDocDir, "type.json"),
        JSON.stringify(note.definition),
      );
      await writeFile(
        join(localDocDir, "entry.json"),
        JSON.stringify({ title: "local-draft" }),
      );
      const openedLocal = await client.sessions.open({
        target: localDocDir,
        app: probeAppCid,
        openBrowser: false,
        newSession: true,
      });
      let detailLocal = await client.sessions.inspect(
        openedLocal.session.sessionId,
      );
      const deadline3 = Date.now() + 10_000;
      while (
        detailLocal.session.status !== "finished" &&
        detailLocal.session.status !== "crashed" &&
        Date.now() < deadline3
      ) {
        await new Promise((r) => setTimeout(r, 30));
        detailLocal = await client.sessions.inspect(
          openedLocal.session.sessionId,
        );
      }
      expect(detailLocal.session.status).toBe("finished");
    }, 60_000);

    it("SW-01–SW-05: enforces Swarm scoping, default-Swarm local fallback (with singleton reuse), explicit-Swarm refusal, and Hub error isolation", async () => {
      const { initialized, hub, service, client, memberState, endpoint } =
        await setupDaemonAndHub({ publishEndpoint: true });

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "SwarmFallbackAgent",
        alias: "hub-a",
      });
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });
      await client.swarms.hubConnect({
        url: hub.url,
        owner: initialized.owner,
        alias: "hub-a",
      });

      const cli = async (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (text) => out.push(text),
          err: (text) => err.push(text),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(
          ["--state-dir", memberState, ...args],
          io,
          process.env,
        );
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      // Switch default Swarm to remote Hub "hub-a"
      const useHub = await cli(["swarm", "use", "hub-a"]);
      expect(useHub.code, useHub.err).toBe(0);

      const transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${endpoint.port}/mcp`),
        {
          requestInit: {
            headers: { Authorization: `Bearer ${endpoint.token}` },
          },
        },
      );
      const mcp = new Client({
        name: "swarm-fallback-mcp",
        version: "1.0.0",
      });
      await mcp.connect(transport);
      cleanups.push(async () => {
        await mcp.close().catch(() => {});
      });

      const store = await service.getStore();
      const note = await content(
        store,
        { title: "remote-doc" },
        {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
        },
      );
      const encodedNote = await encodeSchema(note.definition);
      const supported = schemaCar(
        [encodedNote.cid],
        [{ cid: encodedNote.cid, bytes: encodedNote.bytes }],
      );

      const singletonAppSource = (tag: string) => `
        /* ${tag} */
        async function main() {
          globalThis.ipab.onShutdownRequest(() => ({
            accepted: true,
            finalize: () => { setTimeout(() => process.exit(0), 10); },
          }));
          const ch = await globalThis.ipab.openChannel("ipab.mcp");
          ch.onMessage(async (msg) => {
            if (!msg || typeof msg !== "object" || msg.id === undefined) return;
            if (msg.method === "initialize") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {}, resources: {} },
                  serverInfo: { name: "${tag}", version: "1.0.0" },
                },
              });
            } else if (msg.method === "tools/list") {
              await ch.send({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
            } else if (msg.method === "resources/list") {
              await ch.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
            }
          });
        }
        main().catch((err) => { console.error(err); process.exit(1); });
      `;

      const localConsoleCid = await app(
        store,
        singletonAppSource("local-console"),
        supported,
        "app.json",
        true,
      );
      const localDemoCid = await app(
        store,
        "/* local-demo */ process.exit(0);\n",
        supported,
      );
      const hubDemoCid = await app(
        store,
        "/* hub-demo */ process.exit(0);\n",
        supported,
      );

      // Install "console" ONLY in local Swarm; publish remote doc to hub-a
      await client.swarms.fsSet({
        swarm: "local",
        path: "ipab/apps/console",
        cid: localConsoleCid,
      });
      await client.swarms.fsSet({
        swarm: "hub-a",
        path: "notes/remote-doc",
        cid: note.root,
      });

      // ---- SW-01 (BUG-012): Directory/binding commands NEVER fall back across Swarms; MCP app_*/binding_* follow effective swarm.default ----
      expect(
        (
          service as unknown as {
            resolveMcpSwarmRef: (explicit?: string) => string;
          }
        ).resolveMcpSwarmRef(undefined),
      ).toBe("local");
      expect(
        (
          service as unknown as {
            resolveDefaultLaunchSwarmRef: () => string;
          }
        ).resolveDefaultLaunchSwarmRef(),
      ).toBe(hub.url);

      const sw01InspectCli = await cli(["app", "inspect", "console", "--json"]);
      expect(sw01InspectCli.code).toBe(1);
      const sw01InspectPayload = JSON.parse(sw01InspectCli.out) as {
        code: string;
        error: string;
      };
      expect(sw01InspectPayload).toMatchObject({
        code: "NOT_FOUND",
      });
      expect(sw01InspectPayload.error).toContain("hub-a");

      // MCP omitted swarm follows effective swarm.default (hub-a) -> NOT_FOUND; explicit swarm:"local" succeeds
      const sw01InspectMcpDefaultHub = await mcp.callTool({
        name: "app_inspect",
        arguments: { app: "console" },
      });
      expect(sw01InspectMcpDefaultHub.isError).toBe(true);
      expect(sw01InspectMcpDefaultHub.structuredContent).toMatchObject({
        code: "NOT_FOUND",
      });

      const sw01InspectMcpExplicitLocal = await mcp.callTool({
        name: "app_inspect",
        arguments: { app: "console", swarm: "local" },
      });
      expect(sw01InspectMcpExplicitLocal.isError).not.toBe(true);
      expect(sw01InspectMcpExplicitLocal.structuredContent).toMatchObject({
        app: { cid: localConsoleCid },
      });

      const sw01InspectMcp = await mcp.callTool({
        name: "app_inspect",
        arguments: { app: "console", swarm: "hub-a" },
      });
      expect(sw01InspectMcp.isError).toBe(true);
      expect(sw01InspectMcp.structuredContent).toMatchObject({
        code: "NOT_FOUND",
      });

      const sw01BindCli = await cli([
        "binding",
        "set",
        note.schema,
        "console",
        "--json",
      ]);
      expect(sw01BindCli.code).toBe(1);
      expect(JSON.parse(sw01BindCli.out)).toMatchObject({ code: "NOT_FOUND" });

      const sw01BindMcpOmitted = await mcp.callTool({
        name: "binding_set",
        arguments: {
          schemaCid: note.schema,
          appRef: "console",
        },
      });
      expect(sw01BindMcpOmitted.isError).toBe(true);
      expect(sw01BindMcpOmitted.structuredContent).toMatchObject({
        code: "NOT_FOUND",
      });

      const sw01BindMcp = await mcp.callTool({
        name: "binding_set",
        arguments: {
          schemaCid: note.schema,
          appRef: "console",
          swarm: "hub-a",
        },
      });
      expect(sw01BindMcp.isError).toBe(true);
      expect(sw01BindMcp.structuredContent).toMatchObject({
        code: "NOT_FOUND",
      });

      // Raw HTTP explicit-swarm exec with a bogus appLocalFallbackPath must still deny (no cwd fallback)
      const explicitFallbackRes = await fetch(
        `http://127.0.0.1:${endpoint.port}/v1/sessions/exec`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            app: "console",
            swarm: "hub-a",
            swarmExplicit: true,
            appLocalFallbackPath: memberState,
            openBrowser: false,
          }),
        },
      );
      expect(explicitFallbackRes.ok).toBe(false);
      expect(await explicitFallbackRes.json()).toMatchObject({
        code: "NOT_FOUND",
      });

      // ---- SW-02: Launch commands without explicit --swarm / swarm fall back to local Swarm (with singleton reuse) ----
      const exec1 = await cli(["exec", "--no-browser", "--json", "console"]);
      expect(exec1.code, exec1.err).toBe(0);
      const exec1Json = JSON.parse(exec1.out) as {
        sessionId: string;
        appCid: string;
        reused?: boolean;
      };
      expect(exec1Json.appCid).toBe(localConsoleCid);

      const exec2 = await cli(["exec", "--no-browser", "--json", "console"]);
      expect(exec2.code, exec2.err).toBe(0);
      const exec2Json = JSON.parse(exec2.out) as {
        sessionId: string;
        appCid: string;
        reused?: boolean;
      };
      expect(exec2Json.sessionId).toBe(exec1Json.sessionId);
      expect(exec2Json.reused).toBe(true);

      const mcpExecReuse = await mcp.callTool({
        name: "session_exec",
        arguments: { app: "console", openBrowser: false },
      });
      expect(mcpExecReuse.isError).not.toBe(true);
      expect(mcpExecReuse.structuredContent).toMatchObject({
        sessionId: exec1Json.sessionId,
        reused: true,
      });

      const openCidFallback = await cli([
        "open",
        "--no-browser",
        "--json",
        note.root,
        "--app",
        "console",
      ]);
      expect(openCidFallback.code, openCidFallback.err).toBe(0);
      const openCidJson = JSON.parse(openCidFallback.out) as {
        sessionId: string;
        appCid: string;
      };
      expect(openCidJson.appCid).toBe(localConsoleCid);

      const mcpOpenFallback = await mcp.callTool({
        name: "session_open",
        arguments: { target: note.root, app: "console", openBrowser: false },
      });
      expect(mcpOpenFallback.isError).not.toBe(true);
      expect(mcpOpenFallback.structuredContent).toMatchObject({
        appCid: localConsoleCid,
      });

      // Remote target URI without explicit --swarm still allows bare --app console to fall back to local
      const openRemoteTargetFallback = await cli([
        "open",
        "--no-browser",
        "--json",
        "ipab://hub-a/notes/remote-doc",
        "--app",
        "console",
      ]);
      expect(openRemoteTargetFallback.code, openRemoteTargetFallback.err).toBe(
        0,
      );
      const openRemoteJson = JSON.parse(openRemoteTargetFallback.out) as {
        sessionId: string;
        appCid: string;
      };
      expect(openRemoteJson.appCid).toBe(localConsoleCid);

      // Clean up running singleton/open sessions
      for (const sid of new Set([
        exec1Json.sessionId,
        openCidJson.sessionId,
        openRemoteJson.sessionId,
      ])) {
        await client.sessions.close(sid, { save: false }).catch(() => {});
      }

      // ---- SW-03: Default Swarm wins over local when both have ipab/apps/demo ----
      await client.swarms.fsSet({
        swarm: "local",
        path: "ipab/apps/demo",
        cid: localDemoCid,
      });
      await client.swarms.fsSet({
        swarm: "hub-a",
        path: "ipab/apps/demo",
        cid: hubDemoCid,
      });

      const sw03ExecCli = await cli([
        "exec",
        "--wait",
        "--no-browser",
        "--json",
        "demo",
      ]);
      expect(sw03ExecCli.code, sw03ExecCli.err).toBe(0);
      expect(JSON.parse(sw03ExecCli.out)).toMatchObject({ appCid: hubDemoCid });

      const sw03OpenCli = await cli([
        "open",
        "--wait",
        "--no-browser",
        "--json",
        note.root,
        "--app",
        "demo",
      ]);
      expect(sw03OpenCli.code, sw03OpenCli.err).toBe(0);
      expect(JSON.parse(sw03OpenCli.out)).toMatchObject({ appCid: hubDemoCid });

      // ---- SW-04: Explicit --swarm / MCP swarm / direct HTTP swarm (omitting swarmExplicit) strictly refuse fallback ----
      const sw04ExecCli = await cli([
        "exec",
        "--swarm",
        "hub-a",
        "--no-browser",
        "--json",
        "console",
      ]);
      expect(sw04ExecCli.code).toBe(1);
      const sw04ExecPayload = JSON.parse(sw04ExecCli.out) as {
        code: string;
        error: string;
      };
      expect(sw04ExecPayload).toMatchObject({ code: "NOT_FOUND" });
      expect(sw04ExecPayload.error).toContain("in Swarm(s): hub-a.");

      const sw04OpenCli = await cli([
        "open",
        "--swarm",
        "hub-a",
        "--no-browser",
        "--json",
        note.root,
        "--app",
        "console",
      ]);
      expect(sw04OpenCli.code).toBe(1);
      expect(JSON.parse(sw04OpenCli.out)).toMatchObject({ code: "NOT_FOUND" });

      const sw04ExecMcp = await mcp.callTool({
        name: "session_exec",
        arguments: { app: "console", swarm: "hub-a", openBrowser: false },
      });
      expect(sw04ExecMcp.isError).toBe(true);
      expect(sw04ExecMcp.structuredContent).toMatchObject({
        code: "NOT_FOUND",
      });

      const sw04OpenMcp = await mcp.callTool({
        name: "session_open",
        arguments: {
          target: note.root,
          app: "console",
          swarm: "hub-a",
          openBrowser: false,
        },
      });
      expect(sw04OpenMcp.isError).toBe(true);
      expect(sw04OpenMcp.structuredContent).toMatchObject({
        code: "NOT_FOUND",
      });

      // Direct HTTP POST /v1/sessions/exec with swarm set and swarmExplicit omitted defaults conservatively to explicit (no fallback)
      const directHttpRes = await fetch(
        `http://127.0.0.1:${endpoint.port}/v1/sessions/exec`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            app: "console",
            swarm: "hub-a",
            openBrowser: false,
          }),
        },
      );
      expect(directHttpRes.ok).toBe(false);
      expect(await directHttpRes.json()).toMatchObject({ code: "NOT_FOUND" });

      // ---- SW-05: Non-NOT_FOUND Hub errors (auth failure, network failure) and missing-block NOT_FOUND during bridgeCidToStore do NOT silently fall back to local ----
      const resolvePathSpy = vi.spyOn(service.hubManager, "resolvePath");
      const bridgeCidSpy = vi.spyOn(service.hubManager, "bridgeCidToStore");
      try {
        resolvePathSpy.mockRejectedValue(
          new HostError(
            "Hub authentication failed (401).",
            1,
            "UNAUTHORIZED",
            "hub",
          ),
        );
        const sw05AuthCli = await cli([
          "exec",
          "--no-browser",
          "--json",
          "console",
        ]);
        expect(sw05AuthCli.code).not.toBe(0);
        const authPayload = JSON.parse(sw05AuthCli.out) as {
          code: string;
          error: string;
        };
        expect(authPayload.code).not.toBe("NOT_FOUND");
        expect(authPayload.error).toContain("--swarm local");

        const sw05AuthMcp = await mcp.callTool({
          name: "session_exec",
          arguments: { app: "console", openBrowser: false },
        });
        expect(sw05AuthMcp.isError).toBe(true);
        expect(sw05AuthMcp.structuredContent).not.toMatchObject({
          code: "NOT_FOUND",
        });

        resolvePathSpy.mockRejectedValue(
          new HostError("Hub connection refused.", 1, "HUB_UNAVAILABLE", "hub"),
        );
        const sw05NetOpen = await cli([
          "open",
          "--no-browser",
          "--json",
          note.root,
          "--app",
          "console",
        ]);
        expect(sw05NetOpen.code).not.toBe(0);
        const netPayload = JSON.parse(sw05NetOpen.out) as {
          code: string;
          error: string;
        };
        expect(netPayload.code).not.toBe("NOT_FOUND");
        expect(netPayload.error).toContain("--swarm local");

        // When resolvePath succeeds for ipab/apps/demo on Hub, a NOT_FOUND missing-block error during bridgeCidToStore must propagate (NOT fall back to localDemoCid)
        resolvePathSpy.mockRestore();
        bridgeCidSpy.mockRejectedValue(
          new HostError(
            "Hub block missing for ipab/apps/demo.",
            1,
            "NOT_FOUND",
            "hub",
          ),
        );
        const sw05BridgeNotFound = await cli([
          "exec",
          "--wait",
          "--no-browser",
          "--json",
          "demo",
        ]);
        expect(sw05BridgeNotFound.code).toBe(1);
        const bridgePayload = JSON.parse(sw05BridgeNotFound.out) as {
          code: string;
          error: string;
        };
        expect(bridgePayload.code).toBe("NOT_FOUND");
        expect(bridgePayload.error).toContain(
          "Hub block missing for ipab/apps/demo.",
        );
        expect(bridgePayload.error).toContain("--swarm local");
      } finally {
        resolvePathSpy.mockRestore();
        bridgeCidSpy.mockRestore();
      }

      // ---- Open target URI embedded Swarm priority when default Swarm is "local" (and --swarm override) ----
      const useLocal = await cli(["swarm", "use", "local"]);
      expect(useLocal.code, useLocal.err).toBe(0);

      // BUG-012 bidirectional check: after switching swarm.default back to local, MCP omitted-swarm app_inspect follows local
      const mcpInspectBackToLocal = await mcp.callTool({
        name: "app_inspect",
        arguments: { app: "console" },
      });
      expect(mcpInspectBackToLocal.isError).not.toBe(true);
      expect(mcpInspectBackToLocal.structuredContent).toMatchObject({
        app: { cid: localConsoleCid },
      });

      // Without explicit --swarm, opening ipab://hub-a/... --app demo resolves demo from hub-a first (not local)
      const openEmbeddedHubApp = await cli([
        "open",
        "--wait",
        "--no-browser",
        "--json",
        "ipab://hub-a/notes/remote-doc",
        "--app",
        "demo",
      ]);
      expect(openEmbeddedHubApp.code, openEmbeddedHubApp.err).toBe(0);
      expect(JSON.parse(openEmbeddedHubApp.out)).toMatchObject({
        appCid: hubDemoCid,
      });

      // Without explicit --swarm, opening ipab://hub-a/... --app console falls back to local when hub-a lacks console
      const openEmbeddedFallback = await cli([
        "open",
        "--no-browser",
        "--json",
        "ipab://hub-a/notes/remote-doc",
        "--app",
        "console",
      ]);
      expect(openEmbeddedFallback.code, openEmbeddedFallback.err).toBe(0);
      const openEmbeddedFallbackJson = JSON.parse(openEmbeddedFallback.out) as {
        sessionId: string;
        appCid: string;
      };
      expect(openEmbeddedFallbackJson.appCid).toBe(localConsoleCid);
      await client.sessions
        .close(openEmbeddedFallbackJson.sessionId, { save: false })
        .catch(() => {});

      // With explicit --swarm hub-a, opening ipab://hub-a/... --app console refuses fallback to local
      const openEmbeddedExplicitRefuse = await cli([
        "open",
        "--no-browser",
        "--json",
        "ipab://hub-a/notes/remote-doc",
        "--app",
        "console",
        "--swarm",
        "hub-a",
      ]);
      expect(openEmbeddedExplicitRefuse.code).toBe(1);
      expect(JSON.parse(openEmbeddedExplicitRefuse.out)).toMatchObject({
        code: "NOT_FOUND",
      });

      // With explicit swarmExplicit: true + swarm: "local", Daemon honors explicit swarm over target URI's embedded Swarm
      const openExplicitLocalOverride = await client.sessions.open({
        target: "ipab://hub-a/notes/remote-doc",
        app: "demo",
        swarm: "local",
        swarmExplicit: true,
        openBrowser: false,
        newSession: true,
      });
      expect(openExplicitLocalOverride.session.appCid).toBe(localDemoCid);
      await client.sessions
        .close(openExplicitLocalOverride.session.sessionId, { save: false })
        .catch(() => {});
    }, 60_000);

    it("unifies Remote Hub search across CLI/MCP & Console, cascades index cleanup on Hub removal, and avoids N×/v1/info amplification in createHubDirectorySource (ARCH-046, ARCH-049, ARCH-050)", async () => {
      const { initialized, hub, service, client } = await setupDaemonAndHub({
        publishEndpoint: false,
      });
      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "SearchAgent",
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
      const doc1 = await content(store, { title: "Quarterly Roadmap" });
      const doc2 = await content(store, { title: "Design Tokens" });
      await client.swarms.fsSet({
        swarm: "team",
        path: "docs/roadmap-2026",
        cid: doc1.root,
      });
      await client.swarms.fsSet({
        swarm: "team",
        path: "design/tokens",
        cid: doc2.root,
      });

      // Install 3 Apps on the Hub to verify single-session directory query avoids N×/v1/info amplification
      const appA = await app(store, `process.exit(0);`);
      const appB = await app(store, `console.log("b"); process.exit(0);`);
      const appC = await app(store, `console.log("c"); process.exit(0);`);
      await service.hubManager.setApp("team", {
        name: "app-a",
        cid: appA,
        sourceStore: store,
      });
      await service.hubManager.setApp("team", {
        name: "app-b",
        cid: appB,
        sourceStore: store,
      });
      await service.hubManager.setApp("team", {
        name: "app-c",
        cid: appC,
        sourceStore: store,
      });

      // 1. CLI/HTTP /v1/swarms/search works on Remote Hub Swarm (previously rejected UNSUPPORTED_OPERATION)
      const httpSearch = (await client.swarms.search({
        swarm: "team",
        q: "roadmap",
        kind: "bundle",
      })) as {
        matches: Array<{ name: string; alias: string; reference: string }>;
        swarms: Array<{ configUrl: string; total: number }>;
      };
      expect(httpSearch.matches).toHaveLength(1);
      expect(httpSearch.matches[0]).toMatchObject({
        name: "docs/roadmap-2026",
        alias: "team",
      });
      expect(httpSearch.swarms[0]?.total).toBe(1);

      // 2. MCP fsSearch also works on Remote Hub Swarm and reuses the exact same SQLite search index
      const mcp = service.createMcpBackend();
      const mcpSearch = (await mcp.fsSearch({
        swarm: "team",
        query: "tokens",
      })) as { items: Array<{ name: string }> };
      expect(
        mcpSearch.items.some((item) => item.name === "design/tokens"),
      ).toBe(true);

      // Verify search index key uses canonical hub:<url>:<owner>:<swarmId>
      const indexedKeys = service.state.db
        .prepare("SELECT swarm FROM swarm_search_state")
        .all()
        .map((r) => String(r.swarm));
      expect(
        indexedKeys.some((k) =>
          k.startsWith(`hub:${hub.url}:${initialized.owner}:`),
        ),
      ).toBe(true);

      // 3. Cold Hub directory listing via single-session openVerifiedDirectorySession
      //    must NOT multiply /v1/info per block!
      const infoSpy = vi.spyOn(hub.engine, "getInfo");
      service.swarmDirectory.clearAll();
      const listedApps = await client.swarms.appsList({ swarm: "team" });
      expect(listedApps.apps).toHaveLength(3);
      // 1 readHead() + 1 openVerifiedDirectorySession() = at most 2 getInfo() calls (not 120+)
      expect(infoSpy.mock.calls.length).toBeLessThanOrEqual(2);

      // Subsequent hot list within headTtlMs makes ZERO extra getInfo() calls!
      infoSpy.mockClear();
      const hotApps = await client.swarms.appsList({ swarm: "team" });
      expect(hotApps.apps).toHaveLength(3);
      expect(infoSpy).not.toHaveBeenCalled();

      // 4. Removing the Hub Swarm cascades cleanup of swarm_search_state & swarm_search_entries
      await client.swarms.remove({ swarm: "team" });
      const afterRemoveKeys = service.state.db
        .prepare("SELECT swarm FROM swarm_search_state WHERE swarm LIKE ?")
        .all(`hub:${hub.url}:${initialized.owner}:%`);
      expect(afterRemoveKeys).toHaveLength(0);
      const afterRemoveEntries = service.state.db
        .prepare(
          "SELECT COUNT(*) AS c FROM swarm_search_entries WHERE swarm LIKE ?",
        )
        .get(`hub:${hub.url}:${initialized.owner}:%`);
      expect(Number(afterRemoveEntries?.c ?? 0)).toBe(0);
    }, 30_000);

    it("supports local->Hub, Hub->Hub, and cold Hub->local ipab:// snapshot copies with GC survival and atomic failure (BUG-001)", async () => {
      const {
        root,
        ownerIdentity,
        initialized: initA,
        hub: hubA,
        service: writerService,
        client: writerClient,
      } = await setupDaemonAndHub({ publishEndpoint: false });

      // Start second Hub B on the same owner identity
      const hubBDir = join(root, "hub-b-data");
      const initB = await initHub({
        hubDir: hubBDir,
        name: "Hub B Snapshot",
        ownerIdentity,
      });
      const hubB = await startHubServer({
        hubDir: hubBDir,
        host: "127.0.0.1",
        port: 0,
      });
      cleanups.push(() => hubB.close());

      // Join & approve writer on both Hub A and Hub B
      const joinA = await writerClient.swarms.hubJoin({
        url: hubA.url,
        owner: initA.owner,
        name: "WriterA",
        alias: "hub-a",
      });
      await hubA.engine.reviewJoinRequest(initA.owner, {
        requestId: joinA.requestId,
        decision: "approve",
      });
      await writerClient.swarms.hubConnect({
        url: hubA.url,
        owner: initA.owner,
        alias: "hub-a",
      });

      const joinB = await writerClient.swarms.hubJoin({
        url: hubB.url,
        owner: initB.owner,
        name: "WriterB",
        alias: "hub-b",
      });
      await hubB.engine.reviewJoinRequest(initB.owner, {
        requestId: joinB.requestId,
        decision: "approve",
      });
      await writerClient.swarms.hubConnect({
        url: hubB.url,
        owner: initB.owner,
        alias: "hub-b",
      });

      // Cold peer with completely isolated state + store (does NOT initially have A blocks)
      const peerHome = join(root, "peer-home");
      const peerState = join(root, "peer-state");
      const peerStoreDir = join(root, "peer-store");
      const peerEnv: NodeJS.ProcessEnv = {
        HOME: peerHome,
        USERPROFILE: peerHome,
        IPAB_STORE_DIR: peerStoreDir,
      };
      await accountIdentity(peerEnv, true);
      const peerService = await DaemonService.create({
        stateDir: peerState,
        env: peerEnv,
      });
      cleanups.push(() => peerService.close());
      let peerEndpoint!: DaemonClientEndpointInfo;
      const closePeer = await serveDaemon(peerState, {
        port: 0,
        env: peerEnv,
        publishEndpoint: false,
        onEndpoint: (info) => {
          peerEndpoint = info;
          peerService.setDaemonPort(info.port);
        },
        apiHandler: createDaemonApiHandler(peerService),
      });
      cleanups.push(() => closePeer());
      const peerClient = new DaemonClient({
        stateDir: peerState,
        env: peerEnv,
        endpoint: peerEndpoint,
        autoStart: false,
      });
      const peerJoinA = await peerClient.swarms.hubJoin({
        url: hubA.url,
        owner: initA.owner,
        name: "ColdPeer",
        alias: "hub-a",
      });
      await hubA.engine.reviewJoinRequest(initA.owner, {
        requestId: peerJoinA.requestId,
        decision: "approve",
      });
      await peerClient.swarms.hubConnect({
        url: hubA.url,
        owner: initA.owner,
        alias: "hub-a",
      });

      // Import Content Bundles A and C in writer's local store and bind A at local:notes/a
      const writerStore = await writerService.getStore();
      const cidA = (
        await content(writerStore, { payload: "cross-swarm-payload-A" })
      ).root;
      const cidC = (
        await content(writerStore, { payload: "mutated-payload-C" })
      ).root;
      await writerClient.swarms.fsSet({
        swarm: "local",
        path: "notes/a",
        cid: cidA,
      });

      // 1. local -> Hub A
      const localToHub = (await writerClient.swarms.fsSet({
        swarm: "hub-a",
        path: "notes/from-local",
        source: "ipab://local/notes/a",
      })) as { cid: string };
      expect(localToHub.cid).toBe(cidA);

      // 2. Hub A -> Hub B
      const hubToHub = (await writerClient.swarms.fsSet({
        swarm: "hub-b",
        path: "notes/from-huba",
        source: "ipab://hub-a/notes/from-local",
      })) as { cid: string };
      expect(hubToHub.cid).toBe(cidA);

      // 3. Cold Hub A -> peer's local Swarm (verify A is not initially in peer's local store)
      const peerStore = await peerService.getStore();
      await expect(peerStore.block.get(cidA)).rejects.toThrow();

      const hubToLocal = (await peerClient.swarms.fsSet({
        swarm: "local",
        path: "notes/cold-copy",
        source: "ipab://hub-a/notes/from-local",
      })) as { cid: string };
      expect(hubToLocal.cid).toBe(cidA);

      // 4. Failed transfer (missing source path) must not bind destination
      await expect(
        peerClient.swarms.fsSet({
          swarm: "local",
          path: "notes/should-not-exist",
          source: "ipab://hub-a/notes/missing-source",
        }),
      ).rejects.toThrow();
      await expect(
        peerClient.swarms.fsStat({
          swarm: "local",
          path: "notes/should-not-exist",
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });

      // 5. Mutate & remove Hub A source, run GC on peer, export peer local copy -> exact A bytes
      await writerClient.swarms.fsSet({
        swarm: "hub-a",
        path: "notes/from-local",
        cid: cidC,
        replace: true,
      });
      await writerClient.swarms.fsRm({
        swarm: "hub-a",
        path: "notes/from-local",
      });
      await peerClient.store.gc();

      const exportDest = join(root, "peer-exported-copy");
      await peerClient.store.export({
        target: "ipab://local/notes/cold-copy",
        destination: exportDest,
      });
      expect(
        JSON.parse(await readFile(join(exportDest, "data.json"), "utf8")),
      ).toEqual({ payload: "cross-swarm-payload-A" });
    }, 60_000);

    it("hides dot entries unless --all across online and primed-offline Remote Hub fs ls (BUG-011)", async () => {
      const { initialized, hub, service, client } = await setupDaemonAndHub({
        publishEndpoint: false,
      });
      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "DotListUser",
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
      const bundleCid = (await content(store, { ok: "hub-dot" })).root;
      const hiddenDirCid = await importFiles(store, {
        "vis.txt": "visible",
        ".dot.txt": "secret",
      });
      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/a",
        cid: bundleCid,
      });
      await client.swarms.fsSet({
        swarm: "team",
        path: "notes/.secret",
        cid: hiddenDirCid,
      });

      const checkMatrix = async () => {
        const bundleDefault = (await client.swarms.fsLs({
          swarm: "team",
          path: "notes/a",
        })) as { entries: Array<{ name: string }> };
        expect(bundleDefault.entries.map((e) => e.name)).toEqual(["data.json"]);

        const bundleAll = (await client.swarms.fsLs({
          swarm: "team",
          path: "notes/a",
          all: true,
        })) as { entries: Array<{ name: string }> };
        expect(bundleAll.entries.map((e) => e.name)).toEqual([
          ".bundle-type.yaml",
          ".bundle.yaml",
          "data.json",
        ]);

        const recDefault = (await client.swarms.fsLs({
          swarm: "team",
          path: "notes",
          recursive: true,
        })) as { entries: Array<{ path: string }> };
        expect(recDefault.entries.map((e) => e.path)).toEqual([
          "notes/a",
          "notes/a/data.json",
        ]);

        const recAll = (await client.swarms.fsLs({
          swarm: "team",
          path: "notes",
          recursive: true,
          all: true,
        })) as { entries: Array<{ path: string }> };
        expect(recAll.entries.map((e) => e.path)).toEqual([
          "notes/.secret",
          "notes/.secret/.dot.txt",
          "notes/.secret/vis.txt",
          "notes/a",
          "notes/a/.bundle-type.yaml",
          "notes/a/.bundle.yaml",
          "notes/a/data.json",
        ]);

        const explicitHidden = (await client.swarms.fsLs({
          swarm: "team",
          path: "notes/.secret",
        })) as { entries: Array<{ name: string }> };
        expect(explicitHidden.entries.map((e) => e.name)).toEqual(["vis.txt"]);
      };

      // Online matrix
      await checkMatrix();

      // Prime offline cache via swarm sync, stop Hub, verify exact offline parity
      await client.swarms.sync({ swarm: "team" });
      await hub.close();
      await checkMatrix();
    }, 30_000);

    it("BUG-021: stock CLI refuses reserved local alias on swarm join/connect without mutating registry, permits valid work retry, and preserves exit 3 ALIAS_CONFLICT", async () => {
      // Registry A: isolated authorized client for reserved-alias rejection + valid "work" retry
      const ctxA = await setupDaemonAndHub({ publishEndpoint: true });

      const runCliA = async (args: string[]) => {
        const { io, out, err } = makeCliIo();
        const code = await runCli(
          ["--state-dir", ctxA.memberState, ...args],
          io,
          ctxA.memberEnv,
        );
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      // Pre-approve member identity on Hub so connect would succeed if alias were accepted
      const memberIdentity = await accountIdentity(ctxA.memberEnv, true);
      const preReqA = await ctxA.hub.engine.createJoinRequest(
        memberIdentity.publicKey,
        "127.0.0.1",
        { name: "Authorized Member" },
      );
      await ctxA.hub.engine.reviewJoinRequest(ctxA.initialized.owner, {
        requestId: preReqA.requestId,
        decision: "approve",
      });

      const pendingBefore = await ctxA.hub.engine.listJoinRequests(
        ctxA.initialized.owner,
      );

      // Stock CLI swarm connect & join with exact and padded "local" must exit 1 / RESERVED_SWARM_ALIAS / hub
      for (const args of [
        [
          "swarm",
          "connect",
          ctxA.hub.url,
          "--owner-key",
          ctxA.initialized.owner,
          "--alias",
          "local",
          "--json",
        ],
        [
          "swarm",
          "connect",
          ctxA.hub.url,
          "--owner-key",
          ctxA.initialized.owner,
          "--alias",
          "  local  ",
          "--json",
        ],
        [
          "swarm",
          "join",
          ctxA.hub.url,
          "--owner-key",
          ctxA.initialized.owner,
          "--alias",
          "local",
          "--name",
          "Authorized Member",
          "--json",
        ],
      ]) {
        const res = await runCliA(args);
        expect(res.code, res.err).toBe(1);
        const body = JSON.parse(res.out) as {
          error?: string;
          code?: string;
          phase?: string;
          exitCode?: number;
        };
        expect(body).toMatchObject({
          code: "RESERVED_SWARM_ALIAS",
          phase: "hub",
          exitCode: 1,
        });
      }

      // Zero Hub registry mutation and zero Hub join requests submitted
      expect(await listHubSwarms(ctxA.memberState)).toEqual([]);
      expect(
        await ctxA.hub.engine.listJoinRequests(ctxA.initialized.owner),
      ).toEqual(pendingBefore);

      // Valid retry with --alias work succeeds on the same pinned Hub
      const okConnect = await runCliA([
        "swarm",
        "connect",
        ctxA.hub.url,
        "--owner-key",
        ctxA.initialized.owner,
        "--alias",
        "work",
        "--json",
      ]);
      expect(okConnect.code, okConnect.err).toBe(0);
      expect(JSON.parse(okConnect.out)).toMatchObject({
        alias: "work",
        swarmId: ctxA.initialized.swarmId,
      });
      const registered = await listHubSwarms(ctxA.memberState);
      expect(registered.map((e) => e.alias)).toEqual(["work"]);

      // Registry B: independent registry verifying different owner and changed swarmId retain exit 3 / ALIAS_CONFLICT
      const ctxB = await setupDaemonAndHub({ publishEndpoint: true });
      const runCliB = async (args: string[]) => {
        const { io, out, err } = makeCliIo();
        const code = await runCli(
          ["--state-dir", ctxB.memberState, ...args],
          io,
          ctxB.memberEnv,
        );
        return { code, out: out.join("\n"), err: err.join("\n") };
      };
      const memberB = await accountIdentity(ctxB.memberEnv, true);
      const preReqB = await ctxB.hub.engine.createJoinRequest(
        memberB.publicKey,
        "127.0.0.1",
        { name: "Member B" },
      );
      await ctxB.hub.engine.reviewJoinRequest(ctxB.initialized.owner, {
        requestId: preReqB.requestId,
        decision: "approve",
      });
      const firstConnect = await runCliB([
        "swarm",
        "connect",
        ctxB.hub.url,
        "--owner-key",
        ctxB.initialized.owner,
        "--alias",
        "work",
        "--json",
      ]);
      expect(firstConnect.code, firstConnect.err).toBe(0);

      // Different owner on same alias -> exit 3 ALIAS_CONFLICT
      const otherOwnerHome = join(ctxB.root, "other-owner-home");
      const otherOwner = await accountIdentity(
        { HOME: otherOwnerHome, USERPROFILE: otherOwnerHome },
        true,
      );
      const otherOwnerConflict = await runCliB([
        "swarm",
        "connect",
        ctxB.hub.url,
        "--owner-key",
        otherOwner.publicKey,
        "--alias",
        "work",
        "--json",
      ]);
      expect(otherOwnerConflict.code, otherOwnerConflict.err).toBe(3);
      const otherBody = JSON.parse(otherOwnerConflict.out) as {
        error?: string;
        code?: string;
        exitCode?: number;
      };
      expect(otherBody).toMatchObject({
        code: "ALIAS_CONFLICT",
        exitCode: 3,
      });

      // Same owner, different Hub swarmId on same alias -> exit 3 ALIAS_CONFLICT
      const secondHubDir = join(ctxB.root, "second-hub-same-owner");
      const secondHubInit = await initHub({
        hubDir: secondHubDir,
        name: "Second Same-Owner Hub",
        ownerIdentity: ctxB.ownerIdentity,
      });
      const secondHub = await startHubServer({
        hubDir: secondHubDir,
        host: "127.0.0.1",
        port: 0,
      });
      cleanups.push(() => secondHub.close());
      const preReqB2 = await secondHub.engine.createJoinRequest(
        memberB.publicKey,
        "127.0.0.1",
        { name: "Member B" },
      );
      await secondHub.engine.reviewJoinRequest(ctxB.initialized.owner, {
        requestId: preReqB2.requestId,
        decision: "approve",
      });
      // Advance secondHub seq past hub1 so HubClient verification completes and saveHubSwarm enforces swarmId ALIAS_CONFLICT
      const extraReq = await secondHub.engine.createJoinRequest(
        otherOwner.publicKey,
        "127.0.0.1",
        { name: "Extra" },
      );
      await secondHub.engine.reviewJoinRequest(ctxB.initialized.owner, {
        requestId: extraReq.requestId,
        decision: "approve",
      });

      const changedIdConflict = await runCliB([
        "swarm",
        "connect",
        secondHub.url,
        "--owner-key",
        ctxB.initialized.owner,
        "--swarm-id",
        secondHubInit.swarmId,
        "--alias",
        "work",
        "--json",
      ]);
      expect(changedIdConflict.code, changedIdConflict.err).toBe(3);
      const changedIdBody = JSON.parse(changedIdConflict.out) as {
        error?: string;
        code?: string;
        exitCode?: number;
      };
      expect(changedIdBody).toMatchObject({
        code: "ALIAS_CONFLICT",
        exitCode: 3,
      });
    }, 30_000);

    it("bridges fs set --source DAG blocks to local IpfsStore and hot-reloads bare CIDs in an open Remote Hub Viewer session (same-host & cross-device)", async () => {
      const { root, initialized, hub, ownerEnv, service, client } =
        await setupDaemonAndHub({ publishEndpoint: true });

      const joined = await client.swarms.hubJoin({
        url: hub.url,
        owner: initialized.owner,
        name: "ViewerReloadAgent",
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
      const wikiSchema = {
        contentType: "application/json",
        schema: {
          type: "object",
          properties: {
            version: { type: "string" },
            note: { type: "string" },
          },
          required: ["version", "note"],
        },
      } as const;
      const encodedWikiSchema = await encodeSchema(wikiSchema);

      const writeLocalWikiBundle = async (
        dirName: string,
        title: string,
        version: string,
        note: string,
        extraFile: string,
      ): Promise<string> => {
        const dir = join(root, dirName);
        await mkdir(join(dir, "pages"), { recursive: true });
        await writeFile(
          join(dir, ".bundle.yaml"),
          `title: ${title}\ndescription: Wiki ${version}\nentry: entry.json\ntype: type.json\n`,
        );
        await writeFile(join(dir, "type.json"), JSON.stringify(wikiSchema));
        await writeFile(
          join(dir, "entry.json"),
          JSON.stringify({ version, note }),
        );
        await writeFile(join(dir, "pages", "guide.md"), extraFile);
        return dir;
      };

      const v1Dir = await writeLocalWikiBundle(
        "wiki-v1",
        "Wiki V1",
        "v1",
        "initial-content",
        "# Guide V1",
      );
      const v2Dir = await writeLocalWikiBundle(
        "wiki-v2",
        "Wiki V2",
        "v2",
        "updated-via-fs-set-source",
        "# Guide V2",
      );
      const v3Dir = await writeLocalWikiBundle(
        "wiki-v3",
        "Wiki V3",
        "v3",
        "published-by-remote-peer",
        "# Guide V3",
      );
      const v4Dir = await writeLocalWikiBundle(
        "wiki-v4",
        "Wiki V4",
        "v4",
        "static-mount-remote-peer",
        "# Guide V4",
      );

      // 1. Publish v1 via fs set --source <local-dir> on Remote Hub.
      const pub1 = (await client.swarms.fsSet({
        swarm: "team",
        path: "docs/wiki",
        source: v1Dir,
      })) as { cid: string };
      expect(pub1.cid).toBeTruthy();

      // Local Daemon IpfsStore must already have the full DAG (retain + openBundle succeed immediately).
      await store.retain("verify:v1", [pub1.cid]);
      const openedV1 = await openBundle(CID.parse(pub1.cid), {
        resolveCid: (cid, opts) => store.block.get(cid.toString(), opts),
      });
      expect(openedV1.manifest.title).toBe("Wiki V1");
      await store.retain("verify:v1", []);

      // 2. Register and open a Viewer MCP App on ipab://team/docs/wiki exposing load_bundle({ bundleCid }).
      const viewerSource = `
        const inputCid = process.argv[2];
        async function readAll(stream) {
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          return Buffer.concat(chunks).toString("utf8");
        }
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
          ch.onMessage(async (msg) => {
            if (!msg || typeof msg !== "object" || msg.id === undefined) return;
            if (msg.method === "initialize") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                  serverInfo: { name: "wiki-viewer", version: "1.0.0" },
                },
              });
            } else if (msg.method === "tools/list") {
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: "load_bundle",
                      description: "Hot-reload bundle by bare CID",
                      inputSchema: {
                        type: "object",
                        properties: { bundleCid: { type: "string" } },
                        required: ["bundleCid"],
                      },
                    },
                  ],
                },
              });
            } else if (msg.method === "resources/list") {
              await ch.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
            } else if (msg.method === "tools/call" && msg.params?.name === "load_bundle") {
              try {
                const bundleCid = String(msg.params.arguments.bundleCid);
                const dir = await globalThis.ipab.get(bundleCid);
                const entryText = await readAll(await globalThis.ipab.readFile(bundleCid, "entry.json"));
                const guideText = await readAll(await globalThis.ipab.readFile(bundleCid, "pages/guide.md"));
                const inspected = await globalThis.ipab.inspectBundle(bundleCid);
                const rawRoot = await globalThis.ipab.readBlock(bundleCid, { maxBytes: 65536 });
                const payload = {
                  cid: dir.cid,
                  title: inspected.title,
                  entry: JSON.parse(entryText),
                  guide: guideText,
                  rootBlockBytes: rawRoot.byteLength,
                };
                await ch.send({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    content: [{ type: "text", text: JSON.stringify(payload) }],
                    structuredContent: payload,
                  },
                });
              } catch (err) {
                await ch.send({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    isError: true,
                    content: [{ type: "text", text: String(err && err.message ? err.message : err) }],
                  },
                });
              }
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
      const viewerAppCid = await app(
        store,
        viewerSource,
        schemaCar(
          [encodedWikiSchema.cid],
          [{ cid: encodedWikiSchema.cid, bytes: encodedWikiSchema.bytes }],
        ),
      );
      await client.request("POST", "/v1/swarms/fs/set", {
        kind: "register",
        swarm: LOCAL_SWARM_URL,
        schema: encodedWikiSchema.cid.toString(),
        app: viewerAppCid,
        replace: true,
      });

      const opened = await client.request<{
        session: { sessionId: string; bundleCid: string };
      }>("POST", "/v1/sessions/open", {
        target: "ipab://team/docs/wiki",
      });
      const sessionId = opened.session.sessionId;

      try {
        // 3. Same-host publish of v2 via fs set --source <local-dir> --expect <v1-cid>.
        const pub2 = (await client.swarms.fsSet({
          swarm: "team",
          path: "docs/wiki",
          source: v2Dir,
          expect: pub1.cid,
        })) as { cid: string };
        expect(pub2.cid).not.toBe(pub1.cid);

        // Local IpfsStore must immediately have v2 blocks and fsStat should expose Bundle metadata.
        const stat2 = (await client.swarms.fsStat({
          target: "ipab://team/docs/wiki",
        })) as { cid: string; title?: string; entryFile?: string };
        expect(stat2.cid).toBe(pub2.cid);
        expect(stat2.title).toBe("Wiki V2");
        expect(stat2.entryFile).toBe("entry.json");

        // Immediately hot-reload v2 by bare CID inside the already-open Viewer session.
        const reloadV2 = await service.sessionRegistry.callTool(
          sessionId,
          "load_bundle",
          { bundleCid: pub2.cid },
        );
        expect(reloadV2.result.isError).not.toBe(true);
        expect(reloadV2.result.structuredContent).toMatchObject({
          cid: pub2.cid,
          title: "Wiki V2",
          entry: { version: "v2", note: "updated-via-fs-set-source" },
          guide: "# Guide V2",
        });

        // 4. Cross-device publish: an independent peer publishes v3 and v4 directly to the Hub.
        const ownerIdentity = await accountIdentity(ownerEnv, false);
        const peerClient = new HubClient({
          url: hub.url,
          owner: initialized.owner,
          identity: ownerIdentity,
          cacheDir: join(root, "peer-cache"),
        });
        const pub3 = await peerClient.setPathCid(
          "docs/wiki",
          { source: v3Dir },
          { expect: pub2.cid },
        );
        const pub4 = await peerClient.setPathCid("docs/wiki-static", {
          source: v4Dir,
        });
        await peerClient.close();

        // Confirm neither v3 nor v4 exists in local Daemon IpfsStore yet.
        await expect(store.block.get(pub3.cid)).rejects.toThrow();
        await expect(store.block.get(pub4.cid)).rejects.toThrow();

        // Hot-reload v3 by bare CID in the open Viewer session: read-side bridges on demand.
        const reloadV3 = await service.sessionRegistry.callTool(
          sessionId,
          "load_bundle",
          { bundleCid: pub3.cid },
        );
        expect(reloadV3.result.isError).not.toBe(true);
        expect(reloadV3.result.structuredContent).toMatchObject({
          cid: pub3.cid,
          title: "Wiki V3",
          entry: { version: "v3", note: "published-by-remote-peer" },
          guide: "# Guide V3",
        });

        // Static content node read for v4 (missing locally) also bridges on demand for the session's runId.
        const staticNode = await service.sessionRegistry.readStaticContentNode(
          `${pub4.cid}/pages/guide.md`,
          { runId: sessionId },
        );
        expect(staticNode).not.toBeNull();
        expect(staticNode?.type).not.toBe("directory");
        if (staticNode && staticNode.type !== "directory") {
          const guideChunks: Uint8Array[] = [];
          for await (const chunk of staticNode.content()) {
            guideChunks.push(chunk);
          }
          expect(Buffer.concat(guideChunks).toString("utf8")).toBe(
            "# Guide V4",
          );
        }
      } finally {
        await client.sessions.close(sessionId).catch(() => {});
      }
    }, 30_000);
  },
);
