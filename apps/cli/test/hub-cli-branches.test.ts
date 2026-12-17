import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initHub, startHubServer } from "@ipab/hub";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listHubHealthObservations,
  projectDiagnosticEntry,
  queryDiagnosticEvents,
  recordDiagnosticEvent,
  recordHubHealthObservation,
} from "../src/diagnostics-journal.js";
import { runHubCommand, type HubCliIO } from "../src/hub-cli.js";
import { HubClient, type HubClientObservation } from "../src/hub-client.js";
import { saveHubSwarm, setDefaultHubSwarmAlias } from "../src/hub-store.js";
import type * as IdentityModule from "../src/identity.js";
import { accountIdentity } from "../src/identity.js";
import { State } from "../src/state.js";

vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof IdentityModule>();
  return {
    ...identity,
    secureNew: identity.protectedPath,
    verifyAccountOnlyPaths: () => Promise.resolve(),
  };
});
vi.mock("../src/state-storage-windows.js", () => ({
  windowsStateAccess: (root: string, _entries: string[], action: string) => {
    if (action === "prepare") mkdirSync(root, { recursive: true });
    return false;
  },
  protectWindowsPrivateFiles: () => {},
}));

const cleanupDirs: string[] = [];
let ownerStateFixture: State | undefined;

afterEach(async () => {
  ownerStateFixture?.close();
  ownerStateFixture = undefined;
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createIO(): { io: HubCliIO; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      out(text) {
        stdout.push(text);
      },
      err(text) {
        stderr.push(text);
      },
    },
  };
}

describe(
  "hub-cli & diagnostics-journal branch coverage",
  { tags: ["unit"] },
  () => {
    it("validates resolveAdminTarget, parsePermissionsOption, and authority update syntax errors", async () => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), "ipab-hubcli-")));
      cleanupDirs.push(dir);
      const stateDir = join(dir, "state");
      const homeDir = join(dir, "home");
      await mkdir(stateDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        IPAB_STATE_DIR: stateDir,
      };
      await accountIdentity(env, true);
      const { io } = createIO();

      // --hub-url without --owner-key
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm request list",
            positional: [],
            options: { "hub-url": "http://127.0.0.1:9999" },
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow(/Specify both --hub-url and --owner-key/);

      // --owner-key without --hub-url
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm request list",
            positional: [],
            options: { "owner-key": "z6MkOwner" },
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow(/Specify both --hub-url and --owner-key/);

      // --hub-url + --owner-key + --swarm
      await expect(
        runHubCommand(
          {
            flags: { json: false, swarm: "work" },
            path: "swarm request list",
            positional: [],
            options: {
              "hub-url": "http://127.0.0.1:9999",
              "owner-key": "z6MkOwner",
            },
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow(/cannot be combined with --swarm/);

      // Unknown --swarm alias
      await expect(
        runHubCommand(
          {
            flags: { json: false, swarm: "missing-alias" },
            path: "swarm request list",
            positional: [],
            options: {},
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow(/Unknown Hub Swarm/);

      // No --swarm, no default hub
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm request list",
            positional: [],
            options: {},
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow(/Select a Hub Swarm/);

      // swarm authority update with 0 keys
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm authority update",
            positional: [],
            options: {
              "hub-url": "http://127.0.0.1:9999",
              "owner-key": "z6MkOwner",
            },
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow(/requires at least one Hub public key/);

      // Invalid permissions option
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm request approve",
            positional: ["req-1"],
            options: {
              "hub-url": "http://127.0.0.1:9999",
              "owner-key": "z6MkOwner",
              permissions: "invalid-perm",
            },
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow();

      // Unavailable Hub triggers onObservation isUnavailable path
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm request list",
            positional: [],
            options: {
              "hub-url": "http://127.0.0.1:1",
              "owner-key": "z6MkOwner",
            },
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow();

      // Unknown Hub command triggers default switch branch
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm unknown",
            positional: [],
            options: {},
          },
          stateDir,
          io,
          env,
        ),
      ).rejects.toThrow(/Unknown Hub command/);
    });

    it("executes hub-cli request/member/authority admin commands in human and json modes", async () => {
      const dir = await realpath(
        await mkdtemp(join(tmpdir(), "ipab-hubcli-live-")),
      );
      cleanupDirs.push(dir);
      const ownerState = join(dir, "owner-state");
      const ownerHome = join(dir, "owner-home");
      const legacyState = join(dir, "legacy-state");
      const guestState = join(dir, "guest-state");
      const guestHome = join(dir, "guest-home");
      const guest2State = join(dir, "guest2-state");
      const guest2Home = join(dir, "guest2-home");
      const hubDir = join(dir, "hub");
      await mkdir(ownerHome, { recursive: true });
      await mkdir(legacyState, { recursive: true });
      await mkdir(guestState, { recursive: true });
      await mkdir(guestHome, { recursive: true });
      await mkdir(guest2State, { recursive: true });
      await mkdir(guest2Home, { recursive: true });
      await mkdir(hubDir, { recursive: true });

      const ownerEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: ownerHome,
        USERPROFILE: ownerHome,
        IPAB_STATE_DIR: ownerState,
      };
      const guestEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: guestHome,
        USERPROFILE: guestHome,
        IPAB_STATE_DIR: guestState,
      };
      const guest2Env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: guest2Home,
        USERPROFILE: guest2Home,
        IPAB_STATE_DIR: guest2State,
      };
      // Initialize State first on an empty ownerState so it is marked as managed
      const initOwnerState = new State(ownerState, [], ownerEnv);
      ownerStateFixture = initOwnerState;

      const ownerId = await accountIdentity(ownerEnv, true);
      const guestId = await accountIdentity(guestEnv, true);
      const guest2Id = await accountIdentity(guest2Env, true);

      const initResult = await initHub({
        hubDir,
        name: "HubCliTest",
        ownerIdentity: ownerId,
      });
      const server = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });

      try {
        const hubUrl = `http://127.0.0.1:${String(server.port)}`;
        await saveHubSwarm(legacyState, {
          alias: "adm",
          url: hubUrl,
          owner: ownerId.publicKey,
          knownAuthorityEpoch: 1,
        });
        await setDefaultHubSwarmAlias(legacyState, "adm");
        await saveHubSwarm(ownerState, {
          alias: "adm",
          url: hubUrl,
          owner: ownerId.publicKey,
          knownAuthorityEpoch: 1,
        });
        await setDefaultHubSwarmAlias(ownerState, "adm");

        // Legacy default resolution (no state.sqlite in legacyState) + human output for empty request list
        const io1 = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false },
              path: "swarm request list",
              positional: [],
              options: {},
            },
            legacyState,
            io1.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(io1.stdout.join("\n")).toContain("No pending join requests.");

        // state.sqlite exists without swarm.default -> falls back to legacy default
        expect(
          await runHubCommand(
            {
              flags: { json: true },
              path: "swarm request list",
              positional: [],
              options: {},
            },
            ownerState,
            createIO().io,
            ownerEnv,
          ),
        ).toBe(0);

        // state.sqlite has swarm.default pointing to unknown hub URL -> falls back to legacy default
        initOwnerState.setConfig("swarm.default", "http://127.0.0.1:1");
        expect(
          await runHubCommand(
            {
              flags: { json: true },
              path: "swarm request list",
              positional: [],
              options: {},
            },
            ownerState,
            createIO().io,
            ownerEnv,
          ),
        ).toBe(0);

        // state.sqlite swarm.default resolution -> valid hub URL
        initOwnerState.setConfig("swarm.default", hubUrl);

        // Submit two join requests: one with note, one without note
        const guestClient = new HubClient({
          url: hubUrl,
          owner: ownerId.publicKey,
          identity: guestId,
          cacheDir: join(guestState, "hub-cache"),
        });
        const reqWithNote = await guestClient.join({
          name: "GuestOne",
          note: "please let me in",
        });
        const guest2Client = new HubClient({
          url: hubUrl,
          owner: ownerId.publicKey,
          identity: guest2Id,
          cacheDir: join(guest2State, "hub-cache"),
        });
        const reqNoNote = await guest2Client.join({
          name: "GuestTwo",
        });

        // Non-empty request list in human mode (covers both r.note truthy & falsy)
        const ioReqList = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false },
              path: "swarm request list",
              positional: [],
              options: {},
            },
            ownerState,
            ioReqList.io,
            ownerEnv,
          ),
        ).toBe(0);
        const reqListOut = ioReqList.stdout.join("\n");
        expect(reqListOut).toContain("please let me in");
        expect(reqListOut).toContain("GuestTwo");

        // Approve request with explicit --permissions
        const ioApprove = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false },
              path: "swarm request approve",
              positional: [reqWithNote.requestId],
              options: { permissions: "read" },
            },
            ownerState,
            ioApprove.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(ioApprove.stdout.join("\n")).toContain("Approved request");

        // Set profile name for guest so member list covers both profile.name and fallback "-"
        await guestClient.updateProfile({ name: "GuestOne" });

        // Reject second request in human mode
        const ioReject = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false },
              path: "swarm request reject",
              positional: [reqNoNote.requestId],
              options: {},
            },
            ownerState,
            ioReject.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(ioReject.stdout.join("\n")).toContain("Rejected request");

        // Reject non-existent request -> 404 (triggers onObservation write: "error" branch)
        await expect(
          runHubCommand(
            {
              flags: { json: false },
              path: "swarm request reject",
              positional: ["nonexistent-req-id"],
              options: {},
            },
            ownerState,
            createIO().io,
            ownerEnv,
          ),
        ).rejects.toThrow();

        // member list in human mode (with target.entry) and json mode (with & without target.entry)
        const io2 = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false },
              path: "swarm member list",
              positional: [],
              options: {},
            },
            ownerState,
            io2.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(io2.stdout.join("\n")).toContain(ownerId.publicKey);
        expect(io2.stdout.join("\n")).toContain("GuestOne");

        const io2Json = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: true },
              path: "swarm member list",
              positional: [],
              options: {},
            },
            ownerState,
            io2Json.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(JSON.parse(io2Json.stdout[0]!)).toMatchObject({
          alias: "adm",
          mode: "hub",
        });

        // Explicit --hub-url/--owner-key (no target.entry) with json: true
        const io3 = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: true },
              path: "swarm member list",
              positional: [],
              options: { "hub-url": hubUrl, "owner-key": ownerId.publicKey },
            },
            ownerState,
            io3.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(JSON.parse(io3.stdout[0]!)).toMatchObject({
          swarm: hubUrl,
          mode: "hub",
        });

        // member set (default permissions & explicit --permissions) + member rm
        const io4 = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false, swarm: "adm" },
              path: "swarm member set",
              positional: [guest2Id.publicKey],
              options: {},
            },
            ownerState,
            io4.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(io4.stdout.join("\n")).toContain("Updated member");

        const io4b = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false, swarm: "adm" },
              path: "swarm member set",
              positional: [guest2Id.publicKey],
              options: { permissions: "read,write" },
            },
            ownerState,
            io4b.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(io4b.stdout.join("\n")).toContain("read,write");

        // member list now includes guest2Id without profile name (exercises m.profile?.name ?? "-")
        const ioMembersNoProfile = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false, swarm: "adm" },
              path: "swarm member list",
              positional: [],
              options: {},
            },
            ownerState,
            ioMembersNoProfile.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(ioMembersNoProfile.stdout.join("\n")).toContain("\t-");

        const io5 = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false, swarm: "adm" },
              path: "swarm member rm",
              positional: [guest2Id.publicKey],
              options: {},
            },
            ownerState,
            io5.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(io5.stdout.join("\n")).toContain("Removed member");

        // swarm authority update with target.entry (triggers onVerifiedHead + saveHubSwarm)
        const ioAuth1 = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false, swarm: "adm" },
              path: "swarm authority update",
              positional: [initResult.hubPublicKey],
              options: {},
            },
            ownerState,
            ioAuth1.io,
            ownerEnv,
          ),
        ).toBe(0);
        expect(ioAuth1.stdout.join("\n")).toContain("Updated HubAuthority");

        // Now target.entry has swarmId, lastSeq, lastHeadCid populated; run another command with --swarm adm
        expect(
          await runHubCommand(
            {
              flags: { json: true, swarm: "adm" },
              path: "swarm member list",
              positional: [],
              options: {},
            },
            ownerState,
            createIO().io,
            ownerEnv,
          ),
        ).toBe(0);

        // swarm authority update without target.entry (explicit --hub-url/--owner-key)
        const ioAuth2 = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: true },
              path: "swarm authority update",
              positional: [initResult.hubPublicKey],
              options: { "hub-url": hubUrl, "owner-key": ownerId.publicKey },
            },
            ownerState,
            ioAuth2.io,
            ownerEnv,
          ),
        ).toBe(0);

        // Non-existent stateDir passed to runHubCommand -> onObservation hits if (!existsSync(stateDir)) return
        const missingStateDir = join(dir, "does-not-exist");
        expect(
          await runHubCommand(
            {
              flags: { json: true },
              path: "swarm member list",
              positional: [],
              options: { "hub-url": hubUrl, "owner-key": ownerId.publicKey },
            },
            missingStateDir,
            createIO().io,
            ownerEnv,
          ),
        ).toBe(0);

        // Non-owner guest calling admin endpoint triggers 403 -> onObservation isAuthDenied
        await expect(
          runHubCommand(
            {
              flags: { json: false },
              path: "swarm request list",
              positional: [],
              options: { "hub-url": hubUrl, "owner-key": ownerId.publicKey },
            },
            guestState,
            createIO().io,
            guestEnv,
          ),
        ).rejects.toThrow();
      } finally {
        await server.close();
      }
    });

    it("truncates oversized diagnostics-journal entries, handles write errors, health observations, and pagination", async () => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), "ipab-diag-")));
      cleanupDirs.push(dir);
      const stateDir = join(dir, "state");
      await mkdir(stateDir, { recursive: true });

      // Empty stateDir queries return empty defaults
      const emptyQuery = queryDiagnosticEvents(stateDir);
      expect(emptyQuery).toEqual({
        items: [],
        nextCursor: null,
        coverageStart: null,
        totalRetained: 0,
      });
      expect(listHubHealthObservations(stateDir).size).toBe(0);

      // Multi-byte UTF-8 truncation + JSON-escaped characters forcing serialized entry > 8192 bytes
      const oversized = projectDiagnosticEntry({
        source: "cli-hub",
        swarm: {
          alias: "中".repeat(60),
          url: `http://127.0.0.1/${"u".repeat(480)}`,
          owner: "o".repeat(250),
          swarmId: "s".repeat(60),
        },
        operation: "   ",
        status: "failed",
        path: "\u0001".repeat(900),
        expectedCid: "e".repeat(120),
        actualCid: "a".repeat(120),
        seq: -1,
        headCid: "h".repeat(120),
        code: "c".repeat(120),
        message: "\u0001".repeat(1800),
        mergeEvidence: "explicit",
      });
      expect(oversized.operation).toBe("unknown");
      expect(oversized.mergeEvidence).toBe("explicit");
      expect(oversized.seq).toBeNull();
      expect(oversized.path!.length).toBeLessThanOrEqual(512);
      expect(oversized.message!.length).toBeLessThanOrEqual(512);

      // Oversized entry where path is null (exercises base.path ? ... : null false branch)
      const oversizedNullPath = projectDiagnosticEntry({
        source: "cli-hub",
        swarm: { alias: null, url: null, owner: null, swarmId: null },
        operation: "op",
        status: "failed",
        path: null,
        seq: 1.5,
        message: "\u0001".repeat(1800),
      });
      expect(oversizedNullPath.path).toBeNull();
      expect(oversizedNullPath.seq).toBeNull();
      expect(oversizedNullPath.message!.length).toBeLessThanOrEqual(512);

      // Oversized entry where message is null (exercises base.message ? ... : null false branch)
      const oversizedNullMsg = projectDiagnosticEntry({
        source: "cli-hub",
        swarm: {
          alias: "\u0001".repeat(120),
          url: "\u0001".repeat(500),
          owner: "\u0001".repeat(250),
          swarmId: "\u0001".repeat(60),
        },
        operation: "op",
        status: "failed",
        path: "\u0001".repeat(900),
        message: null,
      });
      expect(oversizedNullMsg.message).toBeNull();
      expect(oversizedNullMsg.path!.length).toBeLessThanOrEqual(512);

      // Record hub health observation first so db exists without coverageStart meta yet
      const healthObs = {
        key: "http://127.0.0.1:9999\nz6MkOwner",
        url: "http://127.0.0.1:9999",
        owner: "z6MkOwner",
        swarmId: null,
        observedAt: "2026-12-14T00:00:00.000Z",
        reachability: "ok" as const,
        trust: "ok" as const,
        read: "ok" as const,
        write: "ok" as const,
        lastSeq: 1,
        lastHeadCid: null,
        lastSuccessAt: "2026-12-14T00:00:00.000Z",
        lastFailureAt: null,
        errorCode: null,
        errorMessage: null,
      };
      recordHubHealthObservation(stateDir, healthObs);
      const observations = listHubHealthObservations(stateDir);
      expect(observations.get(healthObs.key)).toEqual(healthObs);

      const noEventsYet = queryDiagnosticEvents(stateDir);
      expect(noEventsYet.coverageStart).toBeNull();
      expect(noEventsYet.totalRetained).toBe(0);

      const e1 = recordDiagnosticEvent(stateDir, {
        eventId: "evt-1",
        observedAt: "2026-12-14T00:00:01.000Z",
        source: "cli-hub",
        swarm: { alias: null, url: null, owner: null, swarmId: null },
        operation: "op1",
        status: "succeeded",
        path: null,
        expectedCid: null,
        actualCid: null,
        seq: 0,
        headCid: null,
        code: null,
        message: null,
      });
      const e2 = recordDiagnosticEvent(stateDir, {
        eventId: "evt-2",
        observedAt: "2026-12-14T00:00:02.000Z",
        source: "cli-hub",
        swarm: { alias: null, url: null, owner: null, swarmId: null },
        operation: "op2",
        status: "failed",
        path: null,
        expectedCid: null,
        actualCid: null,
        seq: 2,
        headCid: null,
        code: "ERR",
        message: "boom",
      });
      expect(e1).not.toBeNull();
      expect(e2).not.toBeNull();

      const page1 = queryDiagnosticEvents(stateDir, { limit: 1 });
      expect(page1.items).toHaveLength(1);
      expect(page1.nextCursor).not.toBeNull();
      expect(page1.coverageStart).toBe("2026-12-14T00:00:01.000Z");
      const page2 = queryDiagnosticEvents(stateDir, {
        limit: 1,
        cursor: page1.nextCursor,
      });
      expect(page2.items).toHaveLength(1);
      expect(page2.items[0]!.eventId).toBe("evt-1");
      expect(page2.nextCursor).toBeNull();

      // Write failures invoke onDiagnostic and safely handle missing callback
      const badPath = join(dir, "not-a-dir");
      await writeFile(badPath, "file");
      const diagnostics: string[] = [];
      const failed = recordDiagnosticEvent(
        badPath,
        {
          source: "cli-hub",
          swarm: { alias: null, url: null, owner: null, swarmId: null },
          operation: "op",
          status: "failed",
          path: null,
          expectedCid: null,
          actualCid: null,
          seq: null,
          headCid: null,
          code: null,
          message: null,
        },
        { onDiagnostic: (msg) => diagnostics.push(msg) },
      );
      expect(failed).toBeNull();
      expect(diagnostics.length).toBe(1);

      expect(
        recordDiagnosticEvent(badPath, {
          source: "cli-hub",
          swarm: { alias: null, url: null, owner: null, swarmId: null },
          operation: "op",
          status: "failed",
        }),
      ).toBeNull();

      recordHubHealthObservation(badPath, healthObs, {
        onDiagnostic: (msg) => diagnostics.push(msg),
      });
      expect(diagnostics.length).toBe(2);
      recordHubHealthObservation(badPath, healthObs);
    });

    it("records hub-cli observations into diagnostics journal and health table across all status variants", async () => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), "ipab-hubobs-")));
      cleanupDirs.push(dir);
      const stateDir = join(dir, "state");
      const homeDir = join(dir, "home");
      await mkdir(stateDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        IPAB_STATE_DIR: stateDir,
      };
      const id = await accountIdentity(env, true);
      const hubUrl = "http://127.0.0.1:9999";
      await saveHubSwarm(stateDir, {
        alias: "obs",
        url: hubUrl,
        owner: id.publicKey,
        swarmId: "swarm-obs-1",
        knownAuthorityEpoch: 2,
        lastSeq: 5,
        lastHeadCid: "bafy-prev-head",
      });

      const baseObs: HubClientObservation = {
        operation: "fs.set",
        status: "succeeded",
        url: hubUrl,
        owner: id.publicKey,
        swarmId: "swarm-obs-1",
        path: "/doc.txt",
        expectedCid: null,
        actualCid: null,
        seq: 6,
        headCid: "bafy-head-6",
        code: null,
        message: null,
        httpStatus: 200,
      };

      const observationsToEmit: HubClientObservation[] = [
        baseObs,
        {
          ...baseObs,
          status: "conflict",
          swarmId: null,
          seq: null,
          headCid: null,
          code: "PATH_CONFLICT",
          message: "conflict",
          httpStatus: 409,
        },
        {
          ...baseObs,
          status: "failed",
          code: "OTHER",
          message: "unauth 401",
          httpStatus: 401,
        },
        {
          ...baseObs,
          status: "failed",
          code: "OTHER",
          message: "forbidden 403",
          httpStatus: 403,
        },
        {
          ...baseObs,
          status: "failed",
          code: "FORBIDDEN",
          message: "forbidden code",
          httpStatus: null,
        },
        {
          ...baseObs,
          status: "failed",
          code: "UNAUTHORIZED",
          message: "unauthorized code",
          httpStatus: null,
        },
        {
          ...baseObs,
          status: "failed",
          code: "HUB_UNAVAILABLE",
          message: "down",
          httpStatus: null,
        },
      ];

      const listReqSpy = vi
        .spyOn(HubClient.prototype, "listRequests")
        .mockImplementation(async function (this: HubClient) {
          const emitter = this as unknown as {
            emitObservation(obs: HubClientObservation): void;
          };
          for (const obs of observationsToEmit) {
            emitter.emitObservation(obs);
          }
          return Promise.resolve({ requests: [] });
        });

      const listMemSpy = vi
        .spyOn(HubClient.prototype, "listMembers")
        .mockResolvedValue({ members: [] });
      const reviewReqSpy = vi
        .spyOn(HubClient.prototype, "reviewRequest")
        .mockResolvedValue({ seq: 7, headCid: "bafy-head-7" });

      try {
        // With saved target.entry
        expect(
          await runHubCommand(
            {
              flags: { json: false, swarm: "obs" },
              path: "swarm request list",
              positional: [],
              options: {},
            },
            stateDir,
            createIO().io,
            env,
          ),
        ).toBe(0);

        const events = queryDiagnosticEvents(stateDir, { limit: 20 });
        expect(events.totalRetained).toBe(observationsToEmit.length);
        const health = listHubHealthObservations(stateDir).get(
          `${hubUrl}\n${id.publicKey}`,
        );
        expect(health).toMatchObject({
          reachability: "error",
          trust: "unknown",
          read: "unknown",
          write: "error",
          errorCode: "HUB_UNAVAILABLE",
        });

        // Without target.entry (--url/--owner) and generic non-auth error with null fallbacks
        observationsToEmit.length = 0;
        observationsToEmit.push({
          ...baseObs,
          status: "failed",
          swarmId: null,
          seq: null,
          headCid: null,
          code: "INTERNAL",
          message: "oops",
          httpStatus: 500,
        });
        expect(
          await runHubCommand(
            {
              flags: { json: true },
              path: "swarm request list",
              positional: [],
              options: { "hub-url": hubUrl, "owner-key": id.publicKey },
            },
            stateDir,
            createIO().io,
            env,
          ),
        ).toBe(0);
        const healthAfter = listHubHealthObservations(stateDir).get(
          `${hubUrl}\n${id.publicKey}`,
        );
        expect(healthAfter).toMatchObject({
          swarmId: null,
          lastSeq: null,
          lastHeadCid: null,
          reachability: "ok",
          write: "error",
        });

        // Missing stateDir triggers early return in onObservation
        const missingStateDir = join(dir, "missing-state");
        expect(
          await runHubCommand(
            {
              flags: { json: true },
              path: "swarm request list",
              positional: [],
              options: { "hub-url": hubUrl, "owner-key": id.publicKey },
            },
            missingStateDir,
            createIO().io,
            env,
          ),
        ).toBe(0);
        expect(listHubHealthObservations(missingStateDir).size).toBe(0);

        // Empty member list human output ("No members.")
        const ioEmptyMembers = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false, swarm: "obs" },
              path: "swarm member list",
              positional: [],
              options: {},
            },
            stateDir,
            ioEmptyMembers.io,
            env,
          ),
        ).toBe(0);
        expect(ioEmptyMembers.stdout.join("\n")).toContain("No members.");

        // Approve request with default permissions (options.permissions undefined)
        const ioApproveDefault = createIO();
        expect(
          await runHubCommand(
            {
              flags: { json: false, swarm: "obs" },
              path: "swarm request approve",
              positional: ["req-default"],
              options: {},
            },
            stateDir,
            ioApproveDefault.io,
            env,
          ),
        ).toBe(0);
        expect(ioApproveDefault.stdout.join("\n")).toContain(
          "Approved request",
        );
      } finally {
        listReqSpy.mockRestore();
        listMemSpy.mockRestore();
        reviewReqSpy.mockRestore();
      }
    });
  },
);
