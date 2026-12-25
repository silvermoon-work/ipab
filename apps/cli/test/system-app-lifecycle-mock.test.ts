import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarReader, CarWriter } from "@ipld/car";
import { CID } from "multiformats/cid";
import {
  HostError,
  HostFailureError,
  type L1HostStatusResponse,
  type WorkbenchClient,
} from "@ipab/host-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appSchema } from "../src/app-definition.js";
import {
  checkDoctorSystemApps,
  formatDoctorSystemAppsText,
} from "../src/cli/doctor-system-apps.js";
import * as content from "../src/kernel-content.js";
import {
  fetchStrictHttpsBytes,
  type FetchLike,
  installSystemApps,
  listSystemAppReceipts,
  loadReleaseManifest,
  readSystemAppReceiptById,
  rollbackSystemApp,
  systemAppCarPath,
  systemAppReceiptPath,
  upgradeSystemApps,
  verifySystemAppCarBytes,
  writeSystemAppReceipt,
  type SystemAppReceipt,
} from "../src/system-app-lifecycle.js";
import {
  DEFAULT_RELEASE_MANIFEST_URL,
  OFFICIAL_RELEASE_DOWNLOAD_PREFIX,
  type SystemAppManifest,
} from "../src/system-app-manifest.js";

vi.mock(import("../src/kernel-content.js"), async (load) => ({
  ...(await load()),
  appInspect: vi.fn(),
  appList: vi.fn(),
  appSet: vi.fn(),
  bindingList: vi.fn(),
  bindingSet: vi.fn(),
  bindingRm: vi.fn(),
  bindingFallbackInspect: vi.fn(),
  bindingFallbackSet: vi.fn(),
  bindingFallbackRm: vi.fn(),
  fsCat: vi.fn(),
  uploadCarWithProbe: vi.fn(),
}));

const A = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const B = "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const SCHEMA = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const SHA = "a".repeat(64);
const RECEIPT_ID = `rcpt_${"a".repeat(24)}`;
const NOW = "2026-04-20T00:00:00.000Z";
const MANIFEST_URL = "https://example.test/release-manifest.json";
const CAR_URL = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}v2.0.0/console.car`;
const schemaRoute = { kind: "schema", schemaCid: SCHEMA } as const;
const fallbackRoute = { kind: "fallback" } as const;
const baseManifest: SystemAppManifest = {
  format: 1,
  name: "console",
  version: "2.0.0",
  kernelAbi: "^1.0.0",
  bindings: [schemaRoute, fallbackRoute],
};

function bytes(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

async function encodeCar(
  roots: CID[],
  blocks: { cid: CID; bytes: Uint8Array }[],
) {
  const { writer, out } = CarWriter.create(roots);
  const write = async () => {
    for (const block of blocks) await writer.put(block);
    await writer.close();
  };
  const collect = async () => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of out) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const [, data] = await Promise.all([write(), collect()]);
  return data;
}

function provenAddition(
  binding: SystemAppManifest["bindings"][number],
  target: string,
) {
  return {
    binding,
    route: content.formatRouteKey(binding),
    before: null,
    expected: null,
    target,
    action: "create",
    outcome: "applied",
    observedAfter: target,
    provenNullToTarget: true,
  } as const;
}

function makeReceipt(
  overrides: Partial<SystemAppReceipt> = {},
): SystemAppReceipt {
  return {
    format: 3,
    receiptId: RECEIPT_ID,
    operation: "upgrade",
    status: "completed",
    workbenchScope: "workbench:device:state",
    name: "console",
    createdAt: NOW,
    updatedAt: NOW,
    manifestSource: MANIFEST_URL,
    from: {
      cid: A,
      version: "1.0.0",
      sha256: null,
      carPath: null,
      manifest: null,
    },
    to: {
      cid: B,
      version: "2.0.0",
      sha256: null,
      carPath: null,
      manifest: null,
    },
    beforeHead: A,
    afterRegistrationHead: B,
    afterHead: B,
    registrationOutcome: "applied",
    bindingsPolicy: "applied",
    bindingTransitions: [],
    ...overrides,
  };
}

function releaseEntry(overrides: Record<string, unknown> = {}) {
  return {
    version: baseManifest.version,
    cid: B,
    sha256: SHA,
    url: CAR_URL,
    kernelAbi: baseManifest.kernelAbi,
    bindings: baseManifest.bindings,
    ...overrides,
  };
}

function makeFetch(
  apps: Record<string, readonly ReturnType<typeof releaseEntry>[]> = {
    console: [releaseEntry()],
  },
  car?: Uint8Array,
) {
  return vi.fn<FetchLike>((input) => {
    if (
      String(input) === MANIFEST_URL ||
      String(input) === DEFAULT_RELEASE_MANIFEST_URL
    ) {
      return Promise.resolve(Response.json({ format: 1, apps }));
    }
    if (String(input) === CAR_URL && car)
      return Promise.resolve(new Response(Uint8Array.from(car)));
    return Promise.reject(new Error(`Unexpected fetch: ${String(input)}`));
  });
}

async function buildCar(manifest: SystemAppManifest | null) {
  const tree = new Map([
    [
      ".bundle.yaml",
      bytes(
        JSON.stringify({
          title: "Test System App",
          entry: "app.json",
          type: ".bundle-type.yaml",
        }),
      ),
    ],
    [".bundle-type.yaml", bytes(JSON.stringify(appSchema))],
    [
      "app.json",
      bytes(
        JSON.stringify({
          name: manifest?.name ?? "console",
          version: manifest?.version ?? "1.0.0",
          entry: "resources/app.cjs",
        }),
      ),
    ],
    ["resources/app.cjs", bytes("module.exports = {};")],
  ]);
  if (manifest)
    tree.set("resources/system-app.json", bytes(JSON.stringify(manifest)));
  const car = await encodeBundleCar(memoryTree(tree));
  const chunks: Uint8Array[] = [];
  try {
    for await (const chunk of streamChunks(car.stream)) chunks.push(chunk);
  } finally {
    await car.close();
  }
  const data = Buffer.concat(chunks);
  return {
    cid: car.cid.toString(),
    sha256: createHash("sha256").update(data).digest("hex"),
    data,
  };
}

function status(
  stateDir: string,
  overrides: Partial<L1HostStatusResponse> = {},
): L1HostStatusResponse {
  return {
    stateDir,
    stateHash: "state",
    endpoint: "fixture",
    workbenchRunId: "run",
    deviceId: "device",
    l1ApiVersion: "1.0.0",
    kernel: {
      headCid: A,
      cursor: "1",
      abiVersion: "1.0.0",
      implementation: { name: "test-kernel", version: "1.0.0" },
      deviceId: "device",
    },
    watchdog: {
      state: "healthy",
      stateDir,
      endpoint: null,
      pid: null,
      info: null,
      restartCount: 0,
      shutdownFence: false,
    },
    trustUnavailable: false,
    shutdownFence: false,
    gateway: {
      enabled: false,
      state: "disabled",
      reason: null,
      listening: false,
    },
    ...overrides,
  };
}

function fakeHost(stateDir: string) {
  const apps = new Map<string, string>();
  const bindings = new Map<string, string>();
  const hostStatus = vi
    .fn<WorkbenchClient["hostStatus"]>()
    .mockResolvedValue(status(stateDir));
  const trustEvaluate = vi
    .fn<WorkbenchClient["trustEvaluate"]>()
    .mockResolvedValue({ trusted: true, epoch: "1", barrier: "AA" });
  const downloadFile = vi.fn<WorkbenchClient["downloadFile"]>();
  const downloadCar = vi.fn<WorkbenchClient["downloadCar"]>();
  const probe = vi
    .fn<WorkbenchClient["content"]["probe"]>()
    .mockResolvedValue({ states: ["complete"], protectedUntil: NOW });
  const snapshot = vi
    .fn<WorkbenchClient["content"]["snapshot"]>()
    .mockResolvedValue({ headCid: A, cursor: "1" });
  const client = {
    hostStatus,
    trustEvaluate,
    downloadFile,
    downloadCar,
    content: { probe, snapshot },
  } as unknown as WorkbenchClient;
  function app(name: string, cid: string): content.KernelAppDetail {
    return {
      name,
      path: `/ipab/apps/${name}`,
      cid,
      kind: "bundle",
      title: null,
      description: null,
      tid: null,
      manifest: null,
      discovery: null,
      discoveryStatus: "missing",
      discoveryError: null,
    };
  }
  function change(path: string, cid: string) {
    return {
      path,
      cid,
      headCid: B,
      previousHead: A,
      cursor: "2",
      upload: null,
    };
  }
  function remove(path: string) {
    return { path, headCid: B, previousHead: A, cursor: "2" };
  }
  vi.mocked(content.appList).mockImplementation(() =>
    Promise.resolve([...apps].map(([name, cid]) => app(name, cid))),
  );
  vi.mocked(content.appInspect).mockImplementation((_client, name) => {
    const cid = apps.get(name);
    if (!cid)
      return Promise.reject(new HostError("Not registered", 1, "NOT_FOUND"));
    return Promise.resolve(app(name, cid));
  });
  vi.mocked(content.appSet).mockImplementation((_client, name, cid) => {
    apps.set(name, cid);
    return Promise.resolve(change(`/ipab/apps/${name}`, cid));
  });
  vi.mocked(content.bindingList).mockImplementation(() =>
    Promise.resolve(
      [...bindings]
        .filter(([key]) => key !== "fallback")
        .map(([schemaCid, appCid]) => ({
          schemaCid,
          appCid,
          kind: "bundle",
          path: `/binding/${schemaCid}`,
        })),
    ),
  );
  vi.mocked(content.bindingFallbackInspect).mockImplementation(() => {
    const appCid = bindings.get("fallback");
    if (!appCid)
      return Promise.reject(new HostError("No fallback", 1, "NOT_FOUND"));
    return Promise.resolve({
      appCid,
      routeKey: { kind: "fallback" },
      path: content.KERNEL_OPEN_FALLBACK_PATH,
      kind: "bundle",
    });
  });
  vi.mocked(content.bindingSet).mockImplementation((_client, schema, cid) => {
    bindings.set(schema, cid);
    return Promise.resolve(change(`/binding/${schema}`, cid));
  });
  vi.mocked(content.bindingFallbackSet).mockImplementation((_client, cid) => {
    bindings.set("fallback", cid);
    return Promise.resolve(change("/fallback", cid));
  });
  vi.mocked(content.bindingRm).mockImplementation((_client, schema) => {
    bindings.delete(schema);
    return Promise.resolve(remove(`/binding/${schema}`));
  });
  vi.mocked(content.bindingFallbackRm).mockImplementation(() => {
    bindings.delete("fallback");
    return Promise.resolve(remove("/fallback"));
  });
  vi.mocked(content.fsCat).mockRejectedValue(
    new HostError("No embedded metadata", 1, "NOT_FOUND"),
  );
  vi.mocked(content.uploadCarWithProbe).mockImplementation((_client, cid) =>
    Promise.resolve({
      cid: cid.toString(),
      protectedUntil: NOW,
      uploadedBlocks: 1,
      totalBlocks: 1,
      skippedComplete: 0,
    }),
  );
  return {
    apps,
    bindings,
    client,
    hostStatus,
    trustEvaluate,
    downloadFile,
    downloadCar,
    probe,
    snapshot,
  };
}

let stateDir: string;

beforeEach(async () => {
  vi.resetAllMocks();
  stateDir = await mkdtemp(resolve(".system-app-test-"));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

describe("system app Host lifecycle", { tags: ["mock"] }, () => {
  const signal = new AbortController().signal;
  const installOptions = {
    names: ["console"],
    manifestUrl: MANIFEST_URL,
    signal,
  };
  const rollbackOptions = { name: "console", receipt: RECEIPT_ID, signal };

  it.each([
    [{ applyBindings: true, noBindings: true }, /both --apply-bindings/],
    [{ names: ["console"], all: true }, /both app name/],
    [{ names: [] }, /Specify an app name/],
    [{ names: [], all: true, version: "*" }, /--all with --version/],
    [{ check: true }, /--check is only supported/],
  ])(
    "rejects conflicting install options before reading Host status: %j",
    async (options, error) => {
      const host = fakeHost(stateDir);
      await expect(
        installSystemApps(host.client, stateDir, {
          ...installOptions,
          ...options,
        }),
      ).rejects.toThrow(error);
      expect(host.hostStatus).not.toHaveBeenCalled();
    },
  );

  it("checks only releases of installed apps for --all upgrade and reports an empty intersection", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("other", A);
    const fetchImpl = makeFetch();
    const options = {
      all: true,
      check: true,
      manifestUrl: MANIFEST_URL,
      signal,
    };
    const deps = { fetchImpl };
    await expect(
      upgradeSystemApps(host.client, stateDir, options, deps),
    ).resolves.toMatchObject({ items: [] });
    host.apps.set("console", A);
    const receipt = makeReceipt({
      to: { ...makeReceipt().to, cid: A, version: "1.0.0", sha256: SHA },
    });
    await writeSystemAppReceipt(stateDir, receipt);
    const unavailable = vi
      .fn<WorkbenchClient["trustEvaluate"]>()
      .mockRejectedValue("offline trust authority");
    host.trustEvaluate.mockImplementation((input) => {
      if (input.appCid === B) return unavailable(input);
      return Promise.resolve({ trusted: false, epoch: "1", barrier: "AA" });
    });
    const checked = await upgradeSystemApps(
      host.client,
      stateDir,
      options,
      deps,
    );
    expect(checked.items).toMatchObject([
      {
        name: "console",
        status: "check",
        previousVersion: "1.0.0",
        previousSha256: SHA,
        observedCid: A,
        previousTrust: { trusted: false },
        trust: { status: "unavailable", reason: "offline trust authority" },
      },
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      MANIFEST_URL,
      MANIFEST_URL,
    ]);
    expect(content.appSet).not.toHaveBeenCalled();
    expect(host.trustEvaluate).toHaveBeenCalledWith({ appCid: A }, { signal });
  });

  it("refuses unknown, uninstalled and already occupied releases before downloading any CAR", async () => {
    const host = fakeHost(stateDir);
    const fetchImpl = makeFetch();
    const deps = { fetchImpl };
    await expect(
      installSystemApps(
        host.client,
        stateDir,
        { ...installOptions, names: ["unknown"] },
        deps,
      ),
    ).rejects.toThrow(/not present/);
    await expect(
      upgradeSystemApps(host.client, stateDir, installOptions, deps),
    ).rejects.toThrow(/not installed/);
    host.apps.set("console", A);
    await expect(
      installSystemApps(host.client, stateDir, installOptions, deps),
    ).rejects.toThrow(/already registered with a different CID/);
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        from: { ...makeReceipt().from, version: "2.0.0" },
      }),
    );
    await expect(
      upgradeSystemApps(host.client, stateDir, installOptions, deps),
    ).rejects.toThrow(/same-version substitution/);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(
      Array<string>(4).fill(MANIFEST_URL),
    );
    expect(content.appSet).not.toHaveBeenCalled();
  });

  it("rejects competing catalog routes across a batch, but allows a read-only no-bindings plan", async () => {
    const host = fakeHost(stateDir);
    const fetchImpl = makeFetch({
      console: [releaseEntry()],
      other: [releaseEntry({ cid: A })],
    });
    const options = {
      all: true,
      manifestUrl: MANIFEST_URL,
      signal,
      dryRun: true,
    };
    await expect(
      installSystemApps(host.client, stateDir, options, { fetchImpl }),
    ).rejects.toThrow(/Batch route conflict.*console.*other/);
    const plan = await installSystemApps(
      host.client,
      stateDir,
      { ...options, noBindings: true },
      { fetchImpl },
    );
    expect(plan.items.map((item) => item.name)).toEqual(["console", "other"]);
    expect(
      plan.items
        .flatMap((item) => item.bindingsPlan)
        .every((binding) => !binding.willApply),
    ).toBe(true);
    expect(content.appSet).not.toHaveBeenCalled();
  });

  it("leaves same CID untouched, reports live fallback drift, and can repair binding-only changes", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("console", B);
    host.bindings.set("fallback", A);
    host.bindings.set(SCHEMA, B);
    const receipt = makeReceipt({ to: { ...makeReceipt().to, sha256: SHA } });
    await writeSystemAppReceipt(stateDir, receipt);
    const fetchImpl = makeFetch();
    const result = await installSystemApps(
      host.client,
      stateDir,
      installOptions,
      { fetchImpl },
    );
    expect(result.items).toMatchObject([
      {
        status: "up-to-date",
        receiptId: RECEIPT_ID,
        previousSha256: SHA,
      },
    ]);
    expect(
      result.items[0]?.effectiveRoutes.find(
        ({ route }) => route === "fallback",
      ),
    ).toMatchObject({ effectiveAppCid: A, matchesRegistered: false });
    const confirmBindings = vi.fn().mockResolvedValue(true);
    const old = await buildCar(null);
    host.downloadCar.mockResolvedValue({
      rootCid: B,
      nodeCid: B,
      stream: Readable.from([old.data]),
    });
    const repaired = await installSystemApps(
      host.client,
      stateDir,
      { ...installOptions, forceBindings: true },
      {
        fetchImpl,
        interactive: true,
        confirmBindings,
      },
    );
    expect(confirmBindings).toHaveBeenCalledWith(
      expect.stringContaining(A),
      signal,
    );
    expect(content.bindingFallbackSet).toHaveBeenCalledWith(host.client, B, {
      expect: A,
      signal,
    });
    expect(repaired.items).toMatchObject([
      { status: "applied", observedCid: B },
    ]);
    expect(
      repaired.items[0]?.effectiveRoutes.find(
        ({ route }) => route === "fallback",
      ),
    ).toMatchObject({ matchesRegistered: true });
    expect(await listSystemAppReceipts(stateDir)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          registrationOutcome: "unchanged",
          status: "completed",
        }),
      ]),
    );
    expect(content.appSet).not.toHaveBeenCalled();
    expect(content.uploadCarWithProbe).not.toHaveBeenCalled();
  });

  it("persists intent before registration and records a registration CAS failure without touching bindings", async () => {
    const host = fakeHost(stateDir);
    const car = await buildCar(baseManifest);
    const fetchImpl = makeFetch(
      { console: [releaseEntry({ cid: car.cid, sha256: car.sha256 })] },
      car.data,
    );
    const conflict = new HostError("Concurrent registration", 3, "CONFLICT");
    vi.mocked(content.appSet).mockImplementationOnce(async () => {
      expect(await listSystemAppReceipts(stateDir)).toMatchObject([
        { status: "intent", registrationOutcome: "pending" },
      ]);
      throw conflict;
    });
    await expect(
      installSystemApps(
        host.client,
        stateDir,
        {
          names: ["console"],
          applyBindings: true,
          signal,
        },
        { fetchImpl, now: () => new Date(NOW) },
      ),
    ).rejects.toBe(conflict);
    expect(await listSystemAppReceipts(stateDir)).toMatchObject([
      {
        status: "failed",
        registrationOutcome: "conflict",
        to: { cid: car.cid },
      },
    ]);
    expect(content.appSet).toHaveBeenCalledWith(
      host.client,
      "console",
      car.cid,
      { replace: false, signal },
    );
    expect(content.bindingSet).not.toHaveBeenCalled();
  });

  it("retains the old export, applies the upgrade CAS, and preserves partial per-binding outcomes", async () => {
    const host = fakeHost(stateDir);
    const old = await buildCar({ ...baseManifest, version: "1.0.0" });
    const target = await buildCar(baseManifest);
    host.apps.set("console", old.cid);
    host.bindings.set("fallback", old.cid);
    host.downloadCar.mockResolvedValue({
      rootCid: old.cid,
      nodeCid: old.cid,
      stream: Readable.from([
        old.data.subarray(0, 10),
        Uint8Array.from(old.data.subarray(10)),
      ]),
    });
    vi.mocked(content.bindingSet).mockImplementationOnce(() => {
      host.bindings.set(SCHEMA, A);
      return Promise.reject(new HostError("Binding changed", 3, "CONFLICT"));
    });
    vi.mocked(content.bindingFallbackSet).mockRejectedValueOnce(
      "route write unavailable",
    );
    const fetchImpl = makeFetch(
      { console: [releaseEntry({ cid: target.cid, sha256: target.sha256 })] },
      target.data,
    );
    const result = await upgradeSystemApps(
      host.client,
      stateDir,
      { ...installOptions, yes: true },
      { fetchImpl },
    );
    expect(result.items).toMatchObject([
      {
        status: "partial",
        observedCid: target.cid,
        bindingsApplied: [
          { outcome: "conflict", observedAppCid: A },
          {
            outcome: "failed",
            reason: "route write unavailable",
            observedAppCid: old.cid,
          },
        ],
      },
    ]);
    expect(await listSystemAppReceipts(stateDir)).toMatchObject([
      {
        status: "partial",
        bindingsPolicy: "partial",
        from: {
          cid: old.cid,
          version: "1.0.0",
          sha256: old.sha256,
          carPath: systemAppCarPath(stateDir, old.sha256),
        },
      },
    ]);
    expect(host.downloadCar).toHaveBeenCalledWith({
      target: { root: old.cid, path: "/" },
      signal,
    });
    expect(content.appSet).toHaveBeenCalledWith(
      host.client,
      "console",
      target.cid,
      { expect: old.cid, signal },
    );
  });

  it("rejects rollback without a valid local receipt, scope, name, previous version or registration CAS match", async () => {
    const host = fakeHost(stateDir);
    await expect(
      rollbackSystemApp(host.client, stateDir, {
        ...rollbackOptions,
        cleanupAddedBindings: true,
        keepAddedBindings: true,
      }),
    ).rejects.toThrow(/both --cleanup/);
    await expect(
      rollbackSystemApp(host.client, stateDir, {
        ...rollbackOptions,
        applyBindings: true,
        noBindings: true,
      }),
    ).rejects.toThrow(/both --apply/);
    await expect(
      rollbackSystemApp(host.client, stateDir, rollbackOptions),
    ).rejects.toThrow(/not found locally/);
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({ workbenchScope: "workbench:device:elsewhere" }),
    );
    await expect(
      rollbackSystemApp(host.client, stateDir, rollbackOptions),
    ).rejects.toThrow(/belongs to a different device or workbench state/);
    await writeSystemAppReceipt(stateDir, makeReceipt({ name: "other" }));
    await expect(
      rollbackSystemApp(host.client, stateDir, rollbackOptions),
    ).rejects.toThrow(/belongs to app "other"/);
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({ from: { ...makeReceipt().from, cid: null } }),
    );
    await expect(
      rollbackSystemApp(host.client, stateDir, rollbackOptions),
    ).rejects.toThrow(/no previous version/);
    await writeSystemAppReceipt(stateDir, makeReceipt());
    await expect(
      rollbackSystemApp(host.client, stateDir, rollbackOptions),
    ).rejects.toThrow(/not registered/);
    expect(content.appSet).not.toHaveBeenCalled();
  });

  it("probes offline content if the old CAR is absent and refuses missing or incompatible targets", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("console", B);
    const from = {
      ...makeReceipt().from,
      carPath: join(stateDir, "missing.car"),
      version: null,
    };
    await writeSystemAppReceipt(stateDir, makeReceipt({ from }));
    host.probe.mockResolvedValueOnce({
      states: ["missing"],
      protectedUntil: NOW,
    });
    await expect(
      rollbackSystemApp(host.client, stateDir, {
        ...rollbackOptions,
        dryRun: true,
      }),
    ).rejects.toThrow(/retained CAR is missing/);
    expect(host.probe).toHaveBeenCalledWith({ cids: [A] }, { signal });
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        from: { ...from, manifest: { ...baseManifest, kernelAbi: "^2.0.0" } },
      }),
    );
    await expect(
      rollbackSystemApp(host.client, stateDir, rollbackOptions),
    ).rejects.toThrow(/incompatible with current Host/);
    expect(content.appSet).not.toHaveBeenCalled();
  });

  it("plans and separately confirms cleanup of proven additions via expected-CID deletes", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("console", B);
    host.bindings.set(SCHEMA, B);
    host.bindings.set("fallback", B);
    const car = await buildCar({
      ...baseManifest,
      version: "1.0.0",
      bindings: [],
    });
    const carPath = join(stateDir, "old.car");
    await writeFile(carPath, car.data);
    const from = { ...makeReceipt().from, cid: car.cid, carPath };
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        from,
        to: { ...makeReceipt().to, manifest: baseManifest },
        bindingTransitions: [schemaRoute, fallbackRoute].map((binding) => ({
          binding,
          route: content.formatRouteKey(binding),
          before: null,
          expected: null,
          target: B,
          action: "create",
          outcome: "applied",
          observedAfter: B,
          provenNullToTarget: true,
        })),
      }),
    );
    const dry = await rollbackSystemApp(host.client, stateDir, {
      ...rollbackOptions,
      dryRun: true,
    });
    expect(dry.items).toMatchObject([
      {
        status: "dry-run",
        targetCid: car.cid,
        observedCid: B,
        sha256: car.sha256,
      },
    ]);
    expect(dry.items[0]?.bindingsPlan).toEqual([
      expect.objectContaining({
        action: "cleanup-added",
        requiresSeparateCleanupConfirm: true,
        willApply: false,
      }),
      expect.objectContaining({
        action: "cleanup-added",
        requiresSeparateCleanupConfirm: true,
        willApply: false,
      }),
    ]);
    expect(content.appSet).not.toHaveBeenCalled();
    host.downloadCar.mockResolvedValue({
      rootCid: B,
      nodeCid: B,
      stream: Readable.from([bytes("current unmanifested CAR")]),
    });
    const confirmCleanupAddedBindings = vi.fn().mockResolvedValue(true);
    const rolledBack = await rollbackSystemApp(
      host.client,
      stateDir,
      rollbackOptions,
      { interactive: true, confirmCleanupAddedBindings },
    );
    expect(confirmCleanupAddedBindings).toHaveBeenCalledWith(
      expect.stringContaining("fallback"),
      signal,
    );
    expect(content.bindingRm).toHaveBeenCalledWith(host.client, SCHEMA, {
      expect: B,
      signal,
    });
    expect(content.bindingFallbackRm).toHaveBeenCalledWith(host.client, {
      expect: B,
      signal,
    });
    expect(content.appSet).toHaveBeenCalledWith(
      host.client,
      "console",
      car.cid,
      { expect: B, signal },
    );
    expect(
      rolledBack.items[0]?.bindingsApplied.map((binding) => binding.outcome),
    ).toEqual(["applied", "applied"]);
  });

  describe("input boundaries", () => {
    it("uses only the chosen manifest source and enforces the local file size limit", async () => {
      const filename = join(stateDir, "catalog.json");
      const fetchImpl = makeFetch();
      await writeFile(
        filename,
        JSON.stringify({ format: 1, apps: { console: [releaseEntry()] } }),
      );
      await expect(
        loadReleaseManifest(
          { manifestFile: filename, manifestUrl: MANIFEST_URL },
          { fetchImpl },
        ),
      ).rejects.toThrow(/both --manifest-url/);
      await expect(
        loadReleaseManifest(
          { manifestFile: filename },
          { fetchImpl, maxManifestBytes: 10 },
        ),
      ).rejects.toThrow(/maximum allowed size/);
      await expect(
        loadReleaseManifest({ manifestFile: filename }, { fetchImpl }),
      ).resolves.toMatchObject({
        source: filename,
        isOfficial: false,
        manifest: { format: 1 },
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it.each([
      [
        () => Promise.resolve(new Response(null, { status: 307 })),
        /missing Location/,
      ],
      [
        () =>
          Promise.resolve(
            new Response(null, { status: 302, headers: { location: "/next" } }),
          ),
        /Too many redirects/,
      ],
      [() => Promise.resolve(new Response(null, { status: 503 })), /503/],
      [
        () =>
          Promise.resolve(
            new Response("short", { headers: { "content-length": "500" } }),
          ),
        /maximum allowed size/,
      ],
      [
        () =>
          vi.fn<() => Promise<Response>>().mockRejectedValue("socket closed")(),
        /socket closed/,
      ],
      [() => Promise.reject(new Error("transport failed")), /transport failed/],
    ])(
      "rejects unsuccessful or oversized manifest responses (%#)",
      async (response, error) => {
        const fetchImpl = vi.fn(response);
        await expect(
          fetchStrictHttpsBytes(MANIFEST_URL, {
            fetchImpl,
            allowedHosts: null,
            timeoutMs: 1000,
            maxBytes: 10,
            label: "catalog",
          }),
        ).rejects.toThrow(error);
      },
    );

    it("handles body-less fetch responses and rejects oversized array-buffer fallbacks", async () => {
      const opts = {
        allowedHosts: null,
        timeoutMs: 1000,
        maxBytes: 3,
        label: "catalog",
      };
      await expect(
        fetchStrictHttpsBytes(MANIFEST_URL, {
          ...opts,
          fetchImpl: () => Promise.resolve(new Response(null, { status: 204 })),
        }),
      ).resolves.toEqual(new Uint8Array());
      const response = new Response(null);
      vi.spyOn(response, "arrayBuffer").mockResolvedValue(
        bytes("too large").buffer,
      );
      await expect(
        fetchStrictHttpsBytes(MANIFEST_URL, {
          ...opts,
          fetchImpl: () => Promise.resolve(response),
        }),
      ).rejects.toThrow(/maximum allowed size/);
    });

    it("rejects content with an unexpected root, missing app metadata or mismatched release identity", async () => {
      const car = await buildCar(baseManifest);
      await expect(
        verifySystemAppCarBytes("console", car.data, { cid: A }),
      ).rejects.toThrow(/root CID mismatch/);
      await expect(
        verifySystemAppCarBytes("other", car.data, { cid: car.cid }),
      ).rejects.toThrow(/name "console" does not match "other"/);
      await expect(
        verifySystemAppCarBytes("console", car.data, {
          cid: car.cid,
          releaseEntry: {
            ...baseManifest,
            cid: car.cid,
            sha256: car.sha256,
            url: CAR_URL,
            version: "3.0.0",
          },
        }),
      ).rejects.toThrow(/version mismatch/);
      const minimal = await buildCar(null);
      await expect(
        verifySystemAppCarBytes("console", minimal.data, { cid: minimal.cid }),
      ).rejects.toThrow(/missing resources\/system-app.json/);
    });

    it("requires one CAR root and all referenced blocks, rejects corrupt blocks, and accepts identical duplicates", async () => {
      const car = await buildCar(baseManifest);
      const reader = await CarReader.fromBytes(car.data);
      const root = CID.parse(car.cid);
      const blocks: { cid: CID; bytes: Uint8Array }[] = [];
      for await (const block of reader.blocks()) blocks.push(block);
      const block = blocks.find(({ cid }) => cid.equals(root))!;
      const assertCar = (roots: CID[], contents: typeof blocks) =>
        encodeCar(roots, contents).then((data) =>
          verifySystemAppCarBytes("console", data, { cid: car.cid }),
        );
      await expect(assertCar([root, CID.parse(A)], blocks)).rejects.toThrow(
        /exactly 1 root/,
      );
      await expect(assertCar([root], [])).rejects.toThrow(/missing root block/);
      await expect(assertCar([root], [block])).rejects.toThrow(
        /Cannot read or verify bundle content/,
      );
      await expect(
        assertCar([root], [{ ...block, bytes: bytes("corrupt") }]),
      ).rejects.toThrow(/Corrupt block digest/);
      const duplicate = await assertCar([root], [...blocks, block]);
      expect(duplicate.blocks.size).toBe(blocks.length);
      expect(duplicate.systemAppManifest).toEqual(baseManifest);
    });

    it("lists receipts deterministically, filtering foreign and malformed entries without hiding direct errors", async () => {
      const base = makeReceipt();
      const old = makeReceipt({ receiptId: `rcpt_${"0".repeat(24)}` });
      const newId = `rcpt_${"f".repeat(24)}`;
      const latest = makeReceipt({ receiptId: newId });
      expect(await listSystemAppReceipts(stateDir)).toEqual([]);
      expect(() => systemAppReceiptPath(stateDir, "../wrong")).toThrow(
        /Invalid system-app receipt ID/,
      );
      await expect(
        readSystemAppReceiptById(stateDir, "../wrong"),
      ).rejects.toThrow(/Invalid receipt ID/);
      for (const receipt of [
        base,
        old,
        latest,
        makeReceipt({ receiptId: `rcpt_${"1".repeat(24)}`, name: "other" }),
        makeReceipt({
          receiptId: `rcpt_${"2".repeat(24)}`,
          workbenchScope: "workbench:foreign:state",
        }),
      ])
        await writeSystemAppReceipt(stateDir, receipt);
      const dir = dirname(systemAppReceiptPath(stateDir, RECEIPT_ID));
      await writeFile(join(dir, "note.txt"), "ignore");
      await writeFile(join(dir, "note.json"), "{}");
      for (const [i, raw] of [
        JSON.stringify(base),
        "null",
        '{"format":1}',
        "invalid",
      ].entries()) {
        const id = `rcpt_${String(i + 3).repeat(24)}`;
        await writeFile(systemAppReceiptPath(stateDir, id), raw);
        await expect(readSystemAppReceiptById(stateDir, id)).rejects.toThrow(
          /malformed/,
        );
      }
      expect(
        await listSystemAppReceipts(stateDir, {
          name: "console",
          workbenchScope: base.workbenchScope,
        }),
      ).toEqual([latest, base, old]);
    });
  });

  it("recovers from Host content without re-uploading and keeps unresolved route changes visible after a failed reread", async () => {
    const host = fakeHost(stateDir);
    const current = await buildCar(baseManifest);
    host.apps.set("console", current.cid);
    host.bindings.set(SCHEMA, current.cid);
    host.bindings.set("fallback", current.cid);
    const path = join(stateDir, "current.car");
    await writeFile(path, current.data);
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        from: { ...makeReceipt().from, version: null },
        to: {
          ...makeReceipt().to,
          cid: current.cid,
          version: null,
          carPath: path,
        },
        bindingTransitions: [provenAddition(fallbackRoute, current.cid)],
      }),
    );
    host.snapshot.mockRejectedValue(new Error("tree snapshot unavailable"));
    vi.mocked(content.bindingSet).mockRejectedValueOnce(
      new HostError("route changed", 3, "CONFLICT"),
    );
    const lookup = vi.mocked(content.appInspect).getMockImplementation()!;
    vi.mocked(content.appInspect)
      .mockImplementationOnce(lookup)
      .mockRejectedValueOnce(new Error("post-write read failed"));
    const result = await rollbackSystemApp(host.client, stateDir, {
      name: "console",
      receipt: RECEIPT_ID,
      keepAddedBindings: true,
      applyBindings: true,
    });
    expect(result.items).toMatchObject([
      {
        status: "partial",
        rereadStatus: "unknown",
        rereadError: "post-write read failed",
        effectiveRoutes: [],
        sha256: "",
        targetVersion: "unknown",
        bindingsApplied: [{ outcome: "skipped" }, { outcome: "conflict" }],
      },
    ]);
    expect(result.items[0]?.nextCommands).toEqual(
      expect.arrayContaining([
        `ipab binding fallback rm --expect ${current.cid}`,
        `ipab binding set ${SCHEMA} ${A} --expect ${current.cid}`,
      ]),
    );
    const receipts = await listSystemAppReceipts(stateDir);
    expect(
      receipts.find(({ operation }) => operation === "rollback"),
    ).toMatchObject({
      status: "partial",
      beforeHead: null,
      afterHead: null,
      bindingsPolicy: "partial",
      from: { version: baseManifest.version, manifest: baseManifest },
      to: { sha256: null, manifest: null },
    });
    expect(host.probe).toHaveBeenCalledWith({ cids: [A] }, undefined);
    expect(host.downloadCar).not.toHaveBeenCalled();
    expect(content.uploadCarWithProbe).not.toHaveBeenCalled();
    expect(content.appSet).toHaveBeenCalledWith(host.client, "console", A, {
      expect: current.cid,
    });
  });

  it.each([
    [new HostError("registration moved", 3, "CONFLICT"), "conflict"],
    [new Error("registration unavailable"), "failed"],
  ])(
    "persists rollback registration failure without mutating routes: %s",
    async (failure, outcome) => {
      const host = fakeHost(stateDir);
      host.apps.set("console", B);
      const rollbackFrom = await buildCar(null);
      host.downloadCar.mockResolvedValue({
        rootCid: B,
        nodeCid: B,
        stream: Readable.from([rollbackFrom.data]),
      });
      await writeSystemAppReceipt(
        stateDir,
        makeReceipt({ to: { ...makeReceipt().to, version: null } }),
      );
      vi.mocked(content.appSet).mockRejectedValueOnce(failure);
      await expect(
        rollbackSystemApp(host.client, stateDir, {
          ...rollbackOptions,
          noBindings: true,
        }),
      ).rejects.toBe(failure);
      expect(
        (await listSystemAppReceipts(stateDir)).find(
          ({ operation }) => operation === "rollback",
        ),
      ).toMatchObject({
        registrationOutcome: outcome,
        status: "failed",
        from: { version: null },
      });
      expect(content.bindingSet).not.toHaveBeenCalled();
      expect(content.bindingFallbackRm).not.toHaveBeenCalled();
    },
  );

  it("does not remove a pending addition or resurrect a binding deleted after the source receipt", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("console", B);
    host.bindings.set("fallback", B);
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        bindingTransitions: [
          provenAddition(schemaRoute, B),
          { ...provenAddition(fallbackRoute, B), outcome: "pending" },
        ],
      }),
    );
    host.downloadCar.mockResolvedValue({
      rootCid: B,
      nodeCid: B,
      stream: Readable.from([(await buildCar(null)).data]),
    });
    const dry = await rollbackSystemApp(host.client, stateDir, {
      name: "console",
      receipt: RECEIPT_ID,
      cleanupAddedBindings: true,
      dryRun: true,
    });
    expect(dry.items[0]?.bindingsPlan).toMatchObject([
      { action: "ambiguous-receipt", willApply: false },
      { action: "unchanged", willApply: false },
    ]);
    const applied = await rollbackSystemApp(host.client, stateDir, {
      ...rollbackOptions,
      cleanupAddedBindings: true,
    });
    expect(applied.items[0]?.nextCommands).toEqual(
      expect.arrayContaining([
        `ipab binding fallback set ${A} --expect ${B}`,
        `ipab binding fallback rm --expect ${B}`,
      ]),
    );
    expect(content.bindingRm).not.toHaveBeenCalled();
    expect(content.bindingFallbackRm).not.toHaveBeenCalled();
    expect(content.bindingFallbackSet).not.toHaveBeenCalled();
  });

  it("keeps target routes that already point at the old version and marks explicit cleanup as actionable", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("console", B);
    host.bindings.set("fallback", A);
    host.bindings.set(SCHEMA, B);
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        bindingTransitions: [
          provenAddition(fallbackRoute, B),
          provenAddition(schemaRoute, B),
        ],
      }),
    );
    const result = await rollbackSystemApp(host.client, stateDir, {
      ...rollbackOptions,
      cleanupAddedBindings: true,
      dryRun: true,
    });
    expect(result.items[0]?.bindingsPlan).toMatchObject([
      { route: "fallback", action: "unchanged", willApply: false },
      {
        route: `schema(${SCHEMA})`,
        action: "cleanup-added",
        willApply: true,
        requiresSeparateCleanupConfirm: false,
      },
    ]);
    expect(result.items[0]?.nextCommands).toEqual([
      `ipab binding rm ${SCHEMA} --expect ${B}`,
    ]);
    expect(content.appSet).not.toHaveBeenCalled();
  });

  it("requires non-interactive binding approval before writing any installation receipt", async () => {
    const host = fakeHost(stateDir);
    const car = await buildCar(baseManifest);
    const fetchImpl = makeFetch(
      { console: [releaseEntry({ cid: car.cid, sha256: car.sha256 })] },
      car.data,
    );
    const options = { names: ["console"], manifestUrl: MANIFEST_URL };
    await expect(
      installSystemApps(host.client, stateDir, options, { fetchImpl }),
    ).rejects.toThrow(/requires confirmation/);
    expect(await listSystemAppReceipts(stateDir)).toEqual([]);
    const confirmBindings = vi.fn().mockResolvedValue(false);
    const applied = await installSystemApps(host.client, stateDir, options, {
      fetchImpl,
      confirmBindings,
      interactive: true,
    });
    expect(confirmBindings).toHaveBeenCalledWith(
      expect.stringContaining(`+ fallback -> ${car.cid}`),
      undefined,
    );
    expect(
      applied.items[0]?.bindingsApplied.map(({ outcome }) => outcome),
    ).toEqual(["skipped", "skipped"]);
    expect(content.appSet).toHaveBeenCalledTimes(1);
    expect(content.bindingSet).not.toHaveBeenCalled();
    expect(await listSystemAppReceipts(stateDir)).toMatchObject([
      { status: "completed", bindingsPolicy: "skipped" },
    ]);
  });

  it("reports an up-to-date registration lacking a receipt even if the fallback reread fails", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("console", B);
    vi.mocked(content.bindingFallbackInspect)
      .mockRejectedValueOnce(new HostError("not bound", 1, "NOT_FOUND"))
      .mockRejectedValueOnce("fallback inspection unavailable");
    const result = await installSystemApps(
      host.client,
      stateDir,
      {
        names: ["console"],
        manifestUrl: MANIFEST_URL,
        noBindings: true,
      },
      { fetchImpl: makeFetch() },
    );
    expect(result.items).toMatchObject([
      {
        status: "up-to-date",
        receiptId: null,
        receiptPath: null,
        previousSha256: null,
        rereadStatus: "unknown",
        rereadError: "fallback inspection unavailable",
      },
    ]);
    expect(await listSystemAppReceipts(stateDir)).toEqual([]);
  });

  it("refuses a corrupt retained rollback CAR even if the Host claims the target is present", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("console", B);
    const path = join(stateDir, "corrupt.car");
    await writeFile(path, "corrupted CAR");
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        from: { ...makeReceipt().from, carPath: path, sha256: SHA },
      }),
    );
    await expect(
      rollbackSystemApp(host.client, stateDir, rollbackOptions),
    ).rejects.toThrow(/CAR SHA-256 mismatch/);
    expect(host.probe).not.toHaveBeenCalled();
    expect(content.appSet).not.toHaveBeenCalled();
  });

  it("reuses the retained from-version CAR when the previous upgrade receipt exists without a matching to-version", async () => {
    const host = fakeHost(stateDir);
    const old = await buildCar({ ...baseManifest, version: "1.0.0" });
    const target = await buildCar(baseManifest);
    host.apps.set("console", old.cid);
    const path = join(stateDir, "retained.car");
    await writeFile(path, old.data);
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        from: {
          ...makeReceipt().from,
          cid: old.cid,
          carPath: path,
          sha256: old.sha256,
        },
      }),
    );
    const fetchImpl = makeFetch(
      { console: [releaseEntry({ cid: target.cid, sha256: target.sha256 })] },
      target.data,
    );
    const result = await upgradeSystemApps(
      host.client,
      stateDir,
      {
        ...installOptions,
        noBindings: true,
      },
      { fetchImpl },
    );
    expect(result.items).toMatchObject([
      {
        status: "applied",
        previousVersion: "1.0.0",
        previousSha256: old.sha256,
      },
    ]);
    expect(host.downloadCar).not.toHaveBeenCalled();
    expect(content.appSet).toHaveBeenCalledWith(
      host.client,
      "console",
      target.cid,
      { expect: old.cid, signal },
    );
  });
});

describe("offline doctor system apps", { tags: ["mock"] }, () => {
  function runDoctor(host: ReturnType<typeof fakeHost>) {
    return checkDoctorSystemApps({
      stateDir,
      createLocalClient: () => host.client,
      inspectLock: () => ({
        status: "live",
        lockPath: join(stateDir, "host.lock"),
        metadata: {
          pid: process.pid,
          workbenchRunId: "run",
          acquiredAt: NOW,
        },
      }),
    });
  }

  function manifestStream(
    chunks: readonly unknown[],
  ): Awaited<ReturnType<WorkbenchClient["downloadFile"]>> {
    return {
      status: 200,
      rootCid: B,
      nodeCid: B,
      etag: B,
      acceptRanges: "bytes",
      contentLength: 0,
      contentRange: null,
      stream: Readable.from(chunks),
    };
  }

  it("isolates unexpected bundle read failures and distinguishes supported missing-file errors", async () => {
    const host = fakeHost(stateDir);
    for (const [name, cid] of [
      ["console", B],
      ["foreign", A],
      ["timeout", SCHEMA],
      ["corrupt", "bafybeifixture"],
    ]) {
      host.apps.set(name!, cid!);
    }
    await writeSystemAppReceipt(stateDir, makeReceipt());
    const corrupt = vi
      .fn<WorkbenchClient["downloadFile"]>()
      .mockRejectedValue("broken stream");
    host.downloadFile.mockImplementation((options) => {
      const { target } = options;
      switch (target.root) {
        case B:
          return Promise.reject(
            new HostError("No embedded metadata", 1, "content.notFound"),
          );
        case A:
          return Promise.reject(
            new HostFailureError({
              code: "content.notFound",
              message: "absent",
              httpStatus: 404,
              detail: null,
            }),
          );
        case SCHEMA:
          return Promise.reject(new DOMException("abort", "TimeoutError"));
        default:
          return corrupt(options);
      }
    });
    const report = await runDoctor(host);
    expect(report).toMatchObject({
      status: "ok",
      offlineOnly: true,
      informational: true,
    });
    expect(report.apps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "console",
          status: "warning",
          trustDecision: "trusted",
          suggestedCommands: [
            `ipab app rollback console --receipt ${RECEIPT_ID}`,
            "ipab app inspect console",
          ],
        }),
        expect.objectContaining({
          name: "timeout",
          status: "error",
          issues: [expect.stringContaining("timed out")],
        }),
        expect.objectContaining({
          name: "corrupt",
          status: "error",
          issues: [expect.stringContaining("broken stream")],
        }),
      ]),
    );
    expect(report.apps.some(({ name }) => name === "foreign")).toBe(false);
  });

  it("diagnoses missing registration with an existing receipt and invalid metadata with or without a retained CAR", async () => {
    const host = fakeHost(stateDir);
    const receipt = makeReceipt({
      to: { ...makeReceipt().to, version: null, sha256: SHA },
    });
    await writeSystemAppReceipt(stateDir, receipt);
    const missing = (await runDoctor(host)).apps.find(
      ({ name }) => name === "console",
    );
    expect(missing).toMatchObject({
      status: "missing",
      receiptCid: B,
      retainedCarPresent: false,
      issues: [expect.stringContaining("version unknown")],
    });
    host.apps.set("console", B);
    host.downloadFile.mockImplementation(() =>
      Promise.resolve(manifestStream(["not valid JSON"])),
    );
    const missingCar = (await runDoctor(host)).apps.find(
      ({ name }) => name === "console",
    );
    expect(missingCar).toMatchObject({
      status: "error",
      retainedCarPresent: false,
      suggestedCommands: ["ipab app install console"],
    });
    const carPath = systemAppCarPath(stateDir, SHA);
    await mkdir(dirname(carPath), { recursive: true });
    await writeFile(carPath, "saved");
    const retained = (await runDoctor(host)).apps.find(
      ({ name }) => name === "console",
    );
    expect(retained).toMatchObject({
      status: "error",
      retainedCarPresent: true,
      suggestedCommands: [`ipab app rollback console --receipt ${RECEIPT_ID}`],
    });
    await writeSystemAppReceipt(
      stateDir,
      makeReceipt({
        from: { ...receipt.from, cid: null },
        to: { ...receipt.to, carPath },
      }),
    );
    const initial = (await runDoctor(host)).apps.find(
      ({ name }) => name === "console",
    );
    expect(initial).toMatchObject({
      status: "error",
      retainedCarPresent: true,
      suggestedCommands: ["ipab app install console"],
    });
    host.downloadFile.mockRejectedValue(
      new HostError("No embedded metadata", 1, "content.notFound"),
    );
    host.trustEvaluate.mockResolvedValue({
      trusted: false,
      epoch: "1",
      barrier: "AA",
    });
    const initialMissingMetadata = (await runDoctor(host)).apps.find(
      ({ name }) => name === "console",
    );
    expect(initialMissingMetadata).toMatchObject({
      status: "warning",
      trustDecision: "untrusted",
      suggestedCommands: [
        `ipab trust approve ${B}`,
        "ipab app install console",
        "ipab app inspect console",
      ],
    });
  });

  it("reports incompatibility, unbound routes, receipt drift and unavailable trust independently", async () => {
    const host = fakeHost(stateDir);
    const oldHost: Omit<L1HostStatusResponse, "l1ApiVersion"> & {
      l1ApiVersion?: string;
    } = status(stateDir, { kernel: null });
    delete oldHost.l1ApiVersion;
    host.hostStatus.mockResolvedValue(oldHost);
    host.apps.set("console", A);
    host.bindings.set("fallback", B);
    host.trustEvaluate.mockRejectedValue(new Error("trust unavailable"));
    await writeSystemAppReceipt(stateDir, makeReceipt());
    host.downloadFile.mockImplementation(() => {
      const text = JSON.stringify({
        ...baseManifest,
        l1ApiVersion: "^1.0.0",
      });
      return Promise.resolve(
        manifestStream([bytes(text.slice(0, 10)), 123, text.slice(10)]),
      );
    });
    const report = await runDoctor(host);
    expect(report.hostEnvironment).toEqual({
      kernelAbiVersion: null,
      kernelVersion: null,
      l1ApiVersion: null,
    });
    const consoleApp = report.apps.find(({ name }) => name === "console");
    expect(consoleApp).toMatchObject({
      status: "incompatible",
      receiptCid: B,
      cid: A,
      retainedCarPresent: false,
      trustDecision: null,
      bindings: [
        { state: "missing" },
        { state: "other-app", currentAppCid: B },
      ],
      suggestedCommands: [
        "ipab app upgrade console",
        `ipab app rollback console --receipt ${RECEIPT_ID}`,
      ],
    });
    expect(consoleApp?.issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("differs from local receipt CID"),
        expect.stringContaining("retained CAR"),
      ]),
    );
    await rm(systemAppReceiptPath(stateDir, RECEIPT_ID));
    const unmanaged = (await runDoctor(host)).apps.find(
      ({ name }) => name === "console",
    );
    expect(unmanaged).toMatchObject({
      status: "incompatible",
      suggestedCommands: ["ipab app upgrade console"],
    });
  });

  it("suggests applying missing routes only for compatible apps and reports healthy trusted apps without issues", async () => {
    const host = fakeHost(stateDir);
    host.apps.set("console", B);
    host.downloadFile.mockImplementation(() =>
      Promise.resolve(manifestStream([JSON.stringify(baseManifest)])),
    );
    host.bindings.set("fallback", B);
    const warned = (await runDoctor(host)).apps.find(
      ({ name }) => name === "console",
    );
    expect(warned).toMatchObject({
      status: "warning",
      suggestedCommands: ["ipab app upgrade console --apply-bindings"],
    });
    host.bindings.set(SCHEMA, B);
    const healthy = (await runDoctor(host)).apps.find(
      ({ name }) => name === "console",
    );
    expect(healthy).toMatchObject({
      status: "ok",
      trustDecision: "trusted",
      issues: [],
      suggestedCommands: [],
    });
  });

  it("reports loss of local transport separately from unexpected doctor errors", async () => {
    const host = fakeHost(stateDir);
    vi.mocked(content.appList).mockRejectedValueOnce(
      Object.assign(new Error("lost local connection"), {
        code: "ECONNREFUSED",
      }),
    );
    const skipped = await runDoctor(host);
    expect(skipped).toMatchObject({
      status: "skipped",
      reason: "host-not-running",
      apps: [],
    });
    const withoutReason = {
      offlineOnly: true,
      informational: true,
      apps: [],
      hostEnvironment: null,
    } as const;
    expect(
      formatDoctorSystemAppsText({ ...withoutReason, status: "skipped" }),
    ).toContain("Host not running (unavailable)");
    host.hostStatus.mockRejectedValue(
      new DOMException("disconnected", "AbortError"),
    );
    const failed = await runDoctor(host);
    expect(failed).toMatchObject({
      status: "error",
      reason: "timed out while inspecting app",
      apps: [],
    });
    expect(formatDoctorSystemAppsText(failed)).toContain(
      "[ERROR] Unable to inspect System Apps: timed out",
    );
    expect(
      formatDoctorSystemAppsText({ ...withoutReason, status: "error" }),
    ).toContain("unknown error");
  });
});
