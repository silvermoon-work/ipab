import { describe, expect, it } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import {
  buildLaunchdServiceSpec,
  buildSystemdUserServiceSpec,
  buildWindowsScmServiceSpec,
  DEFAULT_LAUNCHD_THROTTLE_INTERVAL_SEC,
  DEFAULT_SYSTEMD_START_LIMIT_BURST,
  DEFAULT_SYSTEMD_START_LIMIT_INTERVAL_SEC,
  DEFAULT_SYSTEMD_TIMEOUT_STOP_SEC,
  DEFAULT_WINDOWS_FAILURE_RESET_SEC,
  escapeSystemdArg,
  escapeXml,
  formatOsServiceSpecHuman,
  generateOsServiceSpec,
  normalizeStateDirForPlatform,
  parseOsServicePlatform,
  PROHIBITED_WINDOWS_SERVICE_ACCOUNTS,
  quoteWindowsArg,
  validateWindowsServiceAccount,
} from "../src/l1-os-service.js";

function createMemoryIo(): {
  io: IO;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      out: (line: string) => {
        stdout.push(line);
      },
      err: (line: string) => {
        stderr.push(line);
      },
      tty: false,
      confirm: () => Promise.resolve(false),
    },
    stdout,
    stderr,
  };
}

describe("l1-os-service", { tags: ["unit"] }, () => {
  it("parses supported OS platforms and rejects unknown values", () => {
    expect(parseOsServicePlatform("darwin")).toBe("darwin");
    expect(parseOsServicePlatform(" LINUX ")).toBe("linux");
    expect(parseOsServicePlatform("Win32")).toBe("win32");
    expect(() => parseOsServicePlatform("freebsd")).toThrow(
      /Unsupported OS service platform/,
    );
  });

  it("normalizes stateDir across target platforms and rejects unsafe values", () => {
    expect(normalizeStateDirForPlatform("/Users/alice/./.ipab", "darwin")).toBe(
      "/Users/alice/.ipab",
    );
    expect(normalizeStateDirForPlatform("/home/alice//state/.", "linux")).toBe(
      "/home/alice/state",
    );
    expect(
      normalizeStateDirForPlatform("C:\\Users\\alice\\.ipab\\.", "win32"),
    ).toBe("C:\\Users\\alice\\.ipab");
    expect(
      normalizeStateDirForPlatform("\\\\server\\share\\ipab", "win32"),
    ).toBe("\\\\server\\share\\ipab");
    expect(normalizeStateDirForPlatform("relative/state", "linux")).toContain(
      "state",
    );
    expect(normalizeStateDirForPlatform("relative\\state", "win32")).toContain(
      "state",
    );

    expect(() => normalizeStateDirForPlatform("   ", "linux")).toThrow(
      /must not be empty/,
    );
    expect(() =>
      normalizeStateDirForPlatform("/tmp/bad\u0000dir", "linux"),
    ).toThrow(/control characters/);
    expect(() =>
      normalizeStateDirForPlatform("/tmp/bad\ndir", "darwin"),
    ).toThrow(/control characters/);
  });

  it("escapes XML, systemd, and Windows command arguments safely", () => {
    expect(escapeXml(`a & b <c> "d" 'e'`)).toBe(
      "a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;",
    );

    expect(escapeSystemdArg(`/opt/ipab "dir"\\$HOME%i`)).toBe(
      `"/opt/ipab \\"dir\\"\\\\$$HOME%%i"`,
    );

    expect(quoteWindowsArg("ipab")).toBe("ipab");
    expect(quoteWindowsArg("C:\\Program Files\\IPAB\\ipab.exe")).toBe(
      '"C:\\Program Files\\IPAB\\ipab.exe"',
    );
    expect(quoteWindowsArg('C:\\dir with space\\a"b\\')).toBe(
      '"C:\\dir with space\\a\\"b\\\\"',
    );
    expect(quoteWindowsArg('C:\\space\\a\\"b')).toBe('"C:\\space\\a\\\\\\"b"');
  });

  it("generates deterministic macOS launchd LaunchAgent plist with XML safety", () => {
    const spec = buildLaunchdServiceSpec({
      stateDir: "/Users/alice/A & B <state>",
      execPath: "/opt/node/bin/node",
      cliEntryPath: "/opt/ipab/dist/bin.js",
      initTrust: true,
    });

    expect(spec.platform).toBe("darwin");
    expect(spec.manager).toBe("launchd");
    expect(spec.runAtLoad).toBe(true);
    expect(spec.keepAlive).toEqual({ successfulExit: false });
    expect(spec.throttleIntervalSec).toBe(
      DEFAULT_LAUNCHD_THROTTLE_INTERVAL_SEC,
    );
    expect(spec.managesIndividualApps).toBe(false);
    expect(spec.plistPath).toBe(`~/Library/LaunchAgents/${spec.label}.plist`);
    expect(spec.programArguments).toEqual([
      "/opt/node/bin/node",
      "/opt/ipab/dist/bin.js",
      "host",
      "run",
      "--state-dir",
      "/Users/alice/A & B <state>",
      "--init-trust",
    ]);
    expect(spec.content).toContain("<key>RunAtLoad</key>\n    <true/>");
    expect(spec.content).toContain("<key>SuccessfulExit</key>\n      <false/>");
    expect(spec.content).toContain(
      `<key>ThrottleInterval</key>\n    <integer>${String(DEFAULT_LAUNCHD_THROTTLE_INTERVAL_SEC)}</integer>`,
    );
    expect(spec.content).toContain(
      "<string>/Users/alice/A &amp; B &lt;state&gt;</string>",
    );

    const repeated = buildLaunchdServiceSpec({
      stateDir: "/Users/alice/A & B <state>",
      execPath: "/opt/node/bin/node",
      cliEntryPath: "/opt/ipab/dist/bin.js",
      initTrust: true,
    });
    expect(repeated).toEqual(spec);

    expect(() =>
      buildLaunchdServiceSpec({
        stateDir: "/Users/alice/.ipab",
        throttleIntervalSec: 0,
      }),
    ).toThrow(/throttleIntervalSec/);
  });

  it("generates deterministic Linux systemd --user unit with quoting and stop-timeout floor", () => {
    const spec = buildSystemdUserServiceSpec({
      stateDir: "/home/alice/my state/$ipab",
      execPath: "/usr/local/bin/ipab",
    });

    expect(spec.platform).toBe("linux");
    expect(spec.manager).toBe("systemd-user");
    expect(spec.restart).toBe("on-failure");
    expect(spec.killMode).toBe("mixed");
    expect(spec.startLimitIntervalSec).toBe(
      DEFAULT_SYSTEMD_START_LIMIT_INTERVAL_SEC,
    );
    expect(spec.startLimitBurst).toBe(DEFAULT_SYSTEMD_START_LIMIT_BURST);
    expect(spec.timeoutStopSec).toBe(DEFAULT_SYSTEMD_TIMEOUT_STOP_SEC);
    expect(spec.managesIndividualApps).toBe(false);
    expect(spec.unitPath).toBe(`~/.config/systemd/user/${spec.unitName}`);
    expect(spec.content).toContain("Restart=on-failure");
    expect(spec.content).toContain("KillMode=mixed");
    expect(spec.content).toContain(
      `StartLimitIntervalSec=${String(DEFAULT_SYSTEMD_START_LIMIT_INTERVAL_SEC)}`,
    );
    expect(spec.content).toContain(
      `StartLimitBurst=${String(DEFAULT_SYSTEMD_START_LIMIT_BURST)}`,
    );
    expect(spec.content).toContain(
      `TimeoutStopSec=${String(DEFAULT_SYSTEMD_TIMEOUT_STOP_SEC)}s`,
    );
    expect(spec.execStart).toContain('"/home/alice/my state/$$ipab"');

    expect(() =>
      buildSystemdUserServiceSpec({
        stateDir: "/home/alice/.ipab",
        timeoutStopSec: 5,
      }),
    ).toThrow(/timeoutStopSec must be an integer >= 10/);
  });

  it("generates Windows SCM spec for workbench user and explicitly rejects LocalSystem", () => {
    for (const prohibited of PROHIBITED_WINDOWS_SERVICE_ACCOUNTS) {
      expect(() => validateWindowsServiceAccount(prohibited)).toThrow(
        /prohibited Windows service account/i,
      );
      expect(() =>
        validateWindowsServiceAccount(prohibited.toLowerCase()),
      ).toThrow(/prohibited Windows service account/i);
    }

    const withDomain = buildWindowsScmServiceSpec({
      stateDir: "C:\\Users\\Alice Smith\\.ipab",
      execPath: "C:\\Program Files\\IPAB\\ipab.exe",
      env: { USERDOMAIN: "CORP", USERNAME: "alice" },
    });
    expect(withDomain.platform).toBe("win32");
    expect(withDomain.manager).toBe("windows-scm");
    expect(withDomain.serviceAccount).toBe("CORP\\alice");
    expect(withDomain.managesIndividualApps).toBe(false);
    expect(withDomain.failureResetSec).toBe(DEFAULT_WINDOWS_FAILURE_RESET_SEC);
    expect(withDomain.binPath).toContain('"C:\\Program Files\\IPAB\\ipab.exe"');
    expect(withDomain.binPath).toContain('"C:\\Users\\Alice Smith\\.ipab"');
    expect(withDomain.content).toContain("sc.exe failure");
    expect(withDomain.content).toContain("sc.exe failureflag");
    expect(withDomain.nestedJobCompatibility).toContain("Nested Job Objects");

    const localUser = buildWindowsScmServiceSpec({
      stateDir: "C:\\Users\\alice\\.ipab",
      env: { USERNAME: "alice" },
    });
    expect(localUser.serviceAccount).toBe(".\\alice");

    const placeholderUser = buildWindowsScmServiceSpec({
      stateDir: "C:\\Users\\alice\\.ipab",
      env: {},
    });
    expect(placeholderUser.serviceAccount).toBe(".\\<WORKBENCH_USER>");

    expect(() =>
      buildWindowsScmServiceSpec({
        stateDir: "C:\\Users\\alice\\.ipab",
        serviceAccount: "LocalSystem",
      }),
    ).toThrow(/LocalSystem/);
  });

  it("dispatches generateOsServiceSpec and formats human output for all three platforms", () => {
    const darwin = generateOsServiceSpec({
      platform: "darwin",
      stateDir: "/Users/alice/.ipab",
    });
    const linux = generateOsServiceSpec({
      platform: "linux",
      stateDir: "/home/alice/.ipab",
    });
    const win32 = generateOsServiceSpec({
      platform: "win32",
      stateDir: "C:\\Users\\alice\\.ipab",
      serviceAccount: ".\\alice",
    });
    const defaultHost = generateOsServiceSpec({
      stateDir: "C:\\Users\\alice\\.ipab",
      serviceAccount: ".\\alice",
    });

    expect(darwin.manager).toBe("launchd");
    expect(linux.manager).toBe("systemd-user");
    expect(win32.manager).toBe("windows-scm");
    expect(["launchd", "systemd-user", "windows-scm"]).toContain(
      defaultHost.manager,
    );

    expect(formatOsServiceSpecHuman(darwin)).toContain("Plist Path:");
    expect(formatOsServiceSpecHuman(linux)).toContain("Unit Path:");
    expect(formatOsServiceSpecHuman(win32)).toContain("Service Name:");
  });

  it("exposes read-only `ipab host service-spec` CLI command with JSON and human modes", async () => {
    const darwinMem = createMemoryIo();
    const darwinCode = await runCli(
      [
        "host",
        "service-spec",
        "--platform",
        "darwin",
        "--state-dir",
        "/Users/alice/.ipab",
        "--exec-path",
        "/usr/local/bin/ipab",
        "--trust-root",
        "/Users/alice/root.jwk.json",
        "--node-bin",
        "/usr/local/bin/node",
        "--init-trust",
        "--json",
      ],
      darwinMem.io,
      {},
    );
    expect(darwinCode).toBe(0);
    const darwinJson = JSON.parse(darwinMem.stdout[0]!) as {
      platform: string;
      manager: string;
      runAtLoad: boolean;
      managesIndividualApps: boolean;
      programArguments: string[];
    };
    expect(darwinJson.platform).toBe("darwin");
    expect(darwinJson.manager).toBe("launchd");
    expect(darwinJson.runAtLoad).toBe(true);
    expect(darwinJson.managesIndividualApps).toBe(false);
    expect(darwinJson.programArguments).toContain("--trust-root");
    expect(darwinJson.programArguments).toContain("/Users/alice/root.jwk.json");
    expect(darwinJson.programArguments).toContain("--node-bin");
    expect(darwinJson.programArguments).toContain("/usr/local/bin/node");

    const linuxMem = createMemoryIo();
    const linuxCode = await runCli(
      [
        "host",
        "service-spec",
        "--platform",
        "linux",
        "--state-dir",
        "/home/alice/.ipab",
      ],
      linuxMem.io,
      {},
    );
    expect(linuxCode).toBe(0);
    expect(linuxMem.stdout[0]).toContain("Restart=on-failure");
    expect(linuxMem.stdout[0]).toContain("KillMode=mixed");

    const winMem = createMemoryIo();
    const winCode = await runCli(
      [
        "host",
        "service-spec",
        "--platform",
        "win32",
        "--state-dir",
        "C:\\Users\\alice\\.ipab",
        "--account",
        ".\\alice",
        "--json",
      ],
      winMem.io,
      {},
    );
    expect(winCode).toBe(0);
    expect(JSON.parse(winMem.stdout[0]!)).toMatchObject({
      platform: "win32",
      manager: "windows-scm",
      serviceAccount: ".\\alice",
    });

    const badAccMem = createMemoryIo();
    const badAccCode = await runCli(
      [
        "host",
        "service-spec",
        "--platform",
        "win32",
        "--state-dir",
        "C:\\Users\\alice\\.ipab",
        "--account",
        "LocalSystem",
      ],
      badAccMem.io,
      {},
    );
    expect(badAccCode).not.toBe(0);
    expect(badAccMem.stderr[0]).toContain("LocalSystem");
  });
});
