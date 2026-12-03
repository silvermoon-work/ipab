import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
  open,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { doctorDevice, doctorText } from "../src/doctor.js";
import { processIO, runCli } from "../src/cli.js";
import type * as Installer from "../src/kubo-install.js";
import type * as Identities from "../src/identity.js";
import type * as StateStorage from "../src/state-storage.js";
import type * as Release from "../src/kubo-release.js";
import type * as Protection from "@ipab/bundle/pointer/protected-files";
import * as membership from "../src/swarm.js";
import { HostError } from "../src/errors.js";
import { assetName } from "../src/kubo-release.js";
import type * as BundledSkills from "../src/bundled-skills.js";
import { valueCid } from "@ipab/bundle/pointer/scope";

vi.mock("../src/bundled-skills.js", () => ({
  inspectBundledSkills: ports.inspectSkill,
  installBundledSkills: ports.installSkill,
}));

const ports = vi.hoisted(() => ({
  installed: false,
  version: "0.43.2",
  target: "0.43.2",
  provenance: true,
  inspect: vi.fn(),
  install: vi.fn(),
  identity: vi.fn(),
  latest: vi.fn(),
  verify: vi.fn(),
  prepare: vi.fn(),
  running: vi.fn(),
  sameVersion: vi.fn(),
  verifyArchive: vi.fn(),
  inspectSkill: vi.fn<typeof BundledSkills.inspectBundledSkills>(),
  installSkill: vi.fn<typeof BundledSkills.installBundledSkills>(),
}));
vi.mock("../src/kubo-install.js", async (original) => ({
  ...(await original<typeof Installer>()),
  inspectKubo: ports.inspect,
  kuboBinary: ports.install,
  runningManagedNodes: ports.running,
  verifyExistingKuboArchive: ports.verifyArchive,
}));
vi.mock("../src/kubo-release.js", async (original) => ({
  ...(await original<typeof Release>()),
  latestKuboRelease: ports.latest,
  sameVersionKuboArchive: ports.sameVersion,
}));
vi.mock("../src/identity.js", async (original) => ({
  ...(await original<typeof Identities>()),
  accountIdentity: ports.identity,
}));
vi.mock("../src/state-storage.js", async (original) => ({
  ...(await original<typeof StateStorage>()),
  verifyStateStorage: ports.verify,
  prepareStateStorage: ports.prepare,
}));
vi.mock("@ipab/bundle/pointer/protected-files", async (original) => ({
  ...(await original<typeof Protection>()),
  requireAccountOnlyMany: () => Promise.resolve(),
}));
describe("doctor command", { tags: ["mock"] }, () => {
  let root: string, state: string, home: string;
  const confirm =
    vi.fn<(text: string, signal?: AbortSignal) => Promise<boolean>>();
  const diagnostic = vi.fn();
  beforeEach(async () => {
    vi.resetAllMocks();
    ports.inspectSkill.mockResolvedValue({
      status: "not-checked",
      repairable: false,
      message: "No fixture Agents.",
      guidance: "",
    });
    root = resolve(".test-work", `doctor-${randomUUID()}`);
    state = join(root, "state");
    home = join(root, "home");
    await mkdir(home, { recursive: true });
    ports.installed = false;
    ports.version = "0.43.2";
    ports.target = "0.43.2";
    ports.provenance = true;
    ports.inspect.mockImplementation(() =>
      Promise.resolve(
        ports.installed
          ? {
              version: ports.version,
              hash: "verified",
              provenance: ports.provenance,
            }
          : undefined,
      ),
    );
    ports.install.mockImplementation(() => {
      ports.installed = true;
      ports.version = ports.target;
      return Promise.resolve(join(state, "kubo-bin", "ipfs"));
    });
    ports.latest.mockImplementation(() =>
      Promise.resolve({
        version: ports.target,
        digest: "a".repeat(64),
        filename: "official.zip",
        url: "https://github.com/ipfs/kubo/releases/download/v0.43.2/official.zip",
        size: 12,
      }),
    );
    ports.running.mockResolvedValue(false);
    ports.sameVersion.mockImplementation(
      (version: string, selected?: Release.KuboRelease) =>
        Promise.resolve(selected?.version === version ? selected : undefined),
    );
    ports.verifyArchive.mockImplementation(() => {
      ports.provenance = true;
      return Promise.resolve(join(state, "kubo-bin", "ipfs"));
    });
    ports.identity.mockImplementation(async (_env, initialize: boolean) => {
      if (initialize) {
        await mkdir(join(home, ".ipab", "identity"), { recursive: true });
        await writeFile(join(home, ".ipab", "identity", "key.json"), "fixture");
      }
      return { publicKey: "A".repeat(43), privateKey: "NEVER-OUTPUT" };
    });
    ports.prepare.mockImplementation((path: string) => {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "state.sqlite"), "");
      return join(path, "state.sqlite");
    });
    confirm.mockResolvedValue(true);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const options = () => ({
    tty: false,
    confirm,
    diagnostic,
    fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error("offline")),
  });
  async function healthy() {
    ports.prepare(state);
    ports.prepare.mockClear();
    ports.installed = true;
    await mkdir(join(home, ".ipab", "identity"), { recursive: true });
  }
  it("checks bundled Skills without installation and repairs only after consent", async () => {
    await healthy();
    const missing = {
      status: "missing" as const,
      repairable: true,
      message: "IPAB Skill CID -> Agent path; skills@1.9.1",
      guidance: "Run ipab doctor --fix.",
    };
    ports.inspectSkill.mockResolvedValue(missing);
    await doctorDevice(state, { HOME: home }, options());
    expect(ports.installSkill).not.toHaveBeenCalled();
    const denied = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true },
    );
    expect(denied.repairs).toContainEqual(
      expect.objectContaining({ id: "ipab-skill", status: "skipped" }),
    );
    ports.installSkill.mockImplementation(() => {
      ports.inspectSkill.mockResolvedValue({
        ...missing,
        status: "ok",
        repairable: false,
      });
      return Promise.resolve();
    });
    const result = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(result.repairs).toContainEqual(
      expect.objectContaining({ id: "ipab-skill", status: "completed" }),
    );
    expect(ports.installSkill).toHaveBeenCalledTimes(1);
    expect(diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("IPAB Skill CID -> Agent path"),
    );
  });
  it("surfaces Skill inspection and installer failures without claiming readiness", async () => {
    await healthy();
    ports.inspectSkill.mockRejectedValue(new Error("unsafe Agent symlink"));
    const invalid = await doctorDevice(state, { HOME: home }, options());
    expect(invalid.checks).toContainEqual(
      expect.objectContaining({
        id: "ipab-skill",
        status: "invalid",
      }),
    );
    expect(
      invalid.checks.find((item) => item.id === "ipab-skill")?.message,
    ).toContain("unsafe Agent symlink");
    expect(invalid.ready).toBe(false);
    ports.inspectSkill.mockResolvedValue({
      status: "missing",
      repairable: true,
      message: "Bundled IPAB Skill",
      guidance: "",
    });
    ports.installSkill.mockRejectedValue(new Error("installer failed"));
    const failed = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(failed.repairs).toContainEqual(
      expect.objectContaining({ id: "ipab-skill", status: "failed" }),
    );
    expect(failed.ready).toBe(false);
    expect(diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("installer failed"),
    );
  });
  it("renders readiness, actionable guidance and actual repair outcomes", async () => {
    const missing = await doctorDevice(state, { HOME: home }, options());
    expect(doctorText(missing)).toContain("Run ipab doctor --fix.");
    expect(doctorText(missing)).toContain("Not ready");
    const repaired = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(doctorText(repaired)).toContain("COMPLETED");
    expect(doctorText(repaired)).toContain("Local operations are ready");
    ports.inspect.mockRejectedValue(
      new HostError("Invalid archive cache", 1, "KUBO_CACHE_INVALID"),
    );
    const invalid = await doctorDevice(state, { HOME: home }, options());
    expect(doctorText(invalid)).toContain("Not ready");
    expect(doctorText(invalid)).toContain("Invalid archive cache");
  });
  it.each(["schema", "config", "budget"] as const)(
    "preserves an unreadable %s snapshot and reports why diagnosis is blocked",
    async (scenario) => {
      await healthy();
      const file = join(state, "state.sqlite");
      await rm(file);
      const db = new DatabaseSync(file);
      try {
        db.exec("CREATE TABLE config(key,value)");
        if (scenario !== "schema") db.exec("CREATE TABLE swarms(cid,alias)");
        if (scenario === "config")
          db.prepare("INSERT INTO config VALUES(?,?)").run("swarm.default", 1);
      } finally {
        db.close();
      }
      if (scenario === "budget") {
        const handle = await open(file, "r+");
        try {
          await handle.truncate(256 * 1024 * 1024 + 1);
        } finally {
          await handle.close();
        }
      }
      const report = await doctorDevice(state, { HOME: home }, options());
      const check = report.checks.find((item) => item.id === "state");
      expect(check?.status).toBe(scenario === "budget" ? "blocked" : "invalid");
      if (scenario === "budget") expect(check?.message).toContain("256 MiB");
      expect(report.repairs).toEqual([]);
      expect(ports.prepare).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    "repairs state but blocks Kubo-dependent repairs when trusted metadata is unavailable (installed=%s)",
    async (installed) => {
      ports.installed = installed;
      ports.provenance = !installed;
      ports.latest.mockRejectedValue(new Error("metadata offline"));
      ports.sameVersion.mockResolvedValue(undefined);
      const report = await doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix: true, yes: true },
      );
      expect(report.ready).toBe(false);
      expect(report.repairs).toContainEqual(
        expect.objectContaining({ id: "state", status: "completed" }),
      );
      if (installed)
        expect(report.repairs).toContainEqual(
          expect.objectContaining({ id: "identity", status: "skipped" }),
        );
      expect(report.checks.find((item) => item.id === "kubo")?.status).toBe(
        installed ? "not-checked" : "blocked",
      );
      expect(ports.install).not.toHaveBeenCalled();
      expect(ports.identity).not.toHaveBeenCalledWith(
        expect.anything(),
        true,
        true,
      );
    },
  );
  const registryUrl =
    "https://service.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
  const otherRegistryUrl = registryUrl.replace("b".repeat(16), "c".repeat(16));
  async function registerPivotFixture() {
    await healthy();
    const file = join(state, "state.sqlite");
    await rm(file);
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TABLE config(key,value); CREATE TABLE swarms(cid,alias)");
      db.prepare("INSERT INTO swarms VALUES(?,?)").run(registryUrl, "work");
    } finally {
      db.close();
    }
    return file;
  }
  function publicPivotLookup(pivot: unknown, version: 1 | 2 | 3 = 3) {
    const profileId = "d".repeat(16),
      memberId = "e".repeat(16),
      approvalId = "f".repeat(16),
      otherProfileId = "c".repeat(16);
    const member = { publicKey: "owner", profileId };
    const profile = {
      name: "Member",
      addresses: [],
      updatedAt: "2026-12-01T00:00:00Z",
      ...(pivot === undefined ? {} : { pivot }),
    };
    const otherProfile = {
      name: "Other",
      addresses: [],
      updatedAt: "2026-12-01T00:00:00Z",
      pivot: false,
    };
    const config = {
      v: version,
      owner: "owner",
      members:
        version === 1
          ? [member]
          : version === 2
            ? [{ publicKey: "owner", memberId }]
            : [
                {
                  publicKey: "owner",
                  role: pivot === true ? "pivot" : "ordinary",
                  profileId,
                  approvalId: null,
                },
                {
                  publicKey: "member",
                  role: "ordinary",
                  profileId: otherProfileId,
                  approvalId,
                },
              ],
    };
    return vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      expect(init?.method).toBe("GET");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.endsWith(`/${approvalId}`))
        throw new Error(
          "Doctor must not read Approval Variables for Config v3",
        );
      if (url === new URL("/v1/aaaaaaaaaaaaaaaa", registryUrl).href)
        return Response.json({ owner: "owner" });
      const value =
        url === registryUrl
          ? config
          : url.endsWith(`/${memberId}`)
            ? member
            : url.endsWith(`/${profileId}`)
              ? profile
              : url.endsWith(`/${otherProfileId}`)
                ? otherProfile
                : undefined;
      if (value === undefined) throw new Error("Unexpected public lookup");
      return Response.json(value, {
        headers: { etag: `"${await valueCid(value)}"` },
      });
    });
  }
  it.each([
    ["publication-directory", "ok"],
    ["publication-file", "invalid"],
    ["unknown-directory", "invalid"],
  ] as const)(
    "validates %s credential entries while independently checking public Pivot declarations",
    async (kind, expected) => {
      await registerPivotFixture();
      const credentials = join(state, "swarm-credentials");
      await mkdir(credentials);
      const name =
        kind === "unknown-directory"
          ? "unknown"
          : `state-pin-${createHash("sha256").update(registryUrl).digest("hex")}`;
      const path = join(credentials, name);
      if (kind === "publication-file") await writeFile(path, "preserve");
      else {
        await mkdir(path);
        await writeFile(join(path, "operation.sqlite"), "preserve");
      }
      const before = await readdir(root, { recursive: true });
      const report = await doctorDevice(
        state,
        { HOME: home },
        {
          ...options(),
          fetch: publicPivotLookup(false),
        },
      );
      expect(
        report.checks.find((item) => item.id === "swarm-registry")?.status,
      ).toBe(expected);
      expect(
        report.checks.find((item) => item.id === `swarm-pivots:${registryUrl}`)
          ?.status,
      ).toBe("warning");
      expect(report.ready).toBe(expected === "ok");
      expect(await readdir(root, { recursive: true })).toEqual(before);
      expect(
        await readFile(
          kind === "publication-file" ? path : join(path, "operation.sqlite"),
          "utf8",
        ),
      ).toBe("preserve");
      expect(ports.install).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    },
  );
  it.each([undefined, false])(
    "warns non-fatally when no approved member declares Pivot mode (%s), without initializing local resources",
    async (pivot) => {
      const file = await registerPivotFixture();
      const original = await readFile(file);
      const before = await readdir(root, { recursive: true });
      const fetcher = publicPivotLookup(pivot);
      const report = await doctorDevice(
        state,
        { HOME: home },
        {
          ...options(),
          fetch: fetcher,
        },
      );
      expect(report.ready).toBe(true);
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: `swarm-pivots:${registryUrl}`,
          status: "warning",
          capability: "swarm",
          required: false,
          repairable: false,
        }),
      );
      const finding = report.checks.find(
        (item) => item.id === `swarm-pivots:${registryUrl}`,
      );
      expect(finding?.message).toContain("no approved Pivot member");
      expect(finding?.guidance).toContain(
        "ipab --swarm work swarm profile --pivot true",
      );
      expect(doctorText(report)).toContain("ipab daemon");
      expect(doctorText(report)).toContain("WARNING");
      expect(await readFile(file)).toEqual(original);
      expect(await readdir(root, { recursive: true })).toEqual(before);
      expect(ports.identity).toHaveBeenCalledWith(
        expect.anything(),
        false,
        true,
      );
      expect(ports.install).not.toHaveBeenCalled();
      expect(ports.running).not.toHaveBeenCalled();
      expect(report.repairs).toEqual([]);
    },
  );
  it.each([1, 2, 3] as const)(
    "recognizes an explicit Pivot declaration in v%s approved public membership",
    async (version) => {
      await registerPivotFixture();
      const report = await doctorDevice(
        state,
        { HOME: home },
        {
          ...options(),
          fetch: publicPivotLookup(true, version),
        },
      );
      expect(report.ready).toBe(true);
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: `swarm-pivots:${registryUrl}`,
          status: "ok",
        }),
      );
      expect(
        report.checks.find((item) => item.id === `swarm-pivots:${registryUrl}`)
          ?.message,
      ).toContain("availability was not checked");
    },
  );
  it.each(["offline", "invalid"])(
    "reports %s public lookup as not checked, not as absent nodes",
    async (scenario) => {
      await registerPivotFixture();
      const report = await doctorDevice(
        state,
        { HOME: home },
        {
          ...options(),
          ...(scenario === "invalid"
            ? { fetch: publicPivotLookup("true") }
            : {}),
        },
      );
      expect(report.ready).toBe(true);
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: `swarm-pivots:${registryUrl}`,
          status: "not-checked",
        }),
      );
      expect(
        report.checks.find((item) => item.id === `swarm-pivots:${registryUrl}`)
          ?.message,
      ).toContain("does not mean there are no approved Pivot");
      expect(report.checks.some((item) => item.status === "warning")).toBe(
        false,
      );
    },
  );
  it("shares a bounded public lookup budget across registered Swarms without blocking base readiness", async () => {
    await registerPivotFixture();
    const db = new DatabaseSync(join(state, "state.sqlite"));
    try {
      db.prepare("INSERT INTO swarms VALUES(?,?)").run(
        otherRegistryUrl,
        "other",
      );
    } finally {
      db.close();
    }
    const deadline = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(deadline.signal);
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(() => {
        deadline.abort(new Error("diagnostic budget"));
        return new Promise<Response>(() => {});
      });
      const report = await doctorDevice(
        state,
        { HOME: home },
        {
          ...options(),
          fetch: fetcher,
        },
      );
      expect(report.ready).toBe(true);
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: `swarm-pivots:${registryUrl}`,
          status: "not-checked",
        }),
      );
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: `swarm-pivots:${otherRegistryUrl}`,
          status: "not-checked",
        }),
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });
  it.each([
    [[], [], "missing"],
    [[[registryUrl, null]], [], "ok"],
    [
      [[registryUrl, "work"]],
      [["swarm.default", JSON.stringify(registryUrl)]],
      "ok",
    ],
    [[[1, null]], [], "invalid"],
    [[[registryUrl, 1]], [], "invalid"],
    [[[registryUrl.toUpperCase(), null]], [], "invalid"],
    [
      [
        [registryUrl, null],
        [registryUrl, "work"],
      ],
      [],
      "invalid",
    ],
    [
      [
        [registryUrl, "work"],
        [otherRegistryUrl, "work"],
      ],
      [],
      "invalid",
    ],
    [[[registryUrl, "invalid alias"]], [], "invalid"],
    [
      [[registryUrl, null]],
      [["swarm.default", JSON.stringify(otherRegistryUrl)]],
      "invalid",
    ],
  ] as const)(
    "diagnoses registry rows %j without changing the snapshot",
    async (rows, config, expected) => {
      await healthy();
      const file = join(state, "state.sqlite");
      await rm(file);
      const db = new DatabaseSync(file);
      try {
        db.exec(
          "CREATE TABLE config(key,value); CREATE TABLE swarms(cid,alias)",
        );
        for (const [cid, alias] of rows)
          db.prepare("INSERT INTO swarms VALUES(?,?)").run(cid, alias);
        for (const [key, value] of config)
          db.prepare("INSERT INTO config VALUES(?,?)").run(key, value);
      } finally {
        db.close();
      }
      const original = await readFile(file);
      const settings = options();
      const report = await doctorDevice(state, { HOME: home }, settings);
      expect(
        report.checks.find((item) => item.id === "swarm-registry")?.status,
      ).toBe(expected);
      expect(await readFile(file)).toEqual(original);
      expect(report.repairs).toEqual([]);
      expect(ports.install).not.toHaveBeenCalled();
      if (expected !== "ok") expect(settings.fetch).not.toHaveBeenCalled();
    },
  );
  it("blocks an upgrade rather than replacing an invalid official archive cache", async () => {
    await healthy();
    ports.target = "0.43.3";
    const directory = join(state, "kubo-cache");
    await mkdir(directory);
    const file = join(directory, assetName(ports.target));
    await writeFile(file, "corrupt archive");
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(
      report.checks.find((item) => item.id === "kubo-update")?.message,
    ).toContain("cache is invalid");
    expect(ports.install).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe("corrupt archive");
  });
  it("checks saved membership filenames, peer bindings and managed repo/key consistency without starting nodes", async () => {
    await healthy();
    const scope = "a".repeat(64);
    const configUrl =
      "https://service.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
    const peer = "P".repeat(46);
    const credentials = join(state, "swarm-credentials");
    const nodes = join(state, "swarm-nodes");
    const directory = join(nodes, scope);
    const repo = join(directory, "repo");
    await mkdir(credentials);
    await mkdir(repo, { recursive: true });
    const filename = `${createHash("sha256").update(configUrl).digest("hex")}.json`;
    const file = join(credentials, filename);
    await writeFile(file, "{}");
    await writeFile(join(credentials, "unrelated.txt"), "preserve");
    const inspect = vi
      .spyOn(membership, "inspectLocalMembership")
      .mockResolvedValue({
        configUrl,
        scope,
        peer,
      });
    const record = {
      scope,
      peerId: peer,
      api: 51001,
      gateway: 51002,
      swarm: 51003,
      auth: "A".repeat(43),
      epoch: 1,
    };
    const reset = async () => {
      await writeFile(join(directory, "node.json"), JSON.stringify(record));
      await writeFile(
        join(repo, "config"),
        JSON.stringify({ Identity: { PeerID: peer } }),
      );
      await writeFile(join(repo, "version"), "18\n");
      await writeFile(
        join(repo, "swarm.key"),
        `/key/swarm/psk/1.0.0/\n/base16/\n${"a".repeat(64)}\n`,
      );
    };
    const status = async () => {
      const report = await doctorDevice(state, { HOME: home }, options());
      return report.checks.find((item) => item.id === "swarm-registry")?.status;
    };
    try {
      await reset();
      expect(await status()).toBe("missing");
      for (const [file, text] of [
        [
          join(repo, "config"),
          JSON.stringify({ Identity: { PeerID: "different" } }),
        ],
        [join(repo, "config"), "{}"],
        [join(repo, "version"), "19"],
        [join(repo, "swarm.key"), "invalid"],
        [join(repo, "swarm.key"), "a".repeat(129)],
      ]) {
        await writeFile(file!, text!);
        expect(await status()).toBe("invalid");
        await reset();
      }
      await rm(join(repo, "swarm.key"));
      expect(await status()).toBe("invalid");
      await writeFile(
        join(directory, "node.json"),
        JSON.stringify({ ...record, epoch: undefined }),
      );
      expect(await status()).toBe("missing");
      await reset();
      inspect.mockResolvedValue({ configUrl, scope, peer: "different" });
      expect(await status()).toBe("invalid");
      inspect.mockResolvedValue({ configUrl, scope, peer: undefined });
      expect(await status()).toBe("missing");
      inspect.mockResolvedValue({ configUrl: configUrl + "/bad", scope, peer });
      expect(await status()).toBe("invalid");
      inspect.mockResolvedValue({ configUrl, scope, peer });
      const secondUrl = configUrl.replace("b".repeat(16), "c".repeat(16));
      const secondFile = join(
        credentials,
        `${createHash("sha256").update(secondUrl).digest("hex")}.json`,
      );
      await writeFile(secondFile, "{}");
      inspect
        .mockResolvedValueOnce({ configUrl, scope, peer })
        .mockResolvedValueOnce({
          configUrl: secondUrl,
          scope,
          peer: "different",
        });
      expect(await status()).toBe("invalid");
      await rm(secondFile);
      await mkdir(join(nodes, "invalid-scope"));
      expect(await status()).toBe("invalid");
      expect(ports.install).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(await readdir(credentials)).toContain("unrelated.txt");
    } finally {
      inspect.mockRestore();
    }
  });
  it.each(["resolved", "unsafe", "state", "identity", "setup-error"] as const)(
    "rechecks repair safety and reports concurrent %s changes",
    async (scenario) => {
      ports.prepare(state);
      ports.prepare.mockClear();
      if (scenario === "identity") ports.installed = true;
      if (scenario === "state")
        ports.verify
          .mockImplementationOnce(() => {})
          .mockImplementation(() => {
            throw new Error("changed state");
          });
      let first = true;
      ports.inspect.mockImplementation(() => {
        if (first) {
          first = false;
          return Promise.resolve(
            scenario === "identity"
              ? { version: "0.43.2", provenance: true }
              : undefined,
          );
        }
        if (scenario === "resolved")
          return Promise.resolve({ version: "0.43.2", provenance: true });
        if (scenario === "unsafe")
          return Promise.reject(new Error("damaged receipt"));
        return Promise.resolve(undefined);
      });
      if (scenario === "setup-error")
        ports.install.mockRejectedValue(
          new HostError("Safe setup diagnosis", 1, "KUBO_SETUP_FAILED"),
        );
      const report = await doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix: true, yes: true },
      );
      expect(report.repairs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: scenario === "identity" ? "identity" : "kubo",
            status: scenario === "resolved" ? "skipped" : "failed",
          }),
        ]),
      );
      if (scenario !== "setup-error")
        expect(ports.install).not.toHaveBeenCalled();
      else
        expect(diagnostic.mock.calls.flat().join()).toContain(
          "Safe setup diagnosis",
        );
    },
  );
  it("blocks an update when running-node inspection itself fails", async () => {
    await healthy();
    ports.target = "0.43.3";
    ports.running.mockRejectedValue(new Error("private node failure"));
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(false);
    expect(
      report.checks.find((item) => item.id === "kubo-update")?.message,
    ).toContain("cannot be verified");
    expect(JSON.stringify(report)).not.toContain("private node failure");
    expect(ports.install).not.toHaveBeenCalled();
  });
  it("rejects cancellation with a non-Error reason while awaiting authorization", async () => {
    const controller = new AbortController();
    confirm.mockImplementation(() => {
      controller.abort("cancel");
      return new Promise<boolean>(() => {});
    });
    await expect(
      doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix: true, tty: true, signal: controller.signal },
      ),
    ).rejects.toThrow("Doctor cancelled");
    expect(ports.install).not.toHaveBeenCalled();
  });
  it("inspects all missing resources without creating state, locks, cache or HOME credentials", async () => {
    const before = await readdir(root);
    const report = await doctorDevice(state, { HOME: home }, options());
    expect(report.ready).toBe(false);
    expect(report.checks.map((item) => item.id)).toEqual([
      "state",
      "kubo",
      "identity",
      "swarm-registry",
      "kubo-update",
      "ipab-skill",
    ]);
    expect(report.checks.slice(0, 3).map((item) => item.status)).toEqual([
      "missing",
      "missing",
      "missing",
    ]);
    expect(await readdir(root)).toEqual(before);
    expect(await readdir(home)).toEqual([]);
    expect(ports.prepare).not.toHaveBeenCalled();
    expect(ports.install).not.toHaveBeenCalled();
    expect(ports.identity).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
  it("handles malformed public Pivot responses, missing HOME, and explicit signal in doctorDevice", async () => {
    await registerPivotFixture();
    const signal = AbortSignal.timeout(5_000);
    for (const badBody of [
      null,
      [],
      { v: 99, members: [] },
      { v: 2, members: [{ publicKey: "owner", memberId: "1111111111111111" }] },
    ]) {
      const report = await doctorDevice(
        state,
        { USERPROFILE: home },
        {
          ...options(),
          signal,
          fetch: vi.fn<typeof fetch>().mockImplementation((input) => {
            const u = input instanceof Request ? input.url : input.toString();
            if (u === registryUrl)
              return Promise.resolve(Response.json(badBody));
            return Promise.resolve(
              Response.json({
                publicKey: "wrong-key",
                profileId: "2222222222222222",
              }),
            );
          }),
        },
      );
      expect(
        report.checks.find((item) => item.id === `swarm-pivots:${registryUrl}`),
      ).toBeDefined();
    }
    const missingHome = join(root, "does-not-exist-home");
    const r2 = await doctorDevice(state, { HOME: missingHome }, options());
    expect(r2.checks.find((c) => c.id === "identity")?.status).toBe("invalid");
  });
  it.each([false, true])(
    "healthy current components need no prompt, repair or download (fix=%s)",
    async (fix) => {
      await healthy();
      const report = await doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix },
      );
      expect(report.ready).toBe(true);
      expect(report.repairs).toEqual([]);
      expect(confirm).not.toHaveBeenCalled();
      expect(ports.install).not.toHaveBeenCalled();
      expect(ports.prepare).not.toHaveBeenCalled();
      expect(ports.identity).toHaveBeenCalledWith({ HOME: home }, false, true);
    },
  );
  it("reports optional sharing absence without failing local readiness", async () => {
    ports.prepare(state);
    const report = await doctorDevice(state, { HOME: home }, options());
    expect(report.ready).toBe(true);
    expect(report.checks.find((item) => item.id === "identity")?.required).toBe(
      false,
    );
  });
  it("does not claim current updates or install an unverified target after metadata failure", async () => {
    await healthy();
    ports.latest.mockRejectedValue(new Error("private-source-error"));
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(true);
    expect(
      report.checks.find((item) => item.id === "kubo-update")?.status,
    ).toBe("not-checked");
    expect(JSON.stringify(report)).not.toContain("private-source-error");
    expect(ports.install).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
  it("prompts only after inspection, and decline/non-TTY refuses actual repairs", async () => {
    for (const tty of [false, true]) {
      confirm.mockImplementation(() => {
        expect(ports.inspect).toHaveBeenCalled();
        expect(ports.latest).toHaveBeenCalled();
        return Promise.resolve(false);
      });
      const report = await doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix: true, tty },
      );
      expect(report.ready).toBe(false);
      expect(report.repairs.every((item) => item.status === "skipped")).toBe(
        true,
      );
      expect(ports.install).not.toHaveBeenCalled();
      expect(ports.prepare).not.toHaveBeenCalled();
    }
    expect(confirm).toHaveBeenCalledTimes(1);
  });
  it("repairs incrementally, rechecks and reuses the installation for missing identity", async () => {
    ports.prepare(state);
    ports.prepare.mockClear();
    ports.installed = true;
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(true);
    expect(report.repairs).toEqual([
      {
        id: "identity",
        action: "Create missing protected HOME account identity",
        status: "completed",
      },
    ]);
    expect(ports.install).not.toHaveBeenCalled();
    expect(ports.prepare).not.toHaveBeenCalled();
    expect(ports.identity).toHaveBeenCalledWith({ HOME: home }, true, true);
  });
  it("fails installation without creating dependent identity, and reports independent invalid state", async () => {
    ports.install.mockRejectedValue(new Error("private failure"));
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(false);
    expect(report.repairs.find((item) => item.id === "kubo")?.status).toBe(
      "failed",
    );
    expect(ports.identity).not.toHaveBeenCalled();
    ports.verify.mockImplementation(() => {
      throw new Error("invalid");
    });
    ports.inspect.mockRejectedValue(new Error("invalid"));
    const broken = await doctorDevice(state, { HOME: home }, options());
    expect(broken.checks.find((item) => item.id === "state")?.status).toBe(
      "invalid",
    );
    expect(broken.checks.find((item) => item.id === "kubo")?.status).toBe(
      "invalid",
    );
  });
  it("offers compatible updates and blocks upgrades without contacting or stopping nodes", async () => {
    await healthy();
    ports.target = "0.43.3";
    const report = await doctorDevice(state, { HOME: home }, options());
    expect(
      report.checks.find((item) => item.id === "kubo-update")?.status,
    ).toBe("update-available");
    expect(report.ready).toBe(true);
    ports.running.mockResolvedValue(true);
    const blocked = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(
      blocked.checks.find((item) => item.id === "kubo-update")?.status,
    ).toBe("blocked");
    expect(ports.install).not.toHaveBeenCalled();
    ports.running.mockResolvedValue(false);
    const updated = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(updated.repairs[0]?.status).toBe("completed");
    expect(
      updated.checks.find((item) => item.id === "kubo")?.message,
    ).toContain("0.43.3");
  });
  it("preserves failure for a blocked upgrade even after independently creating the missing identity", async () => {
    ports.prepare(state);
    ports.installed = true;
    ports.target = "0.43.3";
    ports.running.mockResolvedValue(true);
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(false);
    expect(report.checks.find((item) => item.id === "identity")?.status).toBe(
      "ok",
    );
    expect(
      report.checks.find((item) => item.id === "kubo-update")?.status,
    ).toBe("blocked");
    expect(report.repairs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "identity", status: "completed" }),
        expect.objectContaining({ id: "kubo-update", status: "skipped" }),
      ]),
    );
    expect(ports.install).not.toHaveBeenCalled();
  });
  it("explicitly blocks dependent identity repair when the installed Kubo provenance is unavailable", async () => {
    ports.inspect.mockResolvedValue({
      version: "0.43.3",
      hash: "local-receipt",
      provenance: false,
    });
    ports.target = "0.43.3";
    ports.latest.mockRejectedValue(new Error("metadata unavailable"));
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(false);
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(report.checks.find((item) => item.id === "identity")?.status).toBe(
      "blocked",
    );
    expect(report.repairs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "state", status: "completed" }),
        expect.objectContaining({ id: "identity", status: "skipped" }),
      ]),
    );
    expect(ports.identity).not.toHaveBeenCalled();
    expect(ports.install).not.toHaveBeenCalled();
    expect(diagnostic.mock.calls.flat().join()).toContain("Repair blocked");
  });
  it("does not offer an upgrade solely for differing SemVer build metadata", async () => {
    await healthy();
    ports.version = "0.43.3+build.1";
    ports.target = "0.43.3+build.2";
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true },
    );
    expect(report.ready).toBe(true);
    expect(
      report.checks.find((item) => item.id === "kubo-update")?.status,
    ).toBe("ok");
    expect(report.repairs).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
    expect(ports.install).not.toHaveBeenCalled();
  });
  it("authorizes concrete same-version archive verification, rechecks it, then creates the dependent identity without reinstalling", async () => {
    ports.prepare(state);
    ports.installed = true;
    ports.provenance = false;
    confirm.mockImplementation(() => {
      expect(ports.verifyArchive).not.toHaveBeenCalled();
      expect(diagnostic.mock.calls.flat().join()).toContain(
        "official Kubo 0.43.2 archive",
      );
      expect(diagnostic.mock.calls.flat().join()).toContain("no reinstall");
      return Promise.resolve(true);
    });
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, tty: true },
    );
    expect(report.ready).toBe(true);
    expect(report.checks.find((item) => item.id === "kubo")?.status).toBe("ok");
    expect(report.repairs.map((item) => [item.id, item.status])).toEqual([
      ["kubo", "completed"],
      ["identity", "completed"],
    ]);
    expect(ports.verifyArchive).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(
      expect.stringMatching(/official Kubo 0\.43\.2 archive.*no reinstall/s),
    );
    expect(ports.identity).toHaveBeenCalledWith({ HOME: home }, true, true);
    expect(ports.install).not.toHaveBeenCalled();
  });
  it("plans latest upgrade separately after current-version verification and never substitutes latest archive for verifying the old executable", async () => {
    await healthy();
    ports.provenance = false;
    ports.target = "0.43.3";
    ports.sameVersion.mockResolvedValue({
      version: "0.43.2",
      filename: "official-old.zip",
      digest: "a".repeat(64),
      url: "https://github.com/ipfs/kubo/releases/download/v0.43.2/official-old.zip",
      size: 12,
    });
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(true);
    expect(ports.verifyArchive).toHaveBeenCalledWith(
      state,
      expect.objectContaining({ version: "0.43.2" }),
      expect.any(Object),
    );
    expect(ports.install).toHaveBeenCalledWith(
      state,
      expect.objectContaining({
        upgrade: true,
        release: expect.objectContaining({ version: "0.43.3" }) as unknown,
      }),
    );
    expect(report.repairs.map((item) => [item.id, item.status])).toEqual([
      ["kubo", "completed"],
      ["kubo-update", "completed"],
    ]);
  });
  it("skips dependent repair and upgrade after a same-version byte-verification failure", async () => {
    ports.prepare(state);
    ports.installed = true;
    ports.provenance = false;
    ports.target = "0.43.3";
    ports.sameVersion.mockResolvedValue({
      version: "0.43.2",
      filename: "official-old.zip",
      digest: "a".repeat(64),
      url: "https://github.com/ipfs/kubo/releases/download/v0.43.2/official-old.zip",
      size: 12,
    });
    ports.verifyArchive.mockRejectedValue(new Error("mismatch"));
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(false);
    expect(report.repairs.map((item) => [item.id, item.status])).toEqual([
      ["kubo", "failed"],
      ["identity", "skipped"],
      ["kubo-update", "skipped"],
    ]);
    expect(ports.identity).not.toHaveBeenCalled();
    expect(ports.install).not.toHaveBeenCalled();
  });
  it("never repairs damaged credentials or exposes key material", async () => {
    await healthy();
    ports.identity.mockRejectedValue(new Error("NEVER-OUTPUT"));
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(false);
    expect(report.checks.find((item) => item.id === "identity")?.status).toBe(
      "invalid",
    );
    expect(report.repairs).toEqual([]);
    expect(JSON.stringify(report)).not.toContain("NEVER-OUTPUT");
  });
  it("reports invalid target cache before prompting and leaves it untouched", async () => {
    ports.prepare(state);
    const cache = join(state, "kubo-cache");
    await mkdir(cache);
    const filename = `kubo_v0.43.2_${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "amd64" : "arm64"}.${process.platform === "win32" ? "zip" : "tar.gz"}`;
    await writeFile(join(cache, filename), "damaged");
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, tty: true },
    );
    expect(report.checks.find((item) => item.id === "kubo")?.status).toBe(
      "blocked",
    );
    expect(report.ready).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(ports.install).not.toHaveBeenCalled();
    expect(await readdir(cache)).toEqual([filename]);
  });
  it("does not initialize sharing with an unverified target when release metadata fails", async () => {
    ports.prepare(state);
    ports.latest.mockRejectedValue(new Error("offline"));
    const report = await doctorDevice(
      state,
      { HOME: home },
      { ...options(), fix: true, yes: true },
    );
    expect(report.ready).toBe(false);
    expect(ports.install).not.toHaveBeenCalled();
    expect(ports.identity).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
  it("cancels a pending repair prompt promptly without invoking repairs", async () => {
    const controller = new AbortController();
    const cancelled = new Error("cancelled");
    confirm.mockImplementation(() => {
      controller.abort(cancelled);
      return new Promise<boolean>(() => {});
    });
    await expect(
      doctorDevice(
        state,
        { HOME: home },
        { ...options(), fix: true, tty: true, signal: controller.signal },
      ),
    ).rejects.toBe(cancelled);
    expect(ports.install).not.toHaveBeenCalled();
  });
  it.each([
    { argv: ["setup"] },
    { argv: ["doctor", "--yes"] },
    { argv: ["doctor", "--scope", "base"] },
    { argv: ["doctor", "--kubo-archive", "fixture.zip"] },
  ])(
    "rejects removed or invalid invocation $argv with exit 2 and no inspection",
    async ({ argv }) => {
      const err = vi.fn();
      expect(
        await runCli(
          argv,
          { tty: false, out: () => {}, err, confirm },
          { HOME: home },
        ),
      ).toBe(2);
      if (argv[0] === "setup")
        expect(err.mock.calls.flat().join()).toContain("doctor");
      expect(ports.inspect).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "cancels on %s and removes signal listeners",
    async (signal, code) => {
      const count = process.listenerCount(signal);
      ports.latest.mockImplementation(() => {
        process.emit(signal);
        return Promise.reject(new Error("interrupted"));
      });
      const out = vi.fn();
      expect(
        await runCli(
          ["--state-dir", state, "doctor", "--fix", "--yes"],
          { tty: false, out, err: () => {}, confirm },
          { HOME: home },
        ),
      ).toBe(code);
      expect(out).not.toHaveBeenCalled();
      expect(ports.install).not.toHaveBeenCalled();
      expect(process.listenerCount(signal)).toBe(count);
    },
  );
  it("writes one stable JSON report and only diagnostics to stderr", async () => {
    await healthy();
    const out = vi.fn(),
      err = vi.fn();
    expect(
      await runCli(
        ["--json", "--state-dir", state, "doctor"],
        { tty: false, out, err, confirm },
        { HOME: home },
      ),
    ).toBe(0);
    expect(out).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toMatchObject({
      ready: true,
      checks: expect.any(Array) as unknown,
      repairs: [],
    });
  });
  it.each([
    [true, 80],
    [true, 12],
    [true, 0],
    [false, 80],
  ] as const)("renders stderr progress on TTY=%s width=%s", (tty, columns) => {
    const original = process,
      write = vi.fn();
    vi.stubGlobal(
      "process",
      new Proxy(original, {
        get(target, property, receiver) {
          if (property === "stderr") return { isTTY: tty, columns, write };
          return Reflect.get(target, property, receiver) as unknown;
        },
      }),
    );
    try {
      processIO.err("Kubo: 1.0/2.0 MiB (50.0%); ETA ~1s", true);
      processIO.err("Verifying checksum...");
      const output = write.mock.calls.map((call) => String(call[0]));
      expect(output[0]?.startsWith("\r\x1b[2K")).toBe(tty);
      expect(output[1]).toBe(`${tty ? "\n" : ""}Verifying checksum...\n`);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
