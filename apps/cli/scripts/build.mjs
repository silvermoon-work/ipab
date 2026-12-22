import { chmodSync, rmSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { embedGatewayDist } from "../../../scripts/lib/embed-gateway.mjs";

const distDir = fileURLToPath(new URL("../dist", import.meta.url));
rmSync(distDir, { recursive: true, force: true });
embedGatewayDist(distDir, { entries: ["client.js", "identity.js"] });

const compilation = spawnSync(
  process.execPath,
  [
    fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
    "--project",
    "tsconfig.build.json",
  ],
  { stdio: "inherit", shell: false },
);
if (compilation.error) throw compilation.error;
process.exitCode = compilation.status ?? 1;
if (process.exitCode === 0 && process.platform !== "win32") {
  const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
  chmodSync(entry, statSync(entry).mode | 0o111);
}
