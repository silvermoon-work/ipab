import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  DaemonMcpBackendFactory,
  type DaemonMcpBackendHost,
} from "../src/daemon-service/mcp-backend.js";
import * as swarmModule from "../src/swarm.js";
import * as bundleModule from "@ipab/bundle";
import * as templatesModule from "../src/templates.js";
import * as templatePresModule from "../src/template-presentation.js";

vi.mock("../src/swarm.js", async (original) => {
  const actual = await original<typeof swarmModule>();
  return {
    ...actual,
    inspectSwarmStatus: vi.fn(),
    swarmMembers: vi.fn(),
    accountProfile: vi.fn(),
    swarmTemplates: vi.fn(),
    swarmSkills: vi.fn(),
    swarmTypeSkills: vi.fn(),
    swarmTypeSkill: vi.fn(),
    resolveReference: vi.fn(),
    resolveTemplateSelector: vi.fn(),
  };
});

vi.mock("@ipab/bundle", async (original) => {
  const actual = await original<typeof bundleModule>();
  return {
    ...actual,
    openBundle: vi.fn(),
  };
});

vi.mock("../src/templates.js", async (original) => {
  const actual = await original<typeof templatesModule>();
  return {
    ...actual,
    inspectTemplate: vi.fn(),
  };
});

vi.mock("../src/template-presentation.js", async (original) => {
  const actual = await original<typeof templatePresModule>();
  return {
    ...actual,
    templateOutputTree: vi.fn(),
  };
});

function createMcpHostMocks() {
  const hubList = vi.fn(() => Promise.resolve([]));
  const hubResolve = vi.fn();
  const hubRemove = vi.fn();
  const hubMeta = vi.fn();
  const hubUpdateProfile = vi.fn();
  const resolveTargetSwarm = vi.fn(
    (ref: string): Promise<Record<string, unknown>> =>
      Promise.resolve({ kind: "local", url: ref || LOCAL_SWARM_URL }),
  );
  const handleSwarmFsLs = vi.fn();
  const handleSwarmFsStat = vi.fn();
  const handleSwarmFsSet = vi.fn();
  const handleSwarmFsRm = vi.fn();
  const handleSwarmSearch = vi.fn();
  const handleStoreInspect = vi.fn();
  const handleRunsList = vi.fn();
  const handleSwarmGovernance = vi.fn();
  const handleSwarmAppsSet = vi.fn();
  const handleSwarmAppsRm = vi.fn();
  const readDaemonCardPreview = vi.fn();
  const inspectUnifiedSession = vi.fn();
  const getSessionNoteHistory = vi.fn();
  const parseTargetUriOrPath = vi.fn();
  const resolveMcpSwarmUrl = vi.fn(() => Promise.resolve(LOCAL_SWARM_URL));
  const resolveMcpCatalogSwarmUrl = vi.fn(() =>
    Promise.resolve(LOCAL_SWARM_URL),
  );
  const resolveSwarm = vi.fn((ref: string) => ref);
  const resetConfig = vi.fn();
  const retain = vi.fn(() => Promise.resolve());

  const host = {
    stateDir: "D:\\fake-state",
    env: {},
    state: {
      swarms: () => [],
      config: () => ({}),
      resetConfig,
      resolveSwarm,
      resolve: (ref: string) => ref,
    },
    hubManager: {
      list: hubList,
      resolve: hubResolve,
      remove: hubRemove,
      meta: hubMeta,
      updateProfile: hubUpdateProfile,
    },
    onSwarmChange: vi.fn(),
    getStore: vi.fn(() => Promise.resolve({ block: { get: vi.fn() } })),
    withSwarmContext: vi.fn((fn: (ctx: unknown) => Promise<unknown>) =>
      fn({ store: { retain } }),
    ),
    resolveTargetSwarm,
    resolveMcpSwarmRef: (s?: string) => s ?? "local",
    resolveMcpSwarmUrl,
    resolveMcpCatalogSwarmUrl,
    defaultSwarmForMcpTarget: (_t?: string, s?: string) => s,
    handleSwarmFsLs,
    handleSwarmFsStat,
    handleSwarmFsSet,
    handleSwarmFsRm,
    handleSwarmSearch,
    handleStoreInspect,
    handleRunsList,
    handleSwarmGovernance,
    handleSwarmAppsSet,
    handleSwarmAppsRm,
    readDaemonCardPreview,
    inspectUnifiedSession,
    getSessionNoteHistory,
    parseTargetUriOrPath,
    resolveCidWithBuiltins: vi.fn(),
  } as unknown as DaemonMcpBackendHost;

  const backend = new DaemonMcpBackendFactory(host).createMcpBackend();
  return {
    backend,
    hubList,
    hubResolve,
    hubRemove,
    hubMeta,
    hubUpdateProfile,
    resolveTargetSwarm,
    handleSwarmFsLs,
    handleSwarmFsStat,
    handleSwarmFsSet,
    handleSwarmFsRm,
    handleSwarmSearch,
    handleStoreInspect,
    handleRunsList,
    handleSwarmGovernance,
    handleSwarmAppsSet,
    handleSwarmAppsRm,
    readDaemonCardPreview,
    inspectUnifiedSession,
    getSessionNoteHistory,
    parseTargetUriOrPath,
  };
}

describe(
  "DaemonMcpBackendFactory fallback, validation, and adapter branches",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("covers swarmList, swarmStatus, swarmMembers, swarmMeta, swarmRm, and swarmProfileUpdate fallbacks", async () => {
      const m = createMcpHostMocks();

      // swarmList with hub entry missing optional fields (swarmId, lastSeq, lastHeadCid)
      m.hubList.mockResolvedValueOnce([
        {
          alias: "h1",
          url: "https://h1.example",
          owner: "own-1",
          knownAuthorityEpoch: 1,
        } as never,
      ]);
      const listRes = await m.backend.swarmList();
      const swarms = listRes.swarms as Array<{ alias: string }>;
      expect(swarms.some((s) => s.alias === "h1")).toBe(true);

      // swarmStatus non-hub with non-local URL and missing headCid/head/transport
      m.resolveTargetSwarm.mockResolvedValueOnce({
        kind: "legacy",
        url: "https://legacy.example",
      });
      vi.mocked(swarmModule.inspectSwarmStatus).mockResolvedValueOnce(
        {} as never,
      );
      const statusRes = await m.backend.swarmStatus({ swarm: "legacy" });
      expect(statusRes.headCid).toBeNull();
      expect(statusRes.transport).toBe("p2p");

      // swarmMembers non-hub with non-array members
      m.resolveTargetSwarm.mockResolvedValueOnce({
        kind: "local",
        url: LOCAL_SWARM_URL,
      });
      vi.mocked(swarmModule.swarmMembers).mockResolvedValueOnce({
        members: "not-array",
      } as never);
      const memRes = await m.backend.swarmMembers({});
      expect(memRes.members).toEqual([]);

      // swarmMeta hub with offline: true
      m.resolveTargetSwarm.mockResolvedValueOnce({
        kind: "hub",
        url: "https://h1.example",
        entry: { alias: "h1" },
      });
      m.hubMeta.mockResolvedValueOnce({
        swarm: "https://h1.example",
        alias: "h1",
        swarmId: "sw-1",
        meta: { title: "T", description: "D" },
        headCid: "bafkrei1",
        seq: 1,
        offline: true,
      });
      const metaRes = await m.backend.swarmMeta({ swarm: "h1" });
      expect(metaRes).toMatchObject({ offline: true });

      // swarmRm unknown hub throws SWARM_NOT_FOUND
      m.hubResolve.mockResolvedValueOnce(undefined);
      await expect(
        m.backend.swarmRm({ swarm: "missing" }),
      ).rejects.toMatchObject({
        code: "SWARM_NOT_FOUND",
      });

      // swarmRm with removed === undefined falls back to hubEntry.alias
      m.hubResolve.mockResolvedValueOnce({
        alias: "h1",
        url: "https://h1.example",
      });
      m.hubRemove.mockResolvedValueOnce(undefined);
      const rmRes = await m.backend.swarmRm({ swarm: "h1" });
      expect(rmRes.removed).toBe("h1");

      // swarmProfileUpdate with blank name throws syntax error; valid without description succeeds
      await expect(
        m.backend.swarmProfileUpdate({ swarm: "h1", name: "   " }),
      ).rejects.toThrow(/non-empty name/);
      m.hubUpdateProfile.mockResolvedValueOnce({ ok: true });
      const profRes = await m.backend.swarmProfileUpdate({
        swarm: "h1",
        name: "Alice",
      });
      expect(profRes.updated).toBe(true);
    });

    it("covers fsLs, fsStat, bundleInspect, fsSet, fsRm, and fsSearch fallback branches", async () => {
      const m = createMcpHostMocks();

      // fsLs with non-array entries and missing rootCid
      m.handleSwarmFsLs.mockResolvedValueOnce({ entries: null });
      const lsRes = await m.backend.fsLs({});
      expect(lsRes.entries).toEqual([]);
      expect(lsRes.rootCid).toBeNull();

      // fsStat with bundle directory where readDaemonCardPreview throws -> falls back to handleStoreInspect (schemaCid), no target & no swarm -> ipfs://...
      m.handleSwarmFsStat.mockResolvedValueOnce({
        kind: "directory",
        isBundle: true,
        cid: "bafkrei1",
        size: 0,
        swarm: null,
        rootCid: "bafkreiroot",
        path: "sub/doc",
        virtual: true,
      });
      m.readDaemonCardPreview.mockRejectedValueOnce(new Error("no preview"));
      m.handleStoreInspect.mockResolvedValueOnce({
        schemaCid: "bafkreischema",
      });
      const statRes = await m.backend.fsStat({});
      expect(statRes.schemaCid).toBe("bafkreischema");
      expect(statRes.target).toBe("ipfs://bafkreiroot/sub/doc");
      expect(statRes.exists).toBe(true);

      // fsStat with empty path and virtual=true, cid=null
      m.handleSwarmFsStat.mockResolvedValueOnce({
        kind: "directory",
        cid: null,
        size: 0,
        swarm: null,
        rootCid: "bafkreiroot",
        path: "",
        virtual: true,
      });
      const statRoot = await m.backend.fsStat({});
      expect(statRoot.target).toBe("ipfs://bafkreiroot");
      expect(statRoot.exists).toBe(true);

      // bundleInspect with named ref without swarm -> LOCAL_SWARM_URL, non-string cid, cardPreview throws, null schemaCid/manifest
      m.handleStoreInspect.mockResolvedValueOnce({});
      m.readDaemonCardPreview.mockRejectedValueOnce(new Error("not content"));
      const biRes = await m.backend.bundleInspect({ target: "ipab:///doc" });
      expect(biRes.cid).toBe("ipab:///doc");
      expect(biRes.schemaCid).toBeNull();
      expect(biRes.manifest).toBeNull();

      // fsSet and fsRm with fallback cid/removedCid/headCid
      const validCid =
        "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      m.parseTargetUriOrPath.mockResolvedValue({
        swarmUrl: LOCAL_SWARM_URL,
        path: "a/b",
        targetLabel: "ipab://local/a/b",
      });
      m.handleSwarmFsSet.mockResolvedValueOnce({});
      const setRes = await m.backend.fsSet({
        target: "ipab://local/a/b",
        cid: validCid,
      });
      expect(setRes.cid).toBe(validCid);
      expect(setRes.headCid).toBeNull();

      m.handleSwarmFsRm.mockResolvedValueOnce({});
      const rmRes = await m.backend.fsRm({ target: "ipab://local/a/b" });
      expect(rmRes.removedCid).toBeNull();
      expect(rmRes.headCid).toBeNull();

      // fsSearch with neither matches nor items array
      m.handleSwarmSearch.mockResolvedValueOnce({});
      const searchRes = await m.backend.fsSearch({ query: "hello" });
      expect(searchRes.items).toEqual([]);
    });

    it("covers historyList, sessionInspectUnified, sessionNoteHistory, profileGet/Update, configGet, appSet/Rm, bindingSet, templates, and skills fallbacks", async () => {
      const m = createMcpHostMocks();

      // historyList with non-array items, and run without endedAt
      m.handleRunsList.mockReturnValueOnce({ items: null });
      expect((await m.backend.historyList({})).runs).toEqual([]);
      m.handleRunsList.mockReturnValueOnce({
        items: [
          {
            id: "r1",
            appCid: "bafkreiapp",
            argv: [],
            outputCid: null,
            outputPath: null,
            status: "running",
            startedAt: "2026-12-18T00:00:00Z",
            endedAt: null,
          },
        ],
      });
      const histRes = await m.backend.historyList({});
      const runs = histRes.runs as Array<{ finishedAt?: string }>;
      expect(runs[0]?.finishedAt).toBeUndefined();

      // sessionInspectUnified with run defined
      m.inspectUnifiedSession.mockResolvedValueOnce({
        session: { sessionId: "s1" },
        tools: [],
        views: [],
        run: { id: "r1" },
      });
      expect(await m.backend.sessionInspectUnified!("s1")).toMatchObject({
        run: { id: "r1" },
      });

      // sessionNoteHistory with afterSeq
      m.getSessionNoteHistory.mockResolvedValueOnce({ items: [] });
      await m.backend.sessionNoteHistory!({ sessionId: "s1", afterSeq: 2 });
      expect(m.getSessionNoteHistory).toHaveBeenCalledWith("s1", {
        afterSeq: 2,
      });

      // profileGet with empty profile object (fallback chain -> "")
      vi.mocked(swarmModule.accountProfile).mockResolvedValueOnce({} as never);
      const pg = await m.backend.profileGet();
      expect(pg.identityId).toBe("");
      expect(pg.name).toBe("");
      expect(pg.description).toBe("");

      // profileUpdate returning flat object (no nested .profile) with empty fields
      m.handleSwarmGovernance.mockResolvedValueOnce({});
      const pu = await m.backend.profileUpdate({});
      expect(pu.identityId).toBe("");
      expect(pu.name).toBe("");
      expect(pu.description).toBe("");

      // configGet with unknown/missing key returns empty items
      expect(await m.backend.configGet({ key: "state-dir" })).toBeDefined();

      // appSet and appRm with expectedCid
      m.handleSwarmAppsSet.mockResolvedValueOnce({ ok: true });
      await m.backend.appSet({
        name: "demo",
        appRef: "bafkrei1",
        expectedCid: "bafkreiold",
      });
      expect(m.handleSwarmAppsSet).toHaveBeenCalledWith(
        expect.objectContaining({ expect: "bafkreiold" }),
        expect.any(Function),
      );

      m.handleSwarmAppsRm.mockResolvedValueOnce({ ok: true });
      await m.backend.appRm({ name: "demo", expectedCid: "bafkreiold" });
      expect(m.handleSwarmAppsRm).toHaveBeenCalledWith(
        expect.objectContaining({ expect: "bafkreiold" }),
        expect.any(Function),
      );

      // bindingSet when res.appCid is missing -> falls back to appRef
      m.handleSwarmFsSet.mockResolvedValueOnce({});
      const bSet = await m.backend.bindingSet({
        schemaCid: "bafkreisch",
        appRef: "demo-app",
      });
      expect(bSet.appCid).toBe("demo-app");

      // templateList with empty record fields
      vi.mocked(swarmModule.swarmTemplates).mockResolvedValueOnce([
        {} as never,
      ]);
      const tList = await m.backend.templateList({});
      const templates = tList.templates as Array<Record<string, unknown>>;
      expect(templates[0]).toEqual({ name: "", cid: "", schemaCid: null });

      // templateInspect with empty title -> falls back to template param
      vi.mocked(swarmModule.resolveTemplateSelector).mockResolvedValueOnce(
        "bafkreitpl",
      );
      vi.mocked(templatesModule.inspectTemplate).mockResolvedValueOnce({
        title: "",
        templateCid: "bafkreitpl",
        typeCid: "bafkreitype",
        description: "",
        parameters: [],
      } as never);
      vi.mocked(templatePresModule.templateOutputTree).mockResolvedValueOnce({
        entries: [],
        truncated: undefined,
      });
      const tInsp = await m.backend.templateInspect({ template: "my-tpl" });
      expect(tInsp.name).toBe("my-tpl");

      // templateRm when swarmTemplates returns empty -> NOT_FOUND
      vi.mocked(swarmModule.swarmTemplates).mockResolvedValueOnce([]);
      await expect(
        m.backend.templateRm({ name: "missing-tpl" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // skillList with schemaCid (description empty) and without schemaCid (descriptions empty)
      vi.mocked(swarmModule.swarmTypeSkill).mockResolvedValueOnce({
        name: "ts1",
        cid: "bafkrei1",
        schemaCid: "bafkreisch",
        description: "",
      } as never);
      const sl1 = await m.backend.skillList({ schemaCid: "bafkreisch" });
      const skills1 = sl1.skills as Array<Record<string, unknown>>;
      expect(skills1[0]).not.toHaveProperty("description");

      vi.mocked(swarmModule.swarmSkills).mockResolvedValueOnce([
        { name: "gs1", cid: "bafkrei2", description: "" } as never,
      ]);
      vi.mocked(swarmModule.swarmTypeSkills).mockResolvedValueOnce([
        {
          name: "ts2",
          cid: "bafkrei3",
          schemaCid: "bafkreisch2",
          description: "",
        } as never,
      ]);
      const sl2 = await m.backend.skillList({});
      expect(sl2.skills).toHaveLength(2);

      // skillGet matching typed skill, builtin:// skill, and global skill with empty identity
      const validCid =
        "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const fakeBundle = {
        manifest: { title: "", description: "", entry: "SKILL.md" },
        schemaKey: "bafkreisch",
        readFile: () =>
          Promise.resolve(
            (async function* () {
              await Promise.resolve();
              yield new TextEncoder().encode("# Skill");
            })(),
          ),
      };
      vi.mocked(bundleModule.openBundle).mockResolvedValue(fakeBundle as never);

      // 1) global skill with empty identity -> uses found.name, empty title -> uses skillName
      vi.mocked(swarmModule.swarmSkills).mockResolvedValueOnce([
        { name: "my-global", identity: "", cid: validCid } as never,
      ]);
      const sg1 = await m.backend.skillGet({ skill: "my-global" });
      expect(sg1.name).toBe("my-global");

      // 2) typed skill match
      vi.mocked(swarmModule.swarmSkills).mockResolvedValueOnce([]);
      vi.mocked(swarmModule.swarmTypeSkills).mockResolvedValueOnce([
        { name: "my-typed", schemaCid: "bafkreisch", cid: validCid } as never,
      ]);
      const sg2 = await m.backend.skillGet({ skill: "my-typed" });
      expect(sg2.name).toBe("my-typed");

      // 3) builtin:// skill fallback
      vi.mocked(swarmModule.swarmSkills).mockResolvedValueOnce([]);
      vi.mocked(swarmModule.swarmTypeSkills).mockResolvedValueOnce([]);
      vi.mocked(swarmModule.resolveReference).mockResolvedValueOnce({
        cid: validCid,
      } as never);
      const sg3 = await m.backend.skillGet({ skill: "builtin://skill/demo" });
      expect(sg3.name).toBe("builtin://skill/demo");
    });
  },
);
