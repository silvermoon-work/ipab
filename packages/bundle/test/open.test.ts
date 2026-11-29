import { describe, expect, it } from "vitest";
import { parseOpenDescriptor } from "../src/open.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const base = { version: 1, appCid: cid, bundleCid: cid };

describe("Open Descriptor v1", { tags: ["unit"] }, () => {
  it("validates either or both consumption interfaces independently of the SDK", () => {
    const mcp = {
      transport: "streamable-http",
      url: "http://127.0.0.1:1234/mcp",
    };
    const web = { url: "https://example.com" };
    expect(parseOpenDescriptor({ ...base, interfaces: { mcp, web } })).toEqual({
      ...base,
      interfaces: { mcp, web: { url: "https://example.com/" } },
    });
    expect(
      parseOpenDescriptor({ ...base, interfaces: { mcp } }).interfaces.web,
    ).toBeUndefined();
    expect(
      parseOpenDescriptor({ ...base, interfaces: { web } }).interfaces.mcp,
    ).toBeUndefined();
  });
  it.each([
    null,
    [],
    { ...base, version: 2, interfaces: {} },
    { ...base, extra: true, interfaces: {} },
    { ...base, interfaces: {} },
    { ...base, interfaces: { web: null } },
    { ...base, interfaces: { web: { url: "file:///secret" } } },
    { ...base, interfaces: { web: { url: "http://user:secret@localhost" } } },
    { ...base, interfaces: { web: { url: "http://localhost/#secret" } } },
    { ...base, interfaces: { web: { url: 42 } } },
    {
      ...base,
      interfaces: { mcp: { transport: "stdio", url: "http://localhost" } },
    },
    {
      ...base,
      appCid: "not-a-cid",
      interfaces: { web: { url: "http://localhost" } },
    },
    {
      ...base,
      bundleCid: 42,
      interfaces: { web: { url: "http://localhost" } },
    },
  ])(
    "rejects malformed descriptors and secret-bearing endpoints (%j)",
    (value) => {
      expect(() => parseOpenDescriptor(value)).toThrow();
    },
  );
});
