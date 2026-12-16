import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initHub, startHubServer } from "@ipab/hub";
import { IpfsStore } from "@ipab/ipfs-store";
import { DaemonHubManager } from "../src/daemon-hub.js";
import { accountIdentity } from "../src/identity.js";
import { app, content } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

describe(
  "offline Hub binding writes strictly reject with HUB_UNAVAILABLE",
  { tags: ["unit"] },
  () => {
    it("rejects setBinding and removeBinding with HUB_UNAVAILABLE when Remote Hub is offline", async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-offline-binding-"),
      );
      cleanups.push(() => rm(root, { recursive: true, force: true }));

      const ownerHome = join(root, "owner-home");
      const memberHome = join(root, "member-home");
      const memberState = join(root, "member-state");
      const hubDir = join(root, "hub-data");
      const storeDir = join(root, "local-store");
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
        name: "Offline Binding Regression Hub",
        ownerIdentity,
      });
      const hub = await startHubServer({
        hubDir,
        host: "127.0.0.1",
        port: 0,
      });
      let hubClosed = false;
      const closeHub = async () => {
        if (hubClosed) return;
        hubClosed = true;
        await hub.close();
      };
      cleanups.push(closeHub);

      const store = new IpfsStore({ dataDir: storeDir });
      cleanups.push(() => store.close());

      const manager = new DaemonHubManager({
        stateDir: memberState,
        env: memberEnv,
        mutex: { run: <T>(_key: string, fn: () => Promise<T>) => fn() },
      });

      const joined = await manager.join({
        url: hub.url,
        owner: initialized.owner,
        name: "RegressionMember",
        alias: "team",
      });
      await hub.engine.reviewJoinRequest(initialized.owner, {
        requestId: joined.requestId,
        decision: "approve",
      });
      await manager.connect({
        url: hub.url,
        owner: initialized.owner,
        alias: "team",
      });

      const schema1 = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      } as const;
      const schema2 = {
        type: "object",
        properties: { count: { type: "number" } },
        required: ["count"],
      } as const;
      const item1 = await content(store, { title: "v1" }, schema1);
      const item2 = await content(store, { count: 1 }, schema2);
      const app1 = await app(store, `process.exit(0);`);
      const app2 = await app(store, `console.log("v2"); process.exit(0);`);

      // Seed an online binding so the verified offline cache contains schema1 -> app1.
      await manager.setBinding("team", {
        schemaCid: item1.schema,
        appCid: app1,
        sourceStore: store,
      });

      // Verify cache is populated and take Hub offline.
      const onlineList = await manager.listBindings("team");
      expect(onlineList.items).toHaveLength(1);
      await closeHub();

      // Read-only fallback should still work offline.
      const offlineList = await manager.listBindings("team");
      expect(offlineList.items).toHaveLength(1);

      // Offline setBinding with same appCid must reject with HUB_UNAVAILABLE.
      await expect(
        manager.setBinding("team", {
          schemaCid: item1.schema,
          appCid: app1,
          sourceStore: store,
        }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

      // Offline setBinding with different appCid (no --replace) must reject with HUB_UNAVAILABLE.
      await expect(
        manager.setBinding("team", {
          schemaCid: item1.schema,
          appCid: app2,
          sourceStore: store,
        }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

      // Offline removeBinding for schema absent from stale cache must reject with HUB_UNAVAILABLE.
      await expect(
        manager.removeBinding("team", {
          schemaCid: item2.schema,
        }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

      // Offline removeBinding for schema present in stale cache must also reject with HUB_UNAVAILABLE.
      await expect(
        manager.removeBinding("team", {
          schemaCid: item1.schema,
        }),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
    }, 30_000);
  },
);
