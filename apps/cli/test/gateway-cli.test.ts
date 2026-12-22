import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import {
  createTestAuthorityFixture,
  createTestLeafIdentity,
} from "./helpers/pki-fixture.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-cli-gw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function runCaptured(
  argv: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const prevEnv: Record<string, string | undefined> = {};
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      prevEnv[k] = process.env[k];
      process.env[k] = v;
    }
  }
  try {
    const exitCode = await runCli(argv, {
      out: (s) => {
        stdout += s;
      },
      err: (s) => {
        stderr += s;
      },
      tty: false,
      confirm: () => Promise.resolve(true),
    });
    return { exitCode, stdout, stderr };
  } finally {
    if (env) {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
}

describe(
  "@ipab/cli Gateway & Remote commands (GW-29..GW-32)",
  { tags: ["unit"] },
  () => {
    it("GW-29 & GW-30: imports/shows gateway identity and adds/lists/removes remote alias", async () => {
      const dir = await makeTempDir();
      const auth = createTestAuthorityFixture();
      const leaf = createTestLeafIdentity({ deviceId: "dev-cli-1" });
      const dirBytes = auth.signDirectory({ serial: 1, members: [leaf] });

      const keyFile = join(dir, "key.pem");
      const certFile = join(dir, "leaf.der");
      const dirFile = join(dir, "directory.json");
      const pubFile = join(dir, "dir-pub.pem");
      await writeFile(keyFile, leaf.keyPem, "utf8");
      await writeFile(certFile, leaf.certDer);
      await writeFile(dirFile, dirBytes);
      await writeFile(pubFile, auth.directoryPublicKeyPem, "utf8");

      const env = {
        IPAB_STATE_DIR: dir,
        IPAB_REMOTES_PATH: join(dir, "remotes.json"),
        IPAB_GATEWAY_CREDENTIALS_DIR: join(dir, "credentials"),
      };

      const imp = await runCaptured(
        [
          "gateway",
          "identity",
          "import",
          "me",
          "--device-id",
          "dev-cli-1",
          "--key",
          keyFile,
          "--cert",
          certFile,
          "--directory",
          dirFile,
          "--directory-key",
          pubFile,
          "--root",
          auth.rootKeyId,
          "--directory-key-fingerprint",
          auth.directoryKeyFingerprint,
          "--credentials-dir",
          dir,
          "--json",
        ],
        env,
      );
      expect(imp.exitCode).toBe(0);
      const impJson = JSON.parse(imp.stdout) as {
        alias: string;
        certSha256: string;
      };
      expect(impJson.alias).toBe("me");
      expect(impJson.certSha256).toBe(leaf.certSha256);

      const shown = await runCaptured(
        [
          "gateway",
          "identity",
          "show",
          "me",
          "--credentials-dir",
          dir,
          "--json",
        ],
        env,
      );
      expect(shown.exitCode).toBe(0);
      expect(
        (JSON.parse(shown.stdout) as { certSha256: string }).certSha256,
      ).toBe(leaf.certSha256);

      const added = await runCaptured(
        [
          "remote",
          "add",
          "lab",
          "https://127.0.0.1:9443",
          "--device-id",
          "dev-lab",
          "--identity-ref",
          "me",
          "--json",
        ],
        env,
      );
      expect(added.exitCode).toBe(0);

      // Overwriting existing alias must fail closed
      const dupAdd = await runCaptured(
        [
          "remote",
          "add",
          "lab",
          "https://127.0.0.1:9999",
          "--device-id",
          "dev-lab-2",
          "--identity-ref",
          "me",
        ],
        env,
      );
      expect(dupAdd.exitCode).not.toBe(0);

      const listed = await runCaptured(["remote", "list", "--json"], env);
      expect(listed.exitCode).toBe(0);
      const listJson = JSON.parse(listed.stdout) as {
        remotes: Array<{ alias: string }>;
      };
      expect(listJson.remotes.map((r) => r.alias)).toEqual(["lab"]);

      // Missing or mismatched --confirm must fail
      const noConfirm = await runCaptured(["remote", "remove", "lab"], env);
      expect(noConfirm.exitCode).not.toBe(0);
      const badConfirm = await runCaptured(
        ["remote", "remove", "lab", "--confirm", "wrong"],
        env,
      );
      expect(badConfirm.exitCode).not.toBe(0);

      const removed = await runCaptured(
        ["remote", "remove", "lab", "--confirm", "lab", "--json"],
        env,
      );
      expect(removed.exitCode).toBe(0);

      // Identity keys must remain intact after remote remove
      const stillShown = await runCaptured(
        [
          "gateway",
          "identity",
          "show",
          "me",
          "--credentials-dir",
          dir,
          "--json",
        ],
        env,
      );
      expect(stillShown.exitCode).toBe(0);

      // Removing unknown alias fails with REMOTE_UNKNOWN
      const missingRemove = await runCaptured(
        ["remote", "remove", "lab", "--confirm", "lab"],
        env,
      );
      expect(missingRemove.exitCode).not.toBe(0);

      // gateway status on non-running local Host fails cleanly without spawning Host
      const gwStatus = await runCaptured(["gateway", "status", "--json"], env);
      expect(gwStatus.exitCode).not.toBe(0);

      // Empty remote list text output
      const emptyList = await runCaptured(["remote", "list"], env);
      expect(emptyList.exitCode).toBe(0);
      expect(emptyList.stdout).toContain("No remote workbenches");

      // Missing required flags fail with syntax error
      const missingFlags = await runCaptured(
        ["remote", "add", "bad", "https://127.0.0.1:9443"],
        env,
      );
      expect(missingFlags.exitCode).not.toBe(0);

      // Invalid PEM framing on import fails cleanly
      const badCertPath = join(dir, "bad.pem");
      await writeFile(badCertPath, "-----BEGIN CERTIFICATE-----\n", "utf8");
      const badImport = await runCaptured(
        [
          "gateway",
          "identity",
          "import",
          "bad",
          "--device-id",
          "dev-bad",
          "--cert",
          badCertPath,
          "--key",
          keyFile,
          "--credentials-dir",
          dir,
        ],
        env,
      );
      expect(badImport.exitCode).not.toBe(0);

      // Text-mode gateway identity show & remote probe error path
      const shownText = await runCaptured(
        ["gateway", "identity", "show", "me", "--credentials-dir", dir],
        env,
      );
      expect(shownText.exitCode).toBe(0);
      expect(shownText.stdout).toContain("Gateway Identity: me");

      const testMissing = await runCaptured(["remote", "test", "unknown"], env);
      expect(testMissing.exitCode).not.toBe(0);

      // PEM certificate import (without directory) + text-mode remote add & list
      const pemCertFile = join(dir, "leaf.pem");
      await writeFile(pemCertFile, leaf.certPem, "utf8");
      const pemImp = await runCaptured(
        [
          "gateway",
          "identity",
          "import",
          "me2",
          "--device-id",
          "dev-cli-1",
          "--key",
          keyFile,
          "--cert",
          pemCertFile,
          "--credentials-dir",
          dir,
        ],
        env,
      );
      expect(pemImp.exitCode).toBe(0);
      expect(pemImp.stdout).toContain('Imported Gateway identity "me2"');

      const shownNoDir = await runCaptured(
        ["gateway", "identity", "show", "me2", "--credentials-dir", dir],
        env,
      );
      expect(shownNoDir.exitCode).toBe(0);
      expect(shownNoDir.stdout).toContain("Directory:   none");

      const addedText = await runCaptured(
        [
          "remote",
          "add",
          "lab2",
          "https://127.0.0.1:9444",
          "--device-id",
          "dev-remote-2",
          "--identity-ref",
          "me2",
        ],
        env,
      );
      expect(addedText.exitCode).toBe(0);
      const listText = await runCaptured(["remote", "list"], env);
      expect(listText.exitCode).toBe(0);
      expect(listText.stdout).toContain("lab2\thttps://127.0.0.1:9444");

      // Init/rotate fail closed when openssl binary is not OpenSSL 3.x
      const badInit = await runCaptured(
        [
          "gateway",
          "identity",
          "init",
          "badinit",
          "--device-id",
          "dev-bad",
          "--openssl",
          "nonexistent-openssl-bin",
          "--credentials-dir",
          dir,
        ],
        env,
      );
      expect(badInit.exitCode).not.toBe(0);

      const badRotate = await runCaptured(
        [
          "gateway",
          "identity",
          "rotate",
          "badrot",
          "--device-id",
          "dev-bad",
          "--openssl",
          "nonexistent-openssl-bin",
        ],
        env,
      );
      expect(badRotate.exitCode).not.toBe(0);

      // Import with --root and --directory-key-fingerprint pins
      const pinnedImp = await runCaptured(
        [
          "gateway",
          "identity",
          "import",
          "me-pinned",
          "--device-id",
          "dev-cli-1",
          "--key",
          keyFile,
          "--cert",
          certFile,
          "--directory",
          dirFile,
          "--directory-key",
          pubFile,
          "--root",
          "did:key:zRoot",
          "--directory-key-fingerprint",
          "00".repeat(32),
          "--credentials-dir",
          dir,
        ],
        env,
      );
      expect(pinnedImp.exitCode).not.toBe(0);
    });

    it("formats gateway status output for enabled and unavailable states", async () => {
      const { runGatewayCommand } =
        await import("../src/cli/gateway-commands.js");
      const emitted: Array<{ data: unknown; text: string }> = [];
      const baseCtx = {
        parsed: {
          path: "gateway status",
          positionals: [],
          options: {},
          globalOptions: { json: false },
        },
        env: {},
        emit: (data: unknown, text: string) => {
          emitted.push({ data, text });
        },
        first: undefined,
        second: undefined,
        third: undefined,
      };

      const code1 = await runGatewayCommand({
        ...baseCtx,
        withWorkbench: (
          _mode: unknown,
          fn: (client: never) => Promise<unknown>,
        ) =>
          fn({
            hostStatus: () =>
              Promise.resolve({
                gateway: {
                  enabled: true,
                  state: "listening",
                  listening: true,
                  endpoint: "https://127.0.0.1:9443",
                },
              }),
          } as never),
      } as never);
      expect(code1).toBe(0);
      expect(emitted[0]?.text).toContain("Endpoint:  https://127.0.0.1:9443");

      const code2 = await runGatewayCommand({
        ...baseCtx,
        withWorkbench: (
          _mode: unknown,
          fn: (client: never) => Promise<unknown>,
        ) =>
          fn({
            hostStatus: () =>
              Promise.resolve({
                gateway: {
                  enabled: true,
                  state: "unavailable",
                  listening: false,
                  reason: "identity missing",
                },
              }),
          } as never),
      } as never);
      expect(code2).toBe(0);
      expect(emitted[1]?.text).toContain("Reason:    identity missing");
    });

    it("GW-14 CLI: trust apply dispatches { roster } for ipab-roster-v1+jws and { decision } otherwise", async () => {
      const { runSessionCommand } =
        await import("../src/cli/session-commands.js");
      const calls: unknown[] = [];
      const emitted: string[] = [];

      const makeJws = (typ: string): string => {
        const hdr = Buffer.from(
          JSON.stringify({ alg: "EdDSA", typ }),
          "utf8",
        ).toString("base64url");
        const pay = Buffer.from(JSON.stringify({}), "utf8").toString(
          "base64url",
        );
        return `${hdr}.${pay}.sig`;
      };

      const rosterJws = makeJws("ipab-roster-v1+jws");
      const decisionJws = makeJws("ipab-decision-v1+jws");

      const runTrustApply = (
        token: string,
        target: { kind: "remote"; name: string } | { kind: "local" } = {
          kind: "remote",
          name: "desk",
        },
      ) =>
        runSessionCommand({
          target,
          parsed: {
            path: "trust apply",
            positionals: [token],
            options: {},
            globalOptions: { json: false },
          },
          env: {},
          emit: (_data: unknown, text: string) => {
            emitted.push(text);
          },
          first: token,
          second: undefined,
          third: undefined,
          withWorkbench: (
            _mode: unknown,
            fn: (client: never) => Promise<unknown>,
          ) =>
            fn({
              trustApply: (input: unknown) => {
                calls.push(input);
                return Promise.resolve({ changed: true });
              },
            } as never),
        } as never);

      expect(await runTrustApply(rosterJws)).toBe(0);
      expect(await runTrustApply(decisionJws)).toBe(0);
      expect(await runTrustApply(rosterJws, { kind: "local" })).toBe(0);
      expect(calls).toEqual([
        { roster: rosterJws },
        { decision: decisionJws },
        { decision: rosterJws },
      ]);
      expect(emitted[0]).toContain("Applied roster");
      expect(emitted[1]).toContain("Applied decision");
      expect(emitted[2]).toContain("Applied decision");
    });

    it("GW-31 & GW-32: rejects LOCAL_ONLY commands with --remote and never falls back to local IPC on missing remote", async () => {
      const dir = await makeTempDir();
      const env = {
        IPAB_STATE_DIR: dir,
        IPAB_REMOTES_PATH: join(dir, "remotes.json"),
        IPAB_GATEWAY_CREDENTIALS_DIR: join(dir, "credentials"),
      };

      // Local-only host shutdown with --remote is rejected before touching local IPC
      const localOnly = await runCaptured(
        ["--remote", "lab", "host", "shutdown", "--json"],
        env,
      );
      expect(localOnly.exitCode).not.toBe(0);

      // Unconfigured --remote alias fails closed (zero local fallback)
      const missing = await runCaptured(
        ["--remote", "nonexistent", "host", "status", "--json"],
        env,
      );
      expect(missing.exitCode).not.toBe(0);
    });
  },
);
