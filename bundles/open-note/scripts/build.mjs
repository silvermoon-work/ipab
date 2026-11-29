import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareApp } from "@ipab/cli/devtools";

const root = fileURLToPath(new URL("../", import.meta.url));
await prepareApp(root, { replace: true });
const work = mkdtempSync(join(root, ".ipab-open-build-"));
try {
  const cli = fileURLToPath(
    new URL("../../../apps/cli/dist/main.js", import.meta.url),
  );
  for (const [command, input, output] of [
    [
      ["build"],
      join(root, "dist", "prepared-app"),
      join(root, "dist", "app.car"),
    ],
    [
      ["bundle", "build"],
      join(root, "content"),
      join(root, "dist", "note.car"),
    ],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "--state-dir",
        join(work, "state"),
        ...command,
        input,
        "--output",
        output,
        "--no-import",
        "--replace",
      ],
      { stdio: "inherit", shell: false },
    );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(`Bundle build failed (${result.status})`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
