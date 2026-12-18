import { describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { HostError } from "../src/host-error.js";
import type { CliCommandContext } from "../src/cli/context.js";
import { runSessionCommand } from "../src/cli/session-commands.js";
import { runSwarmCommand } from "../src/cli/swarm-commands.js";

function makeCtx(overrides: {
  path: string;
  first?: string;
  second?: string;
  positional?: string[];
  options?: Record<string, unknown>;
  flags?: { json?: boolean; swarm?: string; refresh?: boolean };
  selectedSwarm?: string;
  explicitRefresh?: boolean;
  registeredSwarms?: Array<{
    cid: string;
    alias?: string;
    local?: boolean;
    hub?: boolean;
    owner?: string;
    swarmId?: string;
  }>;
  selection?: () => {
    effectiveCurrent: string | null;
    savedCurrent: string | null;
    source: string;
  };
  client?: Record<string, unknown>;
}) {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const emitted: Array<{ payload: unknown; text: string }> = [];

  const ctx = {
    parsed: {
      path: overrides.path,
      positional: overrides.positional ?? [],
      options: overrides.options ?? {},
      flags: {
        json: overrides.flags?.json ?? false,
        ...(overrides.flags?.swarm !== undefined
          ? { swarm: overrides.flags.swarm }
          : {}),
        ...(overrides.flags?.refresh !== undefined
          ? { refresh: overrides.flags.refresh }
          : {}),
      },
    },
    io: {
      tty: false,
      out: (line: string) => outLines.push(line),
      err: (line: string) => errLines.push(line),
      confirm: vi.fn(() => Promise.resolve(true)),
    },
    env: {},
    client: overrides.client ?? {},
    emit: (payload: unknown, text: string) => {
      emitted.push({ payload, text });
    },
    registeredSwarms: overrides.registeredSwarms ?? [],
    resolveSwarm: (ref: string) =>
      ref === "local" ? LOCAL_SWARM_URL : `https://${ref}.example`,
    items: [],
    value: (key: string) => (key === "history.limit" ? 20 : ""),
    selection:
      overrides.selection ??
      (() => ({
        effectiveCurrent: LOCAL_SWARM_URL,
        savedCurrent: LOCAL_SWARM_URL,
        source: "default",
      })),
    selectedSwarm: overrides.selectedSwarm,
    requireSwarm: () => overrides.selectedSwarm ?? LOCAL_SWARM_URL,
    explicitRefresh: overrides.explicitRefresh,
    first: overrides.first,
    second: overrides.second,
  } as unknown as CliCommandContext;

  return { ctx, outLines, errLines, emitted };
}

describe(
  "CLI session-commands and swarm-commands edge branches",
  { tags: ["mock"] },
  () => {
    it("formats session list, session show, note get/set conflict, retain/unretain, and pressure snapshots", async () => {
      // session list: whitespace-only note -> "-", short note <= 40 chars, retained without owner
      const listCtx = makeCtx({
        path: "session list",
        client: {
          sessions: {
            list: vi.fn(() =>
              Promise.resolve({
                sessions: [
                  {
                    sessionId: "s-1",
                    mode: "open",
                    status: "running",
                    lifecycleTier: "background_retained",
                    backgroundRetention: { active: true },
                    memoryBytes: 2 * 1024 * 1024,
                    appCid: "bafkrei1",
                    target: null,
                    note: "   \n\t  ",
                  },
                  {
                    sessionId: "s-2",
                    mode: "exec",
                    status: "finished",
                    lifecycleTier: "foreground",
                    backgroundRetention: null,
                    memoryBytes: null,
                    appCid: "bafkrei2",
                    target: "ipab://local/doc",
                    note: "short note",
                  },
                ],
                nextBefore: null,
              }),
            ),
          },
        },
      });
      await runSessionCommand(listCtx.ctx);
      expect(listCtx.emitted[0]?.text).toContain("retained:operator");
      expect(listCtx.emitted[0]?.text).toContain("short note");

      // session show: reclaimable=true, memoryBytes number with memorySource, detachedAt, note without updatedAt/version, view without name, tool without description
      const showCtx = makeCtx({
        path: "session show",
        first: "s-1",
        client: {
          sessions: {
            inspect: vi.fn(() =>
              Promise.resolve({
                session: {
                  sessionId: "s-1",
                  mode: "open",
                  status: "detached",
                  lifecycleTier: "background_reclaimable",
                  reclaimable: true,
                  backgroundRetention: null,
                  memoryBytes: 5 * 1024 * 1024,
                  memorySource: "ps",
                  lastActivityAt: "2026-12-18T00:00:00Z",
                  detachedAt: "2026-12-18T00:01:00Z",
                  reason: null,
                  endedAt: null,
                  pid: 1234,
                  appCid: "bafkrei1",
                  target: null,
                  webUrl: null,
                  revision: 2,
                  checkpoints: [],
                  note: "working",
                  noteUpdatedAt: null,
                  noteVersion: undefined,
                },
                views: [{ uri: "ui://main", name: "" }],
                tools: [{ name: "ping", description: "" }],
                run: null,
              }),
            ),
          },
        },
      });
      await runSessionCommand(showCtx.ctx);
      expect(showCtx.emitted[0]?.text).toContain("Reclaimable: yes");
      expect(showCtx.emitted[0]?.text).toContain("5.0 MiB (ps)");
      expect(showCtx.emitted[0]?.text).toContain("Detached At:");

      // session note get with null noteUpdatedAt
      const noteGetCtx = makeCtx({
        path: "session note get",
        first: "s-1",
        positional: ["s-1"],
        client: {
          sessions: {
            noteGet: vi.fn(() =>
              Promise.resolve({
                sessionId: "s-1",
                note: "hi",
                noteUpdatedAt: null,
                noteVersion: 1,
              }),
            ),
          },
        },
      });
      await runSessionCommand(noteGetCtx.ctx);
      expect(noteGetCtx.emitted[0]?.text).toContain("Note Updated At: -");

      // session note set conflict with undefined details
      const noteConflict = makeCtx({
        path: "session note set",
        first: "s-1",
        positional: ["s-1", "next"],
        options: { "expect-version": "1" },
        client: {
          sessions: {
            noteSet: vi.fn(() =>
              Promise.reject(
                new HostError(
                  "conflict",
                  3,
                  "NOTE_VERSION_CONFLICT",
                  "session",
                ),
              ),
            ),
          },
        },
      });
      await expect(runSessionCommand(noteConflict.ctx)).rejects.toThrow(
        /current version is unknown \(current note: unknown\)/,
      );

      // session call with unreadable --args-file
      const callBadFile = makeCtx({
        path: "session call",
        first: "s-1",
        second: "ping",
        options: { "args-file": "nonexistent-args-file-xyz.json" },
        client: {},
      });
      await expect(runSessionCommand(callBadFile.ctx)).rejects.toMatchObject({
        code: "ENOENT",
      });

      // session retain without ttl & null lifecycleTier
      const retainCtx = makeCtx({
        path: "session retain",
        first: "s-1",
        options: { reason: "hold" },
        client: {
          setSessionRetention: vi.fn(() =>
            Promise.resolve({
              sessionId: "s-1",
              lifecycleTier: null,
              retention: { expiresAt: "2026-12-19T00:00:00Z", reason: "hold" },
            }),
          ),
        },
      });
      await runSessionCommand(retainCtx.ctx);
      expect(retainCtx.emitted[0]?.text).toContain("tier: none");

      // session unretain (released=true and released=false with null tier)
      const unretain1 = makeCtx({
        path: "session unretain",
        first: "s-1",
        client: {
          releaseSessionRetention: vi.fn(() =>
            Promise.resolve({
              sessionId: "s-1",
              released: true,
              lifecycleTier: null,
            }),
          ),
        },
      });
      await runSessionCommand(unretain1.ctx);
      expect(unretain1.emitted[0]?.text).toContain(
        "Released background retention",
      );

      const unretain2 = makeCtx({
        path: "session unretain",
        first: "s-1",
        client: {
          releaseSessionRetention: vi.fn(() =>
            Promise.resolve({
              sessionId: "s-1",
              released: false,
              lifecycleTier: null,
            }),
          ),
        },
      });
      await runSessionCommand(unretain2.ctx);
      expect(unretain2.emitted[0]?.text).toContain(
        "no active background retention",
      );

      // session pressure with quotaCandidates, recentReclaims, managementSlotInUse=true, memoryLimitMb, null hostMemoryUsedPercent
      const pressureCtx = makeCtx({
        path: "session pressure",
        client: {
          getSessionPressure: vi.fn(() =>
            Promise.resolve({
              sampledAt: "2026-12-18T00:00:00Z",
              activeSlots: 2,
              maxSessions: 4,
              normalActiveSlots: 1,
              managementSlotInUse: true,
              tierCounts: {
                foreground: 1,
                backgroundRetained: 0,
                backgroundReclaimable: 1,
              },
              memoryPressure: {
                state: "normal",
                budgetState: "ok",
                hostState: "ok",
                daemonRssBytes: null,
                managedSessionsMemoryBytes: 1024 * 1024,
                knownMemorySessions: 1,
                unknownMemorySessions: 0,
                memoryLimitMb: 512,
                hostMemoryAvailableBytes: null,
                hostMemoryTotalBytes: null,
                hostMemoryUsedPercent: null,
              },
              quotaCandidates: [
                {
                  rank: 1,
                  sessionId: "s-2",
                  lifecycleTier: "background_reclaimable",
                  memoryBytes: null,
                  reasonSummary: "idle",
                },
              ],
              recentReclaims: [
                {
                  timestamp: "2026-12-18T00:00:00Z",
                  sessionId: "s-0",
                  trigger: "quota",
                  outcome: "closed",
                  memoryBytes: 1024 * 1024,
                },
              ],
            }),
          ),
        },
      });
      await runSessionCommand(pressureCtx.ctx);
      expect(pressureCtx.emitted[0]?.text).toContain("managementSlotInUse=yes");
      expect(pressureCtx.emitted[0]?.text).toContain(
        "Quota Reclaim Candidates:",
      );
      expect(pressureCtx.emitted[0]?.text).toContain("Recent Reclaims (1):");

      // Unknown path returns undefined
      const unknownCtx = makeCtx({ path: "not-a-session-cmd" });
      expect(await runSessionCommand(unknownCtx.ctx)).toBeUndefined();
    });

    it("handles swarm list (--swarm flag diff), profile unknown hub, swarm status (hub/local meta), sync, and empty members", async () => {
      // swarm list with --swarm flag differing from savedCurrent and hub entry without swarmId
      const listCtx = makeCtx({
        path: "swarm list",
        registeredSwarms: [
          { cid: LOCAL_SWARM_URL, alias: "local", local: true },
          {
            cid: "https://hub.example",
            alias: "myhub",
            hub: true,
            owner: "owner-1",
          },
        ],
        selection: () => ({
          effectiveCurrent: "https://hub.example",
          savedCurrent: LOCAL_SWARM_URL,
          source: "flag",
        }),
      });
      expect(await runSwarmCommand(listCtx.ctx)).toBe(0);
      expect(listCtx.emitted[0]?.text).toContain("Selected via --swarm: myhub");

      // profile show with unknown hub throws
      const badHubProfile = makeCtx({
        path: "profile show",
        flags: { swarm: "unknown-hub" },
        registeredSwarms: [],
      });
      await expect(runSwarmCommand(badHubProfile.ctx)).rejects.toThrow(
        /Unknown Hub Swarm/,
      );

      // swarm status for hub with rootVersion, registryPath fallback, missing optional paths
      const hubStatusCtx = makeCtx({
        path: "swarm status",
        client: {
          swarms: {
            status: vi.fn(() =>
              Promise.resolve({
                mode: "hub",
                alias: "myhub",
                name: "My Hub",
                url: "https://hub.example",
                swarmId: "sw-1",
                owner: "own-1",
                authorityEpoch: 1,
                seq: 3,
                headCid: "bafkreihead",
                fsRootCid: "bafkreiroot",
                meta: {
                  rootVersion: 8,
                  registryPath: "ipab/bindings",
                },
              }),
            ),
          },
        },
      });
      await runSwarmCommand(hubStatusCtx.ctx);
      expect(hubStatusCtx.emitted[0]?.text).toContain("Root Version: v8");
      expect(hubStatusCtx.emitted[0]?.text).toContain(
        "Binding Path: ipab/bindings",
      );

      // swarm status for local with rootVersion, registryPath fallback, missing optional paths
      const localStatusCtx = makeCtx({
        path: "swarm status",
        client: {
          swarms: {
            status: vi.fn(() =>
              Promise.resolve({
                head: { root: "bafkreiroot", cid: "bafkreival" },
                config: { name: "local", description: "built-in" },
                local: {
                  names: 1,
                  apps: 0,
                  templates: 0,
                  skills: 0,
                  globalSkills: 0,
                  typeSkills: 0,
                  registrations: 0,
                },
                meta: {
                  rootVersion: 8,
                  registryPath: "ipab/bindings",
                },
              }),
            ),
          },
        },
      });
      await runSwarmCommand(localStatusCtx.ctx);
      expect(localStatusCtx.emitted[0]?.text).toContain("Root Version: v8");
      expect(localStatusCtx.emitted[0]?.text).toContain(
        "Binding Path: ipab/bindings",
      );

      // swarm sync with previousHeadCid = null
      const syncCtx = makeCtx({
        path: "swarm sync",
        client: {
          swarms: {
            sync: vi.fn(() =>
              Promise.resolve({
                swarm: "myhub",
                updated: true,
                previousHeadCid: null,
                headCid: "bafkreinew",
              }),
            ),
          },
        },
      });
      await runSwarmCommand(syncCtx.ctx);
      expect(syncCtx.emitted[0]?.text).toContain("(none) -> bafkreinew");

      // swarm member list for hub with 0 members
      const membersCtx = makeCtx({
        path: "swarm member list",
        client: {
          swarms: {
            members: vi.fn(() =>
              Promise.resolve({
                mode: "hub",
                alias: "myhub",
                url: "https://hub.example",
                members: [],
              }),
            ),
          },
        },
      });
      await runSwarmCommand(membersCtx.ctx);
      expect(membersCtx.emitted[0]?.text).toBe("No members.");
    });
  },
);
