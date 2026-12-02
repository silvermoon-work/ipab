import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareApp } from "@ipab/cli/devtools";

const root = fileURLToPath(new URL("../", import.meta.url));
const formats = JSON.parse(
  readFileSync(join(root, "src", "formats.json"), "utf8"),
);
await prepareApp(root, {
  replace: true,
  supportedTypes: Object.values(formats),
});
const work = mkdtempSync(join(root, "dist", ".build-state-"));
try {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../../apps/cli/dist/main.js", import.meta.url)),
      "--state-dir",
      join(work, "state"),
      "build",
      join(root, "dist", "prepared-app"),
      "--output",
      join(root, "dist", "app.car"),
      "--no-import",
      "--replace",
    ],
    { stdio: "inherit", shell: false },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`Office App build failed (${result.status}).`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
