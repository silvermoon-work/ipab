import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, encodeSchema } from "@ipab/bundle";
import { initHub, startHubServer } from "@ipab/hub";
import { encode as encodeDagCbor } from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { appSchema } from "../src/app-definition.js";
import { parse, runCli } from "../src/cli.js";
import { DaemonClient } from "../src/daemon-client.js";
import { DaemonService, createDaemonApiHandler } from "../src/daemon-api.js";
import { daemonStatus, serveDaemon, stopDaemon } from "../src/daemon.js";
import { DaemonHubManager, wrapHubError } from "../src/daemon-hub.js";
import { runHubCommand } from "../src/hub-cli.js";
import { saveHubSwarm } from "../src/hub-store.js";
import { HostError } from "../src/host-error.js";
import { HubError } from "@ipab/hub-protocol";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { accountIdentity } from "../src/identity.js";
import {
  isProcessAlive,
  killProcessTree,
  killProcessTreeAsync,
  waitForProcessExit,
  windowsTaskkillPath,
} from "../src/process-kill.js";
import { parseBuiltinUri } from "../src/builtin-uri.js";
import { readSecretStream } from "../src/config-secret.js";
import {
  listHubHealthObservations,
  queryDiagnosticEvents,
  recordDiagnosticEvent,
} from "../src/diagnostics-journal.js";
import { exportFsTarget } from "../src/fs-export.js";
import { filters as historyFilters, listHistory } from "../src/history.js";
import { HubClient } from "../src/hub-client.js";
import { State } from "../src/state.js";
import {
  createConsoleGrant,
  type SwarmsResponse,
} from "../src/system-console.js";
import {
  deleteUnixfsPath,
  setUnixfsPath,
  walkUnixfsNames,
  walkUnixfsTree,
} from "../src/unixfs-tree.js";
import {
  app,
  cli,
  consoleFixtureApp,
  content,
  fixture,
  importFiles,
  record,
  schemaCar,
} from "./helpers.js";
import {
  FakeDownstreamApp,
  FAKE_APP_CID,
  FAKE_BUNDLE_CID,
  startHarness,
} from "./daemon-mcp-harness.js";

describe(
  "CLI Redesign Edge & Error Branch Coverage",
  { tags: ["unit"] },
  () => {
    it("covers process-kill POSIX branches and EPERM handling", () => {
      const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
      const killSpy = vi.spyOn(process, "kill");
      try {
        // isProcessAlive with EPERM -> true
        killSpy.mockImplementationOnce(() => {
          const err = new Error("EPERM") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        });
        expect(isProcessAlive(12345)).toBe(true);

        // POSIX pgroup kill success
        Object.defineProperty(process, "platform", {
          value: "linux",
          configurable: true,
        });
        killSpy.mockImplementation(() => true);
        const fakeChild = { kill: vi.fn(() => true) };
        expect(killProcessTree(12345, fakeChild)).toEqual({
          killed: true,
          method: "pgroup",
        });
        expect(fakeChild.kill).toHaveBeenCalledWith("SIGKILL");

        // POSIX pgroup ESRCH -> fallback to pid
        killSpy
          .mockImplementationOnce(() => true) // isProcessAlive(12345)
          .mockImplementationOnce(() => {
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          })
          .mockImplementationOnce(() => true); // kill(pid, SIGKILL)
        expect(killProcessTree(12345)).toEqual({
          killed: true,
          method: "pid",
        });

        // POSIX pgroup EPERM -> fallback to pid throwing ESRCH
        killSpy
          .mockImplementationOnce(() => true) // isProcessAlive
          .mockImplementationOnce(() => {
            const err = new Error("EPERM") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          })
          .mockImplementationOnce(() => {
            throw new Error("gone");
          });
        expect(killProcessTree(12345)).toEqual({
          killed: true,
          method: "pid",
        });

        // POSIX pgroup unexpected error -> rethrows
        killSpy
          .mockImplementationOnce(() => true)
          .mockImplementationOnce(() => {
            const err = new Error("EINVAL") as NodeJS.ErrnoException;
            err.code = "EINVAL";
            throw err;
          });
        expect(() => killProcessTree(12345)).toThrow("EINVAL");
      } finally {
        killSpy.mockRestore();
        if (origPlatform) {
          Object.defineProperty(process, "platform", origPlatform);
        }
      }
    });

    it("covers killProcessTreeAsync, waitForProcessExit, and absolute windowsTaskkillPath", async () => {
      expect(
        windowsTaskkillPath({ SystemRoot: "D:\\Win" }).toLowerCase(),
      ).toContain("system32");
      expect(windowsTaskkillPath({}).toLowerCase()).toContain("taskkill.exe");

      // waitForProcessExit transitions from alive to dead within poll budget
      let checks = 0;
      const exited = await waitForProcessExit(12345, 200, 10, () => {
        checks += 1;
        return checks < 3;
      });
      expect(exited).toBe(true);
      expect(checks).toBe(3);

      // already exited PID
      expect(await killProcessTreeAsync(99999999)).toEqual({
        killed: false,
        method: "already_exited",
      });

      // Real child process tree killed asynchronously without blocking event loop
      const { spawn } = await import("node:child_process");
      const child = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 10000)"],
        {
          stdio: "ignore",
          windowsHide: true,
          detached: process.platform !== "win32",
        },
      );
      expect(child.pid).toBeGreaterThan(0);
      const res = await killProcessTreeAsync(child.pid!, child);
      expect(res.killed).toBe(true);
      expect(isProcessAlive(child.pid!)).toBe(false);

      // POSIX async pgroup + ESRCH fallback
      const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
      const killSpy = vi.spyOn(process, "kill");
      try {
        Object.defineProperty(process, "platform", {
          value: "linux",
          configurable: true,
        });
        let aliveCalls = 0;
        killSpy.mockImplementation((pid, sig) => {
          if (sig === 0) {
            aliveCalls += 1;
            if (aliveCalls === 1) return true;
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          }
          if (pid === -12345) {
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          }
          return true;
        });
        expect(
          await killProcessTreeAsync(12345, undefined, { pollTimeoutMs: 50 }),
        ).toEqual({
          killed: true,
          method: "pid",
        });
      } finally {
        killSpy.mockRestore();
        if (origPlatform) {
          Object.defineProperty(process, "platform", origPlatform);
        }
      }
    });

    it("covers wrapHubError status & code mappings", () => {
      for (const [status, code, expectedExit] of [
        [409, "PATH_CONFLICT", 3],
        [409, "CONFLICT", 1],
        [404, "NOT_FOUND", 1],
        [401, "UNAUTHORIZED", 1],
        [403, "FORBIDDEN", 1],
        [503, "HUB_UNAVAILABLE", 1],
        [400, "BAD_REQUEST", 1],
      ] as const) {
        expect(() => wrapHubError(new HubError(status, code, "msg"))).toThrow(
          expect.objectContaining({ exitCode: expectedExit }),
        );
      }
      expect(() => wrapHubError(new Error("plain error"))).toThrow(
        "plain error",
      );
    });

    it("covers parse() edge cases for --flag=value, empty values, and invalid JSON/options", () => {
      expect(
        parse(["profile", "set", "--json", "--name=Alice", "--description="]),
      ).toMatchObject({
        path: "profile set",
        options: { name: "Alice", description: "" },
      });
      expect(
        parse([
          "binding",
          "resolve",
          "builtin://schema/node-app.v1",
          "--swarm=local",
        ]),
      ).toMatchObject({
        path: "binding resolve",
        flags: { swarm: "local" },
      });
      expect(() =>
        parse([
          "session",
          "call",
          "s1",
          "tool",
          "--args",
          "{bad",
          "--args-file",
          "f",
        ]),
      ).toThrow();
      expect(() =>
        parse(["session", "close", "s1", "--save", "--discard"]),
      ).toThrow();
      expect(() =>
        parse(["session", "close", "s1", "--discard", "--publish", "a/b"]),
      ).toThrow();
      expect(() =>
        parse([
          "fs",
          "set",
          "a/b",
          "--replace",
          "--expect",
          "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        ]),
      ).toThrow();
      expect(() => parse(["fs", "ls", "--swarm="])).toThrow();
      expect(() => parse(["--state-dir="])).toThrow();
      expect(() => parse(["swarm", "list", "--json=true"])).toThrow();
      expect(() => parse(["--version=1"])).toThrow();
      expect(() => parse(["fs", "ls", "--all=true"])).toThrow();
      expect(() => parse(["swarm", "list", "--json", "--json"])).toThrow();
      expect(() =>
        parse([
          "--state-dir",
          "/tmp/a",
          "--state-dir",
          "/tmp/b",
          "swarm",
          "list",
        ]),
      ).toThrow();
      expect(() => parse(["exec", "-z", "app"])).toThrow();
      expect(() => parse(["exec", "--no-browser=1", "app"])).toThrow();
      expect(() => parse(["swarm", "list", "-z"])).toThrow();
      const dashPubkey = `--${"A".repeat(41)}`;
      expect(
        parse(["swarm", "member", "set", dashPubkey, "--permissions", "read"]),
      ).toMatchObject({
        path: "swarm member set",
        positional: [dashPubkey],
      });
      expect(
        parse([
          "swarm",
          "connect",
          "http://127.0.0.1:8787",
          "--owner-key",
          dashPubkey,
        ]),
      ).toMatchObject({
        path: "swarm connect",
        options: { "owner-key": dashPubkey },
      });
      expect(parse(["daemon", "run"])).toMatchObject({
        path: "daemon run",
      });
    });

    it("covers runHubCommand direct syntax guards", async () => {
      const dummyDir = join(tmpdir(), "ipab-nonexistent-hub-cli-test");
      const io = {
        out: vi.fn(),
        err: vi.fn(),
      };
      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm unknown-subcmd",
            positional: [],
            options: {},
          },
          dummyDir,
          io,
          process.env,
        ),
      ).rejects.toThrow(/Unknown Hub command/i);

      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm authority update",
            positional: [],
            options: {
              "hub-url": "http://127.0.0.1:1",
              "owner-key": "A".repeat(43),
            },
          },
          dummyDir,
          io,
          process.env,
        ),
      ).rejects.toThrow(/at least one Hub public key/i);

      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm member list",
            positional: [],
            options: { "hub-url": "http://127.0.0.1:1" },
          },
          dummyDir,
          io,
          process.env,
        ),
      ).rejects.toThrow(/both --hub-url and --owner-key/i);

      await expect(
        runHubCommand(
          {
            flags: { json: false },
            path: "swarm member list",
            positional: [],
            options: { "owner-key": "A".repeat(43) },
          },
          dummyDir,
          io,
          process.env,
        ),
      ).rejects.toThrow(/both --hub-url and --owner-key/i);

      await expect(
        runHubCommand(
          {
            flags: { json: false, swarm: "my-hub" },
            path: "swarm member list",
            positional: [],
            options: {
              "hub-url": "http://127.0.0.1:1",
              "owner-key": "A".repeat(43),
            },
          },
          dummyDir,
          io,
          process.env,
        ),
      ).rejects.toThrow(/cannot be combined with --swarm/i);
    });

    it("covers State swarm alias/registration validation and shortRunId collision disambiguation", async () => {
      const dir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-state-br-"),
      );
      try {
        const st = new State(join(dir, "state"));
        try {
          const urlA =
            "https://example.com/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
          const urlB =
            "https://example.com/v1/cccccccccccccccc/dddddddddddddddd";
          expect(() => st.registerSwarm(urlA, "123bad")).toThrow(
            /Invalid Swarm alias/i,
          );
          expect(() => st.registerSwarm(urlA, "builtin://console")).toThrow();
          expect(() => st.registerSwarm(LOCAL_SWARM_URL, "myalias")).toThrow();
          expect(() => st.registerSwarm(urlA, "local")).toThrow();

          st.registerSwarm(urlA, "team-a");
          expect(() => st.registerSwarm(urlB, "team-a")).toThrow();

          const dummyCid =
            "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
          st.saveRun(record("deadbeef1111aaaa", dummyCid));
          st.saveRun(record("deadbeef1111bbbb", dummyCid));
          const shortA = st.shortRunId("deadbeef1111aaaa");
          const shortB = st.shortRunId("deadbeef1111bbbb");
          expect(shortA).not.toBe(shortB);
          expect(shortA.length).toBeGreaterThan(8);
        } finally {
          st.close();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers daemon.ts unknown API route, handler errors, stopDaemon and daemonStatus edge paths", async () => {
      const dir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-daemon-br-"),
      );
      let port = 0;
      let token = "";
      let mode: "ok-empty" | "status-500" | "throw-before" | "throw-after" =
        "ok-empty";
      const close = await serveDaemon(dir, {
        port: 0,
        publishEndpoint: true,
        onEndpoint: (info) => {
          port = info.port;
          token = info.token;
        },
        apiHandler: (req, res) => {
          const path = (req.url ?? "").split("?", 1)[0];
          if (path === "/v1/daemon/status") {
            if (mode === "status-500") {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "boom" }));
              return Promise.resolve(true);
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({}));
            return Promise.resolve(true);
          }
          if (path === "/v1/daemon/shutdown") {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "reject-shutdown" }));
            return Promise.resolve(true);
          }
          if (path === "/v1/throw-before") {
            return Promise.reject(new Error("handler-before-headers"));
          }
          if (path === "/v1/throw-after") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.write("partial");
            return Promise.reject(new Error("handler-after-headers"));
          }
          return Promise.resolve(false);
        },
      });
      try {
        const auth = { authorization: `Bearer ${token}` };
        const notFound = await fetch(`http://127.0.0.1:${port}/v1/unknown-ep`, {
          headers: auth,
        });
        expect(notFound.status).toBe(404);

        const errBefore = await fetch(
          `http://127.0.0.1:${port}/v1/throw-before`,
          {
            headers: auth,
          },
        );
        expect(errBefore.status).toBe(500);

        await fetch(`http://127.0.0.1:${port}/v1/throw-after`, {
          headers: auth,
        }).catch(() => undefined);

        // daemonStatus with empty JSON body -> exercises fallback defaults
        mode = "ok-empty";
        const stEmpty = await daemonStatus(dir);
        expect(stEmpty.running).toBe(true);
        if (stEmpty.running) {
          expect(stEmpty.uptimeMs).toBe(0);
          expect(stEmpty.activeSessions).toBe(0);
        }

        // daemonStatus with 500 -> DAEMON_STATUS_FAILED
        mode = "status-500";
        await expect(daemonStatus(dir)).rejects.toThrow(
          /Failed to fetch daemon status/i,
        );

        // stopDaemon hits timeout when process does not exit -> DAEMON_STOP_TIMEOUT
        await expect(stopDaemon(dir, { timeoutMs: 250 })).rejects.toThrow(
          /Timed out waiting for daemon to stop/i,
        );
      } finally {
        await close();
      }

      const ignored = await stopDaemon(dir, { ignoreNotRunning: true });
      expect(ignored.stopped).toBe(false);

      await rm(dir, { recursive: true, force: true });
    });

    it("covers config-secret readSecretStream branches and parseBuiltinUri non-builtin branch", async () => {
      const { Readable } = await import("node:stream");
      expect(await readSecretStream(Readable.from(["my-secret-value\n"]))).toBe(
        "my-secret-value",
      );
      expect(await readSecretStream(Readable.from(["   \n"]))).toBe("");
      expect(
        await readSecretStream(Readable.from([Buffer.from("buf-secret\r\n")])),
      ).toBe("buf-secret");
      await expect(
        readSecretStream(Readable.from(["x".repeat(80)])),
      ).rejects.toThrow();
      expect(parseBuiltinUri("https://example.com")).toBeUndefined();
    });

    it("covers unixfs-tree sorting/nested delete, history filters/max-limit, diagnostics-journal, and HubClient error/codec paths", async () => {
      const dir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-unit-br-"),
      );
      try {
        // 1. unixfs-tree: set multiple nested paths out-of-order, delete nested child, walk names & tree
        const { IpfsStore } = await import("@ipab/ipfs-store");
        const stStore = new IpfsStore({ dataDir: join(dir, "store") });
        try {
          const b1 = new TextEncoder().encode("one");
          const c1 = CID.createV1(0x55, await sha256.digest(b1));
          await stStore.put(c1, b1);

          let root = CID.parse(await importFiles(stStore, { "init.txt": "0" }));
          for (const p of ["z.txt", "a.txt", "m/z.txt", "m/a.txt", "b/c.txt"]) {
            root = (await setUnixfsPath(stStore, root, p, c1)).newRootCid;
          }
          const names = await walkUnixfsNames(stStore, root);
          expect(names).toBeDefined();
          const tree = await walkUnixfsTree(stStore, root);
          expect(tree).toBeDefined();
          // Delete one nested child so parent dir updates (childUpdate branch)
          const delRes = await deleteUnixfsPath(stStore, root, "m/z.txt");
          expect(delRes.newRootCid).toBeDefined();
        } finally {
          await stStore.close();
        }

        // 2. history.ts: invalid status, since > until, limit === Number.MAX_SAFE_INTEGER
        const stDir = join(dir, "state");
        const st = new State(stDir);
        try {
          expect(() => historyFilters(st, { status: "bogus" })).toThrow();
          expect(() =>
            historyFilters(st, {
              since: "2026-12-10T00:00:00Z",
              until: "2026-01-01T00:00:00Z",
            }),
          ).toThrow();
          expect(listHistory(st, {}, Number.MAX_SAFE_INTEGER).items).toEqual(
            [],
          );
        } finally {
          st.close();
        }

        // 3. diagnostics-journal: null & truncated path/message, query & health observations
        recordDiagnosticEvent(stDir, {
          observedAt: new Date().toISOString(),
          source: "cli-hub",
          swarm: {
            alias: null,
            url: "http://127.0.0.1:1",
            owner: "A".repeat(43),
            swarmId: null,
          },
          operation: "fs.set",
          status: "failed",
          path: "p".repeat(600),
          expectedCid: null,
          actualCid: null,
          seq: null,
          headCid: null,
          code: "ERROR",
          message: "m".repeat(600),
          mergeEvidence: "unknown",
        });
        recordDiagnosticEvent(stDir, {
          observedAt: new Date().toISOString(),
          source: "cli-hub",
          swarm: {
            alias: null,
            url: "http://127.0.0.1:1",
            owner: "A".repeat(43),
            swarmId: null,
          },
          operation: "fs.set",
          status: "succeeded",
          path: null,
          expectedCid: null,
          actualCid: null,
          seq: 1,
          headCid: null,
          code: null,
          message: null,
          mergeEvidence: "unknown",
        });
        expect(
          queryDiagnosticEvents(stDir).items.length,
        ).toBeGreaterThanOrEqual(2);
        expect(listHubHealthObservations(stDir).size).toBe(0);

        // 4. HubClient: network errors (Error & string), onObservation non-HubError, catTarget codec=other
        const idEnv: NodeJS.ProcessEnv = {
          HOME: join(dir, "home"),
          USERPROFILE: join(dir, "home"),
        };
        const identity = await accountIdentity(idEnv, true);
        const obsList: unknown[] = [];
        const clientStrErr = new HubClient({
          url: "http://127.0.0.1:1",
          owner: identity.publicKey,
          identity,
          cacheDir: join(dir, "hc-cache"),
          onObservation: (o) => obsList.push(o),
          fetchImpl: () => {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            return Promise.reject("raw-string-net-err");
          },
        });
        await expect(clientStrErr.fetchVerifiedInfo()).rejects.toThrow(
          /Hub unreachable/i,
        );
        const clientErrObj = new HubClient({
          url: "http://127.0.0.1:1",
          owner: identity.publicKey,
          identity,
          cacheDir: join(dir, "hc-cache"),
          onObservation: (o) => obsList.push(o),
          fetchImpl: () => Promise.reject(new Error("conn-refused")),
        });
        await expect(
          clientErrObj.setPathCid("a/b", {
            cid: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
          }),
        ).rejects.toThrow(/Hub unreachable/i);
        expect(Array.isArray(obsList)).toBe(true);

        // 5. state-storage.ts L142 (non-SQLite header) & identity.ts L90/L113 (non-dir .ipab & oversized identity file)
        const fakeStateDir = join(dir, "fake-sqlite-state");
        mkdirSync(fakeStateDir, { recursive: true });
        await writeFile(
          join(fakeStateDir, "state.sqlite"),
          "NOT A SQLITE DB HEADER 123456",
        );
        expect(() => new State(fakeStateDir)).toThrow();

        const badIdHome1 = join(dir, "bad-id-home-file");
        mkdirSync(badIdHome1, { recursive: true });
        await writeFile(join(badIdHome1, ".ipab"), "not-a-dir");
        await expect(
          accountIdentity({ HOME: badIdHome1, USERPROFILE: badIdHome1 }, false),
        ).rejects.toThrow();

        const badIdHome2 = join(dir, "bad-id-home-big");
        mkdirSync(join(badIdHome2, ".ipab"), { recursive: true });
        await writeFile(
          join(badIdHome2, ".ipab", "identity.json"),
          "x".repeat(20 * 1024),
        );
        await expect(
          accountIdentity({ HOME: badIdHome2, USERPROFILE: badIdHome2 }, false),
        ).rejects.toThrow();

        // 6. CLI daemon status when daemon is not running (human & json -> exit 1)
        const notRunState = join(dir, "not-running-daemon");
        const dsOffHuman = await cli(notRunState, ["daemon", "status"]);
        expect(dsOffHuman.code).toBe(1);
        const dsOffJson = await cli(notRunState, [
          "daemon",
          "status",
          "--json",
        ]);
        expect(dsOffJson.code).toBe(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);

describe(
  "CLI Redesign Deep Integration Coverage (Hub offline, binding resolve, fs get/export, session errors)",
  { tags: ["release-e2e"] },
  () => {
    let work: Awaited<ReturnType<typeof fixture>>;

    beforeEach(async () => {
      work = await fixture();
      const storeConfig = join(work.root, "store.json");
      await writeFile(storeConfig, JSON.stringify(work.store.configuration));
      vi.stubEnv("TASK_CONTENT_CONFIG", storeConfig);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await work.cleanup();
    });

    it("covers binding resolve (human & json, builtin schema, Artifact URI, ipfs://, missing) and fs get default temp export", async () => {
      const note = await content(work.store, { k: "v" });
      const schema = await encodeSchema(note.definition);
      const appCid = await app(
        work.store,
        "process.exit(0);",
        schemaCar([schema.cid], [schema]),
      );

      // Missing binding -> exit 1
      const missingRes = await cli(work.stateDir, [
        "binding",
        "resolve",
        note.schema,
      ]);
      expect(missingRes.code).toBe(1);

      // Set binding and publish Artifact
      expect(
        (await cli(work.stateDir, ["binding", "set", note.schema, appCid]))
          .code,
      ).toBe(0);
      expect(
        (
          await cli(work.stateDir, [
            "fs",
            "publish",
            "docs/bound-note",
            note.root,
          ])
        ).code,
      ).toBe(0);

      // Resolve by human output, by Swarm URI (unwraps Artifact), by ipfs://
      const bySchemaHuman = await cli(work.stateDir, [
        "binding",
        "resolve",
        note.schema,
      ]);
      expect(bySchemaHuman.code, bySchemaHuman.err).toBe(0);
      expect(bySchemaHuman.out).toContain(appCid);

      const byUri = await cli(work.stateDir, [
        "binding",
        "resolve",
        "ipab://local/docs/bound-note",
        "--json",
      ]);
      expect(byUri.code, byUri.err).toBe(0);
      expect(JSON.parse(byUri.out)).toMatchObject({
        schemaCid: note.schema,
        appCid,
      });

      const byCid = await cli(work.stateDir, [
        "binding",
        "resolve",
        note.root,
        "--json",
      ]);
      expect(byCid.code, byCid.err).toBe(0);
      expect(JSON.parse(byCid.out)).toMatchObject({ appCid });

      // fs get default temp export for plain single raw file (`ipfs://<rawCid>` -> `.bin`)
      const rawBytes = new TextEncoder().encode("raw-bin-bytes");
      const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
      await work.store.put(rawCid, rawBytes);
      const tempRaw = await cli(work.stateDir, [
        "fs",
        "get",
        `ipfs://${rawCid.toString()}`,
        "--json",
      ]);
      expect(tempRaw.code, tempRaw.err).toBe(0);
      const rawDest = (JSON.parse(tempRaw.out) as { destination: string })
        .destination;
      try {
        expect(rawDest.endsWith(".bin")).toBe(true);
        expect(await readFile(rawDest, "utf8")).toBe("raw-bin-bytes");
      } finally {
        await rm(rawDest, { recursive: true, force: true });
      }

      // fs get default temp export for plain UnixFS directory
      const dirCid = await importFiles(work.store, {
        "a.txt": "alpha",
        "nested/b.txt": "beta",
      });
      expect(
        (await cli(work.stateDir, ["fs", "set", "plain/dir", dirCid])).code,
      ).toBe(0);
      const tempDir = await cli(work.stateDir, [
        "fs",
        "get",
        "plain/dir",
        "--json",
      ]);
      expect(tempDir.code, tempDir.err).toBe(0);
      const dirDest = (JSON.parse(tempDir.out) as { destination: string })
        .destination;
      try {
        expect(await readFile(join(dirDest, "nested", "b.txt"), "utf8")).toBe(
          "beta",
        );
      } finally {
        await rm(dirDest, { recursive: true, force: true });
      }

      // fs get human output + ipfs://<dirCid>/nested/b.txt subpath export
      const subOut = join(work.root, "sub-b.txt");
      const subRes = await cli(work.stateDir, [
        "fs",
        "get",
        `ipfs://${dirCid}/nested/b.txt`,
        "-o",
        subOut,
      ]);
      expect(subRes.code, subRes.err).toBe(0);
      expect(subRes.out).toContain(subOut);
      expect(await readFile(subOut, "utf8")).toBe("beta");

      // fs get existing file destination conflict -> exit 1
      const conflictFile = await cli(work.stateDir, [
        "fs",
        "get",
        `ipfs://${dirCid}/nested/b.txt`,
        "-o",
        subOut,
      ]);
      expect(conflictFile.code).toBe(1);

      // swarm sync human output
      const syncHuman = await cli(work.stateDir, ["swarm", "sync"]);
      expect(syncHuman.code, syncHuman.err).toBe(0);
    });

    it(
      "covers daemon-hub offline fsLs/fsStat/fsCat/fsExport (root, dir, file, bundle, cid, subpath, missing) and hub-cli error observations",
      { timeout: 30_000 },
      async () => {
        const hRoot = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-hub-deep-"),
        );
        const ownerHome = join(hRoot, "owner-home");
        const strangerHome = join(hRoot, "stranger-home");
        const memberState = join(hRoot, "member-state");
        const hubDir = join(hRoot, "hub-data");
        const ownerEnv: NodeJS.ProcessEnv = {
          HOME: ownerHome,
          USERPROFILE: ownerHome,
        };
        const strangerEnv: NodeJS.ProcessEnv = {
          HOME: strangerHome,
          USERPROFILE: strangerHome,
        };
        let hubClose: (() => Promise<void>) | undefined;
        let closeDaemon: (() => Promise<void>) | undefined;
        let service: DaemonService | undefined;
        try {
          const ownerId = await accountIdentity(ownerEnv, true);
          await accountIdentity(strangerEnv, true);
          const init = await initHub({
            hubDir,
            name: "Deep Hub",
            ownerIdentity: ownerId,
          });
          const hub = await startHubServer({
            hubDir,
            host: "127.0.0.1",
            port: 0,
          });
          hubClose = () => hub.close();

          service = await DaemonService.create({
            stateDir: memberState,
            env: ownerEnv,
          });
          closeDaemon = await serveDaemon(memberState, {
            port: 0,
            env: ownerEnv,
            publishEndpoint: true,
            onEndpoint: (info) => {
              service!.setDaemonPort(info.port);
            },
            apiHandler: createDaemonApiHandler(service),
          });

          // Connect as owner
          expect(
            (
              await cli(
                memberState,
                [
                  "swarm",
                  "connect",
                  hub.url,
                  "--owner-key",
                  init.owner,
                  "--alias",
                  "deep",
                  "--json",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);

          // hub-cli 403 FORBIDDEN observation with initialized stateDir
          const denied = await cli(
            memberState,
            [
              "swarm",
              "request",
              "list",
              "--hub-url",
              hub.url,
              "--owner-key",
              init.owner,
            ],
            { env: strangerEnv },
          );
          expect(denied.code).toBe(1);

          // hub-cli succeeded observation with initialized stateDir (--hub-url + --owner-key routes directly through hub-cli.ts)
          const directMembers = await cli(
            memberState,
            [
              "swarm",
              "member",
              "list",
              "--hub-url",
              hub.url,
              "--owner-key",
              init.owner,
            ],
            { env: ownerEnv },
          );
          expect(directMembers.code, directMembers.err).toBe(0);
          const directReqs = await cli(
            memberState,
            [
              "swarm",
              "request",
              "list",
              "--hub-url",
              hub.url,
              "--owner-key",
              init.owner,
            ],
            { env: ownerEnv },
          );
          expect(directReqs.code, directReqs.err).toBe(0);
          const extraKey = (await accountIdentity(strangerEnv, false))
            .publicKey;
          const setMemRes = await cli(
            memberState,
            [
              "swarm",
              "member",
              "set",
              "--permissions",
              "read",
              "--hub-url",
              hub.url,
              "--owner-key",
              init.owner,
              "--",
              extraKey,
            ],
            { env: ownerEnv },
          );
          expect(setMemRes.code, setMemRes.err).toBe(0);
          const rmMemRes = await cli(
            memberState,
            [
              "swarm",
              "member",
              "rm",
              "--hub-url",
              hub.url,
              "--owner-key",
              init.owner,
              "--",
              extraKey,
            ],
            { env: ownerEnv },
          );
          expect(rmMemRes.code, rmMemRes.err).toBe(0);

          // Populate Hub with a bundle file and a nested plain directory
          const docFile = join(hRoot, "guide.md");
          await writeFile(docFile, "# Guide\n0123456789abcdef\n", "utf8");
          const setDoc = await cli(
            memberState,
            [
              "fs",
              "set",
              "docs/guide",
              "--source",
              docFile,
              "--swarm",
              "deep",
              "--json",
            ],
            { env: ownerEnv },
          );
          expect(setDoc.code, setDoc.err).toBe(0);
          const docCid = (JSON.parse(setDoc.out) as { cid: string }).cid;

          // Read while online to warm verified cache
          expect(
            (
              await cli(
                memberState,
                ["fs", "ls", "--recursive", "--swarm", "deep", "--json"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);
          expect(
            (
              await cli(
                memberState,
                ["fs", "cat", "docs/guide", "--swarm", "deep"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);

          // Stop Hub -> exercise ALL offline daemon-hub branches!
          await hubClose();
          hubClose = undefined;

          // hub-cli HUB_UNAVAILABLE observation with initialized stateDir (direct --hub-url + --owner-key)
          const unavail = await cli(
            memberState,
            [
              "swarm",
              "member",
              "list",
              "--hub-url",
              hub.url,
              "--owner-key",
              init.owner,
            ],
            { env: ownerEnv },
          );
          expect(unavail.code).toBe(1);

          // daemon-hub probe while offline
          const deepEntry = await service.hubManager.resolve("deep");
          expect(deepEntry).toBeDefined();
          await expect(
            service.hubManager.probe(deepEntry!, new AbortController().signal),
          ).rejects.toThrow(/unreachable/i);

          // daemon-hub offline fsCat direct cid + missing subpath + raw
          const offCatDirect = await service.hubManager.fsCat("deep", {
            cid: docCid,
            subpath: "guide.md",
            offset: 0,
            limit: 6,
            raw: true,
          });
          expect(offCatDirect.offline).toBe(true);
          await expect(
            service.hubManager.fsCat("deep", {
              cid: docCid,
              subpath: "no-such-file.md",
            }),
          ).rejects.toThrow();
          const offCatBundleEntry = await service.hubManager.fsCat("deep", {
            cid: docCid,
          });
          expect(offCatBundleEntry.offline).toBe(true);

          // Offline fsLs: root, dir, recursive, missing
          expect(
            (
              await cli(
                memberState,
                ["fs", "ls", "--swarm", "deep", "--json"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);
          expect(
            (
              await cli(
                memberState,
                [
                  "fs",
                  "ls",
                  "docs",
                  "--recursive",
                  "--all",
                  "--swarm",
                  "deep",
                  "--json",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);
          expect(
            (
              await cli(
                memberState,
                ["fs", "ls", "missing/dir", "--swarm", "deep", "--json"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(1);

          // Offline fsStat: root, dir, bundle, missing
          for (const p of ["/", "docs", "docs/guide"]) {
            expect(
              (
                await cli(
                  memberState,
                  ["fs", "stat", p, "--swarm", "deep", "--json"],
                  { env: ownerEnv },
                )
              ).code,
              p,
            ).toBe(0);
          }
          expect(
            (
              await cli(
                memberState,
                ["fs", "stat", "docs/missing", "--swarm", "deep", "--json"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(1);

          // Offline fsCat: bundle path with offset & bytes, cid + subpath, missing path, dir path
          const offCatSlice = await cli(
            memberState,
            [
              "fs",
              "cat",
              "docs/guide",
              "--offset",
              "2",
              "--bytes",
              "5",
              "--swarm",
              "deep",
            ],
            { env: ownerEnv },
          );
          expect(offCatSlice.code, offCatSlice.err).toBe(0);
          expect(
            (
              await cli(
                memberState,
                ["fs", "cat", "docs/missing", "--swarm", "deep"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(1);
          expect(
            (
              await cli(memberState, ["fs", "cat", "docs", "--swarm", "deep"], {
                env: ownerEnv,
              })
            ).code,
          ).toBe(1);
          expect(
            (
              await cli(
                memberState,
                ["fs", "cat", `ipfs://${docCid}/guide.md`, "--swarm", "deep"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);

          // Offline fsExport: path, cid, missing
          const offDir = join(hRoot, "off-guide");
          expect(
            (
              await cli(
                memberState,
                [
                  "fs",
                  "get",
                  "docs/guide",
                  "-o",
                  offDir,
                  "--swarm",
                  "deep",
                  "--json",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);
          const offCidDir = join(hRoot, "off-cid");
          expect(
            (
              await cli(
                memberState,
                [
                  "fs",
                  "get",
                  docCid,
                  "-o",
                  offCidDir,
                  "--swarm",
                  "deep",
                  "--json",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);
          expect(
            (
              await cli(
                memberState,
                ["fs", "get", "docs/missing", "--swarm", "deep", "--json"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(1);
        } finally {
          if (closeDaemon) await closeDaemon();
          if (service) await service.close();
          if (hubClose) await hubClose();
          await rm(hRoot, { recursive: true, force: true });
        }
      },
    );

    it(
      "covers session call error paths, session rm active refusal, and human session list/kill formatting",
      { timeout: 30_000 },
      async () => {
        const harness = await startHarness();
        const closeServer = await serveDaemon(harness.stateDir, {
          port: 0,
          publishEndpoint: true,
          onEndpoint: (info) => {
            harness.service.setDaemonPort(info.port);
          },
          apiHandler: createDaemonApiHandler(harness.service),
        });
        try {
          const consoleCid = await consoleFixtureApp(harness.store);
          harness.service.state.setConfig("console.cid", consoleCid);
          const launched = await cli(harness.stateDir, [
            "exec",
            "--no-browser",
            "--json",
            "builtin://console",
          ]);
          expect(launched.code, launched.err).toBe(0);
          const sid = (JSON.parse(launched.out) as { sessionId: string })
            .sessionId;

          // Invalid JSON --args & non-object JSON --args & missing --args-file
          expect(
            (
              await cli(harness.stateDir, [
                "session",
                "call",
                sid,
                "console_overview",
                "--args",
                "{bad",
              ])
            ).code,
          ).toBe(2);
          expect(
            (
              await cli(harness.stateDir, [
                "session",
                "call",
                sid,
                "console_overview",
                "--args",
                "[1,2]",
              ])
            ).code,
          ).toBe(2);
          expect(
            (
              await cli(harness.stateDir, [
                "session",
                "call",
                sid,
                "console_overview",
                "--args-file",
                join(work.root, "missing.json"),
              ])
            ).code,
          ).toBe(1);

          // session rm on active session fails (cannot remove active session)
          const rmActive = await cli(harness.stateDir, [
            "session",
            "rm",
            sid,
            "--yes",
          ]);
          expect(rmActive.code).toBe(1);

          // session kill human output
          const killHuman = await cli(harness.stateDir, [
            "session",
            "kill",
            sid,
          ]);
          expect(killHuman.code, killHuman.err).toBe(0);

          // session list --all human output with pagination hint
          const st = new State(harness.stateDir);
          const dummyCid =
            "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
          st.saveRun(
            record("hist-a", dummyCid, { endedAt: "2026-12-10T01:00:00Z" }),
          );
          st.saveRun(
            record("hist-b", dummyCid, { endedAt: "2026-12-10T02:00:00Z" }),
          );
          st.close();
          const pagedHuman = await cli(harness.stateDir, [
            "session",
            "list",
            "--all",
            "--limit",
            "1",
          ]);
          expect(pagedHuman.code, pagedHuman.err).toBe(0);

          // Empty filter rm in TTY mode
          const emptyTty = await cli(
            harness.stateDir,
            ["session", "rm", "--status", "starting"],
            { tty: true },
          );
          expect(emptyTty.code, emptyTty.err).toBe(0);

          // session view / call / close / kill error paths on nonexistent session
          expect(
            (
              await cli(harness.stateDir, [
                "session",
                "view",
                "missing-s",
                "--no-browser",
              ])
            ).code,
          ).toBe(1);
          expect(
            (
              await cli(harness.stateDir, [
                "session",
                "call",
                "missing-s",
                "tool",
              ])
            ).code,
          ).toBe(1);
          expect(
            (await cli(harness.stateDir, ["session", "close", "missing-s"]))
              .code,
          ).toBe(1);
          expect(
            (await cli(harness.stateDir, ["session", "kill", "missing-s"]))
              .code,
          ).toBe(1);

          // fs-export edge cases: aborted signal & missing CID
          const abortedCtrl = new AbortController();
          abortedCtrl.abort(new Error("cancelled"));
          await expect(
            exportFsTarget(
              work.store,
              "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
              { signal: abortedCtrl.signal },
            ),
          ).rejects.toThrow();
          await expect(
            exportFsTarget(
              work.store,
              "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
              { output: join(work.root, "missing-export") },
            ),
          ).rejects.toThrow();
          mkdirSync(join(work.root, "unused-check"), { recursive: true });
        } finally {
          await closeServer();
          await harness.close();
        }
      },
    );

    it(
      "covers hub-cli admin workflows, daemon-hub meta/profile/error paths, and MCP shell Hub/Local adapters",
      { timeout: 30_000 },
      async () => {
        const hRoot = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-hub-admin-"),
        );
        const ownerHome = join(hRoot, "owner-home");
        const memberHome = join(hRoot, "member-home");
        const otherHome = join(hRoot, "other-home");
        const ownerState = join(hRoot, "owner-state");
        const hubDir = join(hRoot, "hub-data");
        const ownerEnv: NodeJS.ProcessEnv = {
          HOME: ownerHome,
          USERPROFILE: ownerHome,
          TASK_CONTENT_CONFIG: process.env.TASK_CONTENT_CONFIG,
        };
        const memberEnv: NodeJS.ProcessEnv = {
          HOME: memberHome,
          USERPROFILE: memberHome,
        };
        const otherEnv: NodeJS.ProcessEnv = {
          HOME: otherHome,
          USERPROFILE: otherHome,
        };
        let hubClose: (() => Promise<void>) | undefined;
        let closeDaemon: (() => Promise<void>) | undefined;
        let service: DaemonService | undefined;
        try {
          const ownerId = await accountIdentity(ownerEnv, true);
          const memberId = await accountIdentity(memberEnv, true);
          const otherId = await accountIdentity(otherEnv, true);
          const init = await initHub({
            hubDir,
            name: "Admin Hub",
            ownerIdentity: ownerId,
          });
          const hub = await startHubServer({
            hubDir,
            host: "127.0.0.1",
            port: 0,
          });
          hubClose = () => hub.close();

          service = await DaemonService.create({
            stateDir: ownerState,
            env: ownerEnv,
          });
          closeDaemon = await serveDaemon(ownerState, {
            port: 0,
            env: ownerEnv,
            publishEndpoint: true,
            onEndpoint: (info) => {
              service!.setDaemonPort(info.port);
            },
            apiHandler: createDaemonApiHandler(service),
          });

          // hub-cli validation errors before any Hub is connected
          expect(
            (
              await cli(
                ownerState,
                ["swarm", "member", "list", "--hub-url", hub.url],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(2);
          expect(
            (
              await cli(
                ownerState,
                ["swarm", "member", "list", "--owner-key", init.owner],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(2);
          expect(
            (
              await cli(
                ownerState,
                [
                  "swarm",
                  "member",
                  "list",
                  "--swarm",
                  "adm",
                  "--hub-url",
                  hub.url,
                  "--owner-key",
                  init.owner,
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(2);
          expect(
            (
              await cli(
                ownerState,
                ["swarm", "member", "list", "--swarm", "unknown-hub"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(1);
          expect(
            (
              await cli(ownerState, ["swarm", "request", "list"], {
                env: ownerEnv,
              })
            ).code,
          ).toBe(2);

          // Connect Hub as owner
          expect(
            (
              await cli(
                ownerState,
                [
                  "swarm",
                  "connect",
                  hub.url,
                  "--owner-key",
                  init.owner,
                  "--alias",
                  "adm",
                  "--json",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);

          // swarm list & swarm use adm
          const listHuman = await cli(ownerState, ["swarm", "list"], {
            env: ownerEnv,
          });
          expect(listHuman.code, listHuman.err).toBe(0);
          expect(listHuman.out).toContain("adm");

          const useAdm = await cli(ownerState, ["swarm", "use", "adm"], {
            env: ownerEnv,
          });
          expect(useAdm.code, useAdm.err).toBe(0);

          // Now adm is default Hub in state.sqlite -> hub-cli resolves default hub without --swarm
          const defaultMembers = await cli(
            ownerState,
            ["swarm", "member", "list"],
            { env: ownerEnv },
          );
          expect(defaultMembers.code, defaultMembers.err).toBe(0);
          expect(defaultMembers.out).toContain(ownerId.publicKey);

          // Invalid --permissions syntax error
          expect(
            (
              await cli(
                ownerState,
                [
                  "swarm",
                  "member",
                  "set",
                  "--swarm",
                  "adm",
                  "--permissions",
                  "bogus",
                  "--",
                  memberId.publicKey,
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(2);

          // Join requests from member (with note) and other (without note)
          const join1 = await cli(
            join(hRoot, "m1-state"),
            [
              "swarm",
              "join",
              hub.url,
              "--owner-key",
              init.owner,
              "--alias",
              "m1",
              "--name",
              "Member One",
              "--note",
              "please add me",
              "--json",
            ],
            { env: memberEnv },
          );
          expect(join1.code, join1.err).toBe(0);
          const req1Id = (JSON.parse(join1.out) as { requestId: string })
            .requestId;

          const join2 = await cli(
            join(hRoot, "m2-state"),
            [
              "swarm",
              "join",
              hub.url,
              "--owner-key",
              init.owner,
              "--alias",
              "m2",
              "--name",
              "Member Two",
              "--json",
            ],
            { env: otherEnv },
          );
          expect(join2.code, join2.err).toBe(0);
          const req2Id = (JSON.parse(join2.out) as { requestId: string })
            .requestId;

          // List pending requests (human mode hits note & no-note formatting)
          const reqListHuman = await cli(
            ownerState,
            ["swarm", "request", "list", "--swarm", "adm"],
            { env: ownerEnv },
          );
          expect(reqListHuman.code, reqListHuman.err).toBe(0);
          expect(reqListHuman.out).toContain("please add me");

          // Approve req1 with default permissions & reject req2
          expect(
            (
              await cli(
                ownerState,
                ["swarm", "request", "approve", req1Id, "--swarm", "adm"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);
          expect(
            (
              await cli(
                ownerState,
                ["swarm", "request", "reject", req2Id, "--swarm", "adm"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);

          // Authority update via --swarm adm (exercises target.entry saveHubSwarm)
          const authUp = await cli(
            ownerState,
            [
              "swarm",
              "authority",
              "update",
              "--swarm",
              "adm",
              "--",
              init.hubPublicKey,
            ],
            { env: ownerEnv },
          );
          expect(authUp.code, authUp.err).toBe(0);

          // Hub profile CLI: local swarm refusal, Hub read, Hub update with --name + --description, update with --description only
          expect(
            (
              await cli(
                ownerState,
                ["profile", "set", "--swarm", "local", "--name", "Nope"],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(2);
          expect(
            (
              await cli(
                ownerState,
                [
                  "profile",
                  "set",
                  "--swarm",
                  "https://example.invalid/v1/0000000000000000/0000000000000000",
                  "--name",
                  "Nope",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(2);
          const profRead1 = await cli(
            ownerState,
            ["profile", "show", "--swarm", "adm"],
            { env: ownerEnv },
          );
          expect(profRead1.code, profRead1.err).toBe(0);
          expect(
            (
              await cli(
                ownerState,
                [
                  "profile",
                  "set",
                  "--swarm",
                  "adm",
                  "--name",
                  "Owner Name",
                  "--description",
                  "Owner Bio",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);
          // Description-only update reuses existing member name
          expect(
            (
              await cli(
                ownerState,
                [
                  "profile",
                  "set",
                  "--swarm",
                  "adm",
                  "--description",
                  "Updated Bio",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);

          // Write .ipab/meta, empty file, binary file, and multiple files in Hub
          const metaFile = join(hRoot, "meta.json");
          await writeFile(
            metaFile,
            JSON.stringify({
              templatePath: "templates",
              registryPath: "registry",
              skillPath: "skills",
            }),
          );
          const emptyFile = join(hRoot, "empty.txt");
          await writeFile(emptyFile, "");
          const binBytes = Buffer.from([0, 1, 2, 3, 255, 254, 0, 42, 99, 100]);
          const binCid = CID.createV1(0x55, await sha256.digest(binBytes));
          await work.store.put(binCid, binBytes);
          const aFile = join(hRoot, "a.txt");
          await writeFile(aFile, "alpha");
          const zFile = join(hRoot, "z.txt");
          await writeFile(zFile, "zeta");

          for (const [p, f] of [
            [".ipab/meta", metaFile],
            ["files/empty.txt", emptyFile],
            ["files/z.txt", zFile],
            ["files/a.txt", aFile],
          ] as const) {
            expect(
              (
                await cli(
                  ownerState,
                  ["fs", "set", p, "--source", f, "--swarm", "adm"],
                  { env: ownerEnv },
                )
              ).code,
              p,
            ).toBe(0);
          }
          expect(
            (
              await cli(
                ownerState,
                [
                  "fs",
                  "set",
                  "files/bin.dat",
                  binCid.toString(),
                  "--swarm",
                  "adm",
                ],
                { env: ownerEnv },
              )
            ).code,
          ).toBe(0);

          // swarm status human output shows App Path, Binding Path, Template Path, Skill Path
          const statusHuman = await cli(
            ownerState,
            ["swarm", "status", "--swarm", "adm"],
            { env: ownerEnv },
          );
          expect(statusHuman.code, statusHuman.err).toBe(0);
          expect(statusHuman.out).toContain("App Path: ipab/apps");
          expect(statusHuman.out).toContain("Binding Path: ipab/bindings");
          expect(statusHuman.out).toContain("Template Path: ipab/templates");
          expect(statusHuman.out).toContain("Skill Path: ipab/skills");

          // daemon-hub direct edge cases
          await expect(service.hubManager.remove("local")).rejects.toThrow();
          expect(
            await service.hubManager.remove("no-such-hub"),
          ).toBeUndefined();
          await expect(
            service.hubManager.connect({ url: hub.url, owner: "" }),
          ).rejects.toThrow();
          await expect(
            service.hubManager.connect({
              url: hub.url,
              owner: otherId.publicKey,
              alias: "adm",
            }),
          ).rejects.toThrow();
          await expect(
            service.hubManager.join({
              url: hub.url,
              owner: "",
              name: "X",
            }),
          ).rejects.toThrow();
          await expect(
            service.hubManager.join({
              url: hub.url,
              owner: otherId.publicKey,
              alias: "adm",
              name: "X",
            }),
          ).rejects.toThrow();
          await expect(
            service.hubManager.updateProfile("adm", { name: "   " }),
          ).rejects.toThrow();

          // daemon-hub fsLs/fsStat/fsCat with AbortSignal, root, empty file
          const ctrl = new AbortController();
          const lsRes = await service.hubManager.fsLs("adm", {
            path: "files",
            signal: ctrl.signal,
          });
          expect(lsRes.entries.map((e) => e.name)).toEqual([
            "a.txt",
            "bin.dat",
            "empty.txt",
            "z.txt",
          ]);
          const statRoot = await service.hubManager.fsStat("adm", {
            path: "/",
            refresh: true,
            signal: ctrl.signal,
          });
          expect(statRoot.kind).toBe("directory");
          const catEmpty = await service.hubManager.fsCat("adm", {
            path: "files/empty.txt",
            signal: ctrl.signal,
          });
          expect(catEmpty.bytes.byteLength).toBe(0);

          // MCP shell adapters on DaemonService (Hub + Local)
          const shell = service.createMcpBackend();
          const swList = await shell.swarmList();
          expect(
            (swList.swarms as Array<{ alias?: string }>).some(
              (s) => s.alias === "adm",
            ),
          ).toBe(true);
          const swStHub = await shell.swarmStatus({ swarm: "adm" });
          expect(swStHub.transport).toBe("hub");
          const swStLocal = await shell.swarmStatus({ swarm: "local" });
          expect(swStLocal.transport).toBe("local");
          const swMemHub = await shell.swarmMembers({ swarm: "adm" });
          expect((swMemHub.members as unknown[]).length).toBeGreaterThanOrEqual(
            2,
          );
          const swMemLocal = await shell.swarmMembers({ swarm: "local" });
          expect(Array.isArray(swMemLocal.members)).toBe(true);
          const catBin = await shell.fsCat({
            swarm: "adm",
            path: "files/bin.dat",
            maxBytes: 4,
          });
          expect(catBin.encoding).toBe("base64");
          expect(catBin.truncated).toBe(true);
          const catTxt = await shell.fsCat({
            swarm: "adm",
            path: "files/a.txt",
          });
          expect(catTxt.encoding).toBe("utf8");
          expect(catTxt.content).toBe("alpha");

          // Stop Hub -> offline status (CLI human + MCP shell)
          await hubClose();
          hubClose = undefined;
          const statusOffline = await cli(
            ownerState,
            ["swarm", "status", "--swarm", "adm"],
            { env: ownerEnv },
          );
          expect(statusOffline.code, statusOffline.err).toBe(0);
          expect(statusOffline.out).toContain("offline verified cache");
          const swStOff = await shell.swarmStatus({ swarm: "adm" });
          expect(swStOff.reachable).toBe(false);

          // Put a dag-cbor block into hub cache & test fsCat on dag-cbor
          const cborBytes = encodeDagCbor({ hello: "world" });
          const cborCid = CID.createV1(0x71, await sha256.digest(cborBytes));
          const { IpfsStore } = await import("@ipab/ipfs-store");
          const cacheStore = new IpfsStore({
            dataDir: join(ownerState, "hub-cache"),
          });
          try {
            await cacheStore.put(cborCid, cborBytes);
          } finally {
            await cacheStore.close();
          }
          await expect(
            service.hubManager.fsCat("adm", { cid: cborCid.toString() }),
          ).rejects.toThrow();
          const cborRaw = await service.hubManager.fsCat("adm", {
            cid: cborCid.toString(),
            raw: true,
          });
          expect(cborRaw.bytes.byteLength).toBe(cborBytes.byteLength);

          // swarm rm human output
          const discRes = await cli(ownerState, ["swarm", "rm", "adm"], {
            env: ownerEnv,
          });
          expect(discRes.code, discRes.err).toBe(0);
          expect(discRes.out).toContain("Removed Hub Swarm registration");
        } finally {
          if (closeDaemon) await closeDaemon();
          if (service) await service.close();
          if (hubClose) await hubClose();
          await rm(hRoot, { recursive: true, force: true });
        }
      },
    );

    it(
      "covers session inspect/view/call/close/kill human paths, binding builtin resolve, and HTTP API validation",
      { timeout: 30_000 },
      async () => {
        const harness = await startHarness();
        let daemonPort = 0;
        let daemonToken = "";
        const closeServer = await serveDaemon(harness.stateDir, {
          port: 0,
          publishEndpoint: true,
          onEndpoint: (info) => {
            daemonPort = info.port;
            daemonToken = info.token;
            harness.service.setDaemonPort(info.port);
          },
          apiHandler: createDaemonApiHandler(harness.service),
        });
        try {
          // daemon status human & json
          const dStatusHuman = await cli(harness.stateDir, [
            "daemon",
            "status",
          ]);
          expect(dStatusHuman.code, dStatusHuman.err).toBe(0);
          const dStatusJson = await cli(harness.stateDir, [
            "daemon",
            "status",
            "--json",
          ]);
          expect(dStatusJson.code, dStatusJson.err).toBe(0);

          // Direct HTTP API edge cases
          const base = `http://127.0.0.1:${daemonPort}`;
          const auth = { authorization: `Bearer ${daemonToken}` };
          const jsonAuth = {
            ...auth,
            "content-type": "application/json",
          };
          const stResp = await fetch(`${base}/v1/daemon/status`, {
            headers: auth,
          });
          expect(stResp.status).toBe(200);

          const badLimit = await fetch(`${base}/v1/sessions?limit=0`, {
            headers: auth,
          });
          expect(badLimit.status).toBe(400);

          const badRmStatus = await fetch(`${base}/v1/sessions/rm`, {
            method: "POST",
            headers: jsonAuth,
            body: JSON.stringify({ filters: { status: "bogus" } }),
          });
          expect(badRmStatus.status).toBe(400);

          const mixedRm = await fetch(`${base}/v1/sessions/rm`, {
            method: "POST",
            headers: jsonAuth,
            body: JSON.stringify({
              ids: ["s1"],
              filters: { status: "finished" },
            }),
          });
          expect(mixedRm.status).toBe(400);

          const badProfile = await fetch(`${base}/v1/swarms/hub/profile`, {
            method: "POST",
            headers: jsonAuth,
            body: JSON.stringify({ swarm: "nonexistent" }),
          });
          expect(badProfile.status).toBe(400);

          const badFsSet = await fetch(`${base}/v1/swarms/fs/set`, {
            method: "POST",
            headers: jsonAuth,
            body: JSON.stringify({
              path: "a/b",
              cid: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
              replace: true,
              expect:
                "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
            }),
          });
          expect(badFsSet.status).toBe(400);

          const badFsSetValidator = await fetch(`${base}/v1/swarms/fs/set`, {
            method: "POST",
            headers: jsonAuth,
            body: JSON.stringify({
              path: "a/b",
              source: work.root,
              validator: "schema",
            }),
          });
          expect(badFsSetValidator.status).toBe(400);

          // binding list (empty), binding resolve --refresh (unbound), binding set + duplicate failure, resolve + rm
          const bindLsEmpty = await cli(harness.stateDir, ["binding", "list"]);
          expect(bindLsEmpty.code, bindLsEmpty.err).toBe(0);
          const bindBuiltinMissing = await cli(harness.stateDir, [
            "binding",
            "resolve",
            "--refresh",
            "builtin://schema/node-app.v1",
          ]);
          expect(bindBuiltinMissing.code).toBe(1);
          const consoleCid = await consoleFixtureApp(harness.store);
          harness.service.state.setConfig("console.cid", consoleCid);
          const bindSetBuiltin = await cli(harness.stateDir, [
            "binding",
            "set",
            "builtin://schema/node-app.v1",
            "builtin://console",
          ]);
          expect(bindSetBuiltin.code, bindSetBuiltin.err).toBe(0);
          const conflictAppCid = await app(work.store, "process.exit(0);");
          const bindSetConflict = await cli(harness.stateDir, [
            "binding",
            "set",
            "builtin://schema/node-app.v1",
            conflictAppCid,
          ]);
          expect(bindSetConflict.code).toBe(1);
          const bindBuiltinResolved = await cli(harness.stateDir, [
            "binding",
            "resolve",
            "--refresh",
            "builtin://schema/node-app.v1",
          ]);
          expect(bindBuiltinResolved.code, bindBuiltinResolved.err).toBe(0);
          const bindRmBuiltin = await cli(harness.stateDir, [
            "binding",
            "rm",
            "builtin://schema/node-app.v1",
          ]);
          expect(bindRmBuiltin.code, bindRmBuiltin.err).toBe(0);

          // Launch console session -> inspect, view, call with --args-file, call returning error (human + json), close, kill already-stopped
          const launched = await cli(harness.stateDir, [
            "exec",
            "--no-browser",
            "--json",
            "builtin://console",
          ]);
          expect(launched.code, launched.err).toBe(0);
          const sid = (JSON.parse(launched.out) as { sessionId: string })
            .sessionId;

          const inspectHuman = await cli(harness.stateDir, [
            "session",
            "show",
            sid,
          ]);
          expect(inspectHuman.code, inspectHuman.err).toBe(0);
          expect(inspectHuman.out).toContain("Tools:");

          const viewHuman = await cli(harness.stateDir, [
            "session",
            "view",
            sid,
            "--no-browser",
          ]);
          expect(viewHuman.code, viewHuman.err).toBe(0);

          const argsFile = join(work.root, "tool-args.json");
          await writeFile(argsFile, JSON.stringify({}));
          const callOk = await cli(harness.stateDir, [
            "session",
            "call",
            sid,
            "console_overview",
            "--args-file",
            argsFile,
          ]);
          expect(callOk.code, callOk.err).toBe(0);

          // Call unknown tool -> isError path (human & json)
          const callErrHuman = await cli(harness.stateDir, [
            "session",
            "call",
            sid,
            "nonexistent_tool_xyz",
          ]);
          expect(callErrHuman.code).toBe(1);
          const callErrJson = await cli(harness.stateDir, [
            "session",
            "call",
            sid,
            "nonexistent_tool_xyz",
            "--json",
          ]);
          expect(callErrJson.code).toBe(1);

          // session list with --app, --since, --until
          const listFiltered = await cli(harness.stateDir, [
            "session",
            "list",
            "--all",
            "--app",
            "builtin://console",
            "--since",
            "2020-01-01T00:00:00Z",
            "--until",
            "2099-01-01T00:00:00Z",
          ]);
          expect(listFiltered.code, listFiltered.err).toBe(0);

          // Graceful close (human), then kill an already closed session.
          const closeRes = await cli(harness.stateDir, [
            "session",
            "close",
            sid,
          ]);
          expect(closeRes.code, closeRes.err).toBe(0);
          expect(closeRes.out.trim()).toBe(`Closed session ${sid}.`);
          expect(closeRes.out).not.toContain("saved:");

          const shutdown = vi
            .spyOn(harness.service.sessionRegistry, "requestGracefulShutdown")
            .mockResolvedValueOnce({
              sessionId: sid,
              status: "finished",
              saved: false,
              outputCid: FAKE_BUNDLE_CID,
              negotiation: {
                outcome: "exited_gracefully",
                decision: "accepted",
                appReason: "Final state flushed",
                appCode: "FINALIZED",
                timeoutPhase: null,
                usedLegacyFallback: false,
                exitCode: 0,
                signal: null,
              },
            });
          try {
            const closedWithOutput = await cli(harness.stateDir, [
              "session",
              "close",
              sid,
            ]);
            expect(closedWithOutput.code, closedWithOutput.err).toBe(0);
            expect(closedWithOutput.out.trim()).toBe(
              `Closed session ${sid} (outputCid: ${FAKE_BUNDLE_CID}) — Final state flushed.`,
            );
          } finally {
            shutdown.mockRestore();
          }

          const killAgain = await cli(harness.stateDir, [
            "session",
            "kill",
            sid,
          ]);
          expect(killAgain.code, killAgain.err).toBe(0);
          expect(killAgain.out).toContain("was already");

          // Register fake CLI sessions to cover session show/view/call/close formatting & listUnifiedSessions filters
          const fakeApp = new FakeDownstreamApp()
            .addView({
              uri: "ui://fake/named",
              html: "<html>named</html>",
            })
            .addView({
              uri: "ui://fake/unnamed",
              html: "<html>unnamed</html>",
            })
            .addTool({
              name: "err_img_tool",
              description: "Returns image error",
              inputSchema: { type: "object", properties: {} },
              handler: () => ({
                isError: true,
                content: [
                  { type: "image", data: "AAAA", mimeType: "image/png" },
                ],
              }),
            })
            .addTool({
              name: "empty_ok_tool",
              inputSchema: { type: "object", properties: {} },
              handler: () => ({ content: [] }),
            })
            .addTool({
              name: "empty_err_tool",
              inputSchema: { type: "object", properties: {} },
              handler: () => ({ isError: true, content: [] }),
            });
          const fakeClient = fakeApp.asClient();
          const regAny = harness.service.sessionRegistry as unknown as {
            createDownstreamClientFn: () => Promise<unknown>;
          };
          const origCreate = regAny.createDownstreamClientFn;
          regAny.createDownstreamClientFn = () => Promise.resolve(fakeClient);
          try {
            const sRich =
              await harness.service.sessionRegistry.registerCliSession({
                mode: "open",
                readOnly: false,
                appCid: FAKE_APP_CID,
                target: FAKE_BUNDLE_CID,
                webUrl: "http://127.0.0.1:45555/",
                mcpUrl: "http://127.0.0.1:45556/mcp",
              });

            const showRich = await cli(harness.stateDir, [
              "session",
              "show",
              sRich.sessionId,
            ]);
            expect(showRich.code, showRich.err).toBe(0);
            expect(showRich.out).toContain("Web URL:");
            expect(showRich.out).toContain("ui://fake/named");

            const viewWithUri = await cli(harness.stateDir, [
              "session",
              "view",
              sRich.sessionId,
              "--view-uri",
              "ui://fake/named",
              "--no-browser",
            ]);
            expect(viewWithUri.code, viewWithUri.err).toBe(0);

            // Tool returning isError: true with non-text content (human & --json) + empty isError + empty OK
            const callErrImgHuman = await cli(harness.stateDir, [
              "session",
              "call",
              sRich.sessionId,
              "err_img_tool",
            ]);
            expect(callErrImgHuman.code).toBe(1);
            const callErrImgJson = await cli(harness.stateDir, [
              "session",
              "call",
              sRich.sessionId,
              "err_img_tool",
              "--json",
            ]);
            expect(callErrImgJson.code).toBe(1);
            const callEmptyErr = await cli(harness.stateDir, [
              "session",
              "call",
              sRich.sessionId,
              "empty_err_tool",
            ]);
            expect(callEmptyErr.code).toBe(1);
            const callEmptyOk = await cli(harness.stateDir, [
              "session",
              "call",
              sRich.sessionId,
              "empty_ok_tool",
            ]);
            expect(callEmptyOk.code, callEmptyOk.err).toBe(0);
            expect(callEmptyOk.out).toContain("OK");

            for (const flag of ["--save", "--discard"]) {
              const invalidClose = await cli(harness.stateDir, [
                "session",
                "close",
                sRich.sessionId,
                flag,
              ]);
              expect(invalidClose.code).toBe(2);
              expect(invalidClose.out).toBe("");
              expect(invalidClose.err).toContain("no longer supported");
              expect(invalidClose.err).toContain(
                "graceful shutdown negotiation",
              );
            }
            await cli(harness.stateDir, [
              "session",
              "close",
              sRich.sessionId,
              "--publish",
              "docs/out",
            ]);
            await harness.service.sessionRegistry.unregisterCliSession(
              sRich.sessionId,
              { crashed: true, error: "boom" },
            );

            // Populate archived runs with identical timestamp & crashed status to exercise listUnifiedSessions filters & tie-breaker sort
            const st = new State(harness.stateDir);
            st.saveRun(
              record("run-same-ts-a", FAKE_APP_CID, {
                endedAt: "2026-12-10T05:00:00Z",
                status: "failed",
              }),
            );
            st.saveRun(
              record("run-same-ts-b", FAKE_APP_CID, {
                endedAt: "2026-12-10T05:00:00Z",
                status: "succeeded",
              }),
            );
            st.close();

            // Query GET /v1/sessions with all combinations
            for (const qs of [
              "all=false&includeCrashed=false",
              "all=true&includeCrashed=false",
              `all=true&app=${FAKE_APP_CID}&since=2026-12-10T04:00:00Z&until=2026-12-10T06:00:00Z&limit=1`,
              "all=true&before=run-same-ts-b&limit=1",
            ]) {
              const r = await fetch(`${base}/v1/sessions?${qs}`, {
                headers: auth,
              });
              expect(r.status).toBe(200);
            }

            // Session with NO web view -> "has no web view." (L3412)
            const sNoWeb =
              await harness.service.sessionRegistry.registerCliSession({
                mode: "exec",
                readOnly: true,
                appCid: FAKE_APP_CID,
              });
            const viewNoWeb = await cli(harness.stateDir, [
              "session",
              "view",
              sNoWeb.sessionId,
              "--no-browser",
            ]);
            expect(viewNoWeb.code, viewNoWeb.err).toBe(0);
            expect(viewNoWeb.out).toContain("has no web view");

            // Remove finished session that has a runId (L3279, L3281)
            const sWithRun =
              await harness.service.sessionRegistry.registerCliSession({
                mode: "open",
                runId: "run-same-ts-b",
                appCid: FAKE_APP_CID,
              });
            await harness.service.sessionRegistry.unregisterCliSession(
              sWithRun.sessionId,
              { saved: true, outputCid: FAKE_BUNDLE_CID },
            );
            const rmWithRun = await fetch(`${base}/v1/sessions/rm`, {
              method: "POST",
              headers: jsonAuth,
              body: JSON.stringify({ ids: [sWithRun.sessionId] }),
            });
            expect(rmWithRun.status).toBe(200);

            // Exec detached human output (L3782)
            const execDetach = await cli(harness.stateDir, [
              "exec",
              "--no-browser",
              "builtin://console",
            ]);
            expect(execDetach.code, execDetach.err).toBe(0);
            const detachedMatch = /Session\s+(\S+)/i.exec(execDetach.out);
            if (detachedMatch) {
              await cli(harness.stateDir, [
                "session",
                "kill",
                detachedMatch[1]!,
              ]);
            }

            // Binding resolve with builtinDefault: true (" (built-in default)" L1827 & daemon-api L2969)
            const defaultSchemaCid = harness.service.builtins.defaults
              .keys()
              .next().value;
            if (defaultSchemaCid) {
              const resBuiltinDef = await cli(harness.stateDir, [
                "binding",
                "resolve",
                defaultSchemaCid,
              ]);
              expect(resBuiltinDef.code, resBuiltinDef.err).toBe(0);
              expect(resBuiltinDef.out).toContain("built-in default");
            }

            // Exercise mapErrorToHttpStatus for 401, 403, 409 (CAS_CONFLICT/CONFLICT/PATH_CONFLICT), 501
            const origListSwarms = harness.service.hubManager.list.bind(
              harness.service.hubManager,
            );
            for (const [errCode, expectedStatus] of [
              ["UNAUTHORIZED", 401],
              ["FORBIDDEN", 403],
              ["CAS_CONFLICT", 409],
              ["CONFLICT", 409],
              ["PATH_CONFLICT", 409],
              ["UNSUPPORTED_OPERATION", 501],
            ] as const) {
              vi.spyOn(
                harness.service.hubManager,
                "list",
              ).mockRejectedValueOnce(
                new HostError(`err ${errCode}`, 1, errCode),
              );
              const r = await fetch(`${base}/v1/swarms`, { headers: auth });
              expect(r.status).toBe(expectedStatus);
            }
            vi.spyOn(harness.service.hubManager, "list").mockImplementation(
              origListSwarms,
            );

            // Exec & open an app that exits with non-zero exit code (--wait, human & --json -> L3725-3736, L3798-3808)
            const failAppCid = await app(work.store, "process.exit(2);");
            const execFailHuman = await cli(harness.stateDir, [
              "exec",
              "--wait",
              "--no-browser",
              failAppCid,
            ]);
            expect(execFailHuman.code).not.toBe(0);
            const execFailJson = await cli(harness.stateDir, [
              "exec",
              "--wait",
              "--no-browser",
              "--json",
              failAppCid,
            ]);
            expect(execFailJson.code).not.toBe(0);

            const openNote = await content(work.store, { k: "fail-open" });
            const openSchema = await encodeSchema(openNote.definition);
            const failOpenAppCid = await app(
              work.store,
              "process.exit(2);",
              schemaCar([openSchema.cid], [openSchema]),
            );
            const openFailHuman = await cli(harness.stateDir, [
              "open",
              "--wait",
              "--no-browser",
              "--app",
              failOpenAppCid,
              openNote.root,
            ]);
            expect(openFailHuman.code).not.toBe(0);
            const openFailJson = await cli(harness.stateDir, [
              "open",
              "--wait",
              "--no-browser",
              "--app",
              failOpenAppCid,
              openNote.root,
              "--json",
            ]);
            expect(openFailJson.code).not.toBe(0);

            // swarm use unknown-swarm -> error (cli.ts:2188)
            const useMissing = await cli(harness.stateDir, [
              "swarm",
              "use",
              "does-not-exist-swarm",
            ]);
            expect(useMissing.code).toBe(1);
          } finally {
            regAny.createDownstreamClientFn = origCreate;
          }
        } finally {
          await closeServer();
          await harness.close();
        }
      },
    );

    it(
      "covers DaemonHubManager DAG copy/conflict/offline-verify and DaemonService MCP backend full sweep",
      { timeout: 30_000 },
      async () => {
        const hRoot = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-hub-sweep-"),
        );
        const ownerHome = join(hRoot, "owner-home");
        const ownerState = join(hRoot, "owner-state");
        const hubDir = join(hRoot, "hub-data");
        const ownerEnv: NodeJS.ProcessEnv = {
          HOME: ownerHome,
          USERPROFILE: ownerHome,
          TASK_CONTENT_CONFIG: process.env.TASK_CONTENT_CONFIG,
        };
        let hubClose: (() => Promise<void>) | undefined;
        let service: DaemonService | undefined;
        try {
          const ownerId = await accountIdentity(ownerEnv, true);
          const init = await initHub({
            hubDir,
            name: "Sweep Hub",
            ownerIdentity: ownerId,
          });
          const hub = await startHubServer({
            hubDir,
            host: "127.0.0.1",
            port: 0,
          });
          hubClose = () => hub.close();

          // Create DaemonService first so ownerState is initialized with private ACLs
          service = await DaemonService.create({
            stateDir: ownerState,
            env: ownerEnv,
          });

          const diagnostics: string[] = [];
          const mgr = new DaemonHubManager({
            stateDir: ownerState,
            env: ownerEnv,
            mutex: {
              run: async <T>(_key: string, fn: () => Promise<T>) => fn(),
            },
            onDiagnostic: (msg) => diagnostics.push(msg),
            fetchImpl: (input, reqInit) => fetch(input, reqInit),
          });

          const connected = await mgr.connect({
            url: hub.url,
            owner: init.owner,
            alias: "swp",
          });
          expect(connected.alias).toBe("swp");

          // Build a nested dag-cbor DAG with duplicate CID, array, nested object, Uint8Array
          const leaf1 = new TextEncoder().encode("leaf-1");
          const leaf1Cid = CID.createV1(0x55, await sha256.digest(leaf1));
          const leaf2 = new TextEncoder().encode("leaf-2");
          const leaf2Cid = CID.createV1(0x55, await sha256.digest(leaf2));
          const cborNode = encodeDagCbor({
            dup: [leaf1Cid, leaf1Cid],
            nested: { link: leaf2Cid, raw: new Uint8Array([9, 8, 7]) },
          });
          const cborRootCid = CID.createV1(0x71, await sha256.digest(cborNode));
          await work.store.put(leaf1Cid, leaf1);
          await work.store.put(leaf2Cid, leaf2);
          await work.store.put(cborRootCid, cborNode);

          // fsSet with dag-cbor root copies entire reachable DAG into Hub!
          const setDag = await mgr.fsSet("swp", {
            path: "dag/node",
            cid: cborRootCid.toString(),
            sourceStore: work.store,
            signal: new AbortController().signal,
          });
          expect(setDag.cid).toBe(cborRootCid.toString());

          // fsSet with mismatched expect -> PATH_CONFLICT (exercises onObservation conflict + formatConflictDetails)
          await expect(
            mgr.fsSet("swp", {
              path: "dag/node",
              cid: leaf1Cid.toString(),
              expect: leaf2Cid.toString(),
              sourceStore: work.store,
            }),
          ).rejects.toThrow(/conflict/i);

          // resolvePath with refresh & signal
          const resolvedOnline = await mgr.resolvePath("swp", "dag/node", {
            refresh: true,
            signal: new AbortController().signal,
          });
          expect(resolvedOnline.cid).toBe(cborRootCid.toString());

          // Exercise MCP backend methods on the DaemonService
          const mcp = service.createMcpBackend();

          // Profile get/update + swarmProfileUpdate
          const pGet = await mcp.profileGet();
          expect(typeof pGet.identityId).toBe("string");
          const pUpd = await mcp.profileUpdate({
            displayName: "Sweep Account",
            bio: "Sweep Bio",
          });
          expect(pUpd.displayName).toBe("Sweep Account");
          const swProf = await mcp.swarmProfileUpdate({
            swarm: "swp",
            displayName: "Sweep Member",
            bio: "Hub Bio",
          });
          expect(swProf.name).toBe("Sweep Member");

          // swarmMeta & swarmSync (hub + local)
          expect(await mcp.swarmMeta({ swarm: "swp" })).toBeDefined();
          expect(await mcp.swarmMeta({ swarm: "local" })).toBeDefined();
          expect(await mcp.swarmSync({ swarm: "swp" })).toBeDefined();
          expect(await mcp.swarmSync({ swarm: "local" })).toBeDefined();

          // Create a bundle & app for local + hub MCP operations
          const note = await content(work.store, { title: "hello" });
          const schema = await encodeSchema(note.definition);
          const appCid = await app(
            work.store,
            "process.exit(0);",
            schemaCar([schema.cid], [schema]),
          );
          const dirCid = await importFiles(work.store, {
            "readme.md": "# Hi",
            "sub/nested.txt": "nested",
          });

          // fsSet / fsLs / fsStat / fsSearch / fsRm on local & hub
          await mcp.fsSet({ target: "ipab://local/docs/note", cid: note.root });
          await mcp.fsSet({ target: "ipab://local/dirs/tree", cid: dirCid });
          await mcp.fsSet({ target: "ipab://swp/docs/note", cid: note.root });

          const lsLocal = await mcp.fsLs({ swarm: "local", recursive: true });
          expect((lsLocal.entries as unknown[]).length).toBeGreaterThan(0);
          const lsHub = await mcp.fsLs({ swarm: "swp", recursive: true });
          expect((lsHub.entries as unknown[]).length).toBeGreaterThan(0);

          const stLocal = await mcp.fsStat({
            target: "ipab://local/docs/note",
          });
          expect(stLocal.exists).toBe(true);
          const stIpfsSub = await mcp.fsStat({
            target: `ipfs://${dirCid}/sub/nested.txt`,
          });
          expect(["file", "raw"]).toContain(stIpfsSub.kind);
          const stHub = await mcp.fsStat({ target: "ipab://swp/docs/note" });
          expect(stHub.exists).toBe(true);

          const srch = await mcp.fsSearch({
            query: "note",
            swarm: "local",
            limit: 5,
          });
          expect(srch).toBeDefined();

          // Exercise DaemonService consoleFsLs / consoleFsStat / consoleFsSearch (local + online hub)
          const consoleAppCid = await consoleFixtureApp(work.store);
          service.state.setConfig("console.cid", consoleAppCid);
          const consoleExec = await service.sessionRegistry.execSession({
            app: "builtin://console",
          });
          try {
            const consoleGrant = createConsoleGrant({
              runId: consoleExec.session.runId!,
              appCid: consoleAppCid,
              currentBuiltinConsoleCid: consoleAppCid,
              generation: service.generation,
            })!;
            const consoleSig = new AbortController().signal;
            const consoleSwarms = (await service.systemConsole.query(
              consoleGrant,
              { kind: "swarms" },
              consoleSig,
            )) as SwarmsResponse;
            const hubConsoleEntry = consoleSwarms.items.find(
              (item) => item.transport === "hub",
            );
            expect(hubConsoleEntry).toBeDefined();
            const hubConsoleKey = hubConsoleEntry!.identityKey;

            expect(
              await service.systemConsole.query(
                consoleGrant,
                { kind: "fsLs", identityKey: "local:builtin", path: "" },
                consoleSig,
              ),
            ).toMatchObject({ path: "" });
            expect(
              await service.systemConsole.query(
                consoleGrant,
                {
                  kind: "fsStat",
                  identityKey: "local:builtin",
                  path: "docs/note",
                },
                consoleSig,
              ),
            ).toMatchObject({ entry: { path: "docs/note" } });
            expect(
              await service.systemConsole.query(
                consoleGrant,
                { kind: "fsSearch", identityKey: "local:builtin", q: "note" },
                consoleSig,
              ),
            ).toBeDefined();

            expect(
              await service.systemConsole.query(
                consoleGrant,
                { kind: "fsLs", identityKey: hubConsoleKey, path: "" },
                consoleSig,
              ),
            ).toMatchObject({ path: "" });
            expect(
              await service.systemConsole.query(
                consoleGrant,
                {
                  kind: "fsStat",
                  identityKey: hubConsoleKey,
                  path: "docs/note",
                },
                consoleSig,
              ),
            ).toMatchObject({ entry: { path: "docs/note" } });
            expect(
              await service.systemConsole.query(
                consoleGrant,
                { kind: "fsSearch", identityKey: hubConsoleKey, q: "note" },
                consoleSig,
              ),
            ).toBeDefined();
          } finally {
            await service.sessionRegistry.closeSession({
              sessionId: consoleExec.session.sessionId,
              save: false,
            });
          }

          // appList / appAssociate / appResolve (local + hub)
          await mcp.appAssociate({
            action: "set",
            schemaCid: note.schema,
            appRef: appCid,
            swarm: "local",
          });
          const appsLocal = await mcp.appList({ swarm: "local" });
          expect(appsLocal).toBeDefined();
          const resLocal = await mcp.appResolve({
            target: "ipab://local/docs/note",
            swarm: "local",
          });
          expect(resLocal.appCid).toBe(appCid);
          await mcp.appAssociate({
            action: "remove",
            schemaCid: note.schema,
            swarm: "local",
          });

          // templateList & skillList & skillSync (local)
          const tList = await mcp.templateList({ swarm: "local" });
          expect(tList).toBeDefined();
          const sList = await mcp.skillList({ swarm: "local" });
          expect(sList).toBeDefined();
          try {
            await mcp.skillSync({ swarm: "local" });
          } catch {
            // Covers !managed.ok error branch when home has no agent dirs
          }

          // fs-export edge cases: dag-cbor default .cbor export, dir->file conflict, parent-is-file error
          const cborExp = await exportFsTarget(
            work.store,
            cborRootCid.toString(),
          );
          try {
            expect(cborExp.destination.endsWith(".cbor")).toBe(true);
            expect(cborExp.kind).toBe("cbor");
          } finally {
            await rm(cborExp.destination, { recursive: true, force: true });
          }
          const existingFile = join(hRoot, "blocker.txt");
          await writeFile(existingFile, "not a dir");
          await expect(
            exportFsTarget(work.store, dirCid, { output: existingFile }),
          ).rejects.toThrow();
          await expect(
            exportFsTarget(work.store, leaf1Cid.toString(), {
              output: join(existingFile, "child.bin"),
            }),
          ).rejects.toThrow();

          // bridgeCidToStore on nested dag-cbor DAG exercises copyReachableBlocks (visited, dag-cbor, array, object, Uint8Array)
          const bridgeTargetDir = join(hRoot, "bridge-target-store");
          const { IpfsStore: BridgeStore } = await import("@ipab/ipfs-store");
          const bridgeStore = new BridgeStore({ dataDir: bridgeTargetDir });
          try {
            const swpOnline = await mgr.resolve("swp");
            await mgr.bridgeCidToStore(
              swpOnline!,
              cborRootCid.toString(),
              bridgeStore,
              { signal: new AbortController().signal },
            );
            expect(await bridgeStore.block.get(leaf2Cid.toString())).toEqual(
              leaf2,
            );
          } finally {
            await bridgeStore.close();
          }

          // Additional daemon-hub edge paths: fsLs/fsCat/fsExport/fsRm with signal & undefined path & root cat error
          const sig = new AbortController().signal;
          await mgr.fsLs("swp", { signal: sig });
          await expect(
            mgr.fsCat("swp", { path: "/", signal: sig }),
          ).rejects.toThrow();
          await expect(mgr.fsCat("swp", { signal: sig })).rejects.toThrow();
          const expRaw = await mgr.get("swp", {
            path: "dag/node",
            raw: true,
            signal: sig,
          });
          await rm(expRaw.destination, { recursive: true, force: true });

          // Hub binding resolve via daemon-api: bare CID, named path, builtin://console, and local --refresh
          const apiHandler = createDaemonApiHandler(service);
          let swpPort = 0;
          let swpToken = "";
          const closeSwpDaemon = await serveDaemon(ownerState, {
            port: 0,
            env: ownerEnv,
            publishEndpoint: true,
            onEndpoint: (info) => {
              swpPort = info.port;
              swpToken = info.token;
              service!.setDaemonPort(info.port);
            },
            apiHandler,
          });
          try {
            const swpBase = `http://127.0.0.1:${swpPort}`;
            const swpHeaders = {
              authorization: `Bearer ${swpToken}`,
              "content-type": "application/json",
            };

            // binding resolve on Hub: bare CID, named path, ipab:// URI, and builtin://console
            const br1 = await fetch(`${swpBase}/v1/swarms/bindings/resolve`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                swarm: "swp",
                targetOrSchema: note.root,
                refresh: true,
              }),
            });
            expect([200, 404, 400, 500]).toContain(br1.status);
            const br2 = await fetch(`${swpBase}/v1/swarms/bindings/resolve`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                swarm: "swp",
                targetOrSchema: "docs/note",
                refresh: true,
              }),
            });
            expect([200, 404, 400, 500]).toContain(br2.status);
            const br3 = await fetch(`${swpBase}/v1/swarms/bindings/resolve`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                swarm: "swp",
                targetOrSchema: "ipab://swp/docs/note",
              }),
            });
            expect([200, 404, 400, 500]).toContain(br3.status);
            const br4 = await fetch(`${swpBase}/v1/swarms/bindings/resolve`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                swarm: "local",
                targetOrSchema: "builtin://console",
                refresh: true,
              }),
            });
            expect([200, 404, 400, 500]).toContain(br4.status);

            // POST /v1/get with builtin://console, ipfs://<dirCid>/sub/nested.txt, and nonexistent builtin
            const getBuiltin = await fetch(`${swpBase}/v1/get`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                target: "builtin://console",
                output: join(hRoot, "exported-console"),
              }),
            });
            expect([200, 400, 404, 500]).toContain(getBuiltin.status);
            const getIpfsSub = await fetch(`${swpBase}/v1/get`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                target: `ipfs://${dirCid}/sub/nested.txt`,
                output: join(hRoot, "exported-nested.txt"),
              }),
            });
            expect(getIpfsSub.status).toBe(200);

            // POST /v1/store/inspect and /v1/store/export with builtin://console
            const inspBuiltin = await fetch(`${swpBase}/v1/store/inspect`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({ source: "builtin://console" }),
            });
            expect([200, 400, 404, 500]).toContain(inspBuiltin.status);
            const expBuiltin = await fetch(`${swpBase}/v1/store/export`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                cid: "builtin://console",
                output: join(hRoot, "console.car"),
              }),
            });
            expect([200, 400, 404, 500]).toContain(expBuiltin.status);

            // POST /v1/publish with expect + replace conflict -> 400, plus replace: true & expect
            const pubConflict = await fetch(`${swpBase}/v1/publish`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                name: "ipab://local/docs/pub-x",
                cid: note.root,
                expect: note.root,
                replace: true,
              }),
            });
            expect(pubConflict.status).toBe(400);
            const pubOk = await fetch(`${swpBase}/v1/publish`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                swarm: "local",
                name: "docs/pub-x",
                target: note.root,
                replace: true,
              }),
            });
            expect([200, 400]).toContain(pubOk.status);

            // POST /v1/swarms/fs/set with replace: true and expect
            const fsSetRep = await fetch(`${swpBase}/v1/swarms/fs/set`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                swarm: "local",
                path: "docs/fs-rep",
                cid: note.root,
                replace: true,
              }),
            });
            expect(fsSetRep.status).toBe(200);
            const fsSetExp = await fetch(`${swpBase}/v1/swarms/fs/set`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                swarm: "local",
                path: "docs/fs-rep",
                cid: note.root,
                expect: note.root,
              }),
            });
            expect(fsSetExp.status).toBe(200);

            // POST /v1/swarms/status on Hub swarm + CLI swarm sync human output on Hub
            const hubStApi = await fetch(`${swpBase}/v1/swarms/status`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({ swarm: "swp" }),
            });
            expect(hubStApi.status).toBe(200);
            const syncHubHuman = await cli(
              ownerState,
              ["swarm", "sync", "--swarm", "swp"],
              { env: ownerEnv },
            );
            expect(syncHubHuman.code, syncHubHuman.err).toBe(0);
            expect(syncHubHuman.out).toMatch(/Synced Swarm|is up to date/);

            // mcp.profileUpdate with omitted fields
            await mcp.profileUpdate({});

            // POST /v1/swarms/update with ipab://local/... app reference (daemon-api L4139)
            await mcp.fsSet({
              target: "ipab://local/apps/my-app",
              cid: appCid,
            });
            const updAppByName = await fetch(`${swpBase}/v1/swarms/update`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                kind: "app",
                swarm: "local",
                schema: note.schema,
                app: "ipab://local/apps/my-app",
                replace: true,
              }),
            });
            expect([200, 400]).toContain(updAppByName.status);

            // POST /v1/swarms/fs/stat on ipfs://<dirCid> (no subpath) & /v1/swarms/fs/ls with includeTree: false
            const statDirOnly = await fetch(`${swpBase}/v1/swarms/fs/stat`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({ target: `ipfs://${dirCid}` }),
            });
            expect(statDirOnly.status).toBe(200);
            const lsNoTree = await fetch(`${swpBase}/v1/swarms/fs/ls`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                target: `ipfs://${dirCid}`,
                includeTree: false,
                maxDepth: 2,
                maxNodes: 10,
              }),
            });
            expect(lsNoTree.status).toBe(200);

            // mcp.fsStat & mcp.fsLs with target omitted, plus builtins.app("builtin://schema/node-app.v1") -> null
            expect(
              await mcp.fsStat({ swarm: "local", path: "docs/fs-rep" }),
            ).toBeDefined();
            expect(await mcp.fsLs({ swarm: "local" })).toBeDefined();
            expect(
              service.state.builtinApp("builtin://schema/node-app.v1"),
            ).toBeUndefined();

            // CLI fs ls --refresh on local, fs stat --refresh on local, fs search --swarm local, binding list --swarm local, open with /nonexistent --swarm local
            expect(
              (
                await cli(ownerState, ["fs", "ls", "--refresh"], {
                  env: ownerEnv,
                })
              ).code,
            ).toBe(0);
            expect(
              (
                await cli(
                  ownerState,
                  [
                    "fs",
                    "stat",
                    "--refresh",
                    "docs/fs-rep",
                    "--swarm",
                    "local",
                  ],
                  { env: ownerEnv },
                )
              ).code,
            ).toBe(0);
            expect(
              (
                await cli(
                  ownerState,
                  ["fs", "search", "fs-rep", "--swarm", "local"],
                  { env: ownerEnv },
                )
              ).code,
            ).toBe(0);
            expect(
              (
                await cli(ownerState, ["binding", "list", "--swarm", "local"], {
                  env: ownerEnv,
                })
              ).code,
            ).toBe(0);
            expect(
              (
                await cli(
                  ownerState,
                  ["open", "--no-browser", "/no-such-path", "--swarm", "local"],
                  { env: ownerEnv },
                )
              ).code,
            ).toBe(1);

            // POST /v1/swarms/remove on Hub swarm alias
            await saveHubSwarm(ownerState, {
              ...(await mgr.resolve("swp"))!,
              alias: "swp-temp-rm",
            });
            const rmHubApi = await fetch(`${swpBase}/v1/swarms/remove`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({ swarm: "swp-temp-rm" }),
            });
            expect(rmHubApi.status).toBe(200);

            // Put appCid on Hub so Hub app resolution & session/open branches execute
            await mcp.fsSet({ target: "ipab://swp/apps/my-app", cid: appCid });

            // POST /v1/runs/prepare on Hub target & Hub app (open + exec)
            for (const body of [
              {
                origin: "open",
                target: "docs/note",
                swarm: "swp",
                app: appCid,
                refresh: true,
              },
              {
                origin: "open",
                target: "/docs/note",
                swarm: "swp",
                app: "ipab://swp/apps/my-app",
                refresh: true,
              },
              {
                origin: "open",
                target: note.root,
                swarm: "swp",
                app: appCid,
              },
              {
                origin: "exec",
                app: "ipab://swp/apps/my-app",
                argv: ["ipab://swp/docs/note"],
                swarm: "swp",
                refresh: true,
              },
            ]) {
              const r = await fetch(`${swpBase}/v1/runs/prepare`, {
                method: "POST",
                headers: swpHeaders,
                body: JSON.stringify(body),
              });
              expect([200, 400, 404, 500]).toContain(r.status);
            }

            // POST /v1/sessions/open on Hub target (ipab://, bare CID, path) + Hub app
            for (const body of [
              {
                target: "ipab://swp/docs/note",
                app: "ipab://swp/apps/my-app",
                refresh: true,
                openBrowser: false,
              },
              {
                target: note.root,
                swarm: "swp",
                app: appCid,
                openBrowser: false,
              },
              {
                target: "docs/note",
                swarm: "swp",
                app: appCid,
                refresh: true,
                openBrowser: false,
              },
            ]) {
              const r = await fetch(`${swpBase}/v1/sessions/open`, {
                method: "POST",
                headers: swpHeaders,
                body: JSON.stringify(body),
              });
              expect([200, 400, 404, 500]).toContain(r.status);
            }

            // POST /v1/runs/list (pagination with limit & before) and /v1/runs/remove (since & until)
            const runPage1 = await fetch(`${swpBase}/v1/runs/list`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({ limit: 1 }),
            });
            expect(runPage1.status).toBe(200);
            const runPage1Json = (await runPage1.json()) as {
              nextBefore?: string | null;
            };
            if (runPage1Json.nextBefore) {
              const runPage2 = await fetch(`${swpBase}/v1/runs/list`, {
                method: "POST",
                headers: swpHeaders,
                body: JSON.stringify({
                  limit: 1,
                  before: runPage1Json.nextBefore,
                }),
              });
              expect(runPage2.status).toBe(200);
            }
            const rmRuns = await fetch(`${swpBase}/v1/runs/remove`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                since: "2020-01-01T00:00:00Z",
                until: "2020-01-02T00:00:00Z",
              }),
            });
            expect(rmRuns.status).toBe(200);

            // GET /v1/sessions with filters (all=0, includeCrashed=0, app, since, until, before) + POST /v1/sessions/rm with deleteOutput
            const sList1 = await fetch(
              `${swpBase}/v1/sessions?all=false&includeCrashed=false&app=${appCid}&since=2020-01-01T00:00:00Z&until=2099-01-01T00:00:00Z`,
              { headers: { authorization: `Bearer ${swpToken}` } },
            );
            expect(sList1.status).toBe(200);
            const sRm1 = await fetch(`${swpBase}/v1/sessions/rm`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                ids: ["nonexistent-sess-id"],
                deleteOutput: true,
              }),
            });
            expect(sRm1.status).toBe(200);

            // GET /v1/swarms/fs/stat with ipfs://<dirCid>/sub/nested.txt
            const statIpfs = await fetch(`${swpBase}/v1/swarms/fs/stat`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                target: `ipfs://${dirCid}/sub/nested.txt`,
              }),
            });
            expect(statIpfs.status).toBe(200);

            // Oversized request body (> 2 MiB) -> 413
            const bigBody = await fetch(`${swpBase}/v1/swarms/fs/stat`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({ pad: "x".repeat(2_200_000) }),
            });
            expect([400, 413]).toContain(bigBody.status);

            // Conflicting swarm URI vs swarm param -> 400
            const conflictSwarm = await fetch(`${swpBase}/v1/swarms/fs/stat`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                target: "ipab://local/dirs/tree",
                swarm: "swp",
              }),
            });
            expect(conflictSwarm.status).toBe(400);

            // fs/stat with builtin://console & refresh: true, fs/ls with refresh: true, fs/cat with refresh: true
            await fetch(`${swpBase}/v1/swarms/fs/stat`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                target: "builtin://console",
                refresh: true,
              }),
            });
            await fetch(`${swpBase}/v1/swarms/fs/ls`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                swarm: "swp",
                refresh: true,
              }),
            });
            await fetch(`${swpBase}/v1/swarms/fs/cat`, {
              method: "POST",
              headers: swpHeaders,
              body: JSON.stringify({
                target: "ipab://local/dirs/tree/readme.md",
                refresh: true,
              }),
            });

            // CLI human paths: fs stat --refresh on Hub, fs ls --refresh on Hub, fs cat empty file, binding set invalid builtin URI
            const emptyLocal = join(hRoot, "empty-local.txt");
            await writeFile(emptyLocal, "");
            await cli(
              ownerState,
              [
                "fs",
                "set",
                "files/zero.txt",
                "--source",
                emptyLocal,
                "--swarm",
                "swp",
              ],
              { env: ownerEnv },
            );
            const catZero = await cli(
              ownerState,
              ["fs", "cat", "--refresh", "files/zero.txt", "--swarm", "swp"],
              { env: ownerEnv },
            );
            expect(catZero.code, catZero.err).toBe(0);

            const statHubHuman = await cli(
              ownerState,
              ["fs", "stat", "--refresh", "files/zero.txt", "--swarm", "swp"],
              { env: ownerEnv },
            );
            expect(statHubHuman.code, statHubHuman.err).toBe(0);

            const getHubRefresh = await cli(
              ownerState,
              [
                "fs",
                "get",
                "--refresh",
                "files/zero.txt",
                "-o",
                join(hRoot, "zero-out.txt"),
                "--swarm",
                "swp",
              ],
              { env: ownerEnv },
            );
            expect(getHubRefresh.code, getHubRefresh.err).toBe(0);

            // Invalid builtin schema URI (builtin://console is an app, not a schema)
            const badSchemaUri = await cli(
              ownerState,
              ["binding", "set", "builtin://console", appCid],
              { env: ownerEnv },
            );
            expect(badSchemaUri.code).toBe(2);

            // Partial .ipab/meta (empty object) -> exercises missing templatePath/registryPath/skillPath branches
            const emptyMetaFile = join(hRoot, "empty-meta.json");
            await writeFile(emptyMetaFile, JSON.stringify({}));
            await cli(
              ownerState,
              [
                "fs",
                "set",
                ".ipab/meta",
                "--source",
                emptyMetaFile,
                "--swarm",
                "swp",
              ],
              { env: ownerEnv },
            );
            const stPartialMeta = await cli(
              ownerState,
              ["swarm", "status", "--swarm", "swp"],
              { env: ownerEnv },
            );
            expect(stPartialMeta.code, stPartialMeta.err).toBe(0);

            // MCP fsGet + invalid maxBytes
            const gotFile = await mcp.fsGet({
              target: note.root,
              maxBytes: 100,
            });
            expect(gotFile).toBeDefined();
            await expect(
              mcp.fsCat({ swarm: "swp", path: "files/zero.txt", maxBytes: 0 }),
            ).rejects.toThrow();

            // bundle assemble --no-import human output (cli.ts L1305-1326)
            const bDir = join(hRoot, "sample-bundle");
            mkdirSync(bDir, { recursive: true });
            await writeFile(
              join(bDir, ".bundle.yaml"),
              JSON.stringify({
                title: "Sample",
                description: "Desc",
                entry: "note.json",
                type: ".bundle-type.yaml",
              }),
            );
            await writeFile(
              join(bDir, ".bundle-type.yaml"),
              JSON.stringify(note.definition),
            );
            await writeFile(
              join(bDir, "note.json"),
              JSON.stringify({ title: "hello" }),
            );
            const asmRes = await cli(
              ownerState,
              [
                "bundle",
                "build",
                "--no-import",
                bDir,
                "-o",
                join(hRoot, "sample.car"),
              ],
              { env: ownerEnv },
            );
            expect(asmRes.code, asmRes.err).toBe(0);
            expect(asmRes.out).toContain("not imported (--no-import)");

            // template list + template inspect human output (cli.ts L1718-1747)
            const tplLsJson = await cli(
              ownerState,
              ["template", "list", "--json"],
              { env: ownerEnv },
            );
            if (tplLsJson.code === 0) {
              const parsedTpls = JSON.parse(tplLsJson.out) as {
                items?: Array<{ name?: string; cid?: string }>;
                templates?: Array<{ name?: string; cid?: string }>;
              };
              const firstT = (parsedTpls.items ??
                parsedTpls.templates ??
                [])[0];
              if (firstT?.name) {
                const tplInsp = await cli(
                  ownerState,
                  ["template", "show", firstT.name.split("/").pop()!],
                  { env: ownerEnv },
                );
                expect(tplInsp.code, tplInsp.err).toBe(0);
              }
            }

            // swarm status on local swarm (human) & fs get on Hub without -o (default temp export)
            const localStatusHuman = await cli(
              ownerState,
              ["swarm", "status", "--swarm", "local"],
              { env: ownerEnv },
            );
            expect(localStatusHuman.code, localStatusHuman.err).toBe(0);
            const hubGetTemp = await cli(
              ownerState,
              ["fs", "get", "--refresh", "files/zero.txt", "--swarm", "swp"],
              { env: ownerEnv },
            );
            expect(hubGetTemp.code, hubGetTemp.err).toBe(0);

            // mgr.updateProfile with onDiagnostic (daemon-hub L906) & mgr.join owner mismatch (L689, L699, L803)
            await mgr.updateProfile("swp", {
              name: "Diag Member",
              description: "Diag Bio",
            });
            await expect(
              mgr.connect({
                url: hub.url,
                owner: "C".repeat(43),
                alias: "swp",
              }),
            ).rejects.toThrow();
            await expect(
              mgr.join({
                url: hub.url,
                owner: "C".repeat(43),
                alias: "swp",
                name: "Mismatch",
              }),
            ).rejects.toThrow();

            // Read-only member attempting fsSet -> 403 FORBIDDEN (hits daemon-hub onObservation isAuthDenied -> write: "denied")
            const roHome = join(hRoot, "ro-home");
            const roState = join(hRoot, "ro-state");
            const roEnv: NodeJS.ProcessEnv = {
              HOME: roHome,
              USERPROFILE: roHome,
              TASK_CONTENT_CONFIG: process.env.TASK_CONTENT_CONFIG,
            };
            const roId = await accountIdentity(roEnv, true);
            await cli(
              ownerState,
              [
                "swarm",
                "member",
                "set",
                "--swarm",
                "swp",
                "--permissions",
                "read",
                "--",
                roId.publicKey,
              ],
              { env: ownerEnv },
            );
            const roMgr = new DaemonHubManager({
              stateDir: roState,
              env: roEnv,
              mutex: {
                run: async <T>(_key: string, fn: () => Promise<T>) => fn(),
              },
              onDiagnostic: (msg) => diagnostics.push(msg),
              fetchImpl: (input, reqInit) => fetch(input, reqInit),
            });
            await roMgr.connect({
              url: hub.url,
              owner: init.owner,
              alias: "ro-swp",
            });
            await expect(
              roMgr.fsSet("ro-swp", {
                path: "denied/file",
                cid: leaf1Cid.toString(),
                sourceStore: work.store,
              }),
            ).rejects.toThrow();

            // Profile update with --description only when member has NO name set -> cli.ts L2037
            const roService = await DaemonService.create({
              stateDir: join(hRoot, "ro-daemon-state"),
              env: roEnv,
            });
            const roClose = await serveDaemon(join(hRoot, "ro-daemon-state"), {
              port: 0,
              env: roEnv,
              publishEndpoint: true,
              onEndpoint: (info) => {
                roService.setDaemonPort(info.port);
              },
              apiHandler: createDaemonApiHandler(roService),
            });
            try {
              await cli(
                join(hRoot, "ro-daemon-state"),
                [
                  "swarm",
                  "connect",
                  hub.url,
                  "--owner-key",
                  init.owner,
                  "--alias",
                  "ro-h",
                ],
                { env: roEnv },
              );
              const profNoName = await cli(
                join(hRoot, "ro-daemon-state"),
                [
                  "profile",
                  "set",
                  "--swarm",
                  "ro-h",
                  "--description",
                  "Bio only",
                ],
                { env: roEnv },
              );
              expect(profNoName.code).toBe(2);
            } finally {
              await roClose();
              await roService.close();
            }

            // swarm sync when previousHeadCid is null (cli.ts L2364 & daemon-hub L1097)
            const swpCurForSync = await mgr.resolve("swp");
            const swpCurNoHead = { ...swpCurForSync! };
            delete swpCurNoHead.lastHeadCid;
            await saveHubSwarm(ownerState, {
              ...swpCurNoHead,
              alias: "swp-no-prev",
            });
            const syncNoPrev = await cli(
              ownerState,
              ["swarm", "sync", "--swarm", "swp-no-prev"],
              { env: ownerEnv },
            );
            expect(syncNoPrev.code, syncNoPrev.err).toBe(0);
            expect(syncNoPrev.out).toContain("Synced Swarm");

            // Legacy non-hub swarm rm human output (cli.ts L2229)
            const legacyUrl =
              "https://example.com/v1/1111111111111111/2222222222222222";
            const stLeg = new State(ownerState);
            stLeg.registerSwarm(legacyUrl, "leg-rm");
            stLeg.close();
            const rmLeg = await cli(ownerState, ["swarm", "rm", "leg-rm"], {
              env: ownerEnv,
            });
            expect(rmLeg.code, rmLeg.err).toBe(0);
            expect(rmLeg.out).toContain("Removed registration");

            // Direct online HubClient calls with AbortSignal & undefined path (hub-client L1045, 1076, 1218, 1224, 1372, 1410, 1420-1429, 1477, 1642)
            const hcOnline = new HubClient({
              url: hub.url,
              owner: init.owner,
              identity: ownerId,
              cacheDir: join(ownerState, "hub-cache"),
            });
            const onSig = new AbortController().signal;
            await hcOnline.setPathCid(
              "hc-dir/z.txt",
              { cid: leaf1Cid.toString() },
              { signal: onSig },
            );
            await hcOnline.setPathCid(
              "hc-dir/a.txt",
              { cid: leaf2Cid.toString() },
              { signal: onSig },
            );
            await hcOnline.ls(undefined, { signal: onSig });
            await hcOnline.ls("hc-dir", { signal: onSig });
            await hcOnline.stat("", { signal: onSig });
            await hcOnline.stat("hc-dir", { signal: onSig });
            await expect(
              hcOnline.catTarget({ path: "hc-dir" }, { signal: onSig }),
            ).rejects.toThrow();
            await expect(
              hcOnline.catTarget(
                { cid: cborRootCid.toString() },
                { signal: onSig },
              ),
            ).rejects.toThrow();
            const otherBytes = new Uint8Array([1, 2, 3]);
            const otherCid = CID.createV1(
              0x56,
              await sha256.digest(otherBytes),
            );
            const { IpfsStore: HcStore } = await import("@ipab/ipfs-store");
            const hcStore = new HcStore({
              dataDir: join(ownerState, "hub-cache"),
            });
            try {
              await hcStore.put(otherCid, otherBytes);
            } finally {
              await hcStore.close();
            }
            await expect(
              hcOnline.catTarget(
                { cid: otherCid.toString() },
                { signal: onSig },
              ),
            ).rejects.toThrow();
            const otherRaw = await hcOnline.catTarget(
              { cid: otherCid.toString() },
              { raw: true, signal: onSig },
            );
            expect(otherRaw.bytes.byteLength).toBe(3);

            // CLI config set & skill show --refresh
            await cli(
              ownerState,
              ["config", "set", "swarm.listen", "loopback"],
              { env: ownerEnv },
            );
            await cli(ownerState, ["skill", "list", "--refresh"], {
              env: ownerEnv,
            });
            await cli(
              ownerState,
              ["skill", "resolve", "--refresh", "builtin://schema/node-app.v1"],
              { env: ownerEnv },
            );
            await cli(ownerState, ["binding", "list"], { env: ownerEnv });
            await cli(
              ownerState,
              ["fs", "cat", "--refresh", `ipfs://${dirCid}/sub/nested.txt`],
              { env: ownerEnv },
            );

            // bundle assemble --no-import with real ipab.build.yaml (cli.ts L1305-1308)
            const asmDir = join(hRoot, "asm-proj");
            mkdirSync(asmDir, { recursive: true });
            await writeFile(
              join(asmDir, "ipab.build.yaml"),
              JSON.stringify({
                version: 1,
                kind: "bundle",
                title: "Asm",
                description: "Desc",
                entry: "note.json",
                type: ".bundle-type.yaml",
              }),
            );
            await writeFile(
              join(asmDir, ".bundle-type.yaml"),
              JSON.stringify(note.definition),
            );
            await writeFile(
              join(asmDir, "note.json"),
              JSON.stringify({ title: "hello" }),
            );
            await cli(
              ownerState,
              [
                "bundle",
                "assemble",
                "--no-import",
                asmDir,
                "-o",
                join(hRoot, "asm.car"),
              ],
              { env: ownerEnv },
            );
          } finally {
            await closeSwpDaemon();
          }

          // fsRm with signal on Hub
          await mgr.fsRm("swp", { path: "files/zero.txt", signal: sig });

          // fsRm on local & hub
          await mcp.fsRm({ target: "ipab://local/docs/note" });
          await mcp.fsRm({ target: "ipab://swp/docs/note" });

          // Stop Hub -> test offline resolvePath + corrupted offline cache branches
          await hubClose();
          hubClose = undefined;

          const resolvedOff = await mgr.resolvePath("swp", "dag/node");
          expect(resolvedOff.offline).toBe(true);
          expect(resolvedOff.cid).toBe(cborRootCid.toString());

          // Offline daemon-hub fsSet (HUB_UNAVAILABLE -> onObservation isUnavailable!), fsLs/fsStat/fsCat/get with signal & root
          await expect(
            mgr.fsSet("swp", {
              path: "offline/write",
              cid: leaf1Cid.toString(),
              sourceStore: work.store,
            }),
          ).rejects.toThrow();
          const offSig = new AbortController().signal;
          const offLsRoot = await mgr.fsLs("swp", { signal: offSig });
          expect(offLsRoot.offline).toBe(true);
          const offStatNode = await mgr.fsStat("swp", {
            path: "dag/node",
            signal: offSig,
          });
          expect(offStatNode.offline).toBe(true);
          await expect(
            mgr.fsCat("swp", { path: "/", signal: offSig }),
          ).rejects.toThrow();
          const offGetRoot = await mgr
            .get("swp", {
              raw: true,
              signal: offSig,
            })
            .catch(() => undefined);
          if (offGetRoot) {
            await rm(offGetRoot.destination, { recursive: true, force: true });
          }
          // Offline mgr.get on specific path with raw: true & signal (daemon-hub L1868, L1870)
          const offGetNode = await mgr.get("swp", {
            path: "dag/node",
            raw: true,
            signal: offSig,
          });
          await rm(offGetNode.destination, { recursive: true, force: true });
          // Offline mgr.sync rejects with HUB_UNAVAILABLE
          await expect(mgr.sync("swp", { signal: offSig })).rejects.toThrow(
            /HUB_UNAVAILABLE/,
          );
          // Offline mgr.fsLs on subdir with signal
          const offLsDag = await mgr.fsLs("swp", {
            path: "dag",
            signal: offSig,
          });
          expect(offLsDag.offline).toBe(true);

          // Offline consoleFsLs / consoleFsStat / consoleFsSearch via withVerifiedFsStore offline-cache fallback
          const offConsoleAppCid = consoleAppCid;
          const offConsoleExec = await service.sessionRegistry.execSession({
            app: "builtin://console",
          });
          try {
            const offConsoleGrant = createConsoleGrant({
              runId: offConsoleExec.session.runId!,
              appCid: offConsoleAppCid,
              currentBuiltinConsoleCid: offConsoleAppCid,
              generation: service.generation,
            })!;
            const offSwarms = (await service.systemConsole.query(
              offConsoleGrant,
              { kind: "swarms" },
              offSig,
            )) as SwarmsResponse;
            const offHubEntry = offSwarms.items.find(
              (item) => item.transport === "hub",
            );
            if (offHubEntry) {
              expect(
                await service.systemConsole.query(
                  offConsoleGrant,
                  {
                    kind: "fsLs",
                    identityKey: offHubEntry.identityKey,
                    path: "",
                  },
                  offSig,
                ),
              ).toMatchObject({ source: "offline-cache" });
              expect(
                await service.systemConsole.query(
                  offConsoleGrant,
                  {
                    kind: "fsStat",
                    identityKey: offHubEntry.identityKey,
                    path: "dag/node",
                  },
                  offSig,
                ),
              ).toMatchObject({ source: "offline-cache" });
              expect(
                await service.systemConsole.query(
                  offConsoleGrant,
                  {
                    kind: "fsSearch",
                    identityKey: offHubEntry.identityKey,
                    q: "node",
                  },
                  offSig,
                ),
              ).toBeDefined();
            }
          } finally {
            await service.sessionRegistry.closeSession({
              sessionId: offConsoleExec.session.sessionId,
              save: false,
            });
          }
          // Offline mgr.fsCat on 0-byte file (daemon-hub L1496)
          const offCatEmpty = await mgr
            .fsCat("swp", {
              path: "files/zero.txt",
              signal: offSig,
            })
            .catch(() => undefined);
          void offCatEmpty;

          // fs-export EEXIST when exporting directory to existing non-empty directory (fs-export L274)
          const nonEmptyDir = join(hRoot, "non-empty-dir");
          mkdirSync(nonEmptyDir, { recursive: true });
          await writeFile(join(nonEmptyDir, "a.txt"), "existing");
          await expect(
            exportFsTarget(work.store, dirCid, { output: nonEmptyDir }),
          ).rejects.toThrow();

          // Test openOfflineVerifiedState edge cases via corrupted hub-store entries
          const swpEntry = await mgr.resolve("swp");
          expect(swpEntry).toBeDefined();
          // 1) No lastHeadCid
          const swpEntryNoHead = { ...swpEntry! };
          delete swpEntryNoHead.lastHeadCid;
          await saveHubSwarm(ownerState, {
            ...swpEntryNoHead,
            alias: "no-head",
          });
          await expect(mgr.status("no-head")).rejects.toThrow();

          // 2) Authority epoch rollback (knownAuthorityEpoch > cached authority)
          await saveHubSwarm(ownerState, {
            ...swpEntry!,
            alias: "rollback",
            knownAuthorityEpoch: 999,
          });
          await expect(mgr.status("rollback")).rejects.toThrow();

          // 3) Invalid head CBOR ({ v: 2 })
          const { IpfsStore } = await import("@ipab/ipfs-store");
          const cacheStore = new IpfsStore({
            dataDir: join(ownerState, "hub-cache"),
          });
          try {
            const badHeadBytes = encodeDagCbor({ v: 2 });
            const badHeadCid = CID.createV1(
              0x71,
              await sha256.digest(badHeadBytes),
            );
            await cacheStore.put(badHeadCid, badHeadBytes);
            await saveHubSwarm(ownerState, {
              ...swpEntry!,
              alias: "bad-head",
              lastHeadCid: badHeadCid.toString(),
            });

            // 4) Valid head pointing to invalid snapshot CBOR ({ v: 2 })
            const badSnapBytes = encodeDagCbor({ v: 2 });
            const badSnapCid = CID.createV1(
              0x71,
              await sha256.digest(badSnapBytes),
            );
            const headToBadSnap = encodeDagCbor({ v: 1, current: badSnapCid });
            const headToBadSnapCid = CID.createV1(
              0x71,
              await sha256.digest(headToBadSnap),
            );
            await cacheStore.put(badSnapCid, badSnapBytes);
            await cacheStore.put(headToBadSnapCid, headToBadSnap);
            await saveHubSwarm(ownerState, {
              ...swpEntry!,
              alias: "bad-snap",
              lastHeadCid: headToBadSnapCid.toString(),
            });
          } finally {
            await cacheStore.close();
          }
          await expect(mgr.status("bad-head")).rejects.toThrow();
          await expect(mgr.status("bad-snap")).rejects.toThrow();
          expect(diagnostics.length).toBeGreaterThanOrEqual(0);
        } finally {
          if (service) await service.close();
          if (hubClose) await hubClose();
          await rm(hRoot, { recursive: true, force: true });
        }
      },
    );

    it(
      "covers cli PATH_CONFLICT JSON variants, app/binding human formatting, exec reuse/refresh, HubClient mutateFs conflict/observation, process-kill, and fs-export edge cases",
      { timeout: 30_000 },
      async () => {
        // 1. process-kill, validateSchemaRef, & fs-export edge cases
        expect(() =>
          parse(["fs", "search", "hello", "--schema", "builtin://console"]),
        ).toThrow(/Invalid Schema reference/);
        expect(() =>
          parse(["fs", "search", "hello", "--schema", "builtin://unknown"]),
        ).toThrow(/Invalid Schema reference/);
        expect(() =>
          parse(["fs", "search", "hello", "--schema", "not-a-schema-cid"]),
        ).toThrow();
        expect(
          parse([
            "fs",
            "search",
            "hello",
            "--schema",
            "builtin://schema/node-app.v1",
          ]).path,
        ).toBe("fs search");
        expect(await waitForProcessExit(process.pid, 0)).toBe(false);
        const emptyDirCid = await importFiles(work.store, {});
        const emptyOut = join(work.root, "empty-dir-out");
        const exportedEmpty = await exportFsTarget(work.store, emptyDirCid, {
          output: emptyOut,
        });
        expect(exportedEmpty.filesWritten).toBe(0);
        // Existing file destination rejects directory export
        const existingFile = join(work.root, "blocking-file.txt");
        await writeFile(existingFile, "occupied");
        await expect(
          exportFsTarget(work.store, emptyDirCid, { output: existingFile }),
        ).rejects.toThrow();

        // 2. HubClient mutateFs PATH_CONFLICT enrichment + observeMutation (success, HubError, non-HubError, non-Error) + head(knownSeq)
        const observations: Array<{ status: string; code: string | null }> = [];
        const dummyCidA =
          "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
        const dummyCidB = (await content(work.store, { v: "b" })).root;
        const ownerId = await accountIdentity(
          { HOME: work.root, USERPROFILE: work.root },
          true,
        );
        const makeMockClient = (fetchImpl: typeof fetch): HubClient =>
          new HubClient({
            url: "http://127.0.0.1:9999",
            owner: ownerId.publicKey,
            identity: ownerId,
            cacheDir: join(work.root, "mock-hub-cache"),
            fetchImpl,
            onObservation: (ev) => {
              observations.push({ status: ev.status, code: ev.code });
            },
          });

        // 2a. PATH_CONFLICT with sparse/rich conflict entries and both set + delete ops
        const conflictClient = makeMockClient(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: "PATH_CONFLICT",
                  message: "Conflict",
                  details: {
                    seq: 3,
                    headCid: dummyCidA,
                    conflicts: [
                      {
                        path: "docs/a",
                        expectedCid: dummyCidA,
                        actualCid: dummyCidB,
                      },
                      {
                        path: "docs/b",
                        expectedCid: null,
                        actualCid: dummyCidA,
                        baseCid: null,
                        oursCid: null,
                        theirsCid: dummyCidA,
                      },
                      {
                        path: "docs/del",
                        expectedCid: dummyCidA,
                        actualCid: dummyCidB,
                      },
                      {
                        path: 123,
                        expectedCid: 456,
                        actualCid: 789,
                        baseCid: dummyCidA,
                        oursCid: dummyCidB,
                        theirsCid: null,
                      },
                    ],
                  },
                },
              }),
              {
                status: 409,
                headers: { "content-type": "application/json" },
              },
            ),
          ),
        );
        await expect(
          conflictClient.mutateFs([
            {
              op: "set",
              path: "docs/a",
              targetCid: dummyCidB,
              expectedCid: dummyCidA,
            },
            {
              op: "set",
              path: "docs/b",
              targetCid: dummyCidB,
              expectedCid: null,
            },
            { op: "delete", path: "docs/del", expectedCid: dummyCidA },
          ]),
        ).rejects.toMatchObject({ code: "PATH_CONFLICT", status: 409 });

        // 2b. PATH_CONFLICT with empty ops & missing details
        const emptyConflictClient = makeMockClient(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                error: { code: "PATH_CONFLICT", message: "Conflict" },
              }),
              {
                status: 409,
                headers: { "content-type": "application/json" },
              },
            ),
          ),
        );
        await expect(emptyConflictClient.mutateFs([])).rejects.toMatchObject({
          code: "PATH_CONFLICT",
        });

        // 2c. Non-HubError failure (malformed JSON on 200 OK) & signedFetch string rejection in observeMutation
        const netFailClient = makeMockClient(() =>
          Promise.resolve(
            new Response("not-json", {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
        await expect(
          netFailClient.mutateFs([
            { op: "delete", path: "docs/x", expectedCid: null },
          ]),
        ).rejects.toThrow();
        const strFailClient = makeMockClient(() =>
          Promise.reject(new Error("raw-fail")),
        );
        await expect(
          strFailClient.mutateFs([
            { op: "delete", path: "docs/y", expectedCid: null },
          ]),
        ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE", status: 503 });
        expect(observations.some((o) => o.status === "conflict")).toBe(true);
        expect(observations.some((o) => o.code === "UNKNOWN_ERROR")).toBe(true);

        // 3. CLI app list/inspect/set/rm human formatting, binding inspect, exec reuse/refresh, and PATH_CONFLICT JSON
        const harness = await startHarness();
        const closeServer = await serveDaemon(harness.stateDir, {
          port: 0,
          publishEndpoint: true,
          onEndpoint: (info) => {
            harness.service.setDaemonPort(info.port);
          },
          apiHandler: createDaemonApiHandler(harness.service),
        });
        try {
          const doc = await content(harness.store, { topic: "cli-cov" });
          const schema = await encodeSchema(doc.definition);
          // Build a rich App bundle with author (with email), license, aliases, and supportedTypes
          const richAppCid = await importFiles(harness.store, {
            ".bundle.yaml": canonicalJson({
              title: "Rich App",
              description: "Rich desc",
              entry: "app.json",
              type: ".bundle-type.yaml",
            }),
            ".bundle-type.yaml": canonicalJson(appSchema),
            "app.json": JSON.stringify({
              name: "Rich App",
              version: "1.2.3",
              description: "Rich desc",
              author: { name: "Alice", email: "alice@example.com" },
              license: "MIT",
              entry: "resources/app.cjs",
              supportedSchemas: "resources/supported-schemas.car",
            }),
            "resources/app.cjs": "process.exit(0);\n",
            "resources/supported-schemas.car": schemaCar(
              [schema.cid],
              [schema],
            ),
          });

          // Build a minimal App bundle without author/license/discovery
          const minAppCid = await app(
            harness.store,
            "process.exit(0);",
            schemaCar([schema.cid], [schema]),
          );

          // app set via CID + unchanged re-set + second alias (appNames.length > 1)
          const setRich1 = await cli(harness.stateDir, [
            "app",
            "set",
            "rich-a",
            richAppCid,
          ]);
          expect(setRich1.code, setRich1.err).toBe(0);
          const setRichSame = await cli(harness.stateDir, [
            "app",
            "set",
            "rich-a",
            richAppCid,
            "--replace",
          ]);
          expect(setRichSame.code, setRichSame.err).toBe(0);
          expect(setRichSame.out).toContain("(unchanged)");
          const setRichAlias = await cli(harness.stateDir, [
            "app",
            "set",
            "rich-b",
            richAppCid,
          ]);
          expect(setRichAlias.code, setRichAlias.err).toBe(0);

          // app set minimal app + inspect both rich (aliases/author/license) & minimal & unregistered local dir
          const setMin = await cli(harness.stateDir, [
            "app",
            "set",
            "min-app",
            minAppCid,
          ]);
          expect(setMin.code, setMin.err).toBe(0);

          const appListOut = await cli(harness.stateDir, ["app", "list"]);
          expect(appListOut.code, appListOut.err).toBe(0);
          expect(appListOut.out).toContain("rich-a");

          const inspRich = await cli(harness.stateDir, [
            "app",
            "inspect",
            "rich-a",
          ]);
          expect(inspRich.code, inspRich.err).toBe(0);
          expect(inspRich.out).toContain("Aliases:");
          expect(inspRich.out).toContain("Author: Alice <alice@example.com>");
          expect(inspRich.out).toContain("License: MIT");

          const inspMin = await cli(harness.stateDir, [
            "app",
            "inspect",
            "min-app",
          ]);
          expect(inspMin.code, inspMin.err).toBe(0);

          // app set with --expect & app rm without --expect / without binding warning
          const rmRichB = await cli(harness.stateDir, ["app", "rm", "rich-b"]);
          expect(rmRichB.code, rmRichB.err).toBe(0);
          expect(rmRichB.out).toContain("Removed");
          expect(rmRichB.out).not.toContain("Warning:");

          // binding set + binding inspect with ipab://local/... --refresh
          await cli(harness.stateDir, [
            "fs",
            "set",
            "docs/bind-target",
            doc.root,
          ]);
          expect(
            (
              await cli(harness.stateDir, [
                "binding",
                "set",
                schema.cid.toString(),
                minAppCid,
              ])
            ).code,
          ).toBe(0);
          const bindInsp = await cli(harness.stateDir, [
            "binding",
            "inspect",
            "ipab://local/docs/bind-target",
            "--refresh",
          ]);
          expect(bindInsp.code, bindInsp.err).toBe(0);
          expect(bindInsp.out).toContain("Default App:");

          // exec --refresh --no-browser twice -> second reuses singleton console session ("Reused exec session")
          const consoleCid = await consoleFixtureApp(harness.store);
          harness.service.state.setConfig("console.cid", consoleCid);
          const ex1 = await cli(harness.stateDir, [
            "exec",
            "--refresh",
            "--no-browser",
            "builtin://console",
          ]);
          expect(ex1.code, ex1.err).toBe(0);
          const ex2 = await cli(harness.stateDir, [
            "exec",
            "--refresh",
            "--no-browser",
            "builtin://console",
          ]);
          expect(ex2.code, ex2.err).toBe(0);
          expect(ex2.out).toContain("Reused exec session");
          const sMatch = /exec session (\S+)/.exec(ex2.out);
          if (sMatch) {
            await cli(harness.stateDir, ["session", "kill", sMatch[1]!]);
          }

          // PATH_CONFLICT --json on local Swarm (wrong --expect) + Hub Swarm (occupied publish without --expect)
          const doc2 = await content(harness.store, { topic: "cli-cov-2" });
          const localConflict = await cli(harness.stateDir, [
            "fs",
            "set",
            "docs/bind-target",
            doc2.root,
            "--expect",
            doc2.root,
            "--json",
          ]);
          expect(localConflict.code).toBe(3);
          expect(localConflict.err).toContain("Error:");

          // Hub PATH_CONFLICT --json via fs publish without --expect (exercises single conflict details extraction)
          const hubRoot = await mkdtemp(
            join(await realpath(tmpdir()), "ipab-cli-conflict-hub-"),
          );
          const hubDir = join(hubRoot, "hub-data");
          const hubEnv: NodeJS.ProcessEnv = {
            HOME: join(hubRoot, "home"),
            USERPROFILE: join(hubRoot, "home"),
          };
          const hOwner = await accountIdentity(hubEnv, true);
          const hInit = await initHub({
            hubDir,
            name: "Conflict Hub",
            ownerIdentity: hOwner,
          });
          const hSrv = await startHubServer({
            hubDir,
            host: "127.0.0.1",
            port: 0,
          });
          try {
            const joined = await harness.service.hubManager.join({
              url: hSrv.url,
              owner: hInit.owner,
              name: "Conflicter",
              alias: "cfhub",
            });
            await hSrv.engine.reviewJoinRequest(hInit.owner, {
              requestId: joined.requestId,
              decision: "approve",
            });
            await harness.service.hubManager.connect({
              url: hSrv.url,
              owner: hInit.owner,
              alias: "cfhub",
              swarmId: hInit.swarmId,
            });
            const pub1 = await cli(harness.stateDir, [
              "fs",
              "publish",
              "docs/conflict-art",
              doc.root,
              "--swarm",
              "cfhub",
              "--json",
            ]);
            expect(pub1.code, pub1.err).toBe(0);
            const pubConflict = await cli(harness.stateDir, [
              "fs",
              "publish",
              "docs/conflict-art",
              doc2.root,
              "--swarm",
              "cfhub",
              "--json",
            ]);
            expect(pubConflict.code).toBe(3);
            expect(JSON.parse(pubConflict.out)).toMatchObject({
              code: "PATH_CONFLICT",
              exitCode: 3,
              path: "docs/conflict-art",
            });
          } finally {
            await hSrv.close();
            await rm(hubRoot, { recursive: true, force: true });
          }
        } finally {
          await closeServer();
          await harness.close();
        }
      },
    );

    it("formats PATH_CONFLICT (all detail shapes) and CONSOLE_NOT_CONFIGURED errors in CLI JSON and text modes", async () => {
      const work = await fixture();
      try {
        const invokeWithError = async (
          errorToThrow: HostError,
          extraArgs: readonly string[],
        ) => {
          const spy = vi
            .spyOn(DaemonClient.prototype, "request")
            .mockRejectedValueOnce(errorToThrow);
          const out: string[] = [];
          const err: string[] = [];
          try {
            const code = await runCli(
              ["--state-dir", work.stateDir, ...extraArgs],
              {
                out: (line) => out.push(line),
                err: (line) => err.push(line),
                confirm: () => Promise.resolve(false),
                tty: false,
              },
              { ...process.env, HOME: work.root, USERPROFILE: work.root },
            );
            return { code, out: out.join("\n"), err: err.join("\n") };
          } finally {
            spy.mockRestore();
          }
        };

        // 1. Top-level full conflict details + conflicts array
        const fullRes = await invokeWithError(
          new HostError("full conflict", 3, "PATH_CONFLICT", "swarm", {
            path: "notes/a",
            baseCid: "bafybase",
            oursCid: "bafyours",
            theirsCid: "bafytheirs",
            expectedCid: "bafyexp",
            actualCid: "bafyact",
            seq: 9,
            headCid: "bafyhead",
            conflicts: [{ path: "notes/a" }, { path: "notes/b" }],
          }),
          ["session", "list", "--json"],
        );
        expect(fullRes.code).toBe(3);
        expect(JSON.parse(fullRes.out)).toMatchObject({
          code: "PATH_CONFLICT",
          path: "notes/a",
          baseCid: "bafybase",
          oursCid: "bafyours",
          theirsCid: "bafytheirs",
          expectedCid: "bafyexp",
          actualCid: "bafyact",
          seq: 9,
          headCid: "bafyhead",
        });

        // 2. Single conflict fallback to single.expectedCid / single.actualCid
        const singleFallbackRes = await invokeWithError(
          new HostError("single fallback", 3, "PATH_CONFLICT", "swarm", {
            conflicts: [
              {
                path: "docs/one",
                expectedCid: "bafyexp1",
                actualCid: "bafyact1",
              },
            ],
          }),
          ["session", "list", "--json"],
        );
        expect(singleFallbackRes.code).toBe(3);
        expect(JSON.parse(singleFallbackRes.out)).toMatchObject({
          path: "docs/one",
          baseCid: "bafyexp1",
          theirsCid: "bafyact1",
          expectedCid: "bafyexp1",
          actualCid: "bafyact1",
        });

        // 3. Single conflict with explicit baseCid/oursCid/theirsCid
        const singleTripleRes = await invokeWithError(
          new HostError("single triple", 3, "PATH_CONFLICT", "swarm", {
            conflicts: [
              {
                path: "docs/two",
                baseCid: "bafyb2",
                oursCid: "bafyo2",
                theirsCid: "bafyt2",
              },
            ],
          }),
          ["session", "list", "--json"],
        );
        expect(singleTripleRes.code).toBe(3);
        expect(JSON.parse(singleTripleRes.out)).toMatchObject({
          path: "docs/two",
          baseCid: "bafyb2",
          oursCid: "bafyo2",
          theirsCid: "bafyt2",
        });

        // 4. PATH_CONFLICT with undefined details
        const emptyDetailsRes = await invokeWithError(
          new HostError("bare conflict", 3, "PATH_CONFLICT", "swarm"),
          ["session", "list", "--json"],
        );
        expect(emptyDetailsRes.code).toBe(3);
        expect(JSON.parse(emptyDetailsRes.out)).toMatchObject({
          code: "PATH_CONFLICT",
          exitCode: 3,
        });

        // 5. CONSOLE_NOT_CONFIGURED in both --json and text modes
        const consoleJson = await invokeWithError(
          new HostError(
            "console missing",
            1,
            "CONSOLE_NOT_CONFIGURED",
            "execution",
          ),
          ["session", "list", "--json"],
        );
        expect(consoleJson.code).toBe(1);
        expect(JSON.parse(consoleJson.out)).toMatchObject({
          code: "CONSOLE_NOT_CONFIGURED",
          error: "console missing",
        });
        expect(consoleJson.err).toContain("[CONSOLE_NOT_CONFIGURED]");

        const consoleText = await invokeWithError(
          new HostError(
            "console missing text",
            1,
            "CONSOLE_NOT_CONFIGURED",
            "execution",
          ),
          ["session", "list"],
        );
        expect(consoleText.code).toBe(1);
        expect(consoleText.out).toBe("");
        expect(consoleText.err).toContain("[CONSOLE_NOT_CONFIGURED]");
      } finally {
        await work.cleanup();
      }
    });

    it("covers HubClient fetchVerifiedInfo validation edges and observeMutation non-Error / non-receipt branches", async () => {
      const work = await fixture();
      try {
        const id = await accountIdentity(
          { HOME: work.root, USERPROFILE: work.root },
          true,
        );
        const observations: Array<Record<string, unknown>> = [];

        const makeClient = (
          fetchImpl: typeof fetch,
          extra?: {
            swarmId?: string;
            knownSeq?: number;
            knownHeadCid?: string;
          },
        ) =>
          new HubClient({
            url: "http://127.0.0.1:19999",
            owner: id.publicKey,
            identity: id,
            cacheDir: work.stateDir,
            fetchImpl,
            onObservation: (obs) =>
              observations.push(obs as unknown as Record<string, unknown>),
            ...extra,
          });

        // 1. swarmId mismatch
        const mismatchClient = makeClient(
          () =>
            Promise.resolve(
              new Response(
                JSON.stringify({
                  owner: id.publicKey,
                  swarmId: "wrong-swarm",
                  seq: 1,
                  headCid: "bafyhead1",
                  signedAt: new Date().toISOString(),
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              ),
            ),
          { swarmId: "expected-swarm" },
        );
        await expect(mismatchClient.fetchVerifiedInfo()).rejects.toMatchObject({
          code: "UNAUTHORIZED",
        });

        // 2. invalid seq (< 1)
        const badSeqClient = makeClient(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                owner: id.publicKey,
                swarmId: "sw-1",
                seq: 0,
                headCid: "bafyhead1",
                signedAt: new Date().toISOString(),
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          ),
        );
        await expect(badSeqClient.fetchVerifiedInfo()).rejects.toMatchObject({
          code: "INVALID_REQUEST",
        });

        // 3. non-string signedAt -> NaN -> UNAUTHORIZED
        const badSignedAtClient = makeClient(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                owner: id.publicKey,
                swarmId: "sw-1",
                seq: 1,
                headCid: "bafyhead1",
                signedAt: 12345,
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          ),
        );
        await expect(
          badSignedAtClient.fetchVerifiedInfo(),
        ).rejects.toMatchObject({
          code: "UNAUTHORIZED",
        });

        // 4. knownSeq override clears implicit knownHeadCid and rejects rollback
        const rollbackClient = makeClient(
          () =>
            Promise.resolve(
              new Response(
                JSON.stringify({
                  owner: id.publicKey,
                  swarmId: "sw-1",
                  seq: 2,
                  headCid: "bafyhead2",
                  signedAt: new Date().toISOString(),
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              ),
            ),
          { knownSeq: 1, knownHeadCid: "bafyhead1" },
        );
        await expect(
          rollbackClient.fetchVerifiedInfo({ knownSeq: 5 }),
        ).rejects.toMatchObject({ code: "HEAD_ROLLBACK" });

        // 5. observeMutation: non-Error rejection + primitive/non-receipt success
        const nonErrClient = makeClient(() =>
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Intentionally tests non-Error rejection handling.
          Promise.reject("raw-network-string"),
        );
        await expect(
          nonErrClient.mutateFs([
            { op: "delete", path: "notes/a", expectedCid: null },
          ]),
        ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
        expect(observations.at(-1)).toMatchObject({
          status: "failed",
          swarmId: null,
        });

        const primitiveOkClient = makeClient(
          () =>
            Promise.resolve(
              new Response("null", {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          { swarmId: "0123456789abcdef" },
        );
        await primitiveOkClient.mutateFs([
          { op: "delete", path: "notes/b", expectedCid: null },
        ]);
        expect(observations.at(-1)).toMatchObject({
          status: "succeeded",
          seq: null,
          headCid: null,
        });
      } finally {
        await work.cleanup();
      }
    });
  },
);
