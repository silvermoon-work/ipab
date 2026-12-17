import { describe, expect, it } from "vitest";
import {
  buildAppSessionDeclaration,
  readAppSessionDeclaration,
  sessionResourcePath,
} from "../src/app-session.js";

describe("App session declaration", { tags: ["unit"] }, () => {
  it("validates configuration and recognizes only canonical metadata independently of capabilities", async () => {
    expect(buildAppSessionDeclaration(undefined)).toBeUndefined();
    expect(buildAppSessionDeclaration({ singleton: true })).toBe(
      '{"version":1,"singleton":true}\n',
    );
    expect(buildAppSessionDeclaration({ singleton: false })).toBe(
      '{"version":1,"singleton":false}\n',
    );
    for (const value of [
      null,
      [],
      {},
      { singleton: "true" },
      { singleton: true, other: true },
    ]) {
      expect(() => buildAppSessionDeclaration(value)).toThrow(
        /boolean singleton/,
      );
    }
    const read = (value: string) =>
      readAppSessionDeclaration({
        files: [sessionResourcePath],
        readFile: () => Promise.resolve(new Response(value).body!),
      });
    expect(await read('{"version":1,"singleton":true}\n')).toBe(true);
    expect(await read('{"version":1,"singleton":false}\n')).toBe(false);
    for (const value of [
      '{"singleton":true}',
      '{"version":1,"singleton":true}',
      '{"version":2,"singleton":true}\n',
      '{"version":1,"singleton":true,"extra":0}\n',
      "x".repeat(1025),
    ]) {
      await expect(read(value)).rejects.toMatchObject({
        code: "APP_SESSION_INVALID",
      });
    }
    expect(
      await readAppSessionDeclaration({
        files: [],
        readFile: () => {
          throw new Error("unexpected");
        },
      }),
    ).toBe(false);
    await expect(
      readAppSessionDeclaration({
        files: [`${sessionResourcePath}/index`],
        readFile: () => {
          throw new Error("unexpected");
        },
      }),
    ).rejects.toMatchObject({ code: "APP_SESSION_INVALID" });
  });
});
