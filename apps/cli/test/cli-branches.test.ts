import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import { ContentError } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { parse, runCli, type IO } from "../src/cli.js";
import { appSchemaCid } from "../src/space.js";
import { State } from "../src/state.js";
import { record, seedDisplayPin } from "./helpers.js";
import * as builtinsModule from "../src/builtins.js";
import * as doctorModule from "../src/doctor.js";
import * as daemonModule from "../src/daemon.js";
import * as swarmModule from "../src/swarm.js";
import * as skillsModule from "../src/skills.js";
import * as templatePresentation from "../src/template-presentation.js";
import * as getModule from "../src/get.js";
import * as assemblyModule from "../src/assembly.js";
import * as authoringModule from "../src/authoring.js";
import * as publishSourceModule from "../src/publish-source.js";
import * as logsModule from "../src/logs.js";
import * as runtimeModule from "../src/runtime.js";

const VALID_CID = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const VALID_CID_2 =
  "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const SWARM_URL_1 =
  "https://pointer.example/v1/1111111111111111/2222222222222222";
const SWARM_URL_2 =
  "https://pointer.example/v1/1111111111111111/3333333333333333";

function captureIO(
  overrides: Partial<IO> = {},
): IO & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    tty: false,
    outLines,
    errLines,
    out(text) {
      outLines.push(text);
    },
    err(text) {
      errLines.push(text);
    },
    confirm: () => Promise.resolve(false),
    ...overrides,
  };
}

describe("cli parse() branch coverage", { tags: ["unit"] }, () => {
  it("handles swarm pivot help and subcommand dispatch", () => {
    expect(parse(["swarm", "pivot"]).help).toBe(true);
    expect(parse(["swarm", "pivot", "-h"]).help).toBe(true);
    expect(parse(["swarm", "pivot", "--help"]).help).toBe(true);
    const grant = parse(["swarm", "pivot", "grant", "member-key", "--yes"]);
    expect(grant.path).toBe("swarm pivot grant");
    expect(grant.positional).toEqual(["member-key"]);
    expect(grant.options.yes).toBe(true);
  });

  it("rejects invalid register --swarm, mutually exclusive publish flags, and inline apiKey", () => {
    expect(() => parse(["register", "list", "--swarm"])).toThrow(
      "--swarm needs a value",
    );
    expect(() => parse(["register", "list", "--swarm", "--json"])).toThrow(
      "--swarm needs a value",
    );
    expect(() =>
      parse(["register", "list", "--swarm", "a", "--swarm", "b"]),
    ).toThrow("at most once");
    expect(() =>
      parse(["publish", "a/b", "dir", "--expect", VALID_CID, "--snapshot"]),
    ).toThrow("initial-only");
    expect(() =>
      parse(["config", "set", "pointers.apiKey", "secret-inline"]),
    ).toThrow("never pass it");
  });
});

describe("cli runCli() branch coverage", { tags: ["mock"] }, () => {
  let root: string;
  let stateDir: string;

  let mockBuiltinPin: {
    name: string;
    cid: string;
    status: "ready";
    builtin: true;
    metadata: { kind: "bundle" };
  };

  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), "ipab-cli-branches-"));
    stateDir = join(root, "state");
    const storeConfig = join(root, "store.json");
    await writeFile(
      storeConfig,
      JSON.stringify({ backend: "local", dataDir: join(root, "blocks") }),
    );
    vi.stubEnv("TASK_CONTENT_CONFIG", storeConfig);
    const blockBytes = new Uint8Array([1, 2, 3]);
    const blockCid = CID.createV1(
      0x55,
      await sha256.digest(blockBytes),
    ).toString();
    mockBuiltinPin = {
      name: "builtin:sample-bundle",
      cid: blockCid,
      status: "ready",
      builtin: true,
      metadata: { kind: "bundle" },
    };
    vi.spyOn(builtinsModule, "builtinContent").mockResolvedValue({
      pins: [mockBuiltinPin as never],
      blocks: new Map([[blockCid, blockBytes]]),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const run = (
    args: string[],
    ioOverrides: Partial<IO> = {},
    env: NodeJS.ProcessEnv = process.env,
  ) => {
    const io = captureIO(ioOverrides);
    return runCli(["--state-dir", stateDir, ...args], io, env).then((code) => ({
      code,
      out: io.outLines.join("\n"),
      err: io.errLines.join("\n"),
    }));
  };

  it("formats non-JSON doctor output and returns 1 when not ready", async () => {
    vi.spyOn(doctorModule, "doctorDevice").mockResolvedValue({
      ready: false,
      checks: [
        {
          id: "kubo",
          capability: "swarm",
          required: true,
          status: "missing",
          message: "Kubo not installed",
          repairable: true,
          guidance: "Run ipab doctor --fix",
        },
      ],
      repairs: [],
    });
    const res = await run(["doctor"]);
    expect(res.code).toBe(1);
    expect(res.out).toContain("Kubo not installed");
  });

  it("handles non-JSON config reset store.rpc and non-HostError fallback exit code", async () => {
    const res = await run(["config", "reset", "store.rpc"]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain("Removed legacy store.rpc configuration");

    vi.spyOn(doctorModule, "doctorDevice").mockRejectedValue(
      new Error("unexpected plain error"),
    );
    const errRes = await run(["doctor"]);
    expect(errRes.code).toBe(1);
    expect(errRes.err).toContain("unexpected plain error");
  });

  it("covers templates list without alias and templates show with empty description, directories, and empty output", async () => {
    const baseTemplate = {
      name: "templates/starter",
      selector: "starter",
      title: "Starter",
      description: "",
      targetCid: VALID_CID,
      templateCid: VALID_CID,
      definition: {
        schemaVersion: 1,
        kind: "template" as const,
        name: "starter",
        title: "Starter",
        description: "",
        parameters: [],
      },
    };
    vi.spyOn(swarmModule, "swarmTemplates").mockResolvedValue([
      baseTemplate as never,
    ]);
    const listRes = await run(["--swarm", SWARM_URL_1, "templates", "list"]);
    expect(listRes.code).toBe(0);
    expect(listRes.out).toContain("(no local alias)");

    const treeSpy = vi
      .spyOn(templatePresentation, "templateOutputTree")
      .mockResolvedValueOnce({
        entries: [
          { path: "src", kind: "directory" },
          { path: "src/index.ts", kind: "file" },
        ],
        truncated: undefined,
      })
      .mockResolvedValueOnce({
        entries: [],
        truncated: undefined,
      });

    const showDir = await run([
      "--swarm",
      SWARM_URL_1,
      "templates",
      "show",
      "starter",
    ]);
    expect(showDir.code).toBe(0);
    expect(showDir.out).toContain("(No description.)");
    expect(showDir.out).toContain("src/");

    const showEmpty = await run([
      "--swarm",
      SWARM_URL_1,
      "templates",
      "show",
      "starter",
    ]);
    expect(showEmpty.code).toBe(0);
    expect(showEmpty.out).toContain("(no output files)");
    expect(treeSpy).toHaveBeenCalledTimes(2);
  });

  it("resolves named app reference in register set", async () => {
    const schemaCid = appSchemaCid.toString();
    vi.spyOn(swarmModule, "resolveReference").mockResolvedValue({
      cid: VALID_CID_2,
      targetCid: VALID_CID_2,
    });
    vi.spyOn(swarmModule, "setSwarmAssociation").mockResolvedValue({
      schemaCid,
      appCid: VALID_CID_2,
      argv: ["%"],
    });
    const res = await run([
      "register",
      "set",
      schemaCid,
      swarmModule.formatNameReference(SWARM_URL_1, "apps/viewer"),
      "--swarm",
      SWARM_URL_1,
    ]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain(VALID_CID_2);
  });

  it("covers swarm set, swarm use (with flag/env overrides), swarm list override display, and swarm remove", async () => {
    // swarm list with --swarm pointing to unregistered URL when saved default is null
    const listNoDefault = await run(["--swarm", SWARM_URL_2, "swarm", "list"]);
    expect(listNoDefault.code).toBe(0);
    expect(listNoDefault.out).toContain(SWARM_URL_2);
    expect(listNoDefault.out).toContain("(none)");

    const set1 = await run(["swarm", "set", "alpha", SWARM_URL_1]);
    expect(set1.code).toBe(0);

    // swarm list with --swarm pointing to unregistered URL while saved default is an alias
    const listOverride = await run(["--swarm", SWARM_URL_2, "swarm", "list"]);
    expect(listOverride.code).toBe(0);
    expect(listOverride.out).toContain(SWARM_URL_2);
    expect(listOverride.out).toContain("alpha");

    // swarm use normal
    const use1 = await run(["swarm", "use", "alpha"]);
    expect(use1.code).toBe(0);
    expect(use1.out).toContain("Saved current swarm:");

    // swarm use overridden by --swarm flag
    const useFlag = await run([
      "--swarm",
      SWARM_URL_2,
      "swarm",
      "use",
      "alpha",
    ]);
    expect(useFlag.code).toBe(0);
    expect(useFlag.err).toContain("overridden by flag");

    // swarm remove while another swarm exists vs when default becomes null
    await run(["swarm", "set", "beta", SWARM_URL_2]);
    const remBeta = await run(["swarm", "remove", "beta"]);
    expect(remBeta.code).toBe(0);
    const remAlpha = await run(["swarm", "remove", "alpha"]);
    expect(remAlpha.code).toBe(0);
    expect(remAlpha.out).toContain("Removed registration");
  });

  it("covers daemon --json rejection, daemonReady callbacks, non-abort error, and SIGINT abort", async () => {
    const jsonRes = await run(["--json", "daemon"]);
    expect(jsonRes.code).toBe(2);
    expect(jsonRes.err).toContain("--json is not supported for daemon");

    const serveSpy = vi.spyOn(daemonModule, "serveDaemon").mockResolvedValue({
      url: "http://127.0.0.1:9999",
      close: async () => {},
    } as never);

    vi.spyOn(swarmModule, "swarmDaemon").mockImplementationOnce(async (ctx) => {
      await ctx.daemonReady?.(
        () => ({}) as never,
        () => {},
      );
      await ctx.daemonReady?.();
      throw new Error("daemon crashed");
    });
    const crashRes = await run(["daemon"]);
    expect(crashRes.code).toBe(1);
    expect(crashRes.err).toContain("daemon crashed");
    expect(serveSpy).toHaveBeenCalledTimes(2);

    vi.spyOn(swarmModule, "swarmDaemon").mockImplementationOnce(
      (_ctx, signal) => {
        process.emit("SIGINT");
        if (signal.aborted) return Promise.reject(new Error("aborted"));
        return Promise.resolve();
      },
    );
    const sigRes = await run(["daemon"]);
    expect(sigRes.code).toBe(0);
  });

  it("covers skills sync text results, swarm members local.error, swarm export, swarm pivot grant, swarm exclude, and swarm profile", async () => {
    vi.spyOn(skillsModule, "manageSkills").mockResolvedValue({
      swarm: SWARM_URL_1,
      installer: "skills@1.9.1",
      agents: ["github-copilot"],
      dryRun: false,
      items: [],
      orphaned: [],
      results: [
        { name: "s1", agent: "github-copilot", status: "installed" },
        {
          name: "s2",
          agent: "github-copilot",
          status: "failed",
          error: "install boom",
        },
      ],
      ok: false,
    } as never);
    const skillsRes = await run(["--swarm", SWARM_URL_1, "skills", "sync"]);
    expect(skillsRes.code).toBe(1);
    expect(skillsRes.out).toContain("s1 / github-copilot: installed");
    expect(skillsRes.out).toContain(
      "s2 / github-copilot: failed: install boom",
    );

    vi.spyOn(swarmModule, "swarmMembers").mockResolvedValue({
      cache: {
        source: "remote",
        freshness: "fresh",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      local: {
        status: "degraded",
        updatedAt: null,
        verifiedAt: null,
        error: "daemon unavailable",
      },
      members: [],
    } as never);
    const memRes = await run(["--swarm", SWARM_URL_1, "swarm", "members"]);
    expect(memRes.code).toBe(0);
    expect(memRes.err).toContain("daemon unavailable");

    vi.spyOn(swarmModule, "exportRequest").mockResolvedValue("req.json");
    const expRes = await run(["--swarm", SWARM_URL_1, "swarm", "export"]);
    expect(expRes.code).toBe(0);
    expect(expRes.out).toContain("req.json");

    const pivotNoYes = await run([
      "--swarm",
      SWARM_URL_1,
      "swarm",
      "pivot",
      "grant",
      "member1",
    ]);
    expect(pivotNoYes.code).toBe(2);
    expect(pivotNoYes.err).toContain("requires --yes");

    vi.spyOn(swarmModule, "grantPivotAuthority").mockResolvedValue({
      member: "member1",
      configUrl: SWARM_URL_1,
      headId: "head123",
    });
    const pivotYes = await run([
      "--swarm",
      SWARM_URL_1,
      "swarm",
      "pivot",
      "grant",
      "member1",
      "--yes",
    ]);
    expect(pivotYes.code).toBe(0);
    expect(pivotYes.out).toContain("Granted Pivot HEAD authority");

    const exclNoYes = await run([
      "--swarm",
      SWARM_URL_1,
      "swarm",
      "exclude",
      "member1",
    ]);
    expect(exclNoYes.code).toBe(2);
    expect(exclNoYes.err).toContain("--yes required");

    vi.spyOn(swarmModule, "updateProfile").mockResolvedValue({
      addresses: ["/ip4/10.0.0.1/tcp/4001/p2p/Peer1"],
    } as never);
    const profRes = await run([
      "--swarm",
      SWARM_URL_1,
      "swarm",
      "profile",
      "--address",
      "/ip4/10.0.0.1/tcp/4001/p2p/Peer1",
    ]);
    expect(profRes.code).toBe(0);
  });

  it("covers search options (prefix, kind, schema, numeric/non-numeric limit/offset) and swarm status formatting", async () => {
    const searchSpy = vi
      .spyOn(swarmModule, "searchNames")
      .mockResolvedValue({ matches: [] } as never);

    const s1 = await run([
      "--swarm",
      SWARM_URL_1,
      "search",
      "hello",
      "--prefix",
      "apps/",
      "--kind",
      "app",
      "--schema",
      VALID_CID,
      "--limit",
      "10",
      "--offset",
      "5",
    ]);
    expect(s1.code, s1.err).toBe(0);
    expect(searchSpy).toHaveBeenCalledWith(
      expect.anything(),
      "hello",
      [{ cid: SWARM_URL_1, alias: null }],
      {
        prefix: "apps/",
        kind: "app",
        schemaCid: VALID_CID,
        limit: 10,
        offset: 5,
      },
    );

    const s2 = await run([
      "--swarm",
      SWARM_URL_1,
      "search",
      "hello",
      "--offset",
      "abc",
    ]);
    expect(s2.code, s2.err).toBe(0);
    expect(searchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      "hello",
      [{ cid: SWARM_URL_1, alias: null }],
      { offset: Number.NaN },
    );

    const ownerKey = await generateKeyPair();
    vi.spyOn(swarmModule, "inspectSwarmStatus").mockResolvedValue({
      head: { root: VALID_CID, cid: VALID_CID_2 },
      config: {
        owner: ownerKey.publicRaw,
        epoch: 1,
        scopeId: "a".repeat(64),
        headId: "head1",
        name: "Test Swarm",
        description: "",
      },
      cache: {
        source: "remote",
        freshness: "fresh",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      lastWriter: {
        name: "",
        subject: "subj1",
        peerId: null,
        updatedAt: "2026-01-01T00:00:00Z",
      },
      state: { status: "ok", error: "" },
      networking: {
        daemon: {
          status: "running",
          updatedAt: null,
          verifiedAt: null,
          error: null,
        },
        connections: {
          observedAt: null,
          freshness: "stale",
          error: "conn err",
          peers: [],
        },
        pivots: [
          {
            peerId: "PeerP",
            localStatus: null,
            probe: {
              result: "failed",
              freshness: "fresh",
              at: null,
              error: "timeout",
            },
            failures: null,
            retryAt: null,
            connection: { status: "disconnected" },
          },
        ],
      },
    } as never);
    const statusRes = await run(["--swarm", SWARM_URL_1, "swarm", "status"]);
    expect(statusRes.code, statusRes.err).toBe(0);
    expect(statusRes.out).toContain("(profile name unavailable)");
    expect(statusRes.out).toContain("PeerID: unknown");
    expect(statusRes.out).toContain("PeerP probe error: timeout");
  });

  it("covers get on builtin, swarm create options, swarm approve branches, and publish without swarm", async () => {
    const builtins = await builtinsModule.builtinContent();
    const builtinPin = builtins.pins[0]!;
    vi.spyOn(getModule, "getBundle").mockImplementation(async (store, cid) => {
      // Trigger the builtin block lookup path inside get's custom store
      await store.block.get(cid);
      return join(root, "got");
    });
    const getRes = await run(["get", builtinPin.name]);
    expect(getRes.code, getRes.err).toBe(0);

    // swarm create with --service, --resume, no --alias, no saved default
    vi.spyOn(swarmModule, "createSwarm").mockImplementation((ctx) => {
      ctx.state!.registerSwarm(SWARM_URL_1);
      ctx.state!.resetConfig("swarm.default");
      return Promise.resolve(SWARM_URL_1);
    });
    const createRes = await run([
      "swarm",
      "create",
      "--service",
      "https://pointer.example",
      "--resume",
      "a".repeat(43),
    ]);
    expect(createRes.code, createRes.err).toBe(0);
    expect(createRes.err).toContain("Saved current: (none)");

    // swarm approve: mismatched configUrl, non-TTY without --yes, TTY declined (ordinary), TTY accepted (pivot)
    const req = {
      configUrl: SWARM_URL_2,
      member: "member-1",
      role: "ordinary" as const,
    };
    const verSpy = vi
      .spyOn(swarmModule, "verifiedRequest")
      .mockResolvedValue(req as never);
    vi.spyOn(swarmModule, "membershipRequestSummary").mockResolvedValue(
      "Summary",
    );
    vi.spyOn(swarmModule, "approveMembership").mockResolvedValue(SWARM_URL_1);

    const mismatch = await run([
      "--swarm",
      SWARM_URL_1,
      "swarm",
      "approve",
      "req.json",
    ]);
    expect(mismatch.code).toBe(2);
    expect(mismatch.err).toContain("not the selected Swarm");

    verSpy.mockResolvedValue({ ...req, configUrl: SWARM_URL_1 } as never);
    const noTty = await run(
      ["--swarm", SWARM_URL_1, "swarm", "approve", "req.json"],
      { tty: false },
    );
    expect(noTty.code).toBe(1);
    expect(noTty.err).toContain("interactive confirmation");

    const declined = await run(
      ["--swarm", SWARM_URL_1, "swarm", "approve", "req.json"],
      { tty: true, confirm: () => Promise.resolve(false) },
    );
    expect(declined.code).toBe(1);

    const acceptedPivot = await run(
      ["--swarm", SWARM_URL_1, "swarm", "approve", "req.json", "--pivot"],
      { tty: true, confirm: () => Promise.resolve(true) },
    );
    expect(acceptedPivot.code, acceptedPivot.err).toBe(0);

    // publish without selected swarm
    vi.spyOn(publishSourceModule, "publicationSource").mockResolvedValue(
      VALID_CID,
    );
    vi.spyOn(swarmModule, "publish").mockResolvedValue(VALID_CID_2);
    const pubRes = await run(["publish", "docs/readme", VALID_CID]);
    expect(pubRes.code, pubRes.err).toBe(0);
  });

  it("covers bundle inspect on builtin, build --output --no-import without validation, and pin list/show branches", async () => {
    const builtins = await builtinsModule.builtinContent();
    const builtinBundle = builtins.pins.find(
      (p) => p.metadata?.kind === "bundle",
    );
    if (builtinBundle) {
      vi.spyOn(authoringModule, "inspectBundle").mockImplementation(
        async (_source, opts) => {
          // Exercise resolveCid builtin hit
          const { CID } = await import("multiformats/cid");
          await opts?.resolveCid?.(CID.parse(builtinBundle.cid), {});
          return {
            kind: "bundle",
            cid: builtinBundle.cid,
            schemaCid: VALID_CID,
            manifest: {
              title: "Builtin",
              description: "",
              entry: "index.html",
              type: ".bundle-type.yaml",
            },
            type: { contentType: "application/json", schema: {} },
            validation: { storage: "ok", entry: { status: "valid" } },
          } as never;
        },
      );
      const insp = await run(["bundle", "inspect", builtinBundle.name]);
      expect(insp.code, insp.err).toBe(0);
    }

    vi.spyOn(assemblyModule, "assembleBundle").mockResolvedValue({
      cid: VALID_CID,
      schemaCid: VALID_CID_2,
      output: join(root, "out.car"),
    } as never);
    const buildRes = await run([
      "build",
      "--output",
      join(root, "out.car"),
      "--no-import",
    ]);
    expect(buildRes.code, buildRes.err).toBe(0);
    expect(buildRes.out).not.toContain("Entry validation:");

    // pin show on builtin, missing pin, and archived-only pin
    const builtinPin = builtins.pins[0]!;
    const showBuiltin = await run(["pin", "show", builtinPin.name]);
    expect(showBuiltin.code, showBuiltin.err).toBe(0);

    const showMissing = await run(["pin", "show", VALID_CID]);
    expect(showMissing.code).toBe(1);
    expect(showMissing.err).toContain("does not exist");

    // Seed an archived pin and a pin with null cid + error + fixed CID in state
    const state = new State(stateDir, builtins.pins);
    try {
      state.saveContentPin({
        reference: VALID_CID,
        owner: `pin:${VALID_CID}`,
        swarm: null,
        name: null,
        cid: null,
        targetCid: null,
        status: "pending",
        freshness: "missing",
        error: "network error",
      });
      seedDisplayPin(state, "legacy", VALID_CID_2);
    } finally {
      state.close();
    }

    const pinListRes = await run(["pin", "list"]);
    expect(pinListRes.code, pinListRes.err).toBe(0);
    expect(pinListRes.out).toContain("(none)");
    expect(pinListRes.out).toContain("network error");
    expect(pinListRes.out).toContain("fixed CID");

    const showArchived = await run(["pin", "show", VALID_CID_2]);
    expect(showArchived.code, showArchived.err).toBe(0);
    expect(showArchived.out).toContain('"pin": null');
  });

  it("covers history list with ready pins, invalid start time, history show missing log files, history remove by IDs, exec --log guard, and resolveBundleReference fallback", async () => {
    const builtins = await builtinsModule.builtinContent();
    const state = new State(stateDir, builtins.pins);
    const runId1 = "11111111-1111-4111-8111-111111111111";
    const runId2 = "22222222-2222-4222-8222-222222222222";
    try {
      state.saveRun(
        record(runId1, builtins.pins[0]!.cid, {
          outputCid: VALID_CID,
          log: "complete",
        }),
      );
    } finally {
      state.close();
    }

    const listRes = await run(["history", "list"]);
    expect(listRes.code, listRes.err).toBe(0);
    expect(listRes.out).toContain(builtins.pins[0]!.name);

    vi.spyOn(logsModule, "logFiles").mockResolvedValue({
      stdout: null,
      stderr: null,
    });
    const showRes = await run(["history", "show", runId1]);
    expect(showRes.code, showRes.err).toBe(0);
    expect(showRes.out).toContain("Stdout log: unavailable");
    expect(showRes.out).toContain("Stderr log: unavailable");

    const rmCancel = await run(["history", "remove", runId1], {
      tty: true,
      confirm: () => Promise.resolve(false),
    });
    expect(rmCancel.code, rmCancel.err).toBe(1);
    expect(rmCancel.err).toContain("cancelled");

    // Invalid startedAt triggers runDuration error branch
    const state2 = new State(stateDir, builtins.pins);
    try {
      state2.saveRun(
        record(runId2, VALID_CID, {
          startedAt: "not-a-date",
          endedAt: "2026-01-01T00:00:05.000Z",
        }),
      );
    } finally {
      state2.close();
    }
    const badTime = await run(["history", "show", runId2]);
    expect(badTime.code).toBe(1);
    expect(badTime.err).toContain("invalid start time");

    // exec --log when history.enabled=false
    const dagPbCid = CID.createV1(
      0x70,
      await sha256.digest(new Uint8Array([1])),
    ).toString();
    await run(["config", "set", "history.enabled", "false"]);
    const logGuard = await run(["exec", "--log", dagPbCid]);
    expect(logGuard.code).toBe(1);
    expect(logGuard.err).toContain("history.enabled=true");
    await run(["config", "set", "history.enabled", "true"]);

    // resolveBundleReference inside exec: named swarm + preferredSwarm fallback on missing_block
    await run(["swarm", "set", "myteam", SWARM_URL_1]);
    const resRefSpy = vi
      .spyOn(swarmModule, "resolveReference")
      .mockResolvedValueOnce({
        cid: dagPbCid,
        targetCid: dagPbCid,
      })
      .mockResolvedValueOnce({
        cid: VALID_CID_2,
        targetCid: VALID_CID_2,
      })
      .mockRejectedValueOnce(new ContentError("missing_block", "not local"))
      .mockResolvedValueOnce({
        cid: VALID_CID_2,
        targetCid: VALID_CID_2,
      });
    vi.spyOn(runtimeModule, "execute").mockImplementation(
      async (_state, _store, _inv, options) => {
        const ac = new AbortController();
        const r1 = await options.resolveBundleReference!(
          "ipab://myteam/docs/a",
          ac.signal,
          undefined,
        );
        expect(r1.swarm).toBe(SWARM_URL_1);
        const r2 = await options.resolveBundleReference!(
          VALID_CID_2,
          ac.signal,
          "myteam",
        );
        expect(r2.swarm).toBe(SWARM_URL_1);
        return { exitCode: 0 } as never;
      },
    );
    const execRes = await run(["exec", dagPbCid]);
    expect(execRes.code, execRes.err).toBe(0);
    expect(resRefSpy).toHaveBeenCalledTimes(4);
  });
});
