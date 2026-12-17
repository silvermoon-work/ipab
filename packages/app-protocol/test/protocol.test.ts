import { describe, expect, it } from "vitest";
import {
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_CODE_MAX_CHARS,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  IpabAbiError,
} from "../src/index.js";
import {
  IpabAbiError as ProtocolError,
  IPAB_CHANNEL_MAX_IN_FLIGHT,
  IPAB_CHANNEL_NAME_PATTERN,
  IPAB_CHANNEL_PRE_LISTENER_BUFFER,
  IPAB_EMBED_CHANNEL_NAME,
  IPAB_MCP_CHANNEL_NAME,
  IPAB_SHUTDOWN_CODE_PATTERN,
  IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS,
  IPAB_STATIC_CHANNEL_NAME,
  isChannelCloseFrame,
  isChannelMessageFrame,
  isIpabAbiErrorCode,
  isReservedIpabChannel,
  isRpcReplyFrame,
  isRpcRequestFrame,
  isShutdownCancelFrame,
  isShutdownRequestFrame,
  isShutdownRequestReason,
  isShutdownResponseFrame,
  isValidChannelName,
  parseAppCapabilityDeclaration,
  sanitizeShutdownCode,
  sanitizeShutdownReason,
  validateChannelPayload,
} from "../src/protocol.js";

describe("application IPC protocol utilities", { tags: ["unit"] }, () => {
  it("uses the same error constructor for root and protocol validation", () => {
    expect(ProtocolError).toBe(IpabAbiError);
    const cause = new Error("transport stopped");
    const error = new IpabAbiError("OPERATION_ABORTED", "Stopped", { cause });
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error.cause).toBe(cause);
    expect(() => validateChannelPayload({ invalid: 1n })).toThrow(IpabAbiError);
  });
  it("exports expected channel protocol constants", () => {
    expect(IPAB_CHANNEL_MAX_IN_FLIGHT).toBe(64);
    expect(IPAB_CHANNEL_PRE_LISTENER_BUFFER).toBe(64);
    expect(IPAB_CHANNEL_NAME_PATTERN).toBeInstanceOf(RegExp);
  });

  it("validates channel names and reserved ipab.* prefix", () => {
    const valid = [
      IPAB_MCP_CHANNEL_NAME,
      IPAB_STATIC_CHANNEL_NAME,
      IPAB_EMBED_CHANNEL_NAME,
      "ipab.test.echo",
      "ipab.sys.sessions",
      "acme.ext_1-beta",
      "acme.ext_1-beta/v2",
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
      "ipab.embed/v0",
      "ipab.embed/v1/extra",
      ".leading",
      `a${"b".repeat(64)}`,
    ];
    for (const name of invalid) {
      expect(isValidChannelName(name)).toBe(false);
    }

    expect(isReservedIpabChannel(IPAB_MCP_CHANNEL_NAME)).toBe(true);
    expect(isReservedIpabChannel(IPAB_EMBED_CHANNEL_NAME)).toBe(true);
    expect(isReservedIpabChannel(IPAB_STATIC_CHANNEL_NAME)).toBe(true);
    expect(isReservedIpabChannel("ipab.sys.daemon")).toBe(true);
    expect(isReservedIpabChannel("acme.channel")).toBe(false);
    expect(isReservedIpabChannel("ipab")).toBe(false);
  });

  it("validates RPC request and reply frames with kind discriminators", () => {
    expect(
      isRpcRequestFrame({
        version: 1,
        kind: "rpc.request",
        id: 1,
        operation: "handshake",
        args: { clientAbiVersion: 1 },
      }),
    ).toBe(true);
    expect(
      isRpcRequestFrame({
        version: 1,
        id: 1,
        operation: "handshake",
        args: {},
      }),
    ).toBe(false);
    expect(
      isRpcRequestFrame({
        version: 1,
        kind: "rpc.request",
        id: 0,
        operation: "handshake",
        args: {},
      }),
    ).toBe(false);
    expect(
      isRpcReplyFrame({
        version: 1,
        kind: "rpc.reply",
        id: 1,
        result: { ok: true },
      }),
    ).toBe(true);
    expect(
      isRpcReplyFrame({
        version: 1,
        kind: "rpc.reply",
        id: 1,
        error: "Unsupported",
        errorCode: "ABI_UNSUPPORTED",
      }),
    ).toBe(true);
    expect(
      isRpcReplyFrame({
        version: 1,
        id: 1,
        result: null,
      }),
    ).toBe(false);
  });

  it("parses App capability declarations semantically and preserves extensibility", () => {
    expect(
      parseAppCapabilityDeclaration({
        version: 1,
        capabilities: ["session.embed"],
      }),
    ).toEqual({
      version: 1,
      capabilities: ["session.embed"],
    });
    expect(
      parseAppCapabilityDeclaration({
        capabilities: ["session.embed", "acme.future_cap-1"],
        version: 1,
      }),
    ).toEqual({
      version: 1,
      capabilities: ["session.embed", "acme.future_cap-1"],
    });
    expect(
      parseAppCapabilityDeclaration({ version: 1, capabilities: [] }),
    ).toEqual({
      version: 1,
      capabilities: [],
    });
    for (const bad of [
      null,
      [],
      { version: 2, capabilities: ["session.embed"] },
      { version: 1, capabilities: ["session.embed"], extra: true },
      { version: 1 },
      { capabilities: [] },
      { version: 1, capabilities: "session.embed" },
      { version: 1, capabilities: ["INVALID"] },
      { version: 1, capabilities: ["session.embed", "session.embed"] },
      { version: 1, capabilities: [123] },
    ]) {
      expect(() => parseAppCapabilityDeclaration(bad)).toThrow(IpabAbiError);
    }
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
