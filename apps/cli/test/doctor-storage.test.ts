import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  lstat,
  writeFile,
} from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { State } from "../src/state.js";
import { doctorDevice } from "../src/doctor.js";
import {
  inspectKubo,
  kuboBinary,
  verifyExistingKuboArchive,
} from "../src/kubo-install.js";
import { writePrivate } from "../src/swarm-files.js";
import type * as ChildProcess from "node:child_process";
import {
  assetName,
  KUBO_VERSION,
  releaseDigests,
  officialDownloadUrl,
} from "../src/kubo-release.js";
vi.mock("../src/bundled-skills.js", () => ({
  inspectBundledSkills: () =>
    Promise.resolve({
      status: "not-checked",
      repairable: false,
      message: "No fixture Agents.",
      guidance: "",
    }),
  installBundledSkills: vi.fn(),
}));
const processes = vi.hoisted(() => ({
  archiveMember:
    vi.fn<
      (
        file: string,
        args: readonly string[],
        options: unknown,
      ) => Promise<{ stdout: Buffer; stderr: Buffer }>
    >(),
  executed: vi.fn(),
  privateFixtureAcl: false,
  stagedVersion: "",
}));
function urlOf(input: string | URL | Request): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  const { promisify } = await import("node:util");
  const execute = promisify(actual.execFile);
  return {
    ...actual,
    execFile: Object.assign(() => {}, {
      [promisify.custom]: (
        file: string,
        args: readonly string[],
        options: unknown,
      ) => {
        processes.executed(file, args);
        // Cache lifecycle fixtures already inherit the real sealed state ACL.
        // Replace only per-file ACL subprocess latency, not SQLite or byte IO.
        if (processes.privateFixtureAcl && file === "powershell.exe")
          return Promise.resolve({ stdout: "", stderr: "" });
        if (
          processes.stagedVersion &&
          file.includes("install-") &&
          /ipfs(?:\.exe)?$/.test(file)
        ) {
          const stdout =
            args[0] === "commands"
              ? [
                  "id",
                  "swarm connect",
                  "diag datastore put",
                  "dag import",
                  "dag export",
                  "pin add",
                  "block get",
                  "config",
                ]
                  .map((name) => `ipfs ${name}`)
                  .join("\n")
              : args[1] === "--repo"
                ? "18"
                : processes.stagedVersion;
          return Promise.resolve({ stdout, stderr: "" });
        }
        return file === "tar"
          ? processes.archiveMember(file, args, options)
          : execute(file, [...args], options as ChildProcess.ExecFileOptions);
      },
    }),
  };
});

describe("snapshot doctor state inspection", { tags: ["release-e2e"] }, () => {
  let root: string,
    stateDir: string,
    env: NodeJS.ProcessEnv,
    state: State | undefined;
  const confirm = vi.fn();
  const options = () => ({
    tty: false,
    confirm,
    release: {
      version: KUBO_VERSION,
      filename: assetName(KUBO_VERSION),
      digest: releaseDigests[assetName(KUBO_VERSION)]!,
      url: `https://github.com/ipfs/kubo/releases/download/v${KUBO_VERSION}/${assetName(KUBO_VERSION)}`,
      size: 1,
    },
  });
  beforeEach(async () => {
    confirm.mockReset();
    processes.archiveMember.mockReset();
    processes.executed.mockReset();
    processes.privateFixtureAcl = false;
    processes.stagedVersion = "";
    root = resolve(".test-work", `doctor-storage-${randomUUID()}`);
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    stateDir = join(root, "state");
    env = { HOME: home, USERPROFILE: home };
    state = new State(stateDir, [], env);
  });
  afterEach(async () => {
    state?.close();
    state = undefined;
    await rm(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });
  async function snapshot() {
    const files: Record<string, unknown> = {};
    const visit = async (directory: string) => {
      for (const name of await readdir(directory)) {
        const file = join(directory, name),
          info = await lstat(file);
        files[file] = {
          mtime: info.mtimeMs,
          mode: info.mode,
          size: info.size,
          hash: info.isFile()
            ? createHash("sha256")
                .update(await readFile(file))
                .digest("hex")
            : "",
        };
        if (info.isDirectory()) await visit(file);
      }
    };
    await visit(root);
    return files;
  }
  it("validates configuration/registry with no DB, HOME, cache or lock changes", async () => {
    state!.setConfig("history.limit", 123);
    state!.close();
    state = undefined;
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.ready).toBe(true);
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("missing");
    expect(await snapshot()).toEqual(before);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("reads committed WAL configuration without changing the source database or sidecars", async () => {
    state!.setConfig(
      "swarm.default",
      "https://example.com/v1/0123456789abcdef/0123456789abcdef",
    );
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("invalid");
    expect(report.ready).toBe(false);
    expect(await snapshot()).toEqual(before);
  });
  it("does not treat an unchanged WAL as an active writer or block safe inspection", async () => {
    state!.setConfig("history.limit", 456);
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(report.ready).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("reads leftover committed WAL without an open connection or creating source SHM", async () => {
    state!.setConfig("history.limit", 789);
    const file = join(stateDir, "state.sqlite");
    const main = await readFile(file);
    const wal = await readFile(`${file}-wal`);
    state!.close();
    state = undefined;
    await writeFile(file, main);
    await writeFile(`${file}-wal`, wal, { mode: 0o600 });
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(report.ready).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(await readdir(stateDir)).not.toContain("state.sqlite-shm");
  });
  it("does not read a stale immutable snapshot or modify a pending rollback journal", async () => {
    state!.close();
    state = undefined;
    await writeFile(
      join(stateDir, "state.sqlite-journal"),
      "pending rollback journal",
      { mode: 0o600 },
    );
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.ready).toBe(false);
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "blocked",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("not-checked");
    expect(await snapshot()).toEqual(before);
  });
  async function installation(
    version: string,
    binary: Buffer,
    archive?: Buffer,
  ) {
    state!.close();
    state = undefined;
    const directory = join(stateDir, "kubo-bin");
    await mkdir(directory, { mode: 0o700 });
    const program = join(
      directory,
      process.platform === "win32" ? "ipfs.exe" : "ipfs",
    );
    await writeFile(program, binary, { mode: 0o700 });
    const hash = (bytes: Buffer) =>
      createHash("sha256").update(bytes).digest("hex");
    await writePrivate(directory, "installation.json", {
      version,
      hash: hash(binary),
      ...(archive ? { archiveDigest: hash(archive) } : {}),
    });
    const filename = assetName(version);
    if (archive) {
      const cache = join(stateDir, "kubo-cache");
      await mkdir(cache, { mode: 0o700 });
      await writeFile(join(cache, filename), archive, { mode: 0o600 });
    }
    return {
      program,
      release: {
        version,
        filename,
        digest: archive ? hash(archive) : releaseDigests[filename]!,
        url: officialDownloadUrl(version, filename),
        size: archive?.length ?? 1,
      },
    };
  }
  describe("unverified baseline installation", () => {
    beforeEach(async () => {
      await installation(KUBO_VERSION, Buffer.from("protected legacy bytes"));
    });
    it("does not claim baseline cryptographic provenance without a vetted archive and does not create one during inspection", async () => {
      const before = await snapshot();
      const report = await doctorDevice(stateDir, env, options());
      expect(report.checks.find((item) => item.id === "kubo")?.status).toBe(
        "not-checked",
      );
      expect(
        report.checks.find((item) => item.id === "kubo-update")?.status,
      ).toBe("not-checked");
      expect(processes.archiveMember).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });
    it("does not download a verification archive when repairs are not authorized", async () => {
      const before = await snapshot();
      const network = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("unexpected download"));
      vi.stubGlobal("fetch", network);
      const repair = await doctorDevice(stateDir, env, {
        ...options(),
        fix: true,
      });
      expect(repair.ready).toBe(false);
      expect(repair.repairs.every((item) => item.status === "skipped")).toBe(
        true,
      );
      expect(network).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });
  });
  it("revalidates newer provenance from existing trusted archive bytes in memory without downloads, filesystem extraction or lock writes", async () => {
    const binary = Buffer.from("verified official executable");
    const installed = await installation(
      "0.43.3+build",
      binary,
      Buffer.from("official cached archive fixture"),
    );
    processes.archiveMember.mockResolvedValue({
      stdout: binary,
      stderr: Buffer.alloc(0),
    });
    const network = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("unexpected network"));
    vi.stubGlobal("fetch", network);
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, {
      ...options(),
      release: installed.release,
    });
    expect(report.checks.find((item) => item.id === "kubo")?.status).toBe("ok");
    expect(network).not.toHaveBeenCalled();
    expect(processes.archiveMember).toHaveBeenCalledWith(
      "tar",
      [
        "-xOf",
        join(stateDir, "kubo-cache", installed.release.filename),
        `kubo/${process.platform === "win32" ? "ipfs.exe" : "ipfs"}`,
      ],
      expect.objectContaining({ encoding: "buffer" }),
    );
    expect(await snapshot()).toEqual(before);
  });
  it("rejects a self-asserted installed binary hash that disagrees with the verified official archive member", async () => {
    const installed = await installation(
      "0.43.3",
      Buffer.from("forged receipt and binary"),
      Buffer.from("official cached archive fixture"),
    );
    processes.archiveMember.mockResolvedValue({
      stdout: Buffer.from("verified official executable"),
      stderr: Buffer.alloc(0),
    });
    const before = await snapshot();
    await expect(inspectKubo(stateDir, installed.release)).rejects.toThrow(
      "does not match the verified official archive",
    );
    expect(await snapshot()).toEqual(before);
  });
  describe("damaged provenance cache", () => {
    let installed: Awaited<ReturnType<typeof installation>>;
    beforeEach(async () => {
      installed = await installation(
        "0.43.3",
        Buffer.from("official executable"),
        Buffer.from("official cached archive fixture"),
      );
      await writeFile(
        join(stateDir, "kubo-cache", installed.release.filename),
        "damaged cache",
      );
    });
    it("reports an invalid existing provenance cache explicitly without replacing or redownloading it", async () => {
      const before = await snapshot();
      const report = await doctorDevice(stateDir, env, {
        ...options(),
        release: installed.release,
      });
      expect(
        report.checks.find((item) => item.id === "kubo")?.message,
      ).toContain("cache checksum mismatch");
      expect(report.ready).toBe(false);
      expect(processes.archiveMember).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    });
  });
  it("selects verified latest compatible for an ordinary missing install before attempting its download", async () => {
    processes.privateFixtureAcl = true;
    state!.close();
    state = undefined;
    const version = "0.43.4+build.1",
      filename = assetName(version);
    const url = officialDownloadUrl(version, filename);
    const network = vi.fn<typeof fetch>().mockImplementation((input) =>
      urlOf(input).startsWith(
        "https://api.github.com/repos/ipfs/kubo/releases?",
      )
        ? Promise.resolve(
            Response.json([
              {
                tag_name: `v${version}`,
                draft: false,
                prerelease: false,
                assets: [
                  {
                    name: filename,
                    digest: `sha256:${"a".repeat(64)}`,
                    size: 12,
                    browser_download_url: url,
                  },
                ],
              },
            ]),
          )
        : Promise.reject(new Error("isolated download failure")),
    );
    vi.stubGlobal("fetch", network);
    await expect(kuboBinary(stateDir)).rejects.toThrow("archive transfer");
    expect(network.mock.calls.map((call) => urlOf(call[0]))).toEqual([
      "https://api.github.com/repos/ipfs/kubo/releases?per_page=100&page=1",
      url,
    ]);
    expect(processes.archiveMember).not.toHaveBeenCalled();
  });
  it("does not query latest releases or upgrade an existing installation merely to select an install target", async () => {
    processes.privateFixtureAcl = true;
    const installed = await installation(
      KUBO_VERSION,
      Buffer.from("protected legacy bytes"),
    );
    const network = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("unexpected network"));
    vi.stubGlobal("fetch", network);
    expect(await kuboBinary(stateDir)).toBe(installed.program);
    expect(network).not.toHaveBeenCalled();
    expect(processes.archiveMember).not.toHaveBeenCalled();
  });
  it("caches the same-version official archive and reuses identical existing bytes without reinstalling, executing or stopping a recorded running node", async () => {
    processes.privateFixtureAcl = true;
    const binary = Buffer.from("official existing executable"),
      archive = Buffer.from("official same-version archive");
    const installed = await installation("0.43.3", binary);
    const source = {
      ...installed.release,
      digest: createHash("sha256").update(archive).digest("hex"),
      size: archive.length,
    };
    const nodes = join(stateDir, "swarm-nodes", "a".repeat(64));
    await mkdir(nodes, { recursive: true, mode: 0o700 });
    await writeFile(
      join(nodes, "node.json"),
      JSON.stringify({ pid: process.pid }),
      { mode: 0o600 },
    );
    const programBefore = await lstat(installed.program),
      receiptPath = join(stateDir, "kubo-bin", "installation.json");
    const receiptBefore = await readFile(receiptPath);
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(archive));
    vi.stubGlobal("fetch", network);
    processes.archiveMember.mockResolvedValue({
      stdout: binary,
      stderr: Buffer.alloc(0),
    });
    expect(await verifyExistingKuboArchive(stateDir, source)).toBe(
      installed.program,
    );
    expect(await readFile(installed.program)).toEqual(binary);
    expect((await lstat(installed.program)).mtimeMs).toBe(
      programBefore.mtimeMs,
    );
    expect(await readFile(receiptPath)).toEqual(receiptBefore);
    expect(
      await readFile(join(stateDir, "kubo-cache", source.filename)),
    ).toEqual(archive);
    expect(network.mock.calls.map((call) => urlOf(call[0]))).toEqual([
      source.url,
    ]);
    expect(
      processes.executed.mock.calls.some(
        (call) => call[0] === installed.program,
      ),
    ).toBe(false);
    expect(await readdir(join(stateDir, "kubo-cache"))).toEqual([
      source.filename,
    ]);
  });
  it("retains the original executable and receipt when the downloaded official archive's executable differs", async () => {
    processes.privateFixtureAcl = true;
    const original = Buffer.from("different local executable"),
      archive = Buffer.from("official same-version archive");
    const installed = await installation("0.43.3", original);
    const source = {
      ...installed.release,
      digest: createHash("sha256").update(archive).digest("hex"),
      size: archive.length,
    };
    const receipt = await readFile(
      join(stateDir, "kubo-bin", "installation.json"),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response(archive)),
    );
    processes.archiveMember.mockResolvedValue({
      stdout: Buffer.from("official executable"),
      stderr: Buffer.alloc(0),
    });
    await expect(verifyExistingKuboArchive(stateDir, source)).rejects.toThrow(
      "does not match the verified official archive",
    );
    expect(await readFile(installed.program)).toEqual(original);
    expect(
      await readFile(join(stateDir, "kubo-bin", "installation.json")),
    ).toEqual(receipt);
    expect(
      processes.executed.mock.calls.some(
        (call) => call[0] === installed.program,
      ),
    ).toBe(false);
  });
  it("never commits a partial or checksum-invalid verification download as cache", async () => {
    processes.privateFixtureAcl = true;
    const installed = await installation(
      "0.43.3",
      Buffer.from("existing executable"),
    );
    const source = {
      ...installed.release,
      digest: createHash("sha256").update("trusted archive").digest("hex"),
      size: 12,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response("wrong bytes!")),
    );
    await expect(verifyExistingKuboArchive(stateDir, source)).rejects.toThrow(
      "checksum mismatch",
    );
    expect(await readdir(join(stateDir, "kubo-cache"))).toEqual([]);
    expect(processes.archiveMember).not.toHaveBeenCalled();
  });
  it("cancels a verification download without replacing the program or retaining a partial valid cache", async () => {
    processes.privateFixtureAcl = true;
    const binary = Buffer.from("existing executable"),
      installed = await installation("0.43.3", binary);
    const source = {
      ...installed.release,
      digest: createHash("sha256").update("trusted archive").digest("hex"),
      size: 15,
    };
    const controller = new AbortController(),
      cancelled = new Error("verification cancelled");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation((_url, init) =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(stream) {
                init?.signal?.addEventListener(
                  "abort",
                  () => {
                    stream.error(cancelled);
                  },
                  { once: true },
                );
                stream.enqueue(Buffer.from("part"));
                queueMicrotask(() => {
                  controller.abort(cancelled);
                });
              },
            }),
          ),
        ),
      ),
    );
    await expect(
      verifyExistingKuboArchive(stateDir, source, {
        signal: controller.signal,
      }),
    ).rejects.toBe(cancelled);
    expect(await readFile(installed.program)).toEqual(binary);
    expect(await readdir(join(stateDir, "kubo-cache"))).toEqual([]);
    expect(processes.archiveMember).not.toHaveBeenCalled();
  });
  it("recovers only its journaled interrupted verification stage and preserves unrelated cache content", async () => {
    processes.privateFixtureAcl = true;
    const binary = Buffer.from("existing executable"),
      archive = Buffer.from("official same-version archive");
    const installed = await installation("0.43.3", binary);
    const source = {
      ...installed.release,
      digest: createHash("sha256").update(archive).digest("hex"),
      size: archive.length,
    };
    const cache = join(stateDir, "kubo-cache"),
      stage = `verify-${randomUUID()}`;
    await mkdir(join(cache, stage), { recursive: true, mode: 0o700 });
    await writeFile(
      join(cache, stage, source.filename),
      "partial old download",
      { mode: 0o600 },
    );
    await writeFile(
      join(cache, "verification.json"),
      JSON.stringify({ stage }),
      { mode: 0o600 },
    );
    await writeFile(join(cache, "unrelated.txt"), "keep", { mode: 0o600 });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response(archive)),
    );
    processes.archiveMember.mockResolvedValue({
      stdout: binary,
      stderr: Buffer.alloc(0),
    });
    await verifyExistingKuboArchive(stateDir, source);
    expect(await readdir(cache)).toEqual(
      expect.arrayContaining([source.filename, "unrelated.txt"]),
    );
    expect(await readdir(cache)).not.toContain(stage);
    expect(await readdir(cache)).not.toContain("verification.json");
    expect(await readFile(join(cache, "unrelated.txt"), "utf8")).toBe("keep");
  });
  it("does not overwrite an unrecognized verification journal or start its archive download", async () => {
    processes.privateFixtureAcl = true;
    const installed = await installation(
      "0.43.3",
      Buffer.from("existing executable"),
    );
    const source = {
      ...installed.release,
      digest: createHash("sha256").update("official archive").digest("hex"),
      size: 16,
    };
    const cache = join(stateDir, "kubo-cache");
    await mkdir(cache, { mode: 0o700 });
    await writeFile(join(cache, "verification.json"), "null", { mode: 0o600 });
    const network = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("unexpected download"));
    vi.stubGlobal("fetch", network);
    await expect(verifyExistingKuboArchive(stateDir, source)).rejects.toThrow(
      "Unrecognized archive verification journal",
    );
    expect(await readFile(join(cache, "verification.json"), "utf8")).toBe(
      "null",
    );
    expect(network).not.toHaveBeenCalled();
  });
  it("accepts a verified stable build-metadata artifact when its runtime reports the equivalent core version", async () => {
    processes.privateFixtureAcl = true;
    processes.stagedVersion = "0.43.3";
    state!.close();
    state = undefined;
    const version = "0.43.3+build.1",
      filename = assetName(version),
      archive = Buffer.from("official archive");
    const source = {
      version,
      filename,
      digest: createHash("sha256").update(archive).digest("hex"),
      size: archive.length,
      url: officialDownloadUrl(version, filename),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response(archive)),
    );
    processes.archiveMember.mockImplementation(async (_file, args) => {
      const directory = join(args[3]!, "kubo");
      await mkdir(directory);
      await writeFile(
        join(directory, process.platform === "win32" ? "ipfs.exe" : "ipfs"),
        "official executable",
        { mode: 0o700 },
      );
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    });
    await kuboBinary(stateDir, { release: source });
    const receipt = JSON.parse(
      await readFile(join(stateDir, "kubo-bin", "installation.json"), "utf8"),
    ) as { version: string };
    expect(receipt.version).toBe(version);
  });
  it("reports malformed saved configuration and registry independently without exposing their values", async () => {
    state!.db
      .prepare("INSERT INTO config VALUES (?,?)")
      .run("doctor.scope", JSON.stringify("SECRET"));
    state!.db
      .prepare("INSERT INTO swarms VALUES (?,?)")
      .run("bad-secret-url", "bad alias");
    state!.close();
    state = undefined;
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "invalid",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("invalid");
    expect(JSON.stringify(report)).not.toMatch(/SECRET|bad-secret-url/);
    expect(await snapshot()).toEqual(before);
  });
  it("detects an unregistered default without removing registrations or changing configuration", async () => {
    state!.setConfig(
      "swarm.default",
      "https://example.com/v1/0123456789abcdef/abcdef0123456789",
    );
    state!.close();
    state = undefined;
    const before = await snapshot();
    const report = await doctorDevice(stateDir, env, options());
    expect(report.checks.find((item) => item.id === "state")?.status).toBe(
      "ok",
    );
    expect(
      report.checks.find((item) => item.id === "swarm-registry")?.status,
    ).toBe("invalid");
    expect(await snapshot()).toEqual(before);
  });
});
