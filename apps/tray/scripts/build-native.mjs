import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = fileURLToPath(new URL("../", import.meta.url));
const out = mkdtempSync(join(pkg, "dist", `native-${process.platform}-`));
const resources =
  process.platform === "darwin"
    ? join(out, "IPAB Tray.app", "Contents", "Resources")
    : out;
const client = join(resources, "dist");
mkdirSync(client, { recursive: true, mode: 0o700 });
for (const file of readdirSync(join(pkg, "dist"), { withFileTypes: true })) {
  if (file.isFile() && file.name.endsWith(".js")) {
    copyFileSync(join(pkg, "dist", file.name), join(client, file.name));
  }
}
const host = realpathSync(join(pkg, "node_modules", "@ipab", "host-client"));
const dependency = join(resources, "node_modules", "@ipab", "host-client");
mkdirSync(dependency, { recursive: true });
copyFileSync(join(host, "package.json"), join(dependency, "package.json"));
cpSync(join(host, "dist"), join(dependency, "dist"), { recursive: true });
const management = realpathSync(join(pkg, "node_modules", "@ipab", "host"));
const managedDependency = join(resources, "node_modules", "@ipab", "host");
mkdirSync(join(managedDependency, "dist"), { recursive: true });
writeFileSync(
  join(managedDependency, "package.json"),
  JSON.stringify({
    type: "module",
    exports: { "./managed-service": "./dist/l1-os-service-manager.js" },
  }) + "\n",
);
for (const name of [
  "l1-endpoint",
  "l1-os-service",
  "l1-os-service-manager",
  "l1-os-service-native",
  "trust-root",
]) {
  copyFileSync(
    join(management, "dist", `${name}.js`),
    join(managedDependency, "dist", `${name}.js`),
  );
}
writeFileSync(join(resources, "package.json"), '{"type":"module"}\n');
writeFileSync(
  join(resources, "node-path.txt"),
  `${realpathSync(process.execPath)}\n`,
);
writeFileSync(join(resources, "node-version.txt"), `${process.version}\n`);

if (process.platform === "win32") {
  if (process.arch !== "x64" || !process.env.WINDIR) {
    throw new Error(
      "Windows tray preview requires Windows x64 and .NET Framework 4.8",
    );
  }
  const csc = join(
    process.env.WINDIR,
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  execFileSync(
    csc,
    [
      "/nologo",
      "/target:winexe",
      "/platform:x64",
      "/noconfig",
      "/r:System.dll",
      "/r:System.Core.dll",
      "/r:Microsoft.CSharp.dll",
      "/r:System.Web.Extensions.dll",
      "/r:System.Windows.Forms.dll",
      "/r:System.Drawing.dll",
      `/out:${join(out, "ipab-tray.exe")}`,
      join(pkg, "native", "windows", "Tray.cs"),
      join(pkg, "native", "windows", "DesktopSession.cs"),
      join(pkg, "native", "windows", "RuntimePreflight.cs"),
    ],
    { stdio: "inherit", windowsHide: true },
  );
} else if (process.platform === "darwin") {
  const contents = dirname(resources);
  const executable = join(contents, "MacOS", "ipab-tray");
  mkdirSync(dirname(executable));
  copyFileSync(
    join(pkg, "native", "macos", "Info.plist"),
    join(contents, "Info.plist"),
  );
  execFileSync("/usr/bin/plutil", ["-lint", join(contents, "Info.plist")], {
    stdio: "inherit",
  });
  execFileSync(
    "/usr/bin/swiftc",
    [
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      "-o",
      executable,
      join(pkg, "native", "macos", "main.swift"),
      join(pkg, "native", "macos", "LoginAgent.swift"),
    ],
    {
      stdio: "inherit",
      env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: "14.0" },
    },
  );
} else if (process.platform === "linux") {
  const executable = join(out, "ipab-tray");
  copyFileSync(join(pkg, "native", "linux", "ipab-tray"), executable);
  chmodSync(executable, 0o755);
} else {
  throw new Error(`Unsupported tray platform: ${process.platform}`);
}

const git = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: pkg,
  encoding: "utf8",
}).trim();
const dirty =
  execFileSync("git", ["status", "--porcelain"], { cwd: pkg, encoding: "utf8" })
    .length > 0;
const files = Object.fromEntries(
  readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [
      relative(out, file),
      createHash("sha256").update(readFileSync(file)).digest("hex"),
    ]),
);
writeFileSync(
  join(out, "build-manifest.json"),
  JSON.stringify(
    {
      git,
      dirty,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      files,
    },
    null,
    2,
  ) + "\n",
);
console.log(out);
