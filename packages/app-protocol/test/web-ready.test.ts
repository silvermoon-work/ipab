import { describe, expect, it } from "vitest";
import {
  IPAB_WEB_CHANNEL_NAME as RootWebChannelName,
  isIpabWebChannelMetadata as rootIsIpabWebChannelMetadata,
  type IpabWebChannelMetadata,
} from "../src/index.js";
import {
  IPAB_WEB_CHANNEL_NAME,
  isIpabWebChannelMetadata,
  isReservedIpabChannel,
  isValidChannelName,
} from "../src/protocol.js";

describe("managed exec Web readiness protocol", { tags: ["unit"] }, () => {
  it("exports IPAB_WEB_CHANNEL_NAME from both root and protocol entries", () => {
    expect(IPAB_WEB_CHANNEL_NAME).toBe("ipab.web/v1");
    expect(RootWebChannelName).toBe(IPAB_WEB_CHANNEL_NAME);
    expect(rootIsIpabWebChannelMetadata).toBe(isIpabWebChannelMetadata);
    expect(isValidChannelName(IPAB_WEB_CHANNEL_NAME)).toBe(true);
    expect(isReservedIpabChannel(IPAB_WEB_CHANNEL_NAME)).toBe(true);
  });

  it("accepts strictly valid plain-object port metadata in 1..65535", () => {
    const nullProto = Object.assign(Object.create(null) as object, {
      port: 3000,
    });
    const validCases: readonly unknown[] = [
      { port: 1 },
      { port: 8080 },
      { port: 65535 },
      nullProto,
    ];
    for (const candidate of validCases) {
      expect(isIpabWebChannelMetadata(candidate)).toBe(true);
      if (isIpabWebChannelMetadata(candidate)) {
        const typed: IpabWebChannelMetadata = candidate;
        expect(typed.port).toBeGreaterThanOrEqual(1);
        expect(typed.port).toBeLessThanOrEqual(65535);
      }
    }
  });

  it("rejects non-plain objects, extra/symbol/non-enumerable keys, and invalid ports", () => {
    class PortHolder {
      port = 8080;
    }
    const withSymbol = { port: 8080, [Symbol("extra")]: true };
    const withNonEnumExtra = { port: 8080 };
    Object.defineProperty(withNonEnumExtra, "host", {
      value: "127.0.0.1",
      enumerable: false,
    });
    const withNonEnumPort = {};
    Object.defineProperty(withNonEnumPort, "port", {
      value: 8080,
      enumerable: false,
    });

    const invalidCases: readonly unknown[] = [
      null,
      undefined,
      8080,
      "8080",
      true,
      [],
      [8080],
      new Date(),
      new PortHolder(),
      {},
      { host: "127.0.0.1" },
      { port: 8080, host: "127.0.0.1" },
      { port: 8080, url: "http://127.0.0.1:8080/" },
      { port: 8080, token: "abc" },
      withSymbol,
      withNonEnumExtra,
      withNonEnumPort,
      { port: 0 },
      { port: -1 },
      { port: 65536 },
      { port: 1.5 },
      { port: Number.NaN },
      { port: Number.POSITIVE_INFINITY },
      { port: Number.NEGATIVE_INFINITY },
      { port: Number.MAX_SAFE_INTEGER },
      { port: "8080" },
      { port: null },
      { port: undefined },
      { port: true },
    ];
    for (const candidate of invalidCases) {
      expect(isIpabWebChannelMetadata(candidate)).toBe(false);
    }
  });
});
