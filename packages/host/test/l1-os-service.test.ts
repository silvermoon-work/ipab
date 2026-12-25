import { describe, expect, it } from "vitest";
import {
  escapeSystemdArg,
  escapeXml,
  formatOsServiceSpecHuman,
  generateOsServiceSpec,
  normalizeStateDirForPlatform,
  parseOsServicePlatform,
  quoteWindowsArg,
  renderOsServiceSpec,
} from "../src/l1-os-service.js";
import {
  launchdPresence,
  posixServiceCommands,
  systemdPresence,
} from "../src/l1-os-service-native.js";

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
    expect(() => escapeXml("path\x7f")).toThrow(/control characters/);
  });

  it("uses the target path grammar rather than resolving foreign paths on the current OS", () => {
    const foreign = process.platform === "win32" ? "linux" : "win32";
    expect(
      normalizeStateDirForPlatform(
        foreign === "win32"
          ? "C:\\ipab\\data\\..\\state"
          : "/ipab/data/../state",
        foreign,
      ),
    ).toBe(foreign === "win32" ? "C:\\ipab\\state" : "/ipab/state");
    const spec = generateOsServiceSpec({
      platform: foreign,
      stateDir: "state",
      trustRoot: "local-trust",
      nodeBin: "local-node",
    });
    expect(spec.installArgv).toEqual([
      "ipab",
      "host",
      "service-install",
      "--state-dir",
      "<TARGET_STATE_DIR>",
      "--trust-root",
      "<TARGET_TRUST_ROOT>",
      "--node-bin",
      "<TARGET_NODE_BIN>",
    ]);
  });

  it.each([
    ["linux", "/home/alice's/state", String.raw`'/home/alice'\''s/state'`],
    ["win32", "C:\\Alice's\\state", "'C:\\Alice''s\\state'"],
  ] as const)(
    "renders bound %s instructions with shell-safe arguments",
    (platform, stateDir, escaped) => {
      const spec = renderOsServiceSpec({ platform, stateDir }, bound);
      const output = formatOsServiceSpecHuman(spec);
      expect(output).toContain(`${spec.manager}; bound`);
      for (const command of [
        "service-install",
        "service-start",
        "service-uninstall",
      ]) {
        expect(output).toContain(
          `ipab 'host' '${command}' '--state-dir' ${escaped}`,
        );
      }
    },
  );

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
    expect(spec.content).not.toContain("AbandonProcessGroup");
    expect(spec.content).toContain(
      "<string>/Users/alice/A &amp; B &lt;state&gt;</string>",
    );
    // Validate the exact Plist 1.0 grammar subset emitted by the renderer.
    const text = String.raw`(?:[^<&>\x00-\x1f]|&(?:amp|lt|gt|quot|apos);)*`;
    const key = `<key>${text}</key>`;
    const string = `<string>${text}</string>`;
    const bool = `<(?:true|false)/>`;
    const value = `(?:${string}|${bool}|<integer>\\d+</integer>|<array>(?:${string})+</array>|<dict>(?:${key}(?:${string}|${bool}))+</dict>)`;
    const document = spec.content
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim());
    expect(document.shift()).toBe('<?xml version="1.0" encoding="UTF-8"?>');
    expect(document.shift()).toBe(
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    );
    expect(document.join("")).toMatch(
      new RegExp(
        `^<plist version="1\\.0"><dict>(?:${key}${value})+</dict></plist>$`,
      ),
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
        RestartForceExitStatus: "SIGHUP SIGINT SIGTERM SIGPIPE",
        RestartPreventExitStatus: "2 3",
      },
      "[Install]": { WantedBy: "graphical-session.target" },
    });
    expect(spec.content).toContain('"/home/alice/my state/$$ipab%%i"');
    expect(spec.content).not.toMatch(/^After=.*graphical-session\.target/m);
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
    expect(launchd.unload(false)).toEqual([]);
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

  it("only accepts unambiguous launchd status for the exact label", () => {
    const label = "work.silvermoon.ipab.host.example";
    const header = "PID\tStatus\tLabel\n";
    expect(
      launchdPresence(header + `574\t0\t${label}.other`, label),
    ).toMatchObject({ loaded: false, running: false });
    expect(launchdPresence(header + `574\t0\t${label}`, label)).toMatchObject({
      running: true,
      pid: 574,
    });
    expect(launchdPresence(header + `-\t-15\t${label}`, label)).toMatchObject({
      loaded: true,
      running: false,
      failed: true,
    });
    for (const output of [
      `- 0 ${label}`,
      `${header}bad\t0\t${label}`,
      `${header}42\tnot-a-status\t${label}`,
      `${header}42\t0\t${label}\textra`,
      `${header}42\t0\t${label}\n-\t0\t${label}`,
      `${header}42\t${label}\tother`,
      `${header}9007199254740992\t0\t${label}`,
    ])
      expect(() => launchdPresence(output, label)).toThrow(
        /invalid or incomplete status/,
      );
  });

  it("rejects incomplete or ambiguous systemd readback and does not infer a stopped tree from MainPID alone", () => {
    const artifact = "/home/alice/.config/systemd/user/ipab.service";
    const defaults = {
      ActiveState: "inactive",
      LoadState: "loaded",
      UnitFileState: "enabled",
      Result: "success",
      ControlGroup: "",
      MainPID: "0",
      FragmentPath: artifact,
    };
    const output = (overrides = {}) =>
      Object.entries({ ...defaults, ...overrides })
        .map(([key, value]) => `${key}=${value}`)
        .join("\n");
    expect(systemdPresence(output(), artifact)).toMatchObject({
      running: false,
      loaded: true,
      enabled: true,
    });
    expect(
      systemdPresence(
        output({ ControlGroup: "/user.slice/ipab.service" }),
        artifact,
      ),
    ).toMatchObject({ running: true });
    expect(systemdPresence(output({ MainPID: "51" }), artifact)).toMatchObject({
      running: true,
      pid: 51,
    });
    expect(
      systemdPresence(
        output({ ActiveState: "activating", UnitFileState: "disabled" }),
        artifact,
      ),
    ).toMatchObject({ running: true, failed: false, enabled: false });
    expect(
      systemdPresence(
        output({ ActiveState: "failed", Result: "exit-code" }),
        artifact,
      ),
    ).toMatchObject({ running: false, failed: true });
    expect(
      systemdPresence(
        output({ LoadState: "not-found", FragmentPath: "" }),
        artifact,
      ),
    ).toMatchObject({ running: false, loaded: false });
    expect(() =>
      systemdPresence(output({ FragmentPath: "" }), artifact),
    ).toThrow(/different unit file/);
    for (const invalid of [
      output().split("\n").slice(1).join("\n"),
      output() + "\nMainPID=1",
      output() + "\ngarbage",
      output({ ActiveState: "unrecognized" }),
      output({ LoadState: "error" }),
      output({ MainPID: "-1" }),
      output({ MainPID: "9007199254740992" }),
    ])
      expect(() => systemdPresence(invalid, artifact)).toThrow(
        /invalid or incomplete status/,
      );
  });
});
