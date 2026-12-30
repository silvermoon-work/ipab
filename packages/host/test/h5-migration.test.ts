import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(
  new URL("../dist/internal/h5/cli.js", import.meta.url),
);

function h5(...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

describe("H5 offline maintenance entry point", { tags: ["unit"] }, () => {
  it("does not execute an operation without arguments", () => {
    const result = h5();
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("h5 export");
  });

  it("requires explicit confirmation before attempting a restore", () => {
    const result = h5(
      "restore",
      "--plan",
      "missing-plan.json",
      "--evidence",
      "missing-evidence",
      "--out",
      "unused-output",
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--confirm-before-writes");
    expect(result.stderr).not.toContain("ENOENT");
  });
});
