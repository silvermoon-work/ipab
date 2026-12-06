import { describe, expect, it } from "vitest";
import {
  defineWebAppMethod,
  MAX_METHOD_RESPONSE_BYTES,
  MAX_METHOD_RESPONSE_NODES,
  PayloadLimitError,
} from "../src/index.js";
import {
  json,
  name,
  object,
  safeResourceDownloadPath,
} from "../src/protocol.js";

describe("bounded JSON", { tags: ["unit"] }, () => {
  it("accepts plain finite JSON and rejects unsafe values", () => {
    expect(json({ x: [null, true, 1, "text", {}] })).toEqual({
      x: [null, true, 1, "text", {}],
    });
    for (const value of [
      undefined,
      NaN,
      Infinity,
      () => 1,
      new Date(),
      Object.create(null) as unknown,
      JSON.parse('{"__proto__":1}') as unknown,
      { constructor: 1 },
      { prototype: 1 },
      { [Symbol("x")]: 1 },
      Object.assign([], { extra: 1 }),
      new (class extends Array<number> {})(),
      Object.defineProperty([1], "0", {
        get() {
          throw new Error("Must not invoke");
        },
      }),
      Array(1) as unknown,
      {
        get x() {
          throw new Error("Must not invoke");
        },
      },
      "x".repeat(65536),
      Array.from({ length: 4097 }, () => 1),
    ])
      expect(() => json(value)).toThrow();
    let nested: unknown = 1;
    for (let i = 0; i < 18; ++i) nested = [nested];
    expect(() => json(nested)).toThrow("limit");
    for (const value of [null, [], true]) expect(() => object(value)).toThrow();
    expect(object({ a: 1 })).toEqual({ a: 1 });
    expect(name("greet.person-1")).toBe("greet.person-1");
    for (const value of ["", "x".repeat(65), "a b", 1])
      expect(() => name(value)).toThrow();
  });

  it("parses both boundaries around the explicitly registered method", async () => {
    const parse = (value: unknown): string => {
      if (typeof value !== "string") throw new Error("Expected string");
      return value.trim();
    };
    const method = defineWebAppMethod({
      request: { parse },
      response: { parse },
      handle: (input) => ` ${input}! `,
    });
    const tools = { signal: new AbortController().signal, emit: () => {} };
    expect(await method.invoke(" hello ", tools)).toBe("hello!");
    await expect(method.invoke(1, tools)).rejects.toThrow("Expected string");
    const bad = defineWebAppMethod({
      request: { parse },
      response: { parse },
      handle: () => 1 as unknown as string,
    });
    await expect(bad.invoke("x", tools)).rejects.toThrow("Expected string");
  });

  it("supports custom response limits, PayloadLimitError kinds, and safe download paths", () => {
    const big = "a".repeat(128 * 1024);
    expect(() => json(big)).toThrow(PayloadLimitError);
    expect(json(big, { maxBytes: 256 * 1024 })).toBe(big);

    const manyNodes = Array.from({ length: 5000 }, () => 1);
    expect(() => json(manyNodes)).toThrow(PayloadLimitError);
    expect(
      json(manyNodes, { maxBytes: 256 * 1024, maxNodes: 8192 }),
    ).toHaveLength(5000);

    const passthrough = (value: unknown): string => String(value);
    expect(() =>
      defineWebAppMethod({
        request: { parse: passthrough },
        response: { parse: passthrough },
        maxResponseBytes: 0,
        handle: (input) => input,
      }),
    ).toThrow(/maxResponseBytes/);
    expect(() =>
      defineWebAppMethod({
        request: { parse: passthrough },
        response: { parse: passthrough },
        maxResponseBytes: MAX_METHOD_RESPONSE_BYTES + 1,
        handle: (input) => input,
      }),
    ).toThrow(/maxResponseBytes/);
    expect(() =>
      defineWebAppMethod({
        request: { parse: passthrough },
        response: { parse: passthrough },
        maxResponseNodes: MAX_METHOD_RESPONSE_NODES + 1,
        handle: (input) => input,
      }),
    ).toThrow(/maxResponseNodes/);

    expect(safeResourceDownloadPath("/resources/export.html")).toBe(
      "/resources/export.html",
    );
    expect(
      safeResourceDownloadPath(
        "/resources/bundle/assets/my%20diagram.svg?rev=2",
      ),
    ).toBe("/resources/bundle/assets/my%20diagram.svg?rev=2");
    for (const invalid of [
      "/frame/index.html",
      "https://evil.example/resources/a.html",
      "/resources/",
      "/resources/../secret",
      "/resources/a\\b",
      "/resources/a\nb",
      "/resources/%E0%A4%A",
    ]) {
      expect(() => safeResourceDownloadPath(invalid)).toThrow(
        "Invalid resource download path",
      );
    }
  });
});
