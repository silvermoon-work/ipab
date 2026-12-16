import { describe, expect, it } from "vitest";
import {
  IPAB_ABI_VERSION,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
} from "../src/index.js";
import {
  IpabAbiError as ProtocolIpabAbiError,
  isChannelCloseFrame,
  isChannelMessageFrame,
  isIpabAbiErrorCode,
  isShutdownCancelFrame,
  isShutdownRequestFrame,
  isShutdownResponseFrame,
  sanitizeShutdownCode,
  sanitizeShutdownReason,
  validateChannelPayload,
} from "../src/protocol.js";

class CustomPayload {
  jsonrpc = "2.0";
  method = "ping";
}

describe("app-protocol QA edge cases", { tags: ["unit"] }, () => {
  it("preserves IpabAbiError identity, metadata, and root/protocol entrypoint parity", () => {
    expect(IPAB_ABI_VERSION).toBe(1);
    expect(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY).toBe("shutdown-negotiation");
    expect(ProtocolIpabAbiError).toBe(IpabAbiError);

    const rootCause = new TypeError("socket closed");
    const err = new ProtocolIpabAbiError("CHANNEL_CLOSED", "Channel closed.", {
      cause: rootCause,
    });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(IpabAbiError);
    expect(err).toBeInstanceOf(ProtocolIpabAbiError);
    expect(err.name).toBe("IpabAbiError");
    expect(err.code).toBe("CHANNEL_CLOSED");
    expect(err.message).toBe("Channel closed.");
    expect(err.cause).toBe(rootCause);
    expect(isIpabAbiErrorCode(err.code)).toBe(true);
    expect(isIpabAbiErrorCode(null)).toBe(false);
    expect(isIpabAbiErrorCode(undefined)).toBe(false);
    expect(isIpabAbiErrorCode("")).toBe(false);
  });

  it("accepts null-prototype plain objects in payload validation and frame guards", () => {
    const nullProtoPayload = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        jsonrpc: "2.0",
        id: 1,
        params: Object.assign(Object.create(null) as Record<string, unknown>, {
          nested: true,
        }),
      },
    );

    const validated = validateChannelPayload(nullProtoPayload);
    expect(validated.message).toBe(nullProtoPayload);
    expect(validated.byteLength).toBeGreaterThan(0);

    const nullProtoMsgFrame = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        version: 1,
        kind: "channel.message",
        channelId: "ch-null",
        payload: nullProtoPayload,
      },
    );
    expect(isChannelMessageFrame(nullProtoMsgFrame)).toBe(true);

    const nullProtoCloseFrame = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        version: 1,
        kind: "channel.close",
        channelId: "ch-null",
      },
    );
    expect(isChannelCloseFrame(nullProtoCloseFrame)).toBe(true);

    const nullProtoCancel = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        version: 1,
        kind: "lifecycle.shutdown.cancel",
        requestId: "req-null",
      },
    );
    expect(isShutdownCancelFrame(nullProtoCancel)).toBe(true);
  });

  it("handles JSON.parse prototype-pollution keys without polluting Object.prototype", () => {
    const parsed = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"ok":true}',
    ) as Record<string, unknown>;

    const result = validateChannelPayload(parsed);
    expect(result.message).toBe(parsed);
    expect(result.byteLength).toBe(
      new TextEncoder().encode(JSON.stringify(parsed)).byteLength,
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("enforces strict maxFrameBytes and nested non-JSON payload boundaries", () => {
    // Empty object "{}" is 2 bytes
    expect(validateChannelPayload({}, 2).byteLength).toBe(2);
    expect(() => validateChannelPayload({}, 1)).toThrow(IpabAbiError);

    // Exact default max limit accepted as maxFrameBytes
    expect(
      validateChannelPayload({}, IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES)
        .byteLength,
    ).toBe(2);

    // Reject non-finite / unsafe maxFrameBytes
    for (const badLimit of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      -0,
    ]) {
      expect(() => validateChannelPayload({}, badLimit)).toThrow(IpabAbiError);
    }

    // Valid -0 serializes as 0
    expect(validateChannelPayload({ n: -0 }).byteLength).toBe(7);

    // Reject non-plain instances and nested invalid values
    const deepSparse = new Array<number>(3);
    deepSparse[0] = 1;
    deepSparse[2] = 3;
    const invalidPayloads: unknown[] = [
      new CustomPayload(),
      new Uint8Array([1, 2, 3]),
      new Set([1]),
      /abc/,
      new Error("nope"),
      { nested: new CustomPayload() },
      { arr: [1, Number.NEGATIVE_INFINITY] },
      { arr: [1, undefined] },
      { arr: deepSparse },
      { arr: [{ [Symbol("k")]: 1 }] },
    ];

    for (const sample of invalidPayloads) {
      try {
        validateChannelPayload(sample);
        expect.unreachable("Expected CHANNEL_PAYLOAD_INVALID");
      } catch (err) {
        expect(err).toBeInstanceOf(IpabAbiError);
        expect((err as IpabAbiError).code).toBe("CHANNEL_PAYLOAD_INVALID");
      }
    }
  });

  it("rejects class instances and non-plain payloads in frame type guards", () => {
    const classMsgFrame = Object.assign(new CustomPayload(), {
      version: 1,
      kind: "channel.message",
      channelId: "ch-1",
      payload: {},
    });
    expect(isChannelMessageFrame(classMsgFrame)).toBe(false);

    expect(
      isChannelMessageFrame({
        version: 1,
        kind: "channel.message",
        channelId: "ch-1",
        payload: new CustomPayload(),
      }),
    ).toBe(false);

    expect(
      isChannelMessageFrame({
        version: 1,
        kind: "channel.message",
        channelId: 123,
        payload: {},
      }),
    ).toBe(false);

    expect(
      isShutdownRequestFrame(
        Object.assign(new CustomPayload(), {
          version: 1,
          kind: "lifecycle.shutdown.request",
          requestId: "req-1",
          reason: "user_close",
          graceMs: 1000,
          requestedAt: "2026-12-16T00:00:00.000Z",
        }),
      ),
    ).toBe(false);

    expect(
      isShutdownResponseFrame({
        version: 1,
        kind: "lifecycle.shutdown.response",
        requestId: "req-1",
        decision: "accepted",
        reason: "",
      }),
    ).toBe(true);

    expect(sanitizeShutdownReason("\t\n  \r")).toBeUndefined();
    expect(sanitizeShutdownCode("   ")).toBeUndefined();
  });
});
