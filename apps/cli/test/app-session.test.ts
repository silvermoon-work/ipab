import { describe, expect, it } from "vitest";
import {
  buildAppSessionDeclaration,
  readAppSessionDeclaration,
  sessionResourcePath,
} from "../src/app-session.js";

function streamFromChunks(
  chunks: readonly (string | Uint8Array)[],
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          typeof chunk === "string" ? encoder.encode(chunk) : chunk,
        );
      }
      controller.close();
    },
  });
}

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
    const read = (value: string | Uint8Array) =>
      readAppSessionDeclaration({
        files: [sessionResourcePath],
        readFile: () => Promise.resolve(streamFromChunks([value])),
      });
    expect(await read('{"version":1,"singleton":true}\n')).toBe(true);
    expect(await read('{"version":1,"singleton":false}\n')).toBe(false);

    // Chunk splits for valid canonical declarations (including 1-byte chunks)
    expect(
      await readAppSessionDeclaration({
        files: [sessionResourcePath],
        readFile: () =>
          Promise.resolve(
            streamFromChunks(['{"version":1,', '"singleton":', "true}\n"]),
          ),
      }),
    ).toBe(true);
    expect(
      await readAppSessionDeclaration({
        files: [sessionResourcePath],
        readFile: () =>
          Promise.resolve(
            streamFromChunks(
              Array.from('{"version":1,"singleton":false}\n', (ch) => ch),
            ),
          ),
      }),
    ).toBe(false);

    // Malformed values: non-boolean, version mismatch, key order, extra keys,
    // missing/double/trailing bytes, CRLF, BOM, oversize — all must fail with
    // exact exitCode=1, code="APP_SESSION_INVALID", phase="validation".
    for (const value of [
      '{"singleton":true}',
      '{"version":1,"singleton":true}',
      '{"version":1,"singleton":"yes"}\n',
      '{"version":1,"singleton":1}\n',
      '{"version":1,"singleton":null}\n',
      '{"version":2,"singleton":true}\n',
      '{"singleton":true,"version":1}\n',
      '{"version":1,"singleton":true,"extra":0}\n',
      '{"version":1,"singleton":true}\n ',
      '{"version":1,"singleton":true}\n\n',
      '{"version":1,"singleton":false}\n ',
      '{"version":1,"singleton":true}\r\n',
      '\uFEFF{"version":1,"singleton":true}\n',
      "x".repeat(1025),
    ]) {
      await expect(read(value)).rejects.toMatchObject({
        exitCode: 1,
        code: "APP_SESSION_INVALID",
        phase: "validation",
      });
    }

    // Invalid bytes split across chunks
    await expect(
      readAppSessionDeclaration({
        files: [sessionResourcePath],
        readFile: () =>
          Promise.resolve(
            streamFromChunks(['{"version":1,"singleton":', '"yes"}\n']),
          ),
      }),
    ).rejects.toMatchObject({
      exitCode: 1,
      code: "APP_SESSION_INVALID",
      phase: "validation",
    });
    await expect(
      readAppSessionDeclaration({
        files: [sessionResourcePath],
        readFile: () =>
          Promise.resolve(
            streamFromChunks(['{"version":1,"singleton":true}\n', "extra"]),
          ),
      }),
    ).rejects.toMatchObject({
      exitCode: 1,
      code: "APP_SESSION_INVALID",
      phase: "validation",
    });

    // Absent declaration is valid (defaults to non-singleton)
    expect(
      await readAppSessionDeclaration({
        files: [],
        readFile: () => {
          throw new Error("unexpected");
        },
      }),
    ).toBe(false);

    // Descendant directory entries in lieu of a regular file are rejected
    for (const files of [
      [`${sessionResourcePath}/index`],
      [`${sessionResourcePath}/nested/child.json`],
    ]) {
      await expect(
        readAppSessionDeclaration({
          files,
          readFile: () => {
            throw new Error("unexpected");
          },
        }),
      ).rejects.toMatchObject({
        exitCode: 1,
        code: "APP_SESSION_INVALID",
        phase: "validation",
      });
    }

    // Storage errors and AbortSignal cancellations propagate untouched
    const storageError = new Error("storage block missing");
    await expect(
      readAppSessionDeclaration({
        files: [sessionResourcePath],
        readFile: () => Promise.reject(storageError),
      }),
    ).rejects.toBe(storageError);

    const controller = new AbortController();
    const cancelReason = new Error("cancelled read");
    controller.abort(cancelReason);
    await expect(
      readAppSessionDeclaration(
        {
          files: [sessionResourcePath],
          readFile: () =>
            Promise.resolve(
              streamFromChunks(['{"version":1,"singleton":true}\n']),
            ),
        },
        controller.signal,
      ),
    ).rejects.toBe(cancelReason);
  });
});
