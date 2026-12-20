import { describe, expect, it } from "vitest";
import {
  buildEventsQuery,
  buildTargetQuery,
  formatRangeHeader,
  HostApiError,
  HostError,
  HostFailureError,
  isHostFailureError,
  isL1TransportUnavailableError,
  L1IpcError,
  MAX_ERROR_RESPONSE_BYTES,
  object,
  parseHostFailureEnvelope,
  pathConflictError,
  syntax,
} from "../src/index.js";

describe(
  "host-error, host-api, host-failure, and l1-ipc-wire",
  { tags: ["unit"] },
  () => {
    it("constructs HostError, pathConflictError, syntax, and validates object()", () => {
      const base = new HostError("boom");
      expect(base.name).toBe("HostError");
      expect(base.exitCode).toBe(1);
      expect(base.code).toBe("OPERATION_FAILED");
      expect(base.phase).toBe("state");

      const single = pathConflictError("conflict", {
        path: "/a",
        expectedCid: "bafy1",
        actualCid: "bafy2",
        oursCid: "bafy3",
        headCid: "bafyH",
        seq: 7,
      });
      expect(single.exitCode).toBe(3);
      expect(single.code).toBe("PATH_CONFLICT");
      expect(single.details).toMatchObject({
        path: "/a",
        expectedCid: "bafy1",
        actualCid: "bafy2",
        oursCid: "bafy3",
        headCid: "bafyH",
        seq: 7,
      });

      const multi = pathConflictError("multi", {
        path: "/a",
        expectedCid: null,
        actualCid: "bafy2",
        conflicts: [
          {
            path: "/b",
            expectedCid: null,
            actualCid: "bafy9",
            baseCid: null,
            oursCid: null,
            theirsCid: "bafy9",
          },
        ],
      });
      expect(
        (multi.details as { conflicts: { path: string }[] }).conflicts[0]!.path,
      ).toBe("/b");

      expect(() => syntax("Bad flag.")).toThrow("Bad flag. Run ipab --help.");
      expect(() =>
        syntax("Bad flag. Run 'ipab fs --help' for details."),
      ).toThrow("Bad flag. Run 'ipab fs --help' for details.");

      expect(object({ ok: true }, "payload")).toEqual({ ok: true });
      expect(() => object(null, "payload")).toThrow(/Invalid payload/);
      expect(() => object([], "payload")).toThrow(/Invalid payload/);
      expect(() => object("x", "payload")).toThrow(/Invalid payload/);
    });

    it("constructs HostApiError and L1IpcError with defaults and details", () => {
      const apiErr = new HostApiError("ERR", "msg");
      expect(apiErr.name).toBe("HostApiError");
      expect(apiErr.statusCode).toBe(500);
      expect(apiErr.details).toBeUndefined();

      const apiErr2 = new HostApiError("ERR2", "msg2", 409, { k: 1 });
      expect(apiErr2.statusCode).toBe(409);
      expect(apiErr2.details).toEqual({ k: 1 });

      const ipcErr = new L1IpcError("IPC", "failed");
      expect(ipcErr.name).toBe("L1IpcError");
      expect(ipcErr.statusCode).toBe(500);
      expect(ipcErr.details).toBeUndefined();
    });

    it("validates and parses ABI §8 HostFailureError envelopes across all detail kinds", () => {
      const validCases: Array<{
        code: string;
        status: number;
        detail: unknown;
        headers?: Record<string, string | string[]>;
      }> = [
        { code: "protocol.invalidRequest", status: 400, detail: null },
        {
          code: "protocol.invalidRequest",
          status: 400,
          detail: { kind: "field", pointer: "/x" },
        },
        {
          code: "content.headConflict",
          status: 409,
          detail: { kind: "head", actual: "bafyH" },
        },
        {
          code: "content.pathConflict",
          status: 409,
          detail: { kind: "path", index: 0, actual: null },
        },
        {
          code: "content.pathConflict",
          status: 409,
          detail: { kind: "path", index: 2, actual: "bafyP" },
        },
        {
          code: "content.incomplete",
          status: 409,
          detail: { kind: "missing", cids: ["bafy1", "bafy2"] },
        },
        {
          code: "events.invalidCursor",
          status: 409,
          detail: { kind: "cursor", earliest: "b:1", current: "b:9" },
        },
        {
          code: "trust.epochConflict",
          status: 409,
          detail: { kind: "authority", generation: "1", epoch: "2" },
        },
        {
          code: "protocol.wrongMethod",
          status: 405,
          detail: null,
          headers: { allow: ["GET", "POST"] },
        },
        {
          code: "content.unsatisfiedRange",
          status: 416,
          detail: null,
          headers: { "content-range": "bytes */10" },
        },
      ];

      for (const tc of validCases) {
        const body = Buffer.from(
          JSON.stringify({
            error: { code: tc.code, message: "m", detail: tc.detail },
          }),
          "utf8",
        );
        const parsed = parseHostFailureEnvelope(
          body,
          tc.status,
          tc.headers ?? {},
        );
        expect(parsed).toBeInstanceOf(HostFailureError);
        expect(parsed?.code).toBe(tc.code);
        expect(parsed?.httpStatus).toBe(tc.status);
        expect(parsed?.detail).toEqual(tc.detail);
        expect(isHostFailureError(parsed)).toBe(true);
      }

      // Headers formatting
      const withArr = parseHostFailureEnvelope(
        Buffer.from(
          JSON.stringify({
            error: { code: "protocol.wrongMethod", message: "m", detail: null },
          }),
        ),
        405,
        {
          allow: ["GET", "POST"] as unknown as string,
          "content-range": "bytes */0",
        },
      );
      expect(withArr?.allow).toBe("GET, POST");
      expect(withArr?.contentRange).toBe("bytes */0");

      // Duck-typed KernelApiError-like Error is recognized by isHostFailureError
      const duck = Object.assign(new Error("duck"), {
        code: "content.notFound",
        httpStatus: 404,
        detail: null,
      });
      expect(isHostFailureError(duck)).toBe(true);
      expect(isHostFailureError(new Error("plain"))).toBe(false);
      expect(isHostFailureError("not-error")).toBe(false);

      // Invalid envelopes return null
      const invalidBodies: Array<[Buffer, number]> = [
        [Buffer.alloc(MAX_ERROR_RESPONSE_BYTES + 1, 0x20), 400],
        [Buffer.from([0xff, 0xfe]), 400],
        [Buffer.from("{not-json"), 400],
        [Buffer.from(JSON.stringify({ error: {}, extra: 1 })), 400],
        [
          Buffer.from(JSON.stringify({ error: { code: "content.notFound" } })),
          404,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: { code: "unknown.code", message: "m", detail: null },
            }),
          ),
          400,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: { code: "content.notFound", message: "m", detail: null },
            }),
          ),
          500,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: {
                code: "protocol.invalidRequest",
                message: "m",
                detail: "bad",
              },
            }),
          ),
          400,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: {
                code: "protocol.invalidRequest",
                message: "m",
                detail: { kind: "field", pointer: 123 },
              },
            }),
          ),
          400,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: {
                code: "content.headConflict",
                message: "m",
                detail: { kind: "head", actual: 1 },
              },
            }),
          ),
          409,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: {
                code: "content.pathConflict",
                message: "m",
                detail: { kind: "path", index: -1, actual: null },
              },
            }),
          ),
          409,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: {
                code: "content.incomplete",
                message: "m",
                detail: { kind: "missing", cids: [1] },
              },
            }),
          ),
          409,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: {
                code: "events.invalidCursor",
                message: "m",
                detail: { kind: "cursor", earliest: "a" },
              },
            }),
          ),
          409,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: {
                code: "trust.epochConflict",
                message: "m",
                detail: { kind: "authority", generation: "1" },
              },
            }),
          ),
          409,
        ],
        [
          Buffer.from(
            JSON.stringify({
              error: {
                code: "protocol.invalidRequest",
                message: "m",
                detail: { kind: "unknown" },
              },
            }),
          ),
          400,
        ],
      ];
      for (const [buf, status] of invalidBodies) {
        expect(parseHostFailureEnvelope(buf, status, {})).toBeNull();
      }
    });

    it("checks transport unavailable errors and formats range/target/events queries", () => {
      expect(isL1TransportUnavailableError(new L1IpcError("E", "m", 500))).toBe(
        false,
      );
      expect(isL1TransportUnavailableError(null)).toBe(false);
      expect(isL1TransportUnavailableError({ code: "ENOENT" })).toBe(true);
      expect(isL1TransportUnavailableError({ code: "ECONNREFUSED" })).toBe(
        true,
      );
      expect(
        isL1TransportUnavailableError({ cause: { code: "ECONNREFUSED" } }),
      ).toBe(true);
      const selfRef: Record<string, unknown> = { code: "OTHER" };
      selfRef.cause = selfRef;
      expect(isL1TransportUnavailableError(selfRef)).toBe(false);

      expect(formatRangeHeader("bytes=0-1")).toBe("bytes=0-1");
      expect(formatRangeHeader({ suffix: 10 })).toBe("bytes=-10");
      expect(formatRangeHeader({ start: 0, end: 9 })).toBe("bytes=0-9");
      expect(formatRangeHeader({ start: 5n })).toBe("bytes=5-");

      expect(buildTargetQuery({ root: null, path: "/a+b" })).toBe(
        "root=head&path=%2Fa%2Bb",
      );
      expect(buildTargetQuery({ root: "bafy1", path: "/x" })).toBe(
        "root=bafy1&path=%2Fx",
      );

      expect(buildEventsQuery(["content.headChanged"], ["*"])).toBe(
        "topics=content.headChanged&sessions=*",
      );
      expect(() => buildEventsQuery([], ["*"])).toThrow(/topics filter/);
      expect(() => buildEventsQuery(["*"], [])).toThrow(/sessions filter/);
      expect(() => buildEventsQuery(["bad,topic"], ["*"])).toThrow(
        /Invalid topics/,
      );
      expect(() => buildEventsQuery(["*"], ["bad&sess"])).toThrow(
        /Invalid sessions/,
      );
    });
  },
);
