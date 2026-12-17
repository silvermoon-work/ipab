import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  mkdir,
  readFile,
  writeFile,
  rmdir,
  unlink,
  access,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  ExecutionLogs,
  LOG_PAGE_MAX_BYTES,
  logFiles,
  readRedactedLogPage,
  redactSensitiveText,
  removeLogs,
} from "../src/logs.js";
import { State } from "../src/state.js";
import { removeHistory } from "../src/history.js";
import { fixture, record } from "./helpers.js";
import { appSchemaCid } from "../src/space.js";

let work: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  work = await fixture();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await work.cleanup();
});

it(
  "forwards large binary streams with backpressure without ending the destination",
  { tags: ["release-e2e"] },
  async () => {
    const logs = await ExecutionLogs.create(work.stateDir, "binary");
    const input = Buffer.alloc(1024 * 1024, 255);
    const chunks: Buffer[] = [];
    const destination = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, done) {
        chunks.push(Buffer.from(chunk));
        setImmediate(done);
      },
    });
    await logs.forward(
      Readable.from([input, Buffer.from([0, 1])]),
      destination,
      "stdout",
    );
    await logs.close();
    expect(Buffer.concat(chunks)).toEqual(
      Buffer.concat([input, Buffer.from([0, 1])]),
    );
    expect(
      await readFile(join(work.stateDir, "logs", "binary", "stdout.log")),
    ).toEqual(Buffer.concat(chunks));
    expect(destination.writableEnded).toBe(false);
    await removeLogs(work.stateDir, "binary");
    await removeLogs(work.stateDir, "binary");
  },
);

it(
  "surfaces forwarding errors and invalid output instead of reporting complete recording",
  { tags: ["release-e2e"] },
  async () => {
    const logs = await ExecutionLogs.create(work.stateDir, "failed");
    const destination = new Writable({
      write(_chunk, _encoding, done) {
        done(new Error("broken pipe"));
      },
    });
    destination.on("error", () => {});
    await expect(
      logs.forward(Readable.from([Buffer.from("x")]), destination, "stderr"),
    ).rejects.toThrow("broken pipe");
    await expect(
      logs.forward(Readable.from(["invalid"]), destination, "stdout"),
    ).rejects.toThrow("Invalid execution output");
    await logs.close();
  },
);

it(
  "treats manually removed files as absent and deletes logs with unretained history",
  { tags: ["release-e2e"] },
  async () => {
    const state = new State(work.stateDir);
    try {
      const logs = await ExecutionLogs.create(work.stateDir, "unretained");
      await logs.close();
      await unlink(join(work.stateDir, "logs", "unretained", "stdout.log"));
      state.saveRun(
        record("unretained", appSchemaCid.toString(), { log: "complete" }),
      );
      expect(await logFiles(work.stateDir, "unretained")).toEqual({
        stdout: null,
        stderr: join(work.stateDir, "logs", "unretained", "stderr.log"),
      });
      await removeHistory(state, ["unretained"], () => {
        throw new Error("must not access Store");
      });
      expect(state.runs()).toEqual([]);
      await expect(
        access(join(work.stateDir, "logs", "unretained")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      state.close();
    }
  },
);

it(
  "failed log deletion preserves history for retry and never deletes unexpected files",
  { tags: ["release-e2e"] },
  async () => {
    const state = new State(work.stateDir);
    try {
      const logs = await ExecutionLogs.create(work.stateDir, "retry");
      await logs.close();
      const extra = join(work.stateDir, "logs", "retry", "foreign.txt");
      await writeFile(extra, "keep");
      state.saveRun(
        record("retry", appSchemaCid.toString(), { log: "complete" }),
      );
      await expect(removeHistory(state, ["retry"])).rejects.toThrow(
        "History removal incomplete",
      );
      expect(state.run("retry").log).toBe("complete");
      expect((await readFile(extra)).toString()).toBe("keep");
      await unlink(extra);
      await removeHistory(state, ["retry"]);
      expect(state.runs()).toEqual([]);
    } finally {
      state.close();
    }
  },
);

it(
  "rejects invalid paths and directory/file substitutions without deleting them",
  { tags: ["release-e2e"] },
  async () => {
    await mkdir(join(work.stateDir, "logs"), { recursive: true });
    await expect(logFiles(work.stateDir, "../escape")).rejects.toThrow(
      "Invalid execution log identity",
    );
    await writeFile(join(work.stateDir, "logs", "not-directory"), "");
    await expect(logFiles(work.stateDir, "not-directory")).rejects.toThrow(
      "Invalid execution log directory",
    );
    await mkdir(join(work.stateDir, "logs", "bad-file"));
    await mkdir(join(work.stateDir, "logs", "bad-file", "stdout.log"));
    await expect(removeLogs(work.stateDir, "bad-file")).rejects.toThrow(
      "Invalid execution log file",
    );
    await rmdir(join(work.stateDir, "logs", "bad-file", "stdout.log"));
    await expect(
      ExecutionLogs.create(work.stateDir, "bad-file"),
    ).rejects.toMatchObject({ code: "EEXIST" });
    await expect(logFiles(work.stateDir, "missing")).resolves.toEqual({
      stdout: null,
      stderr: null,
    });

    // Short secrets (<4 chars) are ignored and 3-byte UTF-8 characters split cleanly
    const logs = await ExecutionLogs.create(work.stateDir, "utf8-short-sec");
    const dest = new Writable({
      write(_chunk, _enc, done) {
        done();
      },
    });
    await logs.forward(
      Readable.from([Buffer.from("prefix-中文-REAL-SECRET-TOKEN\n", "utf8")]),
      dest,
      "stdout",
    );
    await logs.close();
    const files = await logFiles(work.stateDir, "utf8-short-sec");
    expect(files.stdout).toBeTruthy();
  },
);

it(
  "bounds managed log enqueue size and applies source pause/resume backpressure",
  { tags: ["unit"] },
  async () => {
    const logs = await ExecutionLogs.create(work.stateDir, "bounded-enqueue", {
      maxBytesPerStream: 32,
      highWaterBytes: 16,
    });
    const source = new Readable({ read() {} });
    const pauseSpy = vi.spyOn(source, "pause");
    const resumeSpy = vi.spyOn(source, "resume");

    logs.enqueue("stdout", Buffer.from("0123456789abcdef"), source);
    logs.enqueue("stdout", Buffer.from("GHIJKLMNOPQRSTUV"), source);
    logs.enqueue("stdout", Buffer.from("OVERFLOW-IGNORED"), source);
    await logs.close();

    expect(pauseSpy).toHaveBeenCalled();
    expect(resumeSpy).toHaveBeenCalled();
    expect(logs.isTruncated("stdout")).toBe(true);
    expect(logs.failed).toBe(false);
    const written = await readFile(
      join(work.stateDir, "logs", "bounded-enqueue", "stdout.log"),
      "utf8",
    );
    expect(written).toBe("0123456789abcdefGHIJKLMNOPQRSTUV");
    expect(Buffer.byteLength(written, "utf8")).toBe(32);
  },
);

it(
  "preserves multi-byte UTF-8 Chinese and emoji characters across 16 KiB and narrow page boundaries without loss (ARCH-059)",
  { tags: ["unit"] },
  async () => {
    const runId = "utf8-boundary-lossless";
    const runDir = join(work.stateDir, "logs", runId);
    await mkdir(runDir, { recursive: true });

    // Place 3-byte Chinese chars and 4-byte emoji right across the 16 KiB boundary.
    const prefix = "A".repeat(LOG_PAGE_MAX_BYTES - 1);
    const largeBody = `${prefix}中文边界不丢字🚀第二页完整内容\n${"汉字测试🌟".repeat(60)}`;
    await writeFile(join(runDir, "stdout.log"), largeBody, "utf8");

    const paginateAll = async (
      stream: "stdout" | "stderr",
      limitBytes: number,
    ): Promise<string> => {
      let offset = 0;
      let combined = "";
      for (let pages = 0; pages < 500; pages++) {
        const page = await readRedactedLogPage(work.stateDir, runId, stream, {
          logEnabled: true,
          offsetBytes: offset,
          limitBytes,
        });
        expect(page.state).toBe("ok");
        combined += page.text;
        if (page.nextOffsetBytes === null) return combined;
        expect(page.nextOffsetBytes).toBeGreaterThan(offset);
        offset = page.nextOffsetBytes;
      }
      throw new Error("Pagination did not terminate");
    };

    expect(await paginateAll("stdout", LOG_PAGE_MAX_BYTES)).toBe(largeBody);

    // Also verify narrow page sizes (including smaller than a single 3/4-byte UTF-8 char).
    const compactBody = "a中文边界不丢字🚀第二页完整内容\n汉字测试🌟";
    await writeFile(join(runDir, "stderr.log"), compactBody, "utf8");
    for (const limitBytes of [16, 7, 2]) {
      expect(await paginateAll("stderr", limitBytes)).toBe(compactBody);
    }
  },
);

it(
  "redacts ultra-long sensitive lines in windowed log pages and covers runtime tokens and joinCode (ARCH-059)",
  { tags: ["unit"] },
  async () => {
    const runId = "long-sensitive-window";
    const runDir = join(work.stateDir, "logs", runId);
    await mkdir(runDir, { recursive: true });

    const longLine = `joinCode=${"z".repeat(2200)}`;
    const content = `before\n${longLine}\nafter x-ipab-embed-token: emb_secret_9999 ?viewGrant=vg_secret_8888&ok=1\n`;
    await writeFile(join(runDir, "stdout.log"), content, "utf8");

    let offset = 0;
    let combined = "";
    for (let i = 0; i < 10; i++) {
      const page = await readRedactedLogPage(work.stateDir, runId, "stdout", {
        logEnabled: true,
        offsetBytes: offset,
        limitBytes: 1500,
      });
      expect(page.state).toBe("ok");
      combined += page.text;
      if (page.nextOffsetBytes === null) break;
      offset = page.nextOffsetBytes;
    }
    expect(combined).toContain("[REDACTED_LONG_SENSITIVE_LINE]");
    expect(combined).not.toContain("zzzzzzzz");
    expect(combined).not.toContain("emb_secret_9999");
    expect(combined).not.toContain("vg_secret_8888");
    expect(combined).toContain("&ok=1");

    const single = redactSensitiveText(
      '{"joinCode":"jc_123456","daemonToken":"dt_123456","embedToken":"et_123456"} http://127.0.0.1:9999/ui/sessions/s1?token=bt_123456',
    );
    expect(single).not.toContain("jc_123456");
    expect(single).not.toContain("dt_123456");
    expect(single).not.toContain("et_123456");
    expect(single).not.toContain("bt_123456");
    expect(() => JSON.parse(single.split(" ")[0]!) as unknown).not.toThrow();
  },
);
