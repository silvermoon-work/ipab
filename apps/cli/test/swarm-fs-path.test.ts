import { describe, expect, it } from "vitest";
import {
  isBinaryBuffer,
  normalizeSwarmFsPath,
  parseFsReadTarget,
  tryExtractBareCidPath,
} from "../src/swarm-fs-path.js";
import {
  CaseCollisionTracker,
  hasWindowsReservedDeviceName,
  isWindowsReservedDeviceName,
  relativePath,
} from "../src/space-path.js";

describe("swarm-fs-path", { tags: ["unit"] }, () => {
  const sampleCid =
    "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

  describe("isBinaryBuffer", () => {
    it("treats valid UTF-8 text as non-binary and NUL / invalid UTF-8 as binary", () => {
      expect(isBinaryBuffer(new TextEncoder().encode("hello 世界"), true)).toBe(
        false,
      );
      expect(isBinaryBuffer(new Uint8Array([0x61, 0x00, 0x62]), true)).toBe(
        true,
      );
      expect(isBinaryBuffer(new Uint8Array([0xff, 0xfe]), true)).toBe(true);
      // Incomplete trailing UTF-8 sequence is allowed while streaming, rejected when complete
      const splitUtf8 = new TextEncoder().encode("世界").slice(0, 4);
      expect(isBinaryBuffer(splitUtf8, false)).toBe(false);
      expect(isBinaryBuffer(splitUtf8, true)).toBe(true);
    });
  });

  describe("tryExtractBareCidPath", () => {
    it("extracts bare CIDs with or without subpath and ignores ordinary paths", () => {
      expect(tryExtractBareCidPath("")).toBeUndefined();
      expect(tryExtractBareCidPath("notes/hello.md")).toBeUndefined();
      expect(tryExtractBareCidPath(sampleCid)).toEqual({
        cid: sampleCid,
        subpath: "",
      });
      expect(tryExtractBareCidPath(`${sampleCid}/dir/file.txt`)).toEqual({
        cid: sampleCid,
        subpath: "dir/file.txt",
      });
    });
  });

  describe("normalizeSwarmFsPath", () => {
    it("normalizes root, leading/trailing slashes and rejects invalid syntax", () => {
      expect(normalizeSwarmFsPath(undefined, { allowRoot: true })).toEqual({
        path: "",
        segments: [],
        isRoot: true,
      });
      expect(normalizeSwarmFsPath("/", { allowRoot: true })).toEqual({
        path: "",
        segments: [],
        isRoot: true,
      });
      expect(normalizeSwarmFsPath(".", { allowRoot: true })).toEqual({
        path: "",
        segments: [],
        isRoot: true,
      });
      expect(
        normalizeSwarmFsPath("/a/b/", { allowTrailingSlash: true }),
      ).toEqual({
        path: "a/b",
        segments: ["a", "b"],
        isRoot: false,
      });

      expect(() => normalizeSwarmFsPath("")).toThrow(/must not be empty/i);
      expect(() => normalizeSwarmFsPath("a".repeat(1025))).toThrow(/1024/);
      expect(() => normalizeSwarmFsPath("a:b")).toThrow(/forbidden/i);
      expect(() => normalizeSwarmFsPath("a//b")).toThrow(/consecutive/i);
      expect(() => normalizeSwarmFsPath("/")).toThrow(/Root path/i);
      expect(() => normalizeSwarmFsPath("a/b/")).toThrow(/Trailing slash/i);
      expect(() => normalizeSwarmFsPath("a/../b")).toThrow(/invalid segment/i);
      expect(() => normalizeSwarmFsPath("a/b.")).toThrow(/dot or space/i);
      expect(() => normalizeSwarmFsPath("a/b ")).toThrow(/dot or space/i);
    });
  });

  describe("parseFsReadTarget", () => {
    it("handles empty inputs according to allowEmpty/allowRoot", () => {
      expect(parseFsReadTarget(undefined, { allowRoot: true })).toEqual({
        mode: "swarm",
        path: "",
        fromUri: false,
      });
      expect(() => parseFsReadTarget("")).toThrow(/must not be empty/i);
    });

    it("parses and validates ipab:// URIs", () => {
      expect(parseFsReadTarget("ipab:///notes/hello.txt")).toEqual({
        mode: "swarm",
        path: "notes/hello.txt",
        fromUri: true,
      });
      expect(parseFsReadTarget("ipab://local/", { allowRoot: true })).toEqual({
        mode: "swarm",
        swarm: "local",
        path: "",
        fromUri: true,
      });
      expect(parseFsReadTarget("ipab:///", { allowRoot: true })).toEqual({
        mode: "swarm",
        path: "",
        fromUri: true,
      });
      expect(
        parseFsReadTarget("ipab://work/dir/", { allowTrailingSlash: true }),
      ).toEqual({
        mode: "swarm",
        swarm: "work",
        path: "dir",
        fromUri: true,
      });
      const encodedUrl = encodeURIComponent(
        "https://service.example/v1/0123456789abcdef/fedcba9876543210",
      );
      expect(parseFsReadTarget(`ipab://${encodedUrl}/a%20b/c.txt`)).toEqual({
        mode: "swarm",
        swarm: "https://service.example/v1/0123456789abcdef/fedcba9876543210",
        path: "a b/c.txt",
        fromUri: true,
      });

      expect(() =>
        parseFsReadTarget("ipab://https://service.example/a"),
      ).toThrow(/Unencoded configuration URL/i);
      expect(() => parseFsReadTarget("ipab://work")).toThrow(
        /Invalid IPAB URI/i,
      );
      expect(() => parseFsReadTarget("ipab://%E0%A4%A/a")).toThrow(
        /Malformed percent-encoding/i,
      );
      expect(() => parseFsReadTarget("ipab://bad!alias/a")).toThrow(
        /Invalid IPAB URI authority/i,
      );
      expect(() =>
        parseFsReadTarget(`ipab://${encodeURIComponent("https://bad url")}/a`),
      ).toThrow(/exact \/v1\/|Invalid IPAB URI authority/i);
      expect(() => parseFsReadTarget("ipab://work/a?x=1")).toThrow(
        /queries, fragments/i,
      );
      expect(() => parseFsReadTarget("ipab://work/")).toThrow(/Root path/i);
      expect(() => parseFsReadTarget("ipab://work/a/")).toThrow(
        /Trailing slash/i,
      );
      expect(() =>
        parseFsReadTarget("ipab://work//", { allowTrailingSlash: true }),
      ).toThrow(/consecutive slashes/i);
      expect(() => parseFsReadTarget("ipab://work/a%2Fb")).toThrow(
        /separator/i,
      );
    });

    it("parses and validates ipfs:// URIs", () => {
      expect(parseFsReadTarget(`ipfs://${sampleCid}`)).toEqual({
        mode: "cid",
        rootCid: sampleCid,
        subpath: "",
      });
      expect(
        parseFsReadTarget(`ipfs://${sampleCid}/`, { allowTrailingSlash: true }),
      ).toEqual({
        mode: "cid",
        rootCid: sampleCid,
        subpath: "",
      });
      expect(parseFsReadTarget(`ipfs://${sampleCid}/nested/file.txt`)).toEqual({
        mode: "cid",
        rootCid: sampleCid,
        subpath: "nested/file.txt",
      });

      expect(() => parseFsReadTarget(`ipfs:${sampleCid}`)).toThrow(
        /Invalid IPFS URI/i,
      );
      expect(() => parseFsReadTarget("ipfs://")).toThrow(/Invalid IPFS URI/i);
      expect(() => parseFsReadTarget(`ipfs://${sampleCid}?x=1`)).toThrow(
        /Invalid IPFS URI/i,
      );
      expect(() => parseFsReadTarget("ipfs:///subpath")).toThrow(
        /Invalid IPFS URI/i,
      );
      expect(() => parseFsReadTarget("ipfs://not-a-cid")).toThrow(
        /Invalid IPFS URI/i,
      );
      expect(() => parseFsReadTarget(`ipfs://${sampleCid}/`)).toThrow(
        /Trailing slash/i,
      );
      expect(() => parseFsReadTarget(`ipfs://${sampleCid}//sub`)).toThrow(
        /consecutive slashes/i,
      );
    });

    it("parses plain Swarm paths", () => {
      expect(parseFsReadTarget("runs/abc/output")).toEqual({
        mode: "swarm",
        path: "runs/abc/output",
        fromUri: false,
      });
    });
  });

  describe("Windows reserved device names and case collisions (ARCH-056)", () => {
    it("rejects Windows reserved device names across segments while allowing safe prefixes", () => {
      for (const reserved of [
        "CON",
        "con.txt",
        "PRN",
        "AUX.json",
        "NUL",
        "nul.tar.gz",
        "COM0",
        "com1.log",
        "COM9",
        "LPT0",
        "lpt1.md",
        "LPT9",
      ]) {
        expect(isWindowsReservedDeviceName(reserved)).toBe(true);
        expect(hasWindowsReservedDeviceName(`nested/${reserved}`)).toBe(true);
        expect(() => relativePath(`nested/${reserved}`)).toThrow(
          /reserved device/i,
        );
      }

      for (const safe of [
        "console.txt",
        "auxiliary.md",
        "null.json",
        "com10.txt",
        "lpt10.txt",
        "my-con.txt",
      ]) {
        expect(isWindowsReservedDeviceName(safe)).toBe(false);
        expect(relativePath(`nested/${safe}`)).toBe(`nested/${safe}`);
      }
    });

    it("detects file/directory case collisions and file-vs-directory overlaps", () => {
      const ok = new CaseCollisionTracker("export path");
      ok.add("src/a.ts", "file");
      ok.add("src/b.ts", "file");

      const dupFile = new CaseCollisionTracker("export path");
      dupFile.add("README.md", "file");
      expect(() => {
        dupFile.add("readme.md", "file");
      }).toThrow(/Case-colliding/i);

      const dupDir = new CaseCollisionTracker("export path");
      dupDir.add("Dir", "directory");
      expect(() => {
        dupDir.add("dir", "directory");
      }).toThrow(/Case-colliding/i);

      const dupAncestor = new CaseCollisionTracker("export path");
      dupAncestor.add("Src/a.ts", "file");
      expect(() => {
        dupAncestor.add("src/b.ts", "file");
      }).toThrow(/Case-colliding/i);

      const fileThenDir = new CaseCollisionTracker("export path");
      fileThenDir.add("docs", "file");
      expect(() => {
        fileThenDir.add("DOCS/guide.md", "file");
      }).toThrow(/overlapping/i);

      const dirThenFile = new CaseCollisionTracker("export path");
      dirThenFile.add("docs/guide.md", "file");
      expect(() => {
        dirThenFile.add("DOCS", "file");
      }).toThrow(/overlapping/i);
    });
  });
});
