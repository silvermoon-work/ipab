import { describe, expect, it } from "vitest";
import {
  escapeSystemdArg,
  escapeXml,
  formatOsServiceSpecHuman,
  generateOsServiceSpec,
  parseOsServicePlatform,
  quoteWindowsArg,
  renderOsServiceSpec,
} from "../src/l1-os-service.js";
import { posixServiceCommands } from "../src/l1-os-service-native.js";

const bound = {
  key: "a".repeat(32),
  generation: "generation",
  workingDirectory: "/home/alice/IPAB Host",
};

describe("l1-os-service", { tags: ["unit"] }, () => {
  it("parses supported OS platforms and rejects unknown values", () => {
    expect(parseOsServicePlatform("Win32")).toBe("win32");
    expect(() => parseOsServicePlatform("freebsd")).toThrow(
      /Unsupported OS service platform/,
    );
  });

  it("escapes XML, systemd and Windows argv without shell interpolation", () => {
    expect(escapeXml(`a & b <c> "d" 'e'`)).toBe(
      "a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;",
    );
    expect(escapeSystemdArg(`/opt/ipab "dir"\\$HOME%i`)).toBe(
      `"/opt/ipab \\"dir\\"\\\\$$HOME%%i"`,
    );
    expect(quoteWindowsArg('C:\\dir with space\\a"b\\')).toBe(
      '"C:\\dir with space\\a\\"b\\\\"',
    );
    expect(quoteWindowsArg('C:\\space\\a\\"b')).toBe('"C:\\space\\a\\\\\\"b"');
    expect(() => quoteWindowsArg("a\u0000b")).toThrow(/control characters/);
    expect(() => generateOsServiceSpec({ stateDir: " " })).toThrow(/nonempty/);
  });

  it("renders a bound launchd Aqua LaunchAgent with XML-safe argv", () => {
    const spec = renderOsServiceSpec(
      {
        platform: "darwin",
        stateDir: "/Users/alice/A & B <state>",
        execPath: "/opt/node/bin/node",
        cliEntryPath: "/opt/ipab/dist/main.js",
      },
      bound,
    );
    expect(spec).toMatchObject({
      schemaVersion: 2,
      platform: "darwin",
      manager: "launchd",
      preview: false,
      managesIndividualApps: false,
    });
    expect(spec.content).toContain('<plist version="1.0">');
    expect(spec.content).toContain(
      "<key>LimitLoadToSessionType</key><string>Aqua</string>",
    );
    expect(spec.content).toContain("<key>RunAtLoad</key><true/>");
    expect(spec.content).toContain(
      "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    );
    expect(spec.content).toContain(
      "<key>ThrottleInterval</key><integer>10</integer>",
    );
    expect(spec.content).toContain(
      "<string>/Users/alice/A &amp; B &lt;state&gt;</string>",
    );
    expect(spec.programArguments).toEqual([
      "/opt/node/bin/node",
      "/opt/ipab/dist/main.js",
      "host",
      "run",
      "--managed-generation",
      "generation",
      "--state-dir",
      "/Users/alice/A & B <state>",
    ]);
  });

  it("binds Linux startup and teardown to the graphical session and quotes argv", () => {
    const spec = renderOsServiceSpec(
      {
        platform: "linux",
        stateDir: "/home/alice/my state/$ipab%i",
        execPath: "/opt/node/bin/node",
        cliEntryPath: "/opt/ipab/dist/main.js",
      },
      bound,
    );
    const sections = Object.fromEntries(
      spec.content
        .trim()
        .split(/\n\n/)
        .map((section) => {
          const [name, ...lines] = section.split("\n");
          return [
            name!,
            Object.fromEntries(
              lines.map((line) => {
                expect(line).toMatch(/^[a-zA-Z]+=/);
                const index = line.indexOf("=");
                return [line.slice(0, index), line.slice(index + 1)];
              }),
            ),
          ];
        }),
    );
    expect(sections).toMatchObject({
      "[Unit]": {
        PartOf: "graphical-session.target",
        StartLimitIntervalSec: "120",
        StartLimitBurst: "5",
      },
      "[Service]": {
        Restart: "on-failure",
        RestartSec: "5s",
        KillMode: "mixed",
        TimeoutStopSec: "30s",
      },
      "[Install]": { WantedBy: "graphical-session.target" },
    });
    expect(spec.content).toContain('"/home/alice/my state/$$ipab%%i"');
  });

  it("previews the current-user WinExe login chain without SCM or credentials", () => {
    const stateDir = "C:\\Users\\Alice Smith\\workbench";
    const spec = generateOsServiceSpec({ stateDir, platform: "win32" });
    expect(spec).toMatchObject({
      schemaVersion: 2,
      manager: "windows-startup",
      targetKind: "winexe",
      preview: true,
      trigger: "current-user-logon",
      recovery: { maxAttempts: 5, windowSeconds: 120 },
    });
    expect(spec.installArgv).toEqual([
      "ipab",
      "host",
      "service-install",
      "--state-dir",
      spec.stateDir,
    ]);
    if (process.platform !== "win32")
      expect(spec.stateDir).toBe("<TARGET_STATE_DIR>");
    expect(formatOsServiceSpecHuman(spec)).toContain(
      `ipab 'host' 'service-install' '--state-dir' '${spec.stateDir}'`,
    );
    expect(formatOsServiceSpecHuman(spec)).not.toMatch(
      /New-Service|sc\.exe|Get-Credential/,
    );
    expect(() =>
      generateOsServiceSpec({ stateDir, serviceAccount: ".\\alice" }),
    ).toThrow(/were removed/);
    expect(() =>
      generateOsServiceSpec({ stateDir, failureResetSec: 120 }),
    ).toThrow(/were removed/);
    expect(() => generateOsServiceSpec({ stateDir, initTrust: true })).toThrow(
      /initialize Trust explicitly/,
    );
  });

  it("uses the generated POSIX labels for registration, recovery and teardown", () => {
    const darwin = renderOsServiceSpec(
      { platform: "darwin", stateDir: "/Users/alice/ipab" },
      bound,
    );
    const linux = renderOsServiceSpec(
      { platform: "linux", stateDir: "/home/alice/ipab" },
      bound,
    );
    if (darwin.platform !== "darwin" || linux.platform !== "linux")
      throw new Error("Unexpected adapter");
    const plist = `/Users/alice/Library/LaunchAgents/${darwin.label}.plist`;
    const launchd = posixServiceCommands(darwin, plist, "gui/501");
    expect(launchd.activate({ loaded: false, failed: false })).toEqual([
      ["bootstrap", "gui/501", plist],
    ]);
    expect(launchd.activate({ loaded: true, failed: true })).toEqual([
      ["kickstart", `gui/501/${darwin.label}`],
    ]);
    expect(launchd.unload(true)).toEqual([
      ["bootout", `gui/501/${darwin.label}`],
    ]);
    const systemd = posixServiceCommands(linux, linux.unitPath);
    expect([
      ...systemd.prepare,
      ...systemd.register,
      ...systemd.activate({ loaded: true, failed: false }),
    ]).toEqual([
      ["daemon-reload"],
      ["enable", linux.unitName],
      ["start", linux.unitName],
    ]);
    expect(systemd.activate({ loaded: true, failed: true })).toEqual([
      ["reset-failed", linux.unitName],
      ["start", linux.unitName],
    ]);
    expect([...systemd.disable, ...systemd.unload(false)]).toEqual([
      ["disable", linux.unitName],
      ["daemon-reload"],
    ]);
  });
});
