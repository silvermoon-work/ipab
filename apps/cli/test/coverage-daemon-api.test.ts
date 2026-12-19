import { mkdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_ALIAS } from "../src/config.js";
import { DaemonService } from "../src/daemon-api.js";
import { storeFactoryFor } from "../src/daemon-service/helpers.js";
import { HostError } from "../src/errors.js";
import type * as IdentityModule from "../src/identity.js";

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

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function makeTestDirs(): Promise<{ stateDir: string; homeDir: string }> {
  mkdirSync(resolve(".test-work"), { recursive: true });
  const dir = await mkdtemp(join(resolve(".test-work"), "cov-daemon-api-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const homeDir = join(dir, "home");
  mkdirSync(homeDir, { recursive: true });
  return { stateDir: join(dir, "state"), homeDir };
}

describe(
  "DaemonService internal edge branches (secrets, drafts, console CID, app resolution, close)",
  { tags: ["mock"] },
  () => {
    it("evicts oldest runtime secret after 64 entries and ignores duplicates and short values", async () => {
      const { stateDir, homeDir } = await makeTestDirs();
      const service = await DaemonService.create({
        stateDir,
        env: { HOME: homeDir, USERPROFILE: homeDir },
      });
      cleanups.push(() => service.close());

      service.rememberRuntimeSecret(undefined);
      service.rememberRuntimeSecret("abc"); // < 4 chars ignored
      for (let i = 0; i < 65; i += 1) {
        service.rememberRuntimeSecret(
          `secret-value-${String(i).padStart(3, "0")}`,
        );
      }
      // Duplicate ignored
      service.rememberRuntimeSecret("secret-value-064");
      const secrets = service.collectRuntimeSecrets();
      expect(secrets).toHaveLength(64);
      expect(secrets).not.toContain("secret-value-000");
      expect(secrets).toContain("secret-value-064");
    });

    it("handles pruneStaleOpenDrafts invalid maxAgeMs, fresh drafts, PATH_NOT_FOUND, and diagnostic error logging", async () => {
      const { stateDir, homeDir } = await makeTestDirs();
      const diagnostics: string[] = [];
      const service = await DaemonService.create({
        stateDir,
        env: { HOME: homeDir, USERPROFILE: homeDir },
        diagnostic: (text) => diagnostics.push(text),
      });
      cleanups.push(() => service.close());

      expect(await service.pruneStaleOpenDrafts(-1)).toBe(0);
      expect(await service.pruneStaleOpenDrafts(Number.NaN)).toBe(0);

      const internals = service as unknown as {
        state: {
          listOpenDrafts: () => Array<{
            targetKey: string;
            draftPath: string;
            updatedAt: string;
          }>;
          deleteOpenDraft: (key: string) => void;
        };
        swarmFsHandlers: {
          handleSwarmFsRm: (
            body: Record<string, unknown>,
            diag: (t: string) => void,
          ) => Promise<unknown>;
        };
      };

      const deleted: string[] = [];
      vi.spyOn(internals.state, "listOpenDrafts").mockReturnValue([
        {
          targetKey: "fresh",
          draftPath: ".ipab/drafts/fresh",
          updatedAt: new Date(1_000_000).toISOString(),
        },
        {
          targetKey: "stale-notfound",
          draftPath: ".ipab/drafts/stale1",
          updatedAt: new Date(0).toISOString(),
        },
        {
          targetKey: "stale-err",
          draftPath: ".ipab/drafts/stale2",
          updatedAt: new Date(0).toISOString(),
        },
      ]);
      vi.spyOn(internals.state, "deleteOpenDraft").mockImplementation((k) => {
        deleted.push(k);
      });
      vi.spyOn(internals.swarmFsHandlers, "handleSwarmFsRm")
        .mockRejectedValueOnce(
          new HostError("missing", 1, "PATH_NOT_FOUND", "swarm"),
        )
        .mockRejectedValueOnce(new Error("io error"));

      const removed = await service.pruneStaleOpenDrafts(10_000, 1_005_000);
      expect(removed).toBe(2);
      expect(deleted).toEqual(["stale-notfound", "stale-err"]);
      expect(diagnostics.some((d) => d.includes("io error"))).toBe(true);
    });

    it("resolves IPAB_SWARM env overrides, console CID matching, hubCacheStore file-not-dir, and close() idempotency", async () => {
      const { stateDir, homeDir } = await makeTestDirs();
      const digest = await sha256.digest(
        new TextEncoder().encode("console-app"),
      );
      const consoleCid = CID.createV1(0x55, digest).toString();

      const svcDefault = await DaemonService.create({
        stateDir,
        env: {
          HOME: homeDir,
          USERPROFILE: homeDir,
          IPAB_SWARM: "default",
          IPAB_CONSOLE_CID: consoleCid,
        },
      });
      cleanups.push(() => svcDefault.close());

      const priv = svcDefault as unknown as {
        resolveDefaultLaunchSwarmRef: () => string;
        isConfiguredConsoleApp: (cid: string) => boolean;
        readHubCacheBlock: (cid: CID) => Promise<Uint8Array | null>;
        resolveCidForPreview: (cid: CID) => Promise<Uint8Array>;
        builtins: { blocks: Map<string, Uint8Array> };
        hubManager: { cacheDir: string };
      };

      expect(priv.resolveDefaultLaunchSwarmRef()).toBe(LOCAL_SWARM_ALIAS);
      expect(priv.isConfiguredConsoleApp("")).toBe(false);
      expect(priv.isConfiguredConsoleApp(`ipfs://${consoleCid}`)).toBe(true);
      expect(priv.isConfiguredConsoleApp("not-a-cid")).toBe(false);

      // readHubCacheBlock when cacheDir does not exist -> null
      expect(await priv.readHubCacheBlock(CID.parse(consoleCid))).toBeNull();
      // readHubCacheBlock when cacheDir is a regular file (not directory) -> null
      await writeFile(priv.hubManager.cacheDir, "not-a-dir", "utf8");
      expect(await priv.readHubCacheBlock(CID.parse(consoleCid))).toBeNull();

      // resolveCidForPreview hits builtin block
      const builtinCid = priv.builtins.blocks.keys().next().value;
      if (builtinCid) {
        const bytes = await priv.resolveCidForPreview(CID.parse(builtinCid));
        expect(bytes.byteLength).toBeGreaterThan(0);
      }

      // IPAB_SWARM custom alias
      const customDirs = await makeTestDirs();
      const svcCustom = await DaemonService.create({
        stateDir: customDirs.stateDir,
        env: {
          HOME: customDirs.homeDir,
          USERPROFILE: customDirs.homeDir,
          IPAB_SWARM: "  team-hub  ",
        },
      });
      cleanups.push(() => svcCustom.close());
      expect(
        (
          svcCustom as unknown as { resolveDefaultLaunchSwarmRef: () => string }
        ).resolveDefaultLaunchSwarmRef(),
      ).toBe("team-hub");

      // Calling close() twice concurrently resolves cleanly via closePromise
      const p1 = svcCustom.close();
      const p2 = svcCustom.close();
      await Promise.all([p1, p2]);
    });

    it("exercises resolveAppReference edge cases", async () => {
      const { stateDir, homeDir } = await makeTestDirs();
      const service = await DaemonService.create({
        stateDir,
        env: { HOME: homeDir, USERPROFILE: homeDir },
      });
      cleanups.push(() => service.close());

      const priv = service as unknown as {
        resolveAppReference: (params: Record<string, unknown>) => Promise<{
          cid: string | null;
          localFallbackPath?: string;
        }>;
        resolveExecAppReference: (
          params: Record<string, unknown>,
        ) => Promise<string>;
      };

      // resolveAppReference: invalid reference throws
      await expect(
        priv.resolveAppReference({
          app: "   ",
          swarmExplicit: false,
          allowLocalSwarmFallback: false,
        }),
      ).rejects.toThrow();

      // resolveAppReference: explicit-local-path without owner returns localFallbackPath
      const localRes = await priv.resolveAppReference({
        app: "./my-local-app",
        swarmExplicit: false,
        allowLocalSwarmFallback: false,
      });
      expect(localRes).toEqual({
        cid: null,
        localFallbackPath: "./my-local-app",
        localInputUsed: false,
      });

      // resolveExecAppReference delegates and returns localFallbackPath when cid is null
      const execRes = await priv.resolveExecAppReference({
        app: "./my-local-app",
        refresh: false,
        raw: false,
        signal: new AbortController().signal,
      });
      expect(execRes).toBe("./my-local-app");
    });

    it("applies live store.gateway transitions, public fallback, env masking, write failure rollback, init races, and injected-store authority", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      cleanups.push(() => {
        fetchSpy.mockRestore();
        return Promise.resolve();
      });

      // 1. Owned lazy store: set before getStore, live set/reset after getStore, public fallback, and dynamic storeFactoryFor.
      const { stateDir, homeDir } = await makeTestDirs();
      const storeDir = join(homeDir, "store-data");
      const publicConfigPath = join(homeDir, "task-content.json");
      await writeFile(
        publicConfigPath,
        JSON.stringify({
          backend: "local",
          dataDir: storeDir,
          gateway: "http://127.0.0.1:42099/",
        }),
      );
      const baseEnv: NodeJS.ProcessEnv = {
        HOME: homeDir,
        USERPROFILE: homeDir,
        IPAB_STORE_DIR: storeDir,
        TASK_CONTENT_CONFIG: publicConfigPath,
      };
      const service = await DaemonService.create({
        stateDir,
        env: baseEnv,
      });
      cleanups.push(() => service.close());

      // Set before lazy getStore initializes: persists without network requests.
      await service.applyStoreGatewayConfig({
        action: "set",
        value: "http://127.0.0.1:42001/",
      });
      expect(fetchSpy).not.toHaveBeenCalled();

      const store = await service.getStore();
      expect(store.configuration.gateway).toBe("http://127.0.0.1:42001/");
      const factory = storeFactoryFor(store);

      // Live rotation keeps exact sharedStore identity and updates storeFactoryFor comparison.
      await service.applyStoreGatewayConfig({
        action: "set",
        value: "http://127.0.0.1:42002/",
      });
      expect(await service.getStore()).toBe(store);
      expect(store.configuration.gateway).toBe("http://127.0.0.1:42002/");
      const reusedScope = factory({
        backend: "local",
        dataDir: storeDir,
        gateway: "http://127.0.0.1:42002",
      });
      expect(reusedScope.configuration.gateway).toBe("http://127.0.0.1:42002/");
      await reusedScope.close();

      // Reset falls back to public config gateway (TASK_CONTENT_CONFIG).
      await service.applyStoreGatewayConfig({ action: "reset" });
      expect(store.configuration.gateway).toBe("http://127.0.0.1:42099/");

      // Setting default (null) also falls back to public config gateway.
      await service.applyStoreGatewayConfig({ action: "set", value: null });
      expect(store.configuration.gateway).toBe("http://127.0.0.1:42099/");

      // Concurrent serialized changes finish cleanly on the last scheduled URL.
      await Promise.all([
        service.applyStoreGatewayConfig({
          action: "set",
          value: "http://127.0.0.1:42011/",
        }),
        service.applyStoreGatewayConfig({
          action: "set",
          value: "http://127.0.0.1:42012/",
        }),
      ]);
      expect(store.configuration.gateway).toBe("http://127.0.0.1:42012/");

      // Failed SQLite write discards candidate and preserves active gateway.
      const setConfigSpy = vi
        .spyOn(service.state, "setConfig")
        .mockImplementationOnce(() => {
          throw new Error("sqlite write failed");
        });
      await expect(
        service.applyStoreGatewayConfig({
          action: "set",
          value: "http://127.0.0.1:42013/",
        }),
      ).rejects.toThrow("sqlite write failed");
      setConfigSpy.mockRestore();
      expect(store.configuration.gateway).toBe("http://127.0.0.1:42012/");

      // 2. Masked user change under IPAB_STORE_GATEWAY persists user choice without rotating live store.
      const maskedDirs = await makeTestDirs();
      const maskedStore = new IpfsStore({
        dataDir: join(maskedDirs.homeDir, "masked-store"),
        gateway: "http://127.0.0.1:42050/",
      });
      cleanups.push(() => maskedStore.close());
      const prepareSpy = vi.spyOn(maskedStore, "prepareGatewayChange");
      const maskedSvc = await DaemonService.create({
        stateDir: maskedDirs.stateDir,
        env: {
          HOME: maskedDirs.homeDir,
          USERPROFILE: maskedDirs.homeDir,
          IPAB_STORE_DIR: join(maskedDirs.homeDir, "masked-store"),
          IPAB_STORE_GATEWAY: "http://127.0.0.1:42050/",
        },
        store: maskedStore,
      });
      cleanups.push(() => maskedSvc.close());
      await maskedSvc.applyStoreGatewayConfig({
        action: "set",
        value: "http://127.0.0.1:42051/",
      });
      expect(prepareSpy).not.toHaveBeenCalled();
      expect(maskedSvc.state.config()["store.gateway"]).toBe(
        "http://127.0.0.1:42051/",
      );
      expect(maskedStore.configuration.gateway).toBe("http://127.0.0.1:42050/");

      // 3. Arbitrary injected store without opt-in rejects effective change before persistence and stays open on service.close().
      const injectedDirs = await makeTestDirs();
      const injectedStore = new IpfsStore({
        dataDir: join(injectedDirs.homeDir, "injected-store"),
      });
      cleanups.push(() => injectedStore.close());
      const injectedCloseSpy = vi.spyOn(injectedStore, "close");
      const injectedSvc = await DaemonService.create({
        stateDir: injectedDirs.stateDir,
        env: {
          HOME: injectedDirs.homeDir,
          USERPROFILE: injectedDirs.homeDir,
          IPAB_STORE_DIR: join(injectedDirs.homeDir, "injected-store"),
        },
        store: injectedStore,
      });
      await expect(
        injectedSvc.applyStoreGatewayConfig({
          action: "set",
          value: "http://127.0.0.1:42060/",
        }),
      ).rejects.toThrow(/does not permit live gateway reconfiguration/);
      expect(injectedSvc.state.config()["store.gateway"]).toBeUndefined();
      expect("gateway" in injectedStore.configuration).toBe(false);
      await injectedSvc.close();
      expect(injectedCloseSpy).not.toHaveBeenCalled();

      // 4. Opt-in injected store (bootstrap pattern) allows reconfiguration without transferring close ownership.
      const optInDirs = await makeTestDirs();
      const optInStore = new IpfsStore({
        dataDir: join(optInDirs.homeDir, "optin-store"),
      });
      cleanups.push(() => optInStore.close());
      const optInCloseSpy = vi.spyOn(optInStore, "close");
      const optInSvc = await DaemonService.create({
        stateDir: optInDirs.stateDir,
        env: {
          HOME: optInDirs.homeDir,
          USERPROFILE: optInDirs.homeDir,
          IPAB_STORE_DIR: join(optInDirs.homeDir, "optin-store"),
        },
        store: optInStore,
        allowStoreGatewayReconfiguration: true,
      });
      const [wrappedStore] = await Promise.all([
        optInSvc.getStore(),
        optInSvc.applyStoreGatewayConfig({
          action: "set",
          value: "http://127.0.0.1:42070/",
        }),
      ]);
      expect(optInStore.configuration.gateway).toBe("http://127.0.0.1:42070/");
      expect(wrappedStore.configuration.gateway).toBe(
        "http://127.0.0.1:42070/",
      );
      await optInSvc.close();
      expect(optInCloseSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  },
);
