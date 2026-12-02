import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSpecDefinition } from "@ipab/check-spec/bundle";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCheckWebApp } from "../src/server/web-host.js";
import { parseCliArgs, runCli } from "../src/server/cli.js";
import { bytesStream, type CheckAppHostContext } from "../src/server/source.js";

vi.mock("../src/server/web-host.js", () => ({ runCheckWebApp: vi.fn() }));
vi.mock("../src/shared/viewer.js", () => ({ viewer: vi.fn() }));

const argv = process.argv;
const exitCode = process.exitCode;
const tempDirs: string[] = [];

async function makeRunnableFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ipab-check-cli-test-"));
  tempDirs.push(dir);
  await writeFile(
    join(dir, ".bundle.yaml"),
    JSON.stringify({
      title: "CLI Check",
      entry: "check.yaml",
      type: ".bundle-type.yaml",
    }),
  );
  await writeFile(
    join(dir, ".bundle-type.yaml"),
    JSON.stringify(checkSpecDefinition),
  );
  await writeFile(
    join(dir, "check.yaml"),
    JSON.stringify({
      name: "CLI Sample",
      description: "CLI test check.",
      implementation: { entry: "impl.mjs" },
      parameter: {
        schema: {
          type: "object",
          required: ["value"],
          additionalProperties: false,
          properties: { value: { type: "number" } },
        },
      },
      checkpoints: [
        {
          id: "positive",
          title: "Positive",
          description: "Value must be positive.",
          instructions: "Ensure value > 0.",
          handler: "checkPositive",
          output: { description: "No output." },
          rules: [{ code: "non-positive", description: "Must be > 0." }],
        },
      ],
    }),
  );
  await writeFile(
    join(dir, "impl.mjs"),
    `export function checkPositive(input) {
      if (input.value <= 0) {
        return { pass: false, problems: [{ code: "non-positive", context: { value: input.value } }] };
      }
      return { pass: true };
    }`,
  );
  return dir;
}

afterEach(async () => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(runCheckWebApp).mockReset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Check App startup", { tags: ["mock"] }, () => {
  it("accepts explicit folder watch mode without treating the path as a CID", async () => {
    vi.resetModules();
    process.argv = [
      process.execPath,
      "app.cjs",
      "--folder",
      ".\\check",
      "--no-open",
    ];
    vi.stubGlobal("ipab", { appCid: "app" });
    vi.mocked(runCheckWebApp).mockResolvedValue();
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(runCheckWebApp).toHaveBeenCalledTimes(1);
    });
    expect(runCheckWebApp).toHaveBeenCalledWith(
      expect.objectContaining({ folder: ".\\check", openBrowser: false }),
    );
    expect(vi.mocked(runCheckWebApp).mock.calls[0]![0]).not.toHaveProperty(
      "contentCid",
    );
  });

  it("passes the content CID to the Check Web App runtime", async () => {
    vi.resetModules();
    process.argv = [process.execPath, "app.cjs", "content-cid", "--no-open"];
    const context = { appCid: "app-cid", readFile: vi.fn() };
    vi.stubGlobal("ipab", context);
    vi.mocked(runCheckWebApp).mockResolvedValue();
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(runCheckWebApp).toHaveBeenCalledTimes(1);
    });
    expect(runCheckWebApp).toHaveBeenCalledWith(
      expect.objectContaining({
        context,
        source: "content-cid",
        frontendRoot: "resources/web",
      }),
    );
  });

  it.each([{ args: [] }, { args: ["a", "b"] }])(
    "reports invalid App arguments %j",
    async ({ args }) => {
      vi.resetModules();
      const diagnostic = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      process.argv = [process.execPath, "app.cjs", ...args];
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(process.exitCode).toBe(1);
      });
      expect(diagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Expected one folder, pin or CID, or --folder PATH",
        }),
      );
      expect(runCheckWebApp).not.toHaveBeenCalled();
    },
  );

  it("reports runtime loading failures without claiming successful startup", async () => {
    vi.resetModules();
    const failure = new Error("Referenced Markdown missing");
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    process.argv = [process.execPath, "app.cjs", "content"];
    vi.stubGlobal("ipab", { appCid: "app" });
    vi.mocked(runCheckWebApp).mockRejectedValue(failure);
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(diagnostic).toHaveBeenCalledWith(failure);
  });
});

describe("Check CLI run mode", { tags: ["unit"] }, () => {
  it("parses run arguments for target, --folder, and --input", () => {
    expect(parseCliArgs(["run", "bafy123"])).toEqual({
      mode: "run",
      source: "bafy123",
    });
    expect(
      parseCliArgs(["run", "--folder", "./chk", "--input", "in.json"]),
    ).toEqual({
      mode: "run",
      folder: "./chk",
      inputFile: "in.json",
    });
    expect(() => parseCliArgs(["run"])).toThrow(/Usage:/);
    expect(() => parseCliArgs(["run", "--unknown", "x"])).toThrow(
      /Unknown option/,
    );
  });

  it("runs a Check from STDIN, writes Result Bundle, and prints result JSON", async () => {
    const folder = await makeRunnableFolder();
    const written = new Map<string, string>();
    const context: CheckAppHostContext = {
      appCid: "app",
      readFile: vi.fn(),
      output: {
        async writeFile(path, stream) {
          const chunks: Uint8Array[] = [];
          await stream.pipeTo(
            new WritableStream({
              write(part) {
                chunks.push(part);
              },
            }),
          );
          written.set(path, Buffer.concat(chunks).toString("utf8"));
          return "cid";
        },
      },
    };
    let stdout = "";
    await runCli(["run", "--folder", folder], {
      context,
      stdin: bytesStream(
        new TextEncoder().encode(JSON.stringify({ value: 5 })),
      ),
      stdout: (text) => {
        stdout += text;
      },
    });
    expect(JSON.parse(stdout)).toEqual({
      check: "check",
      checkpoint: "positive",
      pass: true,
    });
    expect(written.has(".bundle.yaml")).toBe(true);
    expect(written.has(".bundle-type.yaml")).toBe(true);
    expect(JSON.parse(written.get("result.json")!)).toEqual({
      check: "check",
      checkpoint: "positive",
      pass: true,
    });
  });

  it("runs a Check from --input <file> and completes cleanly on business failure", async () => {
    const folder = await makeRunnableFolder();
    const inputPath = join(folder, "params.json");
    await writeFile(inputPath, JSON.stringify({ value: -3 }));
    let stdout = "";
    await runCli(["run", "--folder", folder, "--input", inputPath], {
      stdout: (text) => {
        stdout += text;
      },
    });
    expect(JSON.parse(stdout)).toEqual({
      check: "check",
      checkpoint: "positive",
      pass: false,
      problems: [{ code: "non-positive", context: { value: -3 } }],
    });
  });

  it("rejects empty, invalid, trailing, or oversized STDIN JSON without writing Result Bundle", async () => {
    const folder = await makeRunnableFolder();
    const writeFileSpy = vi.fn();
    const context: CheckAppHostContext = {
      appCid: "app",
      readFile: vi.fn(),
      output: { writeFile: writeFileSpy },
    };
    for (const raw of ["", "   ", "{bad", '{"value":1} trailing']) {
      await expect(
        runCli(["run", "--folder", folder], {
          context,
          stdin: bytesStream(new TextEncoder().encode(raw)),
          stdout: () => {},
        }),
      ).rejects.toThrow();
    }
    const oversized = new Uint8Array(1024 * 1024 + 10);
    oversized.fill(0x20);
    await expect(
      runCli(["run", "--folder", folder], {
        context,
        stdin: bytesStream(oversized),
        stdout: () => {},
      }),
    ).rejects.toThrow(/1048576|1 MiB/);
    expect(writeFileSpy).not.toHaveBeenCalled();
  });
});
