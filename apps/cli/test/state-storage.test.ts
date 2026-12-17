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
import { CID } from "multiformats/cid";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { State, type SwarmProjection } from "../src/state.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import { verifyStateStorage } from "../src/state-storage.js";
import { isVerifiedPrivateDirectory } from "../src/private-parent-cache.js";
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
      for (const name of [
        "swarm-daemon",
        "swarm-inspections",
        "swarm-observations",
      ]) {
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
    const target = CID.parse(
      "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
    );
    const typeCid =
      "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
    function binding(
      overrides: Partial<SwarmProjection> = {},
    ): SwarmProjection {
      return {
        account: key,
        swarm: url,
        stateCid: "state-one",
        root: "publication-one",
        valueCid: "head-one",
        verifiedAt: 1000,
        headId: "head",
        epoch: 1,
        membership: "owner/member/peer/request",
        ...overrides,
      };
    }
    function saveHeader(state: State, value: SwarmProjection) {
      state.saveSwarmHeader(value.account, value.swarm, {
        head: { root: value.root, cid: value.valueCid },
        stateCid: value.stateCid,
        verifiedAt: value.verifiedAt,
        headId: value.headId,
        epoch: value.epoch,
      });
    }
    it("projects literal Unicode names and unnamed registrations, skips unchanged State and rebuilds changed mappings", () => {
      const state = new State(dir);
      try {
        const first = binding();
        const registration = {
          schemaCid: typeCid,
          appCid: target.toString(),
          argv: ["--input", "%"],
        };
        saveHeader(state, first);
        const legacy = state.swarmHeader(first.account, first.swarm) as Record<
          string,
          unknown
        >;
        delete legacy.stateCid;
        state.saveSwarmHeader(first.account, first.swarm, legacy);
        state.projectSwarm(
          first,
          { "notes/A_%": target, "notes/İΣ": target, "notes/😀": target },
          () => [registration],
        );
        expect(
          (
            state.swarmHeader(first.account, first.swarm) as {
              stateCid: string;
            }
          ).stateCid,
        ).toBe(first.stateCid);
        expect(
          state.searchSwarmNames(first, "notes").map((item) => item.name),
        ).toEqual(["notes/A_%", "notes/İΣ", "notes/😀"].sort());
        expect(
          state.searchSwarmNames(first, "_%").map((item) => item.name),
        ).toEqual(["notes/A_%"]);
        expect(state.searchSwarmNames(first, "i\u0307")).toEqual([
          { name: "notes/İΣ", targetCid: target.toString() },
        ]);
        expect(state.searchSwarmNames(first, "%")).toHaveLength(1);
        expect(state.projectedSwarmRegistrations(first)).toEqual([
          registration,
        ]);
        state.db.exec(
          "CREATE TRIGGER no_name_rewrites BEFORE DELETE ON swarm_projection_names BEGIN SELECT RAISE(ABORT,'rewrote unchanged names'); END; CREATE TRIGGER no_registration_rewrites BEFORE DELETE ON swarm_projection_registrations BEGIN SELECT RAISE(ABORT,'rewrote unchanged registrations'); END;",
        );
        const next = binding({
          root: "publication-two",
          valueCid: "head-two",
          verifiedAt: 2000,
        });
        saveHeader(state, next);
        state.projectSwarm(next, {}, () => {
          throw new Error("decoded unchanged registrations");
        });
        expect(state.searchSwarmNames(next, "notes")).toHaveLength(3);
        expect(state.projectedSwarmRegistrations(next)).toEqual([registration]);
        expect(() => state.searchSwarmNames(first, "notes")).toThrow(
          "header changed",
        );
        state.db.exec(
          "DROP TRIGGER no_name_rewrites; DROP TRIGGER no_registration_rewrites",
        );
        const changed = { ...next, stateCid: "state-two" };
        saveHeader(state, changed);
        state.projectSwarm(changed, { "new/Name": target }, () => [
          { ...registration, argv: ["%"] },
        ]);
        expect(state.searchSwarmNames(changed, "notes")).toEqual([]);
        expect(state.searchSwarmNames(changed, "new")).toHaveLength(1);
        expect(state.projectedSwarmRegistrations(changed)[0]?.argv).toEqual([
          "%",
        ]);
        const empty = { ...changed, stateCid: "state-three" };
        saveHeader(state, empty);
        state.projectSwarm(empty, {}, () => []);
        expect(state.searchSwarmNames(empty, "new")).toEqual([]);
        expect(state.projectedSwarmRegistrations(empty)).toEqual([]);
      } finally {
        state.close();
      }
    });
    it("isolates accounts and Swarms, rebuilds old formats, and invalidates projections on removal", () => {
      const state = new State(dir);
      try {
        const secondUrl =
          "https://example.test/v1/1111111111111111/2222222222222222";
        const bindings = [
          binding(),
          binding({ account: "another-account" }),
          binding({ swarm: secondUrl }),
        ];
        bindings.forEach((value, index) => {
          state.registerSwarm(value.swarm);
          saveHeader(state, value);
          state.projectSwarm(value, { [`name/${index}`]: target }, () => []);
        });
        bindings.forEach((value, index) => {
          expect(
            state.searchSwarmNames(value, "name").map((item) => item.name),
          ).toEqual([`name/${index}`]);
        });
        state.db
          .prepare(
            "UPDATE swarm_projection_checkpoints SET version=0 WHERE account=? AND swarm=?",
          )
          .run(key, url);
        expect(() => state.searchSwarmNames(bindings[0]!, "name")).toThrow(
          "projection changed",
        );
        state.projectSwarm(bindings[0]!, { rebuilt: target }, () => []);
        expect(state.searchSwarmNames(bindings[0]!, "rebuilt")).toHaveLength(1);
        state.removeSwarm(url);
        expect(() => state.searchSwarmNames(bindings[0]!, "rebuilt")).toThrow(
          "header changed",
        );
        expect(() => state.searchSwarmNames(bindings[1]!, "name")).toThrow(
          "header changed",
        );
        expect(state.searchSwarmNames(bindings[2]!, "name")).toHaveLength(1);
        state.invalidateSwarmHeader(secondUrl);
        expect(() => state.searchSwarmNames(bindings[2]!, "name")).toThrow(
          "header changed",
        );
      } finally {
        state.close();
      }
    });
    it("rolls back names, registrations and checkpoint together when a replacement fails", () => {
      const state = new State(dir);
      try {
        const first = binding();
        const item = {
          schemaCid: typeCid,
          appCid: target.toString(),
          argv: ["%"],
        };
        saveHeader(state, first);
        state.projectSwarm(first, { original: target }, () => [item]);
        state.db.exec(
          "CREATE TRIGGER fail_registration BEFORE INSERT ON swarm_projection_registrations BEGIN SELECT RAISE(ABORT,'injected projection failure'); END;",
        );
        const changed = binding({ stateCid: "changed" });
        saveHeader(state, changed);
        expect(() => {
          state.projectSwarm(changed, { replacement: target }, () => [item]);
        }).toThrow("injected projection failure");
        expect(
          state.db
            .prepare("SELECT state_cid FROM swarm_projection_checkpoints")
            .get()?.state_cid,
        ).toBe(first.stateCid);
        expect(
          state.db.prepare("SELECT name FROM swarm_projection_names").all(),
        ).toEqual([{ name: "original" }]);
        expect(
          state.db
            .prepare("SELECT schema_cid FROM swarm_projection_registrations")
            .all(),
        ).toEqual([{ schema_cid: typeCid }]);
        expect(() => state.searchSwarmNames(changed, "original")).toThrow(
          "projection changed",
        );
        saveHeader(state, first);
        expect(state.searchSwarmNames(first, "original")).toHaveLength(1);
      } finally {
        state.close();
      }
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

    it("reopens initialized state without scanning backups or repairing existing permissions", () => {
      const first = new State(dir);
      first.setConfig("bundle.outputDir", key);
      first.close();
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
      const backup = join(dir, "manual-backup.sqlite");
      writeFileSync(backup, "backup sentinel");
      const reopened = new State(dir);
      try {
        expect(reopened.config()["bundle.outputDir"]).toBe(key);
        reopened.setConfig("history.limit", 30);
        expect(reopened.config()["history.limit"]).toBe(30);
        expect(permissions()).toBe(before);
      } finally {
        reopened.close();
      }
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
            promisify(execFile)(process.execPath, [
              "--input-type=module",
              "-e",
              source,
              dir,
              i === 4 ? "with-key" : "no-key",
            ]),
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
