import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { State } from "../src/state.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import { verifyStateStorage } from "../src/state-storage.js";
import { isVerifiedPrivateDirectory } from "../src/private-parent-cache.js";
import { runCli, type IO } from "../src/cli.js";
import { serveDaemon } from "../src/daemon.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { doctorDevice } from "../src/doctor.js";
import { listHubSwarms } from "../src/hub-store.js";
import {
  protectAccountOnly,
  requireAccountOnlyMany,
} from "@ipab/hub-protocol/node/protected-files";

const isWindows = process.platform === "win32";
const sqlite = ["state.sqlite", "state.sqlite-wal", "state.sqlite-shm"];
const url = "https://example.test/v1/0123456789abcdef/0123456789abcdef";
const key = Buffer.alloc(32, 9).toString("base64url");
function acl(
  paths: string[],
  script: string,
  env: NodeJS.ProcessEnv = {},
): string {
  return execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(
        `$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; foreach ($path in $env:FIXTURE_PATHS.Split('|')) { if ([IO.Directory]::Exists($path)) {$acl=[IO.Directory]::GetAccessControl($path)} else {$acl=[IO.File]::GetAccessControl($path)}; ${script} }`,
        "utf16le",
      ).toString("base64"),
    ],
    {
      windowsHide: true,
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) => k.toLowerCase() !== "psmodulepath",
          ),
        ),
        FIXTURE_PATHS: paths.join("|"),
        ...env,
      },
    },
  ).trim();
}
function privatePaths(
  dirs: string[],
  files: string[],
  unchanged?: { path: string; access: string | number },
): void {
  if (isWindows) {
    expect(
      acl(
        [...dirs, ...files, ...(unchanged ? [unchanged.path] : [])],
        `
      if ($path -eq $env:FIXTURE_UNCHANGED) { $acl.GetSecurityDescriptorSddlForm('Access'); continue }
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) {throw 'bad owner'}
      $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
      if (!$rules.Count) {throw 'no rules'}
      foreach ($r in $rules) {
        if ($r.IdentityReference -ne $sid -or $r.AccessControlType -ne 'Allow') {throw 'foreign ACE'}
      }
      if ([IO.Directory]::Exists($path) -and !($rules | Where-Object { [int]$_.InheritanceFlags -eq 3 })) {throw 'not inheritable'}
    `,
        { FIXTURE_UNCHANGED: unchanged?.path },
      ),
    ).toBe(unchanged?.access ?? "");
  } else {
    for (const dir of dirs) expect(lstatSync(dir).mode & 0o7777).toBe(0o700);
    for (const path of files) expect(lstatSync(path).mode & 0o7777).toBe(0o600);
    if (unchanged)
      expect(lstatSync(unchanged.path).mode).toBe(unchanged.access);
  }
}
describe(
  "account-private SQLite while connections are live",
  { tags: ["release-e2e"] },
  () => {
    let base: string, dir: string;
    let pendingChildren: Promise<unknown> | undefined;
    beforeEach(() => {
      // Expand Windows 8.3 temp aliases before the state path security checks.
      base = mkdtempSync(
        join(realpathSync.native(tmpdir()), "ipab-sqlite-privacy-"),
      );
      dir = join(base, "state");
    });
    afterEach(async () => {
      try {
        await pendingChildren;
      } finally {
        pendingChildren = undefined;
        rmSync(base, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });
    it("verifies active Swarm runtime directories without changing their contents", async () => {
      const state = new State(dir);
      state.close();
      const paths: string[] = [];
      for (const name of ["swarm-daemon", "hub", "hub-cache"]) {
        const path = await privateDirectory(dir, name);
        await writePrivate(path, "saved.json", { preserved: true });
        paths.push(join(path, "saved.json"));
      }
      verifyStateStorage(dir);
      if (isWindows) {
        await expect(
          isVerifiedPrivateDirectory(join(dir, "swarm-daemon")),
        ).resolves.toBe(true);
      }
      for (const path of paths)
        expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
          preserved: true,
        });
    });
    describe("credential ACLs", () => {
      let file: string;
      beforeEach(async () => {
        mkdirSync(dir);
        await protectAccountOnly(dir);
        file = join(dir, "credential.json");
        writeFileSync(file, "private", { mode: 0o600 });
        await protectAccountOnly(file);
      });
      it("protects new credential paths and rejects a broadened ACL without repairing it", async () => {
        await requireAccountOnlyMany([dir, file]);
        privatePaths([dir], [file]);
        if (isWindows)
          acl(
            [file],
            `
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','Allow'))
          [IO.File]::SetAccessControl($path,$acl)
        `,
          );
        else chmodSync(file, 0o644);
        await expect(requireAccountOnlyMany([dir, file])).rejects.toThrow();
        await expect(requireAccountOnlyMany([file])).rejects.toThrow();
      });
      it("inherits private permissions across repeated atomic replacements without sealing each file", async () => {
        await writePrivate(dir, "snapshot.json", { version: 1 });
        const target = join(dir, "snapshot.json");
        privatePaths([dir], [target]);
        await writePrivate(dir, "snapshot.json", { version: 2 });
        privatePaths([dir], [target]);
        expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
          version: 2,
        });
        expect(
          readdirSync(dir).some((name) => name.startsWith(".write-")),
        ).toBe(false);
        if (isWindows)
          expect(acl([target], "$acl.AreAccessRulesProtected")).toBe("False");
      });
      it.skipIf(!isWindows)(
        "rejects non-inheriting parent ACLs before writing data and preserves the old target",
        async () => {
          acl(
            [dir],
            `
          $private = [Security.AccessControl.DirectorySecurity]::new()
          $private.SetAccessRuleProtection($true,$false)
          $private.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
          [IO.Directory]::SetAccessControl($path,$private)
        `,
          );
          await expect(
            writePrivate(dir, "credential.json", { replaced: true }),
          ).rejects.toThrow();
          expect(readdirSync(dir)).toEqual(["credential.json"]);
          expect(readFileSync(file, "utf8")).toBe("private");
        },
      );
    });
    it("does not adopt or modify an ambiguous existing shared directory", () => {
      mkdirSync(dir);
      if (isWindows)
        acl(
          [dir],
          `
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','Allow'))
        [IO.Directory]::SetAccessControl($path,$acl)
      `,
        );
      else chmodSync(dir, 0o755);
      const permissions = () =>
        isWindows
          ? acl([dir], "$acl.GetSecurityDescriptorSddlForm('Access')")
          : lstatSync(dir).mode;
      const before = permissions();
      expect(() => new State(dir)).toThrow("dedicated");
      expect(permissions()).toBe(before);
      expect(readdirSync(dir)).toEqual([]);
    });

    describe.each([false, true])("legacy storage (key=%s)", (keySet) => {
      let old: DatabaseSync;
      let original: string | number;
      const runtimePath = () => join(dir, "runtime");
      const paths = () => sqlite.map((name) => join(dir, name));
      const untouchedPath = () => join(dir, "logs", "untouched");
      beforeEach(() => {
        const first = new State(dir);
        try {
          first.registerSwarm(url, "work");
          first.db
            .prepare("INSERT INTO runs VALUES (?,?)")
            .run("old-run", "history-sentinel");
          if (keySet) first.setConfig("bundle.outputDir", key);
          privatePaths(
            [dir],
            sqlite.map((name) => join(dir, name)),
          );
        } finally {
          first.close();
        }
      });
      beforeEach(() => {
        // Model an rc.4 directory without the marker, with a live WAL reader/writer.
        unlinkSync(join(dir, ".ipab-state-v1"));
        const runtime = join(dir, "runtime");
        mkdirSync(runtime);
        old = new DatabaseSync(join(dir, "state.sqlite"));
        try {
          old.prepare("SELECT * FROM runs").all();
          const paths = sqlite.map((name) => join(dir, name));
          const logs = join(dir, "logs"),
            untouched = join(logs, "untouched");
          mkdirSync(logs);
          writeFileSync(untouched, "leave existing files alone");
          if (isWindows) {
            original = acl(
              [dir, runtime, ...paths, untouched],
              `
          if ($path -eq $env:FIXTURE_UNCHANGED) { $acl.GetSecurityDescriptorSddlForm('Access'); continue }
          $everyone=[Security.Principal.SecurityIdentifier]::new('S-1-1-0')
          if ([IO.Directory]::Exists($path)) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','ContainerInherit,ObjectInherit','None','Allow'))
          } else {$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','Allow'))}
          if ([IO.Directory]::Exists($path)) { [IO.Directory]::SetAccessControl($path,$acl) } else { [IO.File]::SetAccessControl($path,$acl) }
        `,
              { FIXTURE_UNCHANGED: untouched },
            );
          } else {
            for (const path of [dir, runtime]) chmodSync(path, 0o775);
            for (const path of paths) chmodSync(path, 0o664);
            original = lstatSync(untouched).mode;
          }
        } catch (cause) {
          old.close();
          throw cause;
        }
      });
      afterEach(() => {
        old.close();
      });
      it("reopens recognizable legacy storage without losing history or registrations", () => {
        const reopened = new State(dir);
        try {
          expect(reopened.swarms()).toEqual([{ cid: url, alias: "work" }]);
          expect(
            reopened.db
              .prepare("SELECT value FROM runs WHERE id='old-run'")
              .get()?.value,
          ).toBe("history-sentinel");
          expect(reopened.config()["bundle.outputDir"]).toBe(
            keySet ? key : undefined,
          );
          privatePaths([dir, runtimePath()], paths(), {
            path: untouchedPath(),
            access: original,
          });
        } finally {
          reopened.close();
        }
      });
      if (keySet)
        it("reads a saved key after unrelated SQLite file permissions change", () => {
          const reopened = new State(dir);
          try {
            if (isWindows)
              acl(
                [paths()[0]!],
                `
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','Allow'))
            [IO.File]::SetAccessControl($path,$acl)`,
              );
            else chmodSync(paths()[0]!, 0o644);
            expect(reopened.config()["bundle.outputDir"]).toBe(key);
          } finally {
            reopened.close();
          }
        });
    });

    it("rejects unexpected top-level entries on openStateStorage and rejects broadened permissions without repairing them (BUG-029 / ARCH-042)", () => {
      const first = new State(dir);
      first.setConfig("bundle.outputDir", key);
      first.close();
      const backup = join(dir, "manual-backup.sqlite");
      writeFileSync(backup, "backup sentinel");
      expect(() => new State(dir)).toThrow("Unexpected entry");
      expect(readFileSync(backup, "utf8")).toBe("backup sentinel");
      unlinkSync(backup);

      const reopened = new State(dir);
      try {
        expect(reopened.config()["bundle.outputDir"]).toBe(key);
        reopened.setConfig("history.limit", 30);
        expect(reopened.config()["history.limit"]).toBe(30);
      } finally {
        reopened.close();
      }
      const database = join(dir, "state.sqlite");
      if (isWindows)
        acl(
          [database],
          `
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','Allow'))
          [IO.File]::SetAccessControl($path,$acl)
        `,
        );
      else chmodSync(database, 0o644);
      const permissions = () =>
        isWindows
          ? acl([database], "$acl.GetSecurityDescriptorSddlForm('Access')")
          : lstatSync(database).mode;
      const before = permissions();
      expect(() => new State(dir)).toThrow("dedicated");
      expect(permissions()).toBe(before);
    });

    it("rejects unknown top-level entries on stopped and warm CLI config access without launching or repairing (BUG-029)", async () => {
      const home = join(base, "home");
      const storeDir = join(base, "store");
      mkdirSync(home, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        IPAB_STORE_DIR: storeDir,
      };
      const init = new State(dir, env);
      init.setConfig("history.limit", 42);
      init.close();

      const invokeCli = async (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const io: IO = {
          out: (text) => out.push(text),
          err: (text) => err.push(text),
          tty: false,
          confirm: () => Promise.resolve(false),
        };
        const code = await runCli(
          ["--state-dir", dir, "--store-data-dir", storeDir, ...args],
          io,
          env,
        );
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      const rootAccess = () =>
        isWindows
          ? acl([dir], "$acl.GetSecurityDescriptorSddlForm('Access')")
          : lstatSync(dir).mode;
      const beforeAcl = rootAccess();

      // Stopped state root with unknown-child fails closed before daemon probe/launch.
      const decoy = join(dir, "unknown-child");
      writeFileSync(decoy, "unknown");
      const stopped = await invokeCli(["config", "get", "--json"]);
      expect(stopped.code).toBe(1);
      expect(JSON.parse(stopped.out)).toMatchObject({
        code: "UNSAFE_STATE_STORAGE",
      });
      expect(
        lstatSync(join(dir, "swarm-daemon", "endpoint.json"), {
          throwIfNoEntry: false,
        }),
      ).toBeUndefined();
      expect(readFileSync(decoy, "utf8")).toBe("unknown");
      expect(rootAccess()).toBe(beforeAcl);

      // Removing unknown-child restores normal CLI access.
      unlinkSync(decoy);
      const cleanStopped = await invokeCli(["config", "get", "--json"]);
      expect(cleanStopped.code).toBe(0);

      // Warm running daemon must ALSO fail closed when an unknown top-level entry is added.
      const warmService = await DaemonService.create({
        stateDir: dir,
        env,
      });
      let closeWarm: (() => Promise<void>) | undefined;
      try {
        closeWarm = await serveDaemon(dir, {
          port: 0,
          env,
          publishEndpoint: true,
          apiHandler: createDaemonApiHandler(warmService),
        });
        const warmOk = await invokeCli(["config", "get", "--json"]);
        expect(warmOk.code).toBe(0);

        writeFileSync(decoy, "warm-decoy");
        const warmBlocked = await invokeCli(["config", "get", "--json"]);
        expect(warmBlocked.code).toBe(1);
        expect(JSON.parse(warmBlocked.out)).toMatchObject({
          code: "UNSAFE_STATE_STORAGE",
        });
        expect(readFileSync(decoy, "utf8")).toBe("warm-decoy");

        unlinkSync(decoy);
        const warmRecovered = await invokeCli(["config", "get", "--json"]);
        expect(warmRecovered.code).toBe(0);
      } finally {
        await closeWarm?.();
        await warmService.close();
      }
    });

    it.skipIf(!isWindows)(
      "rejects a contained NTFS NUL decoy on normal CLI and doctor while preserving it and root ACLs (BUG-029)",
      async () => {
        const home = join(base, "home-nul");
        const storeDir = join(base, "store-nul");
        mkdirSync(home, { recursive: true });
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          IPAB_STORE_DIR: storeDir,
        };
        const init = new State(dir, env);
        init.close();
        const beforeAcl = acl(
          [dir],
          "$acl.GetSecurityDescriptorSddlForm('Access')",
        );
        const extendedNul = `\\\\?\\${join(dir, "NUL")}`;
        writeFileSync(extendedNul, "nul-decoy");
        try {
          const out: string[] = [];
          const err: string[] = [];
          const code = await runCli(
            [
              "--state-dir",
              dir,
              "--store-data-dir",
              storeDir,
              "config",
              "get",
              "--json",
            ],
            {
              out: (t) => out.push(t),
              err: (t) => err.push(t),
              tty: false,
              confirm: () => Promise.resolve(false),
            },
            env,
          );
          expect(code).toBe(1);
          expect(JSON.parse(out.join("\n"))).toMatchObject({
            code: "UNSAFE_STATE_STORAGE",
          });
          expect(
            lstatSync(join(dir, "swarm-daemon", "endpoint.json"), {
              throwIfNoEntry: false,
            }),
          ).toBeUndefined();
          expect(readFileSync(extendedNul, "utf8")).toBe("nul-decoy");
          expect(
            acl([dir], "$acl.GetSecurityDescriptorSddlForm('Access')"),
          ).toBe(beforeAcl);

          const roDoctor = await doctorDevice(dir, env, {
            tty: false,
            confirm: () => Promise.resolve(false),
          });
          expect(roDoctor.ready).toBe(false);
          expect(roDoctor.checks.find((c) => c.id === "state")?.status).toBe(
            "invalid",
          );
          const fixDoctor = await doctorDevice(dir, env, {
            tty: false,
            fix: true,
            yes: true,
            confirm: () => Promise.resolve(true),
          });
          expect(fixDoctor.ready).toBe(false);
          expect(fixDoctor.checks.find((c) => c.id === "state")?.status).toBe(
            "invalid",
          );
          expect(readFileSync(extendedNul, "utf8")).toBe("nul-decoy");
        } finally {
          unlinkSync(extendedNul);
        }

        const outAfter: string[] = [];
        const recovered = await runCli(
          [
            "--state-dir",
            dir,
            "--store-data-dir",
            storeDir,
            "config",
            "get",
            "--json",
          ],
          {
            out: (t) => outAfter.push(t),
            err: () => {},
            tty: false,
            confirm: () => Promise.resolve(false),
          },
          env,
        );
        expect(recovered).toBe(0);
      },
    );

    it("tolerates concurrent Hub registry atomic writes during normal CLI config and swarm list access (BUG-029)", async () => {
      const home = join(base, "home-hub");
      const storeDir = join(base, "store-hub");
      mkdirSync(home, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        IPAB_STORE_DIR: storeDir,
      };
      const init = new State(dir, env);
      init.close();

      const invoke = async (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await runCli(
          ["--state-dir", dir, "--store-data-dir", storeDir, ...args],
          {
            out: (t) => out.push(t),
            err: (t) => err.push(t),
            tty: false,
            confirm: () => Promise.resolve(false),
          },
          env,
        );
        return { code, out: out.join("\n"), err: err.join("\n") };
      };

      const hubOwner = "A".repeat(43);
      const writerScript = `
        import { saveHubSwarm } from './dist/hub-store.js';
        const dir = process.argv[1];
        const owner = process.argv[2];
        for (let i = 0; i < 6; i++) {
          await saveHubSwarm(dir, {
            alias: 'hub-' + String(i),
            url: 'https://hub-' + String(i) + '.example.test',
            owner,
            knownAuthorityEpoch: 1,
          });
        }
      `;
      const writerChild = promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", writerScript, dir, hubOwner],
        { windowsHide: true },
      );
      pendingChildren = writerChild.catch(() => {});
      const cliReads = Promise.all([
        invoke(["config", "get", "--json"]),
        invoke(["swarm", "list", "--json"]),
        invoke(["config", "get", "--json"]),
        invoke(["swarm", "list", "--json"]),
      ]);
      const [, results] = await Promise.all([writerChild, cliReads]);
      expect(results.map((r) => ({ code: r.code, err: r.err }))).toEqual([
        { code: 0, err: "" },
        { code: 0, err: "" },
        { code: 0, err: "" },
        { code: 0, err: "" },
      ]);
      const swarms = await listHubSwarms(dir);
      expect(swarms).toHaveLength(6);
      expect(
        readdirSync(dir).some(
          (name) => name.endsWith(".tmp") || name.endsWith(".lock"),
        ),
      ).toBe(false);
      privatePaths(
        [dir],
        [join(dir, ".ipab-state-v1"), join(dir, "state.sqlite")],
      );
    });

    it("recognizes an old database before its first WAL checkpoint", () => {
      const state = new State(dir);
      try {
        state.registerSwarm(url, "work");
        unlinkSync(join(dir, ".ipab-state-v1"));
        const second = new State(dir);
        try {
          expect(second.swarms()).toEqual([{ cid: url, alias: "work" }]);
        } finally {
          second.close();
        }
      } finally {
        state.close();
      }
    });

    it.each(isWindows ? [0] : [0o002, 0o022])(
      "supports concurrent first opens and private sidecars (umask %i)",
      async (mask) => {
        const source = `
      import { State } from './dist/state.js';
      import { lstatSync } from 'node:fs';
      import { join } from 'node:path';
      if (process.platform !== 'win32') process.umask(${mask});
      const dir = process.argv[1], state = new State(dir);
      try {
        if (process.platform !== 'win32') {
          if (process.argv[2] === 'with-key') state.setConfig('bundle.outputDir','custom-out');
          for (const [file, mode] of [['',448],['state.sqlite',384],['state.sqlite-wal',384],['state.sqlite-shm',384]]) {
            if ((lstatSync(join(dir,file)).mode & 511) !== mode) throw new Error('insecure ' + file);
          }
        }
        console.log(state.identity);
      } finally {state.close()}
    `;
        const children = Promise.allSettled(
          [1, 2, 3, 4].map((i) =>
            promisify(execFile)(
              process.execPath,
              [
                "--input-type=module",
                "-e",
                source,
                dir,
                i === 4 ? "with-key" : "no-key",
              ],
              { windowsHide: true },
            ),
          ),
        );
        pendingChildren = children;
        const results = await children;
        const ids = results.map((r) => {
          if (r.status === "rejected") throw r.reason;
          return r.value.stdout.trim();
        });
        expect(new Set(ids).size).toBe(1);
        const state = new State(dir);
        try {
          privatePaths(
            [dir],
            sqlite.map((name) => join(dir, name)),
          );
        } finally {
          state.close();
        }
      },
    );

    it.skipIf(!isWindows)(
      "accepts a Windows 8.3 short-path ancestor while still rejecting NTFS junctions",
      () => {
        const shortBase = mkdtempSync(join(tmpdir(), "ipab-shortpath-"));
        try {
          const shortStateDir = join(shortBase, "nested", "state");
          const state = new State(shortStateDir);
          try {
            expect(state.identity).toBeTruthy();
          } finally {
            state.close();
          }
          verifyStateStorage(shortStateDir);

          // An NTFS directory junction (even with an 8.3-shaped name) must still be rejected.
          const realTarget = join(shortBase, "real-target");
          mkdirSync(realTarget, { recursive: true });
          const junction = join(shortBase, "JUNCT~1");
          execFileSync(
            process.env.ComSpec ?? "cmd.exe",
            ["/c", "mklink", "/J", junction, realTarget],
            { windowsHide: true, stdio: "ignore" },
          );
          expect(() => new State(join(junction, "state"))).toThrow(
            "account-only",
          );
        } finally {
          rmSync(shortBase, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          });
        }
      },
    );
  },
);
