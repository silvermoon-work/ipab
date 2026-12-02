import { describe, expect, test, vi } from "vitest";
import { prepareCase } from "../src/server/prepare.js";
import type { TestCase } from "@ipab/testlab/case";

export const testcase = (): TestCase => ({
  version: 1,
  title: "Native shell case",
  topology: {
    clients: ["a", "b", "unused"],
    networks: { lan: { clients: ["a", "b"] }, overlay: { clients: ["b"] } },
  },
  assertions: "assertions.mjs",
  steps: [
    {
      id: "remember",
      client: "a",
      run: "x=one\nprintf '%s' \"$x\"",
      expected: "Keep the native variable.",
      assert: ["same"],
    },
    {
      id: "handoff",
      copy: {
        fromClient: "a",
        source: "/home/lab/a",
        toClient: "b",
        destination: "/home/lab/b",
      },
      expected: "Explicit file handoff.",
      assert: ["same"],
    },
  ],
});

describe("read-only case preparation", { tags: ["unit"] }, () => {
  const context = (bytes: Uint8Array) => ({
    signal: new AbortController().signal,
    readFile: vi.fn(() =>
      Promise.resolve(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      ),
    ),
  });

  test("reads only the referenced source as inert text, without importing exports", async () => {
    const source =
      "throw new Error('never import');\n// <script>unsafe()</script>";
    const input = context(new TextEncoder().encode(source));
    expect(await prepareCase(testcase(), input)).toEqual({
      testcase: testcase(),
      assertionSource: source,
    });
    expect(input.readFile.mock.calls).toEqual([["assertions.mjs"]]);
  });

  test("rejects semantic errors before reading any resource", async () => {
    const value = testcase();
    value.steps.push(value.steps[0]!);
    const input = context(new Uint8Array());
    await expect(prepareCase(value, input)).rejects.toThrow("Duplicate step");
    expect(input.readFile).not.toHaveBeenCalled();
  });

  test("reports missing, invalid UTF-8 and oversized source instead of hiding it", async () => {
    await expect(
      prepareCase(testcase(), {
        signal: new AbortController().signal,
        readFile: () => Promise.reject(new Error("Missing assertions.mjs")),
      }),
    ).rejects.toThrow("Missing assertions");
    await expect(
      prepareCase(testcase(), context(new Uint8Array([0xff]))),
    ).rejects.toThrow();
    await expect(
      prepareCase(testcase(), context(new Uint8Array(256 * 1024 + 1))),
    ).rejects.toThrow("256 KiB");
  });

  test("honors cancellation before reading code", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Cancelled"));
    const input = { ...context(new Uint8Array()), signal: controller.signal };
    await expect(prepareCase(testcase(), input)).rejects.toThrow("Cancelled");
    expect(input.readFile).not.toHaveBeenCalled();
  });
});
