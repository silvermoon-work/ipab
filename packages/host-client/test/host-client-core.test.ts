import { describe, expect, it } from "vitest";
import {
  buildEventsQuery,
  buildTargetQuery,
  formatRangeHeader,
  HostApiError,
  HostError,
  HostFailureError,
  HostProtocolError,
  isHostFailureError,
  isL1TransportUnavailableError,
  L1IpcError,
  MAX_ERROR_RESPONSE_BYTES,
  MAX_EVENT_FILTER_ENTRIES,
  object,
  parseHostFailureEnvelope,
  parseStrictJson,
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
      expect(MAX_EVENT_FILTER_ENTRIES).toBe(128);

      // ABI §6 event filter count boundaries: 64, 65, 128 allowed; 129 rejected
      for (const count of [64, 65, 128]) {
        const topics = Array.from(
          { length: count },
          (_, idx) => `t${String(idx)}`,
        );
        const sessions = Array.from(
          { length: count },
          (_, idx) => `s${String(idx)}`,
        );
        const q = buildEventsQuery(topics, sessions);
        expect(q).toBe(
          `topics=${topics.join(",")}&sessions=${sessions.join(",")}`,
        );
      }
      const topics129 = Array.from(
        { length: 129 },
        (_, idx) => `t${String(idx)}`,
      );
      const sessions129 = Array.from(
        { length: 129 },
        (_, idx) => `s${String(idx)}`,
      );
      expect(() => buildEventsQuery(topics129, ["*"])).toThrow(
        /topics filter must contain 1\.\.=128 entries/,
      );
      expect(() => buildEventsQuery(["*"], sessions129)).toThrow(
        /sessions filter must contain 1\.\.=128 entries/,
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

    it("enforces 16 KiB error response limit and strict JSON duplicate-key rejection", () => {
      expect(MAX_ERROR_RESPONSE_BYTES).toBe(16_384);

      // Valid strict JSON exercising nested objects, arrays, escapes, numbers, booleans, null
      expect(
        parseStrictJson(
          '{"a":1,"b":-2.5,"c":[true,false,null,{},[]],"d":"he\\"llo\\n"}',
        ),
      ).toEqual({
        a: 1,
        b: -2.5,
        c: [true, false, null, {}, []],
        d: 'he"llo\n',
      });

      // Exact 16 KiB (16,384 bytes) ABI failure envelope succeeds
      const prefix = '{"error":{"code":"protocol.invalidRequest","message":"';
      const suffix = '","detail":null}}';
      const padLen = MAX_ERROR_RESPONSE_BYTES - prefix.length - suffix.length;
      const exact16KiB = Buffer.from(
        `${prefix}${"a".repeat(padLen)}${suffix}`,
        "utf8",
      );
      expect(exact16KiB.byteLength).toBe(16_384);
      const parsed16KiB = parseHostFailureEnvelope(exact16KiB, 400, {});
      expect(parsed16KiB).toBeInstanceOf(HostFailureError);
      expect(parsed16KiB?.code).toBe("protocol.invalidRequest");

      // 16 KiB + 1 byte and 17 KiB rejected with HostProtocolError / null envelope
      const over16KiB = Buffer.from(
        `${prefix}${"a".repeat(padLen + 1)}${suffix}`,
        "utf8",
      );
      expect(over16KiB.byteLength).toBe(16_385);
      expect(() => parseStrictJson(over16KiB)).toThrow(HostProtocolError);
      expect(parseHostFailureEnvelope(over16KiB, 400, {})).toBeNull();

      const over17KiB = Buffer.from(
        `${prefix}${"a".repeat(17 * 1024)}${suffix}`,
        "utf8",
      );
      expect(over17KiB.byteLength).toBeGreaterThan(17 * 1024);
      expect(() => parseStrictJson(over17KiB)).toThrow(HostProtocolError);
      expect(parseHostFailureEnvelope(over17KiB, 400, {})).toBeNull();

      // Duplicate object keys rejected as HostProtocolError and never accepted as HostFailureError
      expect(() => parseStrictJson('{"message":"a","message":"b"}')).toThrow(
        HostProtocolError,
      );
      const dupKeyFailure = Buffer.from(
        '{"error":{"code":"content.notFound","message":"a","message":"b","detail":null}}',
        "utf8",
      );
      expect(() => parseStrictJson(dupKeyFailure)).toThrow(HostProtocolError);
      expect(parseHostFailureEnvelope(dupKeyFailure, 404, {})).toBeNull();

      // UTF-8 BOM, lone surrogates, unsafe integers, and syntax errors rejected as HostProtocolError
      const bomPayload = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(
          '{"error":{"code":"content.notFound","message":"m","detail":null}}',
          "utf8",
        ),
      ]);
      expect(() => parseStrictJson(bomPayload)).toThrow(HostProtocolError);
      expect(parseHostFailureEnvelope(bomPayload, 404, {})).toBeNull();

      const badInputs = [
        "",
        '"unterminated',
        '{"k":"\\uD800"}',
        "{1:2}",
        '{"a" 1}',
        '{"a":1 "b":2}',
        '{"a":1',
        "[1 2]",
        "[1",
        "9007199254740993",
        "1e999",
        "{} trailing",
        "tru",
      ];
      for (const bad of badInputs) {
        expect(() => parseStrictJson(bad), `should reject: ${bad}`).toThrow(
          HostProtocolError,
        );
      }
      const protoErr = new HostProtocolError("bad", 400);
      expect(protoErr.name).toBe("HostProtocolError");
      expect(protoErr.httpStatus).toBe(400);
    });
  },
);
