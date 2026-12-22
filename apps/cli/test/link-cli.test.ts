import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";

const { spawnSync } = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock("node:child_process", () => ({ spawnSync }));

const script = new URL("../../../scripts/link-cli.mjs", import.meta.url).href;
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cli = fileURLToPath(new URL("../../../apps/cli", import.meta.url));
const originalExitCode = process.exitCode;

afterEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = originalExitCode;
});

describe("link-cli package manager invocation", { tags: ["mock"] }, () => {
  it.each([
    ["pnpm", true],
    ["pnpm.exe", true],
    ["pnpm.cjs", false],
    ["pnpm.mjs", false],
    ["pnpm.js", false],
  ])("runs %s with the correct interpreter", async (entry, native) => {
    const pnpm = fileURLToPath(new URL(entry, import.meta.url));
    vi.stubEnv("npm_execpath", pnpm);
    spawnSync.mockReturnValue({ status: 0 });

    await import(script);

    expect(spawnSync.mock.calls).toEqual(
      [
        ["run", "build"],
        ["add", "--global", `@ipab/cli@link:${cli}`],
      ].map((args) => [
        native ? pnpm : process.execPath,
        [
          ...(native ? [] : [pnpm]),
          "--config.manage-package-manager-versions=false",
          "--config.pm-on-fail=ignore",
          ...args,
        ],
        { cwd: root, stdio: "inherit", shell: false, windowsHide: true },
      ]),
    );
  });

  it("does not link the CLI when the build fails", async () => {
    vi.stubEnv("npm_execpath", "/tools/pnpm");
    spawnSync.mockReturnValue({ status: 7 });

    await import(script);

    expect(spawnSync).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(7);
  });

  it("surfaces package manager launch errors", async () => {
    vi.stubEnv("npm_execpath", "/tools/pnpm");
    const error = new Error("Cannot launch pnpm");
    spawnSync.mockReturnValue({ error });

    await expect(import(script)).rejects.toThrow(error);
    expect(spawnSync).toHaveBeenCalledOnce();
  });
});
