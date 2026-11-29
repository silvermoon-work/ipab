import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { State } from "../src/state.js";

const isWindows = process.platform === "win32";
const sqlite = ["state.sqlite", "state.sqlite-wal", "state.sqlite-shm"];
const url = "https://example.test/v1/0123456789abcdef/0123456789abcdef";
const key = Buffer.alloc(32, 9).toString("base64url");
function acl(paths: string[], script: string): string {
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
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) => k.toLowerCase() !== "psmodulepath",
          ),
        ),
        FIXTURE_PATHS: paths.join("|"),
      },
    },
  ).trim();
}
function privatePaths(dirs: string[], files: string[]): void {
  if (isWindows) {
    expect(
      acl(
        [...dirs, ...files],
        `
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) {throw 'bad owner'}
      $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
      if (!$rules.Count) {throw 'no rules'}
      foreach ($r in $rules) {
        if ($r.IdentityReference -ne $sid -or $r.AccessControlType -ne 'Allow') {throw 'foreign ACE'}
      }
      if ([IO.Directory]::Exists($path) -and !($rules | Where-Object { [int]$_.InheritanceFlags -eq 3 })) {throw 'not inheritable'}
    `,
      ),
    ).toBe("");
  } else {
    for (const dir of dirs) expect(lstatSync(dir).mode & 0o7777).toBe(0o700);
    for (const path of files) expect(lstatSync(path).mode & 0o7777).toBe(0o600);
  }
}
describe(
  "account-private SQLite while connections are live",
  { tags: ["release-e2e"] },
  () => {
    let base: string, dir: string;
    beforeEach(() => {
      const work = resolve(".test-work");
      mkdirSync(work, { recursive: true, mode: 0o700 });
      base = mkdtempSync(join(work, "sqlite-privacy-"));
      dir = join(base, "state");
    });
    afterEach(() => {
      rmSync(base, { recursive: true, force: true });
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

    it.each([false, true])(
      "reopens recognizable legacy storage without losing history or registrations (key=%s)",
      (keySet) => {
        const first = new State(dir);
        try {
          first.registerSwarm(url, "work");
          first.db
            .prepare("INSERT INTO runs VALUES (?,?)")
            .run("old-run", "history-sentinel");
          if (keySet) first.setConfig("pointers.apiKey", key);
          privatePaths(
            [dir],
            sqlite.map((name) => join(dir, name)),
          );
        } finally {
          first.close();
        }
        // Model an rc.4 directory without the marker, with a live WAL reader/writer.
        unlinkSync(join(dir, ".ipab-state-v1"));
        const runtime = join(dir, "runtime");
        mkdirSync(runtime);
        const old = new DatabaseSync(join(dir, "state.sqlite"));
        try {
          old.prepare("SELECT * FROM runs").all();
          const paths = sqlite.map((name) => join(dir, name));
          const logs = join(dir, "logs"),
            untouched = join(logs, "untouched");
          mkdirSync(logs);
          writeFileSync(untouched, "leave existing files alone");
          if (isWindows) {
            acl(
              [dir, runtime, ...paths],
              `
          $everyone=[Security.Principal.SecurityIdentifier]::new('S-1-1-0')
          if ([IO.Directory]::Exists($path)) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','ContainerInherit,ObjectInherit','None','Allow'))
          } else {$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','Allow'))}
          if ([IO.Directory]::Exists($path)) { [IO.Directory]::SetAccessControl($path,$acl) } else { [IO.File]::SetAccessControl($path,$acl) }
        `,
            );
          } else {
            for (const path of [dir, runtime]) chmodSync(path, 0o775);
            for (const path of paths) chmodSync(path, 0o664);
          }
          const original = isWindows
            ? acl([untouched], "$acl.GetSecurityDescriptorSddlForm('Access')")
            : lstatSync(untouched).mode;
          const reopened = new State(dir);
          try {
            expect(reopened.swarms()).toEqual([{ cid: url, alias: "work" }]);
            expect(
              reopened.db
                .prepare("SELECT value FROM runs WHERE id='old-run'")
                .get()?.value,
            ).toBe("history-sentinel");
            expect(reopened.config()["pointers.apiKey"]).toBe(
              keySet ? key : undefined,
            );
            privatePaths([dir, runtime], paths);
            expect(
              isWindows
                ? acl(
                    [untouched],
                    "$acl.GetSecurityDescriptorSddlForm('Access')",
                  )
                : lstatSync(untouched).mode,
            ).toBe(original);
            if (keySet) {
              if (isWindows)
                acl(
                  [paths[0]!],
                  `
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','Allow'))
            [IO.File]::SetAccessControl($path,$acl)`,
                );
              else chmodSync(paths[0]!, 0o644);
              expect(() => reopened.config()).toThrow("account-only");
            }
          } finally {
            reopened.close();
          }
        } finally {
          old.close();
        }
      },
    );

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
          if (process.argv[2] === 'with-key') state.setConfig('pointers.apiKey',Buffer.alloc(32,9).toString('base64url'));
          for (const [file, mode] of [['',448],['state.sqlite',384],['state.sqlite-wal',384],['state.sqlite-shm',384]]) {
            if ((lstatSync(join(dir,file)).mode & 511) !== mode) throw new Error('insecure ' + file);
          }
        }
        console.log(state.identity);
      } finally {state.close()}
    `;
        const results = await Promise.allSettled(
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
  },
);
