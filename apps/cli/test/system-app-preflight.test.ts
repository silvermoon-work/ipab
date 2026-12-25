import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  createL1WorkbenchClient,
  HostError,
  L1IpcClient,
  type L1HostStatusResponse,
} from "@ipab/host-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import {
  installSystemApps,
  writeSystemAppReceipt,
  type SystemAppReceipt,
} from "../src/system-app-lifecycle.js";

const OLD_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const NEW_CID = "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const RECEIPT_ID = "rcpt_000000000000000000000001";
const CREATED_AT = "2026-12-20T00:00:00.000Z";

function mockWorkbench(stateDir: string) {
  const ipc = new L1IpcClient({ endpoint: path.join(stateDir, "unused.sock") });
  const client = createL1WorkbenchClient(ipc);
  const status: L1HostStatusResponse = {
    stateDir,
    stateHash: "workbench",
    endpoint: "mock://host",
    workbenchRunId: "run",
    deviceId: "device",
    l1ApiVersion: "1.0.0",
    kernel: {
      headCid: NEW_CID,
      cursor: "cursor",
      abiVersion: "1.0.0",
      implementation: { name: "ipab-kernel", version: "0.3.0" },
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
      listening: false,
      reason: null,
    },
  };
  vi.spyOn(client, "hostStatus").mockResolvedValue(status);
  const inspect = vi
    .spyOn(client.content, "inspect")
    .mockRejectedValue(new HostError("Path not found", 1, "NOT_FOUND"));
  const unexpected = new Error("Preflight must not mutate Host content");
  const mutations = [
    vi.spyOn(client.content, "commit").mockRejectedValue(unexpected),
    vi.spyOn(client, "uploadCar").mockRejectedValue(unexpected),
    vi.spyOn(client, "uploadFile").mockRejectedValue(unexpected),
  ];
  const probe = vi
    .spyOn(client.content, "probe")
    .mockRejectedValue(
      new Error("Preflight must not reach content availability check yet"),
    );
  return { client, inspect, mutations, probe };
}

describe("system-app preflight", { tags: ["mock"] }, () => {
  let stateDir: string;

  beforeEach(async () => {
    const root = path.resolve(".test-work");
    await mkdir(root, { recursive: true });
    stateDir = await mkdtemp(path.join(root, "system-app-preflight-"));
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  it("rejects two apps claiming the fallback before downloading or changing either app", async () => {
    const { client, inspect, mutations } = mockWorkbench(stateDir);
    const release = {
      version: "1.0.0",
      sha256: "a".repeat(64),
      kernelAbi: "^1.0.0",
      bindings: [{ kind: "fallback" }],
    };
    const manifestUrl = "https://custom.example/release-manifest.json";
    const fetchImpl = vi.fn((url: string | URL) => {
      if (url !== manifestUrl) throw new Error("Unexpected CAR request");
      return Promise.resolve(
        new Response(
          JSON.stringify({
            format: 1,
            apps: {
              console: [
                {
                  ...release,
                  cid: OLD_CID,
                  url: "https://custom.example/console.car",
                },
              ],
              reader: [
                {
                  ...release,
                  cid: NEW_CID,
                  url: "https://custom.example/reader.car",
                },
              ],
            },
          }),
        ),
      );
    });
    await expect(
      installSystemApps(
        client,
        stateDir,
        { all: true, manifestUrl, yes: true },
        { fetchImpl },
      ),
    ).rejects.toThrow(/Batch route conflict.*fallback.*"console".*"reader"/i);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([manifestUrl]);
    expect(inspect.mock.calls.map(([request]) => request.target.path)).toEqual([
      "/ipab/apps/console",
      "/ipab/apps/reader",
    ]);
    for (const mutation of mutations) expect(mutation).not.toHaveBeenCalled();
    expect(await readdir(stateDir)).toEqual([]);
  });

  it.each([
    {
      reason: "missing",
      registration: false,
      code: "NOT_FOUND",
      message: /not found locally/,
    },
    {
      reason: "wrong device",
      registration: false,
      code: "OPERATION_FAILED",
      message:
        /belongs to a different device or workbench state: "workbench:other:workbench", not current scope "workbench:device:workbench"/,
    },
    {
      reason: "wrong app",
      registration: false,
      code: "OPERATION_FAILED",
      message: /belongs to app "reader"/,
    },
    {
      reason: "initial install",
      registration: false,
      code: "OPERATION_FAILED",
      message: /no previous version/,
    },
    {
      reason: "missing previous CAR",
      registration: true,
      code: "OPERATION_FAILED",
      message: /retained CAR is missing and CID is not present/,
    },
    {
      reason: "incompatible previous version",
      registration: true,
      code: "OPERATION_FAILED",
      message: /incompatible with current Host.*kernelAbi/,
    },
  ])(
    "refuses rollback for $reason without changing the registration, bindings or receipt",
    async ({ reason, registration, code, message }) => {
      const { client, inspect, mutations, probe } = mockWorkbench(stateDir);
      if (registration) {
        inspect.mockResolvedValue({
          rootCid: NEW_CID,
          cid: NEW_CID,
          node: { kind: "directory", entries: "0", invalidManifest: false },
        });
        probe.mockResolvedValue({
          states: [reason === "missing previous CAR" ? "partial" : "complete"],
          protectedUntil: CREATED_AT,
        });
      }
      let originalReceipt: { path: string; contents: Buffer } | undefined;
      if (reason !== "missing") {
        const receipt: SystemAppReceipt = {
          format: 3,
          receiptId: RECEIPT_ID,
          operation: reason === "initial install" ? "install" : "upgrade",
          status: "completed",
          workbenchScope:
            reason === "wrong device"
              ? "workbench:other:workbench"
              : "workbench:device:workbench",
          name: reason === "wrong app" ? "reader" : "console",
          createdAt: CREATED_AT,
          updatedAt: CREATED_AT,
          manifestSource: null,
          from: {
            cid: reason === "initial install" ? null : OLD_CID,
            version: "0.1.0",
            sha256: null,
            carPath:
              reason === "missing previous CAR"
                ? path.join(stateDir, "missing.car")
                : null,
            manifest: {
              format: 1,
              name: "console",
              version: "0.1.0",
              kernelAbi: "^2.0.0",
              bindings: [],
            },
          },
          to: {
            cid: NEW_CID,
            version: "0.2.0",
            sha256: null,
            carPath: null,
            manifest: null,
          },
          beforeHead: OLD_CID,
          afterRegistrationHead: NEW_CID,
          afterHead: NEW_CID,
          registrationOutcome: "applied",
          bindingsPolicy: "skipped",
          bindingTransitions: [],
        };
        const receiptPath = await writeSystemAppReceipt(stateDir, receipt);
        originalReceipt = {
          path: receiptPath,
          contents: await readFile(receiptPath),
        };
      }

      const output: string[] = [];
      const io: IO = {
        out: (text) => output.push(text),
        err: (text) => {
          throw new Error(`Unexpected human error output: ${text}`);
        },
        tty: false,
        confirm: () =>
          Promise.reject(new Error("Unexpected rollback confirmation")),
      };
      expect(
        await runCli(
          [
            "app",
            "rollback",
            "console",
            "--receipt",
            RECEIPT_ID,
            "--yes",
            "--json",
          ],
          io,
          { IPAB_STATE_DIR: stateDir },
          { workbenchClient: client },
        ),
      ).toBe(1);
      expect(output).toHaveLength(1);
      const result = JSON.parse(output[0]!) as {
        error: { code: string; message: string };
      };
      expect(result.error.code).toBe(code);
      expect(result.error.message).toMatch(message);
      if (registration) {
        expect(inspect).toHaveBeenCalledExactlyOnceWith(
          { target: { root: null, path: "/ipab/apps/console" } },
          undefined,
        );
        expect(probe).toHaveBeenCalledExactlyOnceWith(
          { cids: [OLD_CID] },
          undefined,
        );
      } else {
        expect(inspect).not.toHaveBeenCalled();
        expect(probe).not.toHaveBeenCalled();
      }
      for (const mutation of mutations) expect(mutation).not.toHaveBeenCalled();
      if (originalReceipt) {
        expect(await readFile(originalReceipt.path)).toEqual(
          originalReceipt.contents,
        );
        expect(
          await readdir(path.join(stateDir, "system-apps", "receipts")),
        ).toEqual([`${RECEIPT_ID}.json`]);
      } else {
        expect(await readdir(stateDir)).toEqual([]);
      }
    },
  );
});
