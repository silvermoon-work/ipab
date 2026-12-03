import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "vitest";

const appSource = readFileSync(
  new URL("../fixtures/app/resources/app.cjs", import.meta.url),
  "utf8",
);
const payload = readFileSync(
  new URL("../fixtures/content/input.json", import.meta.url),
  "utf8",
);

describe("calculator's mocked runtime contract", { tags: ["mock"] }, () => {
  test("reads actual IPC entry bytes, calculates and submits the derived Bundle", async () => {
    const calls: unknown[] = [];
    const output: unknown[] = [];
    const process = {
      argv: ["node", "app.cjs", "input-cid", "--no-open"],
      exitCode: 0,
    };
    const ipab = {
      inspectBundle(cid: string) {
        calls.push(["inspect", cid]);
        return Promise.resolve({ entry: "input.json" });
      },
      readFile(cid: string, path: string) {
        calls.push(["read", cid, path]);
        return Promise.resolve(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Buffer.from(payload));
              controller.close();
            },
          }),
        );
      },
      beginOpenSession(cid: string) {
        calls.push(["begin", cid]);
        return Promise.resolve();
      },
      deriveBundle(cid: string, replacements: Record<string, Uint8Array>) {
        calls.push([
          "derive",
          cid,
          Buffer.from(replacements["input.json"]!).toString(),
        ]);
        return Promise.resolve("derived-cid");
      },
      submitBundleResult(cid: string) {
        calls.push(["submit", cid]);
        return Promise.resolve();
      },
    };
    const execution: unknown = runInNewContext(appSource, {
      require: createRequire(import.meta.url),
      Buffer,
      process,
      ipab,
      console: {
        log(value: unknown) {
          output.push(value);
        },
        error(error: unknown) {
          throw error;
        },
      },
    });
    await execution;
    expect(process.exitCode).toBe(0);
    expect(calls).toEqual([
      ["inspect", "input-cid"],
      ["read", "input-cid", "input.json"],
      ["begin", "input-cid"],
      ["derive", "input-cid", payload],
      ["submit", "derived-cid"],
    ]);
    expect(output).toEqual([
      JSON.stringify({
        inputCid: "input-cid",
        message: "Swarm Node roundtrip — exact UTF-8",
        sum: 31,
        mode: "headless",
        browserOpened: false,
        argv: ["input-cid", "--no-open"],
        outputCid: "derived-cid",
      }),
    ]);
  });
  test("a changed payload fails with exit nine and never submits a result", async () => {
    const errors: unknown[] = [];
    let submitted = false;
    const process = { argv: ["node", "app.cjs", "input-cid"], exitCode: 0 };
    const execution: unknown = runInNewContext(appSource, {
      require: createRequire(import.meta.url),
      Buffer,
      process,
      ipab: {
        inspectBundle() {
          return Promise.resolve({ entry: "input.json" });
        },
        readFile() {
          return Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(Buffer.from(payload.trim()));
                controller.close();
              },
            }),
          );
        },
        submitBundleResult() {
          submitted = true;
          return Promise.resolve();
        },
      },
      console: {
        error(error: unknown) {
          errors.push(error);
        },
      },
    });
    await execution;
    expect(process.exitCode).toBe(9);
    expect(submitted).toBe(false);
    expect(errors).toHaveLength(1);
  });
});
