import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initHub, startHubServer } from "@ipab/hub";
import { runCli, type IO } from "../src/cli.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { accountIdentity } from "../src/identity.js";
import { DaemonService, createDaemonApiHandler } from "../src/daemon-api.js";
import { serveDaemon } from "../src/daemon.js";
import { importFiles } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

function createIo(): { io: IO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      out: (line) => out.push(line),
      outBytes: () => {},
      err: (line) => err.push(line),
      tty: false,
      stdoutIsTty: false,
      columns: () => 100,
      confirm: () => Promise.resolve(true),
      readSecret: () => Promise.resolve(""),
    },
    out,
    err,
  };
}

describe(
  "config set swarm.default end-to-end selector lifecycle",
  { tags: ["release-e2e"] },
  () => {
    it(
      "switches default between Hub alias, literal local, and Hub URL across daemon restarts and routes writes to the selected domain",
      { timeout: 45_000 },
      async () => {
        const root = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-config-selector-"),
        );
        cleanups.push(() => rm(root, { recursive: true, force: true }));

        const ownerHome = join(root, "owner-home");
        const memberHome = join(root, "member-home");
        const memberState = join(root, "member-state");
        const storeDir = join(root, "store");
        const hubDir = join(root, "hub-data");

        const ownerEnv: NodeJS.ProcessEnv = {
          HOME: ownerHome,
          USERPROFILE: ownerHome,
        };
        const memberEnv: NodeJS.ProcessEnv = {
          HOME: memberHome,
          USERPROFILE: memberHome,
          IPAB_STORE_DIR: storeDir,
        };

        const ownerIdentity = await accountIdentity(ownerEnv, true);
        await accountIdentity(memberEnv, true);
        const initialized = await initHub({
          hubDir,
          name: "Config Selector Hub",
          ownerIdentity,
        });
        const hub = await startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: 0,
        });
        cleanups.push(() => hub.close());

        async function startMemberDaemon() {
          const service = await DaemonService.create({
            stateDir: memberState,
            env: memberEnv,
          });
          const closeServer = await serveDaemon(memberState, {
            port: 0,
            env: memberEnv,
            publishEndpoint: true,
            apiHandler: createDaemonApiHandler(service),
          });
          return {
            service,
            close: async () => {
              await closeServer();
              await service.close();
            },
          };
        }

        async function cli(args: string[]) {
          const io = createIo();
          const code = await runCli(
            ["--state-dir", memberState, "--store-data-dir", storeDir, ...args],
            io.io,
            memberEnv,
          );
          return { code, out: io.out.join("\n"), err: io.err.join("\n") };
        }

        let daemon = await startMemberDaemon();
        cleanups.push(() => daemon.close());

        const joinRes = await cli([
          "swarm",
          "join",
          hub.url,
          "--owner-key",
          initialized.owner,
          "--alias",
          "work",
          "--json",
        ]);
        expect(joinRes.code, joinRes.err).toBe(0);
        const joined = JSON.parse(joinRes.out) as { requestId: string };
        await hub.engine.reviewJoinRequest(initialized.owner, {
          requestId: joined.requestId,
          decision: "approve",
        });
        const connectRes = await cli([
          "swarm",
          "connect",
          hub.url,
          "--owner-key",
          initialized.owner,
          "--alias",
          "work",
          "--json",
        ]);
        expect(connectRes.code, connectRes.err).toBe(0);

        const cidWork = await importFiles(await daemon.service.getStore(), {
          "work.txt": "on-work",
        });
        const cidLocal = await importFiles(await daemon.service.getStore(), {
          "local.txt": "on-local",
        });

        // 1. Set default to Hub by alias "work"
        const setWork = await cli([
          "config",
          "set",
          "swarm.default",
          "work",
          "--json",
        ]);
        expect(setWork.code).toBe(0);
        expect(JSON.parse(setWork.out)).toEqual({
          key: "swarm.default",
          value: hub.url,
          source: "user",
        });

        // Verify selected domain actually routes fs set to work (not local)
        const writeWork = await cli([
          "fs",
          "set",
          "notes/from-work",
          cidWork,
          "--json",
        ]);
        expect(writeWork.code).toBe(0);
        const statOnWork = await cli([
          "fs",
          "stat",
          "notes/from-work",
          "--swarm",
          "work",
          "--json",
        ]);
        expect(statOnWork.code).toBe(0);
        expect((JSON.parse(statOnWork.out) as { cid: string }).cid).toBe(
          cidWork,
        );
        const statAbsentOnLocal = await cli([
          "fs",
          "stat",
          "notes/from-work",
          "--swarm",
          "local",
          "--json",
        ]);
        expect(statAbsentOnLocal.code).toBe(1);

        // 2. Unknown alias fails and does not overwrite current work default
        const badAlias = await cli([
          "config",
          "set",
          "swarm.default",
          "nonexistent",
          "--json",
        ]);
        expect(badAlias.code).toBe(1);
        const stillWork = await cli([
          "config",
          "get",
          "swarm.default",
          "--json",
        ]);
        expect(stillWork.code).toBe(0);
        expect(
          (
            JSON.parse(stillWork.out) as {
              items: Array<{ key: string; value: string; source: string }>;
            }
          ).items[0],
        ).toEqual({
          key: "swarm.default",
          value: hub.url,
          source: "user",
        });

        // 3. Switch back to literal "local" and verify persistence across restart
        const setLocal = await cli([
          "config",
          "set",
          "swarm.default",
          "local",
          "--json",
        ]);
        expect(setLocal.code).toBe(0);
        expect(JSON.parse(setLocal.out)).toEqual({
          key: "swarm.default",
          value: LOCAL_SWARM_URL,
          source: "user",
        });

        await daemon.close();
        daemon = await startMemberDaemon();

        const getAfterRestart = await cli([
          "config",
          "get",
          "swarm.default",
          "--json",
        ]);
        expect(getAfterRestart.code).toBe(0);
        expect(
          (
            JSON.parse(getAfterRestart.out) as {
              items: Array<{ key: string; value: string; source: string }>;
            }
          ).items[0],
        ).toEqual({
          key: "swarm.default",
          value: LOCAL_SWARM_URL,
          source: "user",
        });

        // Write without --swarm now goes to local, not work
        const writeLocal = await cli([
          "fs",
          "set",
          "notes/from-local",
          cidLocal,
          "--json",
        ]);
        expect(writeLocal.code).toBe(0);
        const statOnLocal = await cli([
          "fs",
          "stat",
          "notes/from-local",
          "--swarm",
          "local",
          "--json",
        ]);
        expect(statOnLocal.code).toBe(0);
        expect((JSON.parse(statOnLocal.out) as { cid: string }).cid).toBe(
          cidLocal,
        );
        const statAbsentOnWork = await cli([
          "fs",
          "stat",
          "notes/from-local",
          "--swarm",
          "work",
          "--json",
        ]);
        expect(statAbsentOnWork.code).toBe(1);

        // 4. Switch to Hub by canonical URL, then reset back to default source
        const setByUrl = await cli([
          "config",
          "set",
          "swarm.default",
          hub.url,
          "--json",
        ]);
        expect(setByUrl.code).toBe(0);
        expect(JSON.parse(setByUrl.out)).toEqual({
          key: "swarm.default",
          value: hub.url,
          source: "user",
        });

        const resetRes = await cli([
          "config",
          "reset",
          "swarm.default",
          "--json",
        ]);
        expect(resetRes.code).toBe(0);
        const afterReset = await cli([
          "config",
          "get",
          "swarm.default",
          "--json",
        ]);
        expect(
          (
            JSON.parse(afterReset.out) as {
              items: Array<{ key: string; value: string; source: string }>;
            }
          ).items[0],
        ).toEqual({
          key: "swarm.default",
          value: LOCAL_SWARM_URL,
          source: "default",
        });
      },
    );
  },
);
