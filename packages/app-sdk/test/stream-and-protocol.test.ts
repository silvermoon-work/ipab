import { describe, expect, it, vi } from "vitest";
import {
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_CODE_MAX_CHARS,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  IpabAbiError,
  readBoundedStream,
} from "../src/index.js";
import {
  IPAB_CHANNEL_MAX_IN_FLIGHT,
  IPAB_CHANNEL_NAME_PATTERN,
  IPAB_CHANNEL_PRE_LISTENER_BUFFER,
  IPAB_SHUTDOWN_CODE_PATTERN,
  IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS,
  isChannelCloseFrame,
  isChannelMessageFrame,
  isIpabAbiErrorCode,
  isReservedIpabChannel,
  isShutdownCancelFrame,
  isShutdownRequestFrame,
  isShutdownRequestReason,
  isShutdownResponseFrame,
  isValidChannelName,
  sanitizeShutdownCode,
  sanitizeShutdownReason,
  validateChannelPayload,
} from "../src/protocol.js";

function streamFromChunks(
  chunks: readonly unknown[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index] as Uint8Array);
      index += 1;
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe("TC-04: readBoundedStream", { tags: ["unit"] }, () => {
  it("reads empty, single-chunk, and multi-chunk streams within and equal to maxBytes", async () => {
    expect(await readBoundedStream(streamFromChunks([]), 0)).toEqual(
      new Uint8Array(0),
    );
    expect(
      await readBoundedStream(streamFromChunks([new Uint8Array([1, 2])]), 10),
    ).toEqual(new Uint8Array([1, 2]));
    expect(
      await readBoundedStream(
        streamFromChunks([
          new Uint8Array(0),
          new Uint8Array([1, 2]),
          new Uint8Array([3, 4, 5]),
        ]),
        5,
      ),
    ).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
  });

  it("rejects and cancels the stream when total bytes exceed maxBytes", async () => {
    const onCancel = vi.fn();
    const stream = streamFromChunks(
      [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])],
      onCancel,
    );

    await expect(readBoundedStream(stream, 5)).rejects.toMatchObject({
      name: "IpabAbiError",
      code: "OPERATION_FAILED",
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("rejects invalid maxBytes and non-Uint8Array chunks", async () => {
    for (const badMax of [-1, 1.2, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        readBoundedStream(streamFromChunks([]), badMax),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_FAILED",
      });
    }

    const onCancel = vi.fn();
    const badStream = streamFromChunks(["not-bytes"], onCancel);
    await expect(readBoundedStream(badStream, 100)).rejects.toMatchObject({
      name: "IpabAbiError",
      code: "OPERATION_FAILED",
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(badStream.locked).toBe(false);
  });

  it("aborts cleanly when signal is already aborted or aborts mid-read", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("already stopped"));
    const cancelPre = vi.fn();
    const preStream = streamFromChunks([new Uint8Array([1])], cancelPre);

    await expect(
      readBoundedStream(preStream, 10, { signal: preAborted.signal }),
    ).rejects.toMatchObject({
      name: "IpabAbiError",
      code: "OPERATION_ABORTED",
    });
    expect(cancelPre).toHaveBeenCalledTimes(1);

    // Mid-stream abort while pull is pending
    const midAborted = new AbortController();
    const cancelMid = vi.fn();
    const hangingStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {
          // Intentionally unresolved until cancelled
        });
      },
      cancel() {
        cancelMid();
      },
    });

    const promise = readBoundedStream(hangingStream, 1024, {
      signal: midAborted.signal,
    });
    midAborted.abort(new Error("cancelled mid-read"));

    await expect(promise).rejects.toMatchObject({
      name: "IpabAbiError",
      code: "OPERATION_ABORTED",
    });
    expect(cancelMid).toHaveBeenCalledTimes(1);
    expect(hangingStream.locked).toBe(false);
  });
});

describe("TC-04: @ipab/app-sdk/protocol utilities", { tags: ["unit"] }, () => {
  it("exports expected channel protocol constants", () => {
    expect(IPAB_CHANNEL_MAX_IN_FLIGHT).toBe(64);
    expect(IPAB_CHANNEL_PRE_LISTENER_BUFFER).toBe(64);
    expect(IPAB_CHANNEL_NAME_PATTERN).toBeInstanceOf(RegExp);
  });

  it("validates channel names and reserved ipab.* prefix", () => {
    const valid = [
      "ipab.mcp",
      "ipab.test.echo",
      "ipab.sys.sessions",
      "acme.ext_1-beta",
      "a",
      `a${"b".repeat(63)}`,
    ];
    for (const name of valid) {
      expect(isValidChannelName(name)).toBe(true);
    }

    const invalid = [
      "",
      "Ipab.mcp",
      "1chan",
      "ipab mcp",
      "ipab/mcp",
      ".leading",
      `a${"b".repeat(64)}`,
    ];
    for (const name of invalid) {
      expect(isValidChannelName(name)).toBe(false);
    }

    expect(isReservedIpabChannel("ipab.mcp")).toBe(true);
    expect(isReservedIpabChannel("ipab.sys.daemon")).toBe(true);
    expect(isReservedIpabChannel("acme.channel")).toBe(false);
    expect(isReservedIpabChannel("ipab")).toBe(false);
  });

  it("validates IpabAbiErrorCode values", () => {
    for (const code of [
      "ABI_UNSUPPORTED",
      "CHANNEL_UNSUPPORTED",
      "CHANNEL_FORBIDDEN",
      "CHANNEL_ALREADY_OPEN",
      "CHANNEL_CLOSED",
      "CHANNEL_PAYLOAD_INVALID",
      "CHANNEL_BACKPRESSURE",
      "OPERATION_ABORTED",
      "OPERATION_FAILED",
    ]) {
      expect(isIpabAbiErrorCode(code)).toBe(true);
    }
    expect(isIpabAbiErrorCode("UNKNOWN_CODE")).toBe(false);
    expect(isIpabAbiErrorCode(123)).toBe(false);
  });

  it("validates JSON-RPC channel payloads and UTF-8 byte limits", () => {
    const shared = { tag: "ok" };
    const validPayload = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { a: shared, b: shared, list: [null, true, 42, "你好"] },
    };

    const validated = validateChannelPayload(validPayload);
    expect(validated.message).toBe(validPayload);
    expect(validated.byteLength).toBe(
      new TextEncoder().encode(JSON.stringify(validPayload)).byteLength,
    );

    // Multi-byte UTF-8 exact and +1 byte boundary
    const utf8Obj = { text: "中".repeat(4) }; // {"text":"中中中中"} = 11 + 12 = 23 bytes
    const exactBytes = new TextEncoder().encode(
      JSON.stringify(utf8Obj),
    ).byteLength;
    expect(exactBytes).toBe(23);
    expect(validateChannelPayload(utf8Obj, exactBytes).byteLength).toBe(23);
    expect(() => validateChannelPayload(utf8Obj, exactBytes - 1)).toThrowError(
      IpabAbiError,
    );
    try {
      validateChannelPayload(utf8Obj, exactBytes - 1);
    } catch (err) {
      expect((err as IpabAbiError).code).toBe("CHANNEL_PAYLOAD_INVALID");
    }

    // Invalid maxFrameBytes
    for (const badLimit of [
      0,
      -5,
      1.5,
      IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES + 1,
    ]) {
      expect(() => validateChannelPayload({}, badLimit)).toThrowError(
        IpabAbiError,
      );
    }

    // Reject non-plain objects and non-JSON values
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const sparse = new Array<number>(2);
    sparse[0] = 1;

    const withSymbolKey: Record<PropertyKey, unknown> = { a: 1 };
    withSymbolKey[Symbol("secret")] = 2;

    const invalidPayloads: unknown[] = [
      null,
      undefined,
      "string",
      42,
      [1, 2, 3],
      new Date(),
      { fn: () => undefined },
      { sym: Symbol("x") },
      { big: 1n },
      { undef: undefined },
      { nan: Number.NaN },
      { inf: Number.POSITIVE_INFINITY },
      { nested: new Map() },
      { sparse },
      withSymbolKey,
      circular,
    ];

    for (const payload of invalidPayloads) {
      try {
        validateChannelPayload(payload);
        expect.unreachable("Expected CHANNEL_PAYLOAD_INVALID");
      } catch (err) {
        expect(err).toBeInstanceOf(IpabAbiError);
        expect((err as IpabAbiError).code).toBe("CHANNEL_PAYLOAD_INVALID");
      }
    }
  });

  it("identifies channel.message and channel.close frames without misclassifying legacy frames", () => {
    const msgFrame = {
      version: 1,
      kind: "channel.message",
      channelId: "ch-1",
      payload: { jsonrpc: "2.0", method: "ping" },
    };
    const closeFrame = {
      version: 1,
      kind: "channel.close",
      channelId: "ch-1",
      reason: "normal",
    };
    const closeFrameNoReason = {
      version: 1,
      kind: "channel.close",
      channelId: "ch-2",
    };
    const legacyRequest = {
      version: 1,
      id: 1,
      operation: "get",
      args: {},
    };
    const legacyReply = {
      version: 1,
      id: 1,
      result: null,
    };

    expect(isChannelMessageFrame(msgFrame)).toBe(true);
    expect(isChannelCloseFrame(msgFrame)).toBe(false);

    expect(isChannelCloseFrame(closeFrame)).toBe(true);
    expect(isChannelCloseFrame(closeFrameNoReason)).toBe(true);
    expect(isChannelMessageFrame(closeFrame)).toBe(false);

    for (const nonChannel of [
      null,
      undefined,
      "frame",
      legacyRequest,
      legacyReply,
      { version: 2, kind: "channel.message", channelId: "ch-1", payload: {} },
      { version: 1, kind: "channel.message", channelId: "", payload: {} },
      { version: 1, kind: "channel.message", channelId: "ch-1", payload: [] },
      { version: 1, kind: "channel.close", channelId: "", reason: "bad" },
      { version: 1, kind: "channel.close", channelId: "ch-1", reason: 123 },
    ]) {
      expect(isChannelMessageFrame(nonChannel)).toBe(false);
      expect(isChannelCloseFrame(nonChannel)).toBe(false);
    }
  });
});

describe(
  "TC-01: shutdown negotiation protocol frames, guards, and sanitizers",
  { tags: ["unit"] },
  () => {
    it("exports authoritative shutdown boundary constants", () => {
      expect(IPAB_SHUTDOWN_REASON_MAX_CHARS).toBe(1024);
      expect(IPAB_SHUTDOWN_CODE_MAX_CHARS).toBe(64);
      expect(IPAB_SHUTDOWN_GRACE_MIN_MS).toBe(500);
      expect(IPAB_SHUTDOWN_GRACE_MAX_MS).toBe(30_000);
      expect(IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS).toBe(128);
      expect(IPAB_SHUTDOWN_CODE_PATTERN).toBeInstanceOf(RegExp);
    });

    it("accepts all valid ShutdownRequestFrame variants and rejects invalid samples", () => {
      const reasons = [
        "user_close",
        "idle_timeout",
        "daemon_shutdown",
        "embed_parent_cleanup",
        "host_cancel",
      ] as const;

      for (const reason of reasons) {
        expect(isShutdownRequestReason(reason)).toBe(true);
        const minGraceFrame = {
          version: 1,
          kind: "lifecycle.shutdown.request",
          requestId: "req-1",
          reason,
          graceMs: 500,
          requestedAt: "2026-12-14T00:00:00.000Z",
        };
        const maxGraceFrame = {
          version: 1,
          kind: "lifecycle.shutdown.request",
          requestId: "r".repeat(128),
          reason,
          graceMs: 30_000,
          requestedAt: "2026-12-14T00:00:00.000Z",
        };
        expect(isShutdownRequestFrame(minGraceFrame)).toBe(true);
        expect(isShutdownRequestFrame(maxGraceFrame)).toBe(true);
        expect(isShutdownCancelFrame(minGraceFrame)).toBe(false);
        expect(isShutdownResponseFrame(minGraceFrame)).toBe(false);
        expect(isChannelMessageFrame(minGraceFrame)).toBe(false);
        expect(isChannelCloseFrame(minGraceFrame)).toBe(false);
      }

      expect(isShutdownRequestReason("force_save")).toBe(false);
      expect(isShutdownRequestReason(42)).toBe(false);

      const base = {
        version: 1,
        kind: "lifecycle.shutdown.request",
        requestId: "req-1",
        reason: "user_close",
        graceMs: 5_000,
        requestedAt: "2026-12-14T00:00:00.000Z",
      };

      const invalidRequests: unknown[] = [
        null,
        undefined,
        "frame",
        [],
        new Date(),
        { ...base, version: 2 },
        { ...base, version: "1" },
        { ...base, kind: "lifecycle.shutdown.cancel" },
        { ...base, requestId: "" },
        { ...base, requestId: "   " },
        { ...base, requestId: "x".repeat(129) },
        { ...base, requestId: 123 },
        { ...base, reason: "force_save" },
        { ...base, reason: "" },
        { ...base, graceMs: 499 },
        { ...base, graceMs: 30_001 },
        { ...base, graceMs: Number.NaN },
        { ...base, graceMs: Number.POSITIVE_INFINITY },
        { ...base, graceMs: 1000.5 },
        { ...base, graceMs: -1 },
        { ...base, graceMs: "500" },
        { ...base, requestedAt: "" },
        { ...base, requestedAt: "   " },
        { ...base, requestedAt: 1700000000000 },
        { version: 1, id: 1, operation: "get", args: {} },
      ];

      for (const sample of invalidRequests) {
        expect(isShutdownRequestFrame(sample)).toBe(false);
      }
    });

    it("accepts valid ShutdownCancelFrame and rejects invalid samples", () => {
      const validFrames = [
        {
          version: 1,
          kind: "lifecycle.shutdown.cancel",
          requestId: "req-1",
        },
        {
          version: 1,
          kind: "lifecycle.shutdown.cancel",
          requestId: "a".repeat(128),
        },
      ];

      for (const frame of validFrames) {
        expect(isShutdownCancelFrame(frame)).toBe(true);
        expect(isShutdownRequestFrame(frame)).toBe(false);
        expect(isShutdownResponseFrame(frame)).toBe(false);
        expect(isChannelMessageFrame(frame)).toBe(false);
        expect(isChannelCloseFrame(frame)).toBe(false);
      }

      const invalidCancels: unknown[] = [
        null,
        undefined,
        [],
        { version: 2, kind: "lifecycle.shutdown.cancel", requestId: "req-1" },
        { version: 1, kind: "lifecycle.shutdown.request", requestId: "req-1" },
        { version: 1, kind: "lifecycle.shutdown.cancel", requestId: "" },
        { version: 1, kind: "lifecycle.shutdown.cancel", requestId: "   " },
        {
          version: 1,
          kind: "lifecycle.shutdown.cancel",
          requestId: "x".repeat(129),
        },
        { version: 1, kind: "lifecycle.shutdown.cancel", requestId: 42 },
      ];

      for (const sample of invalidCancels) {
        expect(isShutdownCancelFrame(sample)).toBe(false);
      }
    });

    it("accepts valid ShutdownResponseFrame and rejects invalid samples", () => {
      const validResponses = [
        {
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-1",
          decision: "accepted",
        },
        {
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-1",
          decision: "accepted",
          reason: "x".repeat(1024),
          code: "DRAFT_SUSPENDED.v1-ok",
        },
        {
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-1",
          decision: "rejected",
          reason: "Unsaved changes cannot be stashed.",
          code: "A".repeat(64),
        },
        {
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-1",
          decision: "unhandled",
        },
      ];

      for (const frame of validResponses) {
        expect(isShutdownResponseFrame(frame)).toBe(true);
        expect(isShutdownRequestFrame(frame)).toBe(false);
        expect(isShutdownCancelFrame(frame)).toBe(false);
        expect(isChannelMessageFrame(frame)).toBe(false);
        expect(isChannelCloseFrame(frame)).toBe(false);
      }

      const base = {
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-1",
        decision: "rejected",
      };

      const invalidResponses: unknown[] = [
        null,
        undefined,
        [],
        { ...base, version: 2 },
        { ...base, kind: "lifecycle.shutdown.request" },
        { ...base, requestId: "" },
        { ...base, requestId: "x".repeat(129) },
        { ...base, decision: "unknown" },
        { ...base, decision: 1 },
        { ...base, reason: 123 },
        { ...base, reason: "r".repeat(1025) },
        { ...base, code: 123 },
        { ...base, code: "" },
        { ...base, code: "BAD CODE!" },
        { ...base, code: "a/b" },
        { ...base, code: "中文_CODE" },
        { ...base, code: "c".repeat(65) },
      ];

      for (const sample of invalidResponses) {
        expect(isShutdownResponseFrame(sample)).toBe(false);
      }
    });

    it("sanitizes shutdown reason and code to strictly match protocol constraints", () => {
      const longReason = `  ${"a".repeat(1200)}  `;
      const sanitizedReason = sanitizeShutdownReason(longReason);
      expect(sanitizedReason).toBe("a".repeat(1024));
      expect(sanitizedReason?.length).toBe(IPAB_SHUTDOWN_REASON_MAX_CHARS);

      expect(sanitizeShutdownReason("  saved draft  ")).toBe("saved draft");
      expect(sanitizeShutdownReason("   ")).toBeUndefined();
      expect(sanitizeShutdownReason("")).toBeUndefined();
      expect(sanitizeShutdownReason(undefined)).toBeUndefined();
      expect(sanitizeShutdownReason(42)).toBeUndefined();

      const dirtyCode = `BAD CODE!/中文_${"x".repeat(80)}`;
      const sanitizedCode = sanitizeShutdownCode(dirtyCode);
      expect(sanitizedCode).toBe(`BADCODE_${"x".repeat(56)}`);
      expect(sanitizedCode?.length).toBe(IPAB_SHUTDOWN_CODE_MAX_CHARS);
      expect(IPAB_SHUTDOWN_CODE_PATTERN.test(sanitizedCode!)).toBe(true);

      expect(sanitizeShutdownCode("DRAFT_SUSPENDED.v1-ok")).toBe(
        "DRAFT_SUSPENDED.v1-ok",
      );
      expect(sanitizeShutdownCode("!!! / @@@")).toBeUndefined();
      expect(sanitizeShutdownCode("")).toBeUndefined();
      expect(sanitizeShutdownCode(undefined)).toBeUndefined();
      expect(sanitizeShutdownCode(123)).toBeUndefined();

      expect(
        isShutdownResponseFrame({
          version: 1,
          kind: "lifecycle.shutdown.response",
          requestId: "req-sanitized",
          decision: "rejected",
          reason: sanitizedReason,
          code: sanitizedCode,
        }),
      ).toBe(true);
    });
  },
);
