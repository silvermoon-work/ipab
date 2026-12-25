import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DoctorCheck } from "@ipab/host";
import {
  HostError,
  HostFailureError,
  L1IpcError,
  type Authority,
  type WorkbenchClient,
} from "@ipab/host-client";
import { checkDoctorTrust } from "../src/cli/doctor-trust.js";
import {
  ROSTER_JWS_TYP,
  formatNextHostRunCommand,
  generateEd25519Keypair,
  parseInstalledRosterUnverified,
  signEd25519Jws,
  verifyInstalledRoster,
} from "../src/cli/local-trust-crypto.js";
import {
  ROOT_PUBLIC_FILENAME,
  initLocalTrustStore,
  localTrustDirPath,
} from "../src/cli/local-trust-store.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "ipab-doctor-trust-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const OK_BASE_CHECKS: readonly DoctorCheck[] = [
  { id: "kernel-binary", status: "ok", summary: "kernel found" },
  { id: "state-dir", status: "ok", summary: "state-dir ready" },
];

function makeMockClient(overrides: {
  hostStatus?: (opts?: { signal?: AbortSignal }) => Promise<{
    deviceId: string;
    trustUnavailable: boolean;
  }>;
  trustInspect?: (opts?: { signal?: AbortSignal }) => Promise<Authority>;
}): WorkbenchClient {
  return {
    hostStatus:
      overrides.hostStatus ?? (() => Promise.reject(new Error("unused"))),
    trustInspect:
      overrides.trustInspect ?? (() => Promise.reject(new Error("unused"))),
    close: () => Promise.resolve(),
  } as unknown as WorkbenchClient;
}

function makeSignedRoster(
  root: ReturnType<typeof generateEd25519Keypair>,
  members: Array<{
    deviceId: string;
    key: ReturnType<typeof generateEd25519Keypair>["publicJwk"];
  }>,
  generation = "1",
  epoch = "1",
): Authority {
  const roster = signEd25519Jws(ROSTER_JWS_TYP, root.keyId, root.privateJwk, {
    root: root.keyId,
    generation,
    epoch,
    members,
  });
  return {
    root: root.keyId,
    generation,
    epoch,
    roster,
  };
}

function makeNotRunningClientFactory(): () => WorkbenchClient {
  return () =>
    makeMockClient({
      hostStatus: () => {
        const err = new Error("connect ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        return Promise.reject(err);
      },
    });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("checkDoctorTrust", () => {
  it("skips local-trust and IPC when state-dir check is missing or not ok", async () => {
    const stateDir = await makeTempDir();
    const createLocalClient = vi.fn(makeNotRunningClientFactory());

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: [
        { id: "kernel-binary", status: "ok", summary: "ok" },
        { id: "state-dir", status: "missing", summary: "missing" },
      ],
      createLocalClient,
    });

    expect(check.id).toBe("trust");
    expect(check.status).toBe("invalid");
    expect(check.summary).toContain("state-dir");
    expect(createLocalClient).not.toHaveBeenCalled();
  });

  it("reports missing with dual paths and never creates local-trust when uninitialized and host is not running", async () => {
    const stateDir = path.join(await makeTempDir(), "state with space");
    await mkdir(stateDir, { recursive: true });

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      platform: "linux",
      createLocalClient: makeNotRunningClientFactory(),
    });

    expect(check.status).toBe("missing");
    expect(check.detail).toContain("Local trust path:");
    expect(check.detail).toContain("trust init");
    expect(check.detail).toContain("External trust domain path");
    expect(check.detail).toContain(
      "--trust-root <path-to-root.jwk.json> [--init-trust]",
    );
    expect(check.detail).toContain("pass --init-trust on first setup");
    expect(check.detail).toContain("trust install <roster.jws>");
    expect(check.detail).toContain(`'${path.resolve(stateDir)}'`);
    await expect(stat(localTrustDirPath(stateDir))).rejects.toThrow();
  });

  it("reports missing with separated local and external paths when local-trust is initialized and host is not running", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "my state");
    const initialized = await initLocalTrustStore(stateDir);

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      platform: "win32",
      createLocalClient: makeNotRunningClientFactory(),
    });

    const expectedHostCmd = formatNextHostRunCommand(
      path.resolve(stateDir),
      initialized.trustRoot,
      "win32",
    );
    expect(check.status).toBe("missing");
    expect(check.summary).toContain(initialized.rootKeyId);
    const [localSection, externalSection] = (check.detail ?? "").split(
      "External trust domain path",
    );
    expect(localSection).toContain(expectedHostCmd);
    expect(localSection).toContain("trust enroll");
    expect(externalSection).toContain(
      "--trust-root <path-to-root.jwk.json> [--init-trust]",
    );
    expect(externalSection).toContain("pass --init-trust on first setup");
    expect(externalSection).toContain("trust install <roster.jws>");
    expect(externalSection).not.toContain("trust enroll");
  });

  it("reports invalid without leaking file contents when local-trust/root.jwk.json is corrupt", async () => {
    const stateDir = await makeTempDir();
    const dir = localTrustDirPath(stateDir);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const secretSentinel = "SUPER_SECRET_SENTINEL_99999";
    await writeFile(
      path.join(dir, ROOT_PUBLIC_FILENAME),
      `{ invalid json "${secretSentinel}"`,
      { encoding: "utf8", mode: 0o644 },
    );

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: makeNotRunningClientFactory(),
    });

    expect(check.status).toBe("invalid");
    expect(check.summary).not.toContain(secretSentinel);
    expect(check.detail).not.toContain(secretSentinel);
    const [localSection, externalSection] = (check.detail ?? "").split(
      "External trust domain path",
    );
    expect(localSection).toContain("keep the existing local-trust directory");
    expect(localSection).toContain(ROOT_PUBLIC_FILENAME);
    expect(localSection).toContain("fix directory/file permissions");
    expect(localSection).toContain("re-run ipab doctor");
    expect(localSection).not.toMatch(/\b(remove|delete|rm)\b/i);
    expect(localSection).not.toContain("trust init");
    expect(externalSection).toContain(
      "--trust-root <path-to-root.jwk.json> [--init-trust]",
    );
    expect(externalSection).toContain("trust install <roster.jws>");
  });

  it("reports invalid when local-trust directory exists without root.jwk.json", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    const initialized = await initLocalTrustStore(stateDir);
    await chmod(initialized.trustRoot, 0o600);
    await rm(initialized.trustRoot, { force: true });

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: makeNotRunningClientFactory(),
    });

    expect(check.status).toBe("invalid");
    expect(check.detail).toContain("root.jwk.json is missing");
  });

  it("reports invalid when local-trust path is a regular file instead of a directory", async () => {
    const stateDir = await makeTempDir();
    await writeFile(localTrustDirPath(stateDir), "not a dir", "utf8");

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: makeNotRunningClientFactory(),
    });

    expect(check.status).toBe("invalid");
  });

  it("reports missing when host is running without trust authority (trust.unavailable) and local-trust is initialized", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    const initialized = await initLocalTrustStore(stateDir);

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      platform: "linux",
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "dev-local-1",
              trustUnavailable: true,
            }),
          trustInspect: () =>
            Promise.reject(
              new HostFailureError({
                code: "trust.unavailable",
                message: "trust authority unavailable",
                httpStatus: 503,
                detail: null,
              }),
            ),
        }),
    });

    expect(check.status).toBe("missing");
    expect(check.summary).toContain("without an active trust authority");
    const [localSection, externalSection] = (check.detail ?? "").split(
      "External trust domain path",
    );
    expect(localSection).toContain(
      formatNextHostRunCommand(
        path.resolve(stateDir),
        initialized.trustRoot,
        "linux",
      ),
    );
    expect(localSection).toContain("trust enroll");
    expect(localSection).toContain("dev-local-1");
    expect(externalSection).toContain(
      "--trust-root <path-to-root.jwk.json> [--init-trust]",
    );
    expect(externalSection).toContain("pass --init-trust on first setup");
    expect(externalSection).toContain("trust install <roster.jws>");
    expect(externalSection).toContain("dev-local-1");
    expect(externalSection).not.toContain("trust enroll");
  });

  it("reports missing with dual paths when host returns trust.unavailable (L1IpcError) and local-trust is absent", async () => {
    const stateDir = await makeTempDir();

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({ deviceId: "dev-2", trustUnavailable: true }),
          trustInspect: () =>
            Promise.reject(
              new L1IpcError("trust.unavailable", "no trust root configured"),
            ),
        }),
    });

    expect(check.status).toBe("missing");
    expect(check.detail).toContain("trust init");
    expect(check.detail).toContain(
      "--trust-root <path-to-root.jwk.json> [--init-trust]",
    );
    expect(check.detail).toContain("trust install <roster.jws>");
    expect(check.detail).toContain("dev-2");
  });

  it("reports invalid when host returns trust.unavailable and local-trust is corrupt", async () => {
    const stateDir = await makeTempDir();
    await mkdir(localTrustDirPath(stateDir), { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(localTrustDirPath(stateDir), ROOT_PUBLIC_FILENAME),
      "not-json",
      "utf8",
    );

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({ deviceId: "dev-3", trustUnavailable: true }),
          trustInspect: () =>
            Promise.reject(
              new HostFailureError({
                code: "trust.unavailable",
                message: "unavailable",
                httpStatus: 503,
                detail: null,
              }),
            ),
        }),
    });

    expect(check.status).toBe("invalid");
    expect(check.summary).toContain("invalid");
    const [localSection, externalSection] = (check.detail ?? "").split(
      "External trust domain path",
    );
    expect(localSection).toContain("keep the existing local-trust directory");
    expect(localSection).toContain(ROOT_PUBLIC_FILENAME);
    expect(localSection).toContain("fix directory/file permissions");
    expect(localSection).toContain("re-run ipab doctor");
    expect(localSection).not.toMatch(/\b(remove|delete|rm)\b/i);
    expect(localSection).not.toContain("trust init");
    expect(externalSection).toContain(
      "--trust-root <path-to-root.jwk.json> [--init-trust]",
    );
    expect(externalSection).toContain("trust install <roster.jws>");
    expect(externalSection).toContain("dev-3");
  });

  it("reports missing and recommends trust enroll when active authority matches local root and roster is null", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    const initialized = await initLocalTrustStore(stateDir);

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "dev-enroll-1",
              trustUnavailable: false,
            }),
          trustInspect: () =>
            Promise.resolve({
              root: initialized.rootKeyId,
              generation: "0",
              epoch: "0",
              roster: null,
            }),
        }),
    });

    expect(check.status).toBe("missing");
    expect(check.summary).toContain("dev-enroll-1");
    expect(check.summary).toContain(initialized.rootKeyId);
    expect(check.detail).toContain("trust enroll");
    expect(check.detail).toContain("trust install <roster.jws>");
  });

  it("reports missing with dual-path guidance when active authority is external, local-trust is absent, and roster is null", async () => {
    const stateDir = await makeTempDir();
    const extRoot = generateEd25519Keypair();

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({ deviceId: "dev-ext-1", trustUnavailable: false }),
          trustInspect: () =>
            Promise.resolve({
              root: extRoot.keyId,
              generation: "0",
              epoch: "0",
              roster: null,
            }),
        }),
    });

    expect(check.status).toBe("missing");
    expect(check.detail).toContain("no matching local-trust configuration");
    expect(check.detail).toContain("trust install <roster.jws>");
    expect(check.detail).toContain("trust init");
    expect(check.detail).toContain("dev-ext-1");
  });

  it("reports missing and notes invalid local-trust when active external authority has no enrollment for this device", async () => {
    const stateDir = await makeTempDir();
    await mkdir(localTrustDirPath(stateDir), { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(localTrustDirPath(stateDir), ROOT_PUBLIC_FILENAME),
      "{ corrupt",
      "utf8",
    );
    const extRoot = generateEd25519Keypair();

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "dev-ext-invalid",
              trustUnavailable: false,
            }),
          trustInspect: () =>
            Promise.resolve({
              root: extRoot.keyId,
              generation: "0",
              epoch: "0",
              roster: null,
            }),
        }),
    });

    expect(check.status).toBe("missing");
    expect(check.detail).toContain("local-trust is invalid");
    expect(check.detail).toContain(ROOT_PUBLIC_FILENAME);
    const [externalSection, localSection] = (check.detail ?? "").split(
      "Local trust path:",
    );
    expect(externalSection).toContain("trust install <roster.jws>");
    expect(externalSection).toContain("dev-ext-invalid");
    expect(localSection).toContain("keep the existing local-trust directory");
    expect(localSection).toContain(ROOT_PUBLIC_FILENAME);
    expect(localSection).toContain("fix directory/file permissions");
    expect(localSection).toContain("re-run ipab doctor");
    expect(localSection).not.toMatch(/\b(remove|delete|rm)\b/i);
    expect(localSection).not.toContain("trust init");
  });

  it("reports ok when active external root differs from local-trust root and this device is enrolled (AC-9 enrolled branch)", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    await initLocalTrustStore(stateDir);

    const extRoot = generateEd25519Keypair();
    const hot = generateEd25519Keypair();
    const authority = makeSignedRoster(
      extRoot,
      [{ deviceId: "dev-mismatch-ok", key: hot.publicJwk }],
      "5",
      "2",
    );

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "dev-mismatch-ok",
              trustUnavailable: false,
            }),
          trustInspect: () => Promise.resolve(authority),
        }),
    });

    expect(check.status).toBe("ok");
    expect(check.summary).toContain(`external root ${extRoot.keyId}`);
    expect(check.summary).toContain("dev-mismatch-ok");
  });

  it("reports root mismatch and warns against local enroll when active root differs from local-trust and device is not enrolled (AC-9 unenrolled branch)", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    const initialized = await initLocalTrustStore(stateDir);

    const extRoot = generateEd25519Keypair();
    const otherHot = generateEd25519Keypair();
    const expectedLocalHostCmd = formatNextHostRunCommand(
      path.resolve(stateDir),
      initialized.trustRoot,
      "linux",
    );

    for (const authority of [
      {
        root: extRoot.keyId,
        generation: "0",
        epoch: "0",
        roster: null,
      },
      makeSignedRoster(
        extRoot,
        [{ deviceId: "other-peer", key: otherHot.publicJwk }],
        "2",
        "1",
      ),
    ]) {
      const check = await checkDoctorTrust({
        stateDir,
        baseChecks: OK_BASE_CHECKS,
        platform: "linux",
        createLocalClient: () =>
          makeMockClient({
            hostStatus: () =>
              Promise.resolve({
                deviceId: "dev-mismatch-missing",
                trustUnavailable: false,
              }),
            trustInspect: () => Promise.resolve(authority),
          }),
      });

      expect(check.status).toBe("missing");
      expect(check.detail).toContain(extRoot.keyId);
      expect(check.detail).toContain(initialized.rootKeyId);
      expect(check.detail).toContain("does not match local-trust root");
      expect(check.detail).toContain('do not run local "ipab trust enroll"');
      expect(check.detail).toContain("trust install <roster.jws>");
      expect(check.detail).toContain(expectedLocalHostCmd);
      expect(check.detail).toContain("no conflicting roster");
    }
  });

  it("reports missing and distinguishes empty same-root roster from missing roster", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    await initLocalTrustStore(stateDir);
    const { readLocalTrustPublicRoot, readLocalTrustRootPrivate } =
      await import("../src/cli/local-trust-store.js");
    const pub = await readLocalTrustPublicRoot(stateDir);
    const priv = await readLocalTrustRootPrivate(stateDir, pub);
    const emptyRoster = signEd25519Jws(
      ROSTER_JWS_TYP,
      pub.rootKeyId,
      priv.privateJwk,
      {
        root: pub.rootKeyId,
        generation: "1",
        epoch: "1",
        members: [],
      },
    );

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "dev-empty-roster",
              trustUnavailable: false,
            }),
          trustInspect: () =>
            Promise.resolve({
              root: pub.rootKeyId,
              generation: "1",
              epoch: "1",
              roster: emptyRoster,
            }),
        }),
    });

    expect(check.status).toBe("missing");
    expect(check.summary).toContain("installed roster has no members");
    expect(check.detail).toContain("refuse to overwrite it");
    expect(check.detail).toContain("trust install <roster.jws>");
  });

  it("reports missing without recommending trust enroll when same-root roster exists for another device", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    await initLocalTrustStore(stateDir);
    const { readLocalTrustPublicRoot, readLocalTrustRootPrivate } =
      await import("../src/cli/local-trust-store.js");
    const pub = await readLocalTrustPublicRoot(stateDir);
    const priv = await readLocalTrustRootPrivate(stateDir, pub);
    const otherHot = generateEd25519Keypair();
    const roster = signEd25519Jws(
      ROSTER_JWS_TYP,
      pub.rootKeyId,
      priv.privateJwk,
      {
        root: pub.rootKeyId,
        generation: "1",
        epoch: "1",
        members: [{ deviceId: "other-device", key: otherHot.publicJwk }],
      },
    );

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "this-device",
              trustUnavailable: false,
            }),
          trustInspect: () =>
            Promise.resolve({
              root: pub.rootKeyId,
              generation: "1",
              epoch: "1",
              roster,
            }),
        }),
    });

    expect(check.status).toBe("missing");
    expect(check.detail).toContain("trust inspect");
    expect(check.detail).toContain("trust install");
    expect(check.detail).toContain("this-device");
  });

  it("reports ok when active authority matches local root and device is enrolled with verified signature", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    await initLocalTrustStore(stateDir);
    const { readLocalTrustPublicRoot, readLocalTrustRootPrivate } =
      await import("../src/cli/local-trust-store.js");
    const pub = await readLocalTrustPublicRoot(stateDir);
    const priv = await readLocalTrustRootPrivate(stateDir, pub);
    const hot = generateEd25519Keypair();
    const roster = signEd25519Jws(
      ROSTER_JWS_TYP,
      pub.rootKeyId,
      priv.privateJwk,
      {
        root: pub.rootKeyId,
        generation: "1",
        epoch: "1",
        members: [{ deviceId: "dev-ok-1", key: hot.publicJwk }],
      },
    );

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({ deviceId: "dev-ok-1", trustUnavailable: false }),
          trustInspect: () =>
            Promise.resolve({
              root: pub.rootKeyId,
              generation: "1",
              epoch: "1",
              roster,
            }),
        }),
    });

    expect(check.status).toBe("ok");
    expect(check.summary).toContain("dev-ok-1");
    expect(check.summary).toContain(pub.rootKeyId);
    expect(check.detail).toContain("verified with local-trust root");
  });

  it("reports ok for external-root multi-member enrolled roster even when local-trust is invalid", async () => {
    const stateDir = await makeTempDir();
    // Corrupt local-trust must NOT veto a valid active external trust domain!
    await mkdir(localTrustDirPath(stateDir), { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(localTrustDirPath(stateDir), ROOT_PUBLIC_FILENAME),
      "corrupt-local-trust",
      "utf8",
    );

    const extRoot = generateEd25519Keypair();
    const hotA = generateEd25519Keypair();
    const hotB = generateEd25519Keypair();
    const authority = makeSignedRoster(
      extRoot,
      [
        { deviceId: "peer-a", key: hotA.publicJwk },
        { deviceId: "this-device", key: hotB.publicJwk },
      ],
      "42",
      "7",
    );

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "this-device",
              trustUnavailable: false,
            }),
          trustInspect: () => Promise.resolve(authority),
        }),
    });

    expect(check.status).toBe("ok");
    expect(check.summary).toContain("external root");
    expect(check.summary).toContain("this-device");
    expect(check.detail).toContain("2 member(s)");
  });

  it("reports invalid when same-root roster has tampered Ed25519 signature without leaking JWS", async () => {
    const workDir = await makeTempDir();
    const stateDir = path.join(workDir, "state");
    const initialized = await initLocalTrustStore(stateDir);
    const wrongKey = generateEd25519Keypair();
    const hot = generateEd25519Keypair();
    // Signed by wrongKey but claims kid = initialized.rootKeyId
    const badRoster = signEd25519Jws(
      ROSTER_JWS_TYP,
      initialized.rootKeyId,
      wrongKey.privateJwk,
      {
        root: initialized.rootKeyId,
        generation: "1",
        epoch: "1",
        members: [{ deviceId: "dev-1", key: hot.publicJwk }],
      },
    );

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({ deviceId: "dev-1", trustUnavailable: false }),
          trustInspect: () =>
            Promise.resolve({
              root: initialized.rootKeyId,
              generation: "1",
              epoch: "1",
              roster: badRoster,
            }),
        }),
    });

    expect(check.status).toBe("invalid");
    expect(check.detail).toContain("Ed25519 signature verification");
    expect(check.detail).not.toContain(badRoster);
  });

  it("reports invalid when hostStatus reports trustUnavailable=true but trustInspect succeeds", async () => {
    const stateDir = await makeTempDir();
    const extRoot = generateEd25519Keypair();

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "dev-conflict",
              trustUnavailable: true,
            }),
          trustInspect: () =>
            Promise.resolve({
              root: extRoot.keyId,
              generation: "0",
              epoch: "0",
              roster: null,
            }),
        }),
    });

    expect(check.status).toBe("invalid");
    expect(check.summary).toContain("conflicting trust status");
  });

  it("reports invalid (not host-not-running) when trustInspect disconnects, times out, or returns kernel.busy", async () => {
    const stateDir = await makeTempDir();

    // 1. Disconnect after hostStatus succeeded
    const disconnectCheck = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({ deviceId: "dev-1", trustUnavailable: false }),
          trustInspect: () => {
            const err = new Error(
              "ECONNREFUSED SECRET_IPC_DETAIL",
            ) as NodeJS.ErrnoException;
            err.code = "ECONNREFUSED";
            return Promise.reject(err);
          },
        }),
    });
    expect(disconnectCheck.status).toBe("invalid");
    expect(disconnectCheck.detail).toContain("disconnected");
    expect(disconnectCheck.detail).not.toContain("SECRET_IPC_DETAIL");

    // 2. Timeout during trustInspect
    const timeoutCheck = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      probeTimeoutMs: 25,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({ deviceId: "dev-1", trustUnavailable: false }),
          trustInspect: () => new Promise(() => {}),
        }),
    });
    expect(timeoutCheck.status).toBe("invalid");
    expect(timeoutCheck.detail).toContain("timed out");

    // 3. kernel.busy
    const busyCheck = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({ deviceId: "dev-1", trustUnavailable: false }),
          trustInspect: () =>
            Promise.reject(
              new HostFailureError({
                code: "kernel.busy",
                message: "INTERNAL_SECRET_BUSY_MSG",
                httpStatus: 503,
                detail: null,
              }),
            ),
        }),
    });
    expect(busyCheck.status).toBe("invalid");
    expect(busyCheck.detail).toContain("kernel.busy");
    expect(busyCheck.detail).not.toContain("INTERNAL_SECRET_BUSY_MSG");
  });

  it("reports invalid when hostStatus returns malformed metadata", async () => {
    const stateDir = await makeTempDir();

    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () =>
            Promise.resolve({
              deviceId: "",
              trustUnavailable: false,
            }),
        }),
    });

    expect(check.status).toBe("invalid");
    expect(check.detail).toContain("invalid device or trust status");
  });

  it("pre-filters doctor trust probe by workbench.lock state (missing/stale/malformed/unreadable/live) (WI34)", async () => {
    const stateDir = await makeTempDir();
    const hostStatus = vi.fn(() =>
      Promise.resolve({ deviceId: "dev-live", trustUnavailable: false }),
    );
    const trustInspect = vi.fn(() =>
      Promise.resolve({
        root: generateEd25519Keypair().keyId,
        generation: "0",
        epoch: "0",
        roster: null,
      }),
    );

    // 1. missing -> skips IPC probe completely and reports host-not-running
    const missingCheck = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      inspectLock: () => ({
        status: "missing",
        lockPath: path.join(stateDir, "workbench.lock"),
      }),
      createLocalClient: () => makeMockClient({ hostStatus, trustInspect }),
    });
    expect(missingCheck.status).toBe("missing");
    expect(missingCheck.summary).toContain("not running");
    expect(hostStatus).not.toHaveBeenCalled();

    // 2. stale -> skips IPC probe and warns about stale lock
    const staleCheck = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      inspectLock: () => ({
        status: "stale",
        lockPath: path.join(stateDir, "workbench.lock"),
        metadata: {
          pid: 999999,
          acquiredAt: "2026-01-01T00:00:00.000Z",
          endpoint: "mock://stale",
          workbenchRunId: "stale-run",
        },
      }),
      createLocalClient: () => makeMockClient({ hostStatus, trustInspect }),
    });
    expect(staleCheck.status).toBe("missing");
    expect(hostStatus).not.toHaveBeenCalled();

    // 3. malformed / unreadable -> reports invalid without probing IPC
    for (const badState of [
      {
        status: "malformed" as const,
        lockPath: path.join(stateDir, "workbench.lock"),
        reason: "corrupt JSON",
      },
      {
        status: "unreadable" as const,
        lockPath: path.join(stateDir, "workbench.lock"),
        reason: "EACCES",
      },
    ]) {
      const badCheck = await checkDoctorTrust({
        stateDir,
        baseChecks: OK_BASE_CHECKS,
        inspectLock: () => badState,
        createLocalClient: () => makeMockClient({ hostStatus, trustInspect }),
      });
      expect(badCheck.status).toBe("invalid");
      expect(badCheck.detail).toContain("workbench.lock");
      expect(hostStatus).not.toHaveBeenCalled();
    }

    // 4. live -> proceeds to IPC probe
    const liveCheck = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      inspectLock: () => ({
        status: "live",
        lockPath: path.join(stateDir, "workbench.lock"),
        metadata: {
          pid: process.pid,
          acquiredAt: "2026-01-01T00:00:00.000Z",
          endpoint: "mock://live",
          workbenchRunId: "live-run",
        },
      }),
      createLocalClient: () => makeMockClient({ hostStatus, trustInspect }),
    });
    expect(liveCheck.status).toBe("missing");
    expect(hostStatus).toHaveBeenCalledTimes(2);
    expect(trustInspect).toHaveBeenCalledTimes(1);
  });
});

describe("doctor trust failure diagnostics", { tags: ["mock"] }, () => {
  const validStatus = { deviceId: "dev-1", trustUnavailable: false };
  const privateDetail = "INTERNAL_PROBE_DETAIL";

  it.each([
    [
      "connection refused",
      Object.assign(new Error(privateDetail), { code: "ECONNREFUSED" }),
      "missing",
      "not running",
    ],
    [
      "structured not-running",
      new HostError(privateDetail, 1, "HOST_NOT_RUNNING", "state"),
      "missing",
      "not running",
    ],
    [
      "aborted",
      new DOMException(privateDetail, "AbortError"),
      "invalid",
      "status probe timed out",
    ],
    [
      "unexpected failure",
      new Error(privateDetail),
      "invalid",
      "status probe failed",
    ],
  ] as const)(
    "classifies a %s initial connection probe without exposing details",
    async (_label, error, status, reason) => {
      const stateDir = await makeTempDir();
      const trustInspect = vi.fn<() => Promise<Authority>>();
      const check = await checkDoctorTrust({
        stateDir,
        baseChecks: OK_BASE_CHECKS,
        createLocalClient: () =>
          makeMockClient({
            hostStatus: () => Promise.reject(error),
            trustInspect,
          }),
      });
      expect(check.status).toBe(status);
      expect(`${check.summary} ${check.detail ?? ""}`).toContain(reason);
      expect(check.detail).not.toContain(privateDetail);
      expect(trustInspect).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "host disappeared",
      new HostError(privateDetail, 1, "HOST_NOT_RUNNING", "state"),
      "missing",
      "not running",
    ],
    [
      "transport closed",
      Object.assign(new Error(privateDetail), { code: "ECONNREFUSED" }),
      "missing",
      "not running",
    ],
    [
      "status aborted",
      new DOMException(privateDetail, "AbortError"),
      "invalid",
      "status probe timed out",
    ],
    ["non-Error rejection", privateDetail, "invalid", "status probe failed"],
  ] as const)(
    "classifies %s after the local client initially connected",
    async (_label, error, status, reason) => {
      const stateDir = await makeTempDir();
      const hostStatus = vi
        .fn<NonNullable<Parameters<typeof makeMockClient>[0]["hostStatus"]>>()
        .mockResolvedValueOnce(validStatus)
        .mockRejectedValueOnce(error);
      const trustInspect = vi.fn<() => Promise<Authority>>();
      const check = await checkDoctorTrust({
        stateDir,
        baseChecks: OK_BASE_CHECKS,
        createLocalClient: () => makeMockClient({ hostStatus, trustInspect }),
      });
      expect(check.status).toBe(status);
      expect(`${check.summary} ${check.detail ?? ""}`).toContain(reason);
      expect(check.detail).not.toContain(privateDetail);
      expect(trustInspect).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "malformed external JWS",
      { roster: "bad-roster" },
      "invalid structure or header",
    ],
    [
      "invalid authority epoch",
      { epoch: "not-an-epoch" },
      "malformed or inconsistent",
    ],
    ["non-string roster", { roster: 42 }, "roster field has invalid type"],
  ] as const)(
    "does not mistake %s for missing enrollment",
    async (_label, fields, reason) => {
      const stateDir = await makeTempDir();
      const authority = {
        root: "external-root",
        generation: "1",
        epoch: "1",
        roster: null,
        ...fields,
      } as Authority;
      const check = await checkDoctorTrust({
        stateDir,
        baseChecks: OK_BASE_CHECKS,
        createLocalClient: () =>
          makeMockClient({
            hostStatus: () => Promise.resolve(validStatus),
            trustInspect: () => Promise.resolve(authority),
          }),
      });
      expect(check.status).toBe("invalid");
      expect(check.detail).toContain(reason);
      expect(check.detail).toContain("trust inspect");
      expect(check.detail).not.toContain("bad-roster");
      expect(check.detail).not.toContain("not-an-epoch");
    },
  );

  it("reports a generic trustInspect failure without treating the host as absent", async () => {
    const stateDir = await makeTempDir();
    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () => Promise.resolve(validStatus),
          trustInspect: () => Promise.reject(new Error(privateDetail)),
        }),
    });
    expect(check.status).toBe("invalid");
    expect(check.detail).toContain("trustInspect probe failed");
    expect(check.detail).not.toContain(privateDetail);
  });

  it("reports an external roster with a malformed member key as invalid", async () => {
    const stateDir = await makeTempDir();
    const root = generateEd25519Keypair();
    const member = generateEd25519Keypair();
    const invalidKey = { ...member.publicJwk, x: privateDetail };
    const authority = makeSignedRoster(root, [
      { deviceId: validStatus.deviceId, key: invalidKey },
    ]);
    const check = await checkDoctorTrust({
      stateDir,
      baseChecks: OK_BASE_CHECKS,
      createLocalClient: () =>
        makeMockClient({
          hostStatus: () => Promise.resolve(validStatus),
          trustInspect: () => Promise.resolve(authority),
        }),
    });
    expect(check.status).toBe("invalid");
    expect(check.detail).toContain(
      "roster payload is malformed or inconsistent",
    );
    expect(check.detail).not.toContain(privateDetail);
    expect(check.detail).not.toContain(authority.roster);
  });

  it.each([
    [
      "unsafe directory",
      "INSECURE_STATE_DIR",
      "directory has unsafe permissions",
    ],
    [
      "unsafe file",
      "LOCAL_TRUST_INSECURE_FILE",
      "root.jwk.json has unsafe permissions",
    ],
    [
      "unknown structured failure",
      "UNEXPECTED",
      "configuration could not be verified",
    ],
    [
      "non-HostError filesystem failure",
      null,
      "configuration could not be verified",
    ],
  ] as const)(
    "describes %s when local trust verification fails without exposing error text",
    async (_label, code, reason) => {
      const stateDir = await makeTempDir();
      const trustDir = localTrustDirPath(stateDir);
      await mkdir(trustDir);
      const verifyWindowsDirAcl = () =>
        code === "LOCAL_TRUST_INSECURE_FILE"
          ? Promise.resolve()
          : Promise.reject(
              code
                ? new HostError(privateDetail, 1, code, "state")
                : new Error(privateDetail),
            );
      if (code === "LOCAL_TRUST_INSECURE_FILE") {
        await writeFile(path.join(trustDir, ROOT_PUBLIC_FILENAME), "{}");
      }
      const check = await checkDoctorTrust({
        stateDir,
        baseChecks: OK_BASE_CHECKS,
        createLocalClient: makeNotRunningClientFactory(),
        localTrustDeps: {
          platform: "win32",
          verifyWindowsDirAcl,
          verifyWindowsFileAcl: () =>
            Promise.reject(
              new HostError(
                privateDetail,
                1,
                "LOCAL_TRUST_INSECURE_FILE",
                "state",
              ),
            ),
        },
      });
      expect(check.status).toBe("invalid");
      expect(check.detail).toContain(reason);
      expect(check.detail).toContain(
        "preserve any intact root or hot private keys",
      );
      expect(check.detail).not.toContain(privateDetail);
    },
  );
});

describe("shared roster helpers in local-trust-crypto", () => {
  it("verifyInstalledRoster and parseInstalledRosterUnverified validate metadata consistency", () => {
    const root = generateEd25519Keypair();
    const hot = generateEd25519Keypair();
    const authority = makeSignedRoster(
      root,
      [{ deviceId: "d1", key: hot.publicJwk }],
      "3",
      "2",
    );

    const verified = verifyInstalledRoster(
      authority,
      root.keyId,
      root.publicJwk,
    );
    expect(verified.members[0]?.deviceId).toBe("d1");

    const unverified = parseInstalledRosterUnverified(authority);
    expect(unverified.generation).toBe("3");

    // Mismatched generation must throw
    expect(() =>
      parseInstalledRosterUnverified({ ...authority, generation: "4" }),
    ).toThrow(HostError);

    // Non-canonical U64 must throw
    expect(() =>
      parseInstalledRosterUnverified({ ...authority, epoch: "01" }),
    ).toThrow(HostError);
  });
});
