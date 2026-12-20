import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_NODE_APP_SCHEMA_URI,
  BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI,
} from "../src/builtin-uri.js";
import { HostError } from "../src/host-error.js";
import { resolveOpenOrExecTarget } from "../src/local-path-resolve.js";
import {
  classifyOpenDocumentTarget,
  formatSwarmOpenUri,
  isExplicitLocalDocumentPath,
} from "../src/open-document-target.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), `ipab-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeCidPair(label: string): Promise<{
  readonly v0: string;
  readonly v1: string;
}> {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  const cidV0 = CID.createV0(digest);
  const cidV1 = cidV0.toV1();
  return { v0: cidV0.toString(), v1: cidV1.toString() };
}

describe(
  "Open document target classification & normalization (BUG-014 & BUG-015)",
  { tags: ["unit"] },
  () => {
    it("classifies relative paths differently for explicit vs implicit Swarm selection", () => {
      expect(
        classifyOpenDocumentTarget("notes/a", { swarmExplicit: true }),
      ).toEqual({
        kind: "swarm-relative",
        raw: "notes/a",
        path: "notes/a",
      });
      expect(
        classifyOpenDocumentTarget("notes/my doc", { swarmExplicit: true }),
      ).toEqual({
        kind: "swarm-relative",
        raw: "notes/my doc",
        path: "notes/my doc",
      });
      expect(
        classifyOpenDocumentTarget("notes/a", { swarmExplicit: false }),
      ).toEqual({
        kind: "relative-local-path",
        raw: "notes/a",
      });
      expect(classifyOpenDocumentTarget("notes/a")).toEqual({
        kind: "relative-local-path",
        raw: "notes/a",
      });
    });

    it("handles IPAB URIs: encoded spaces/percent, Hub URL/alias, local sentinel, single trailing slash, and CID-shaped names", async () => {
      const { v1 } = await makeCidPair("cid-shaped-name");

      expect(classifyOpenDocumentTarget("ipab://local/notes/a")).toEqual({
        kind: "swarm-uri",
        raw: "ipab://local/notes/a",
        swarm: "local",
        path: "notes/a",
      });
      expect(classifyOpenDocumentTarget("ipab://local/notes/a/")).toEqual({
        kind: "swarm-uri",
        raw: "ipab://local/notes/a/",
        swarm: "local",
        path: "notes/a",
      });
      expect(classifyOpenDocumentTarget("ipab://local/")).toEqual({
        kind: "swarm-uri",
        raw: "ipab://local/",
        swarm: "local",
        path: "",
      });
      expect(classifyOpenDocumentTarget("ipab:///notes/a")).toEqual({
        kind: "swarm-uri",
        raw: "ipab:///notes/a",
        path: "notes/a",
      });
      expect(classifyOpenDocumentTarget("ipab://local/notes/a%20b")).toEqual({
        kind: "swarm-uri",
        raw: "ipab://local/notes/a%20b",
        swarm: "local",
        path: "notes/a b",
      });
      const encodedSwarmUrl = encodeURIComponent(
        "https://hub.example/v1/0123456789abcdef/fedcba9876543210",
      );
      expect(
        classifyOpenDocumentTarget(`ipab://${encodedSwarmUrl}/team/spec`),
      ).toEqual({
        kind: "swarm-uri",
        raw: `ipab://${encodedSwarmUrl}/team/spec`,
        swarm: "https://hub.example/v1/0123456789abcdef/fedcba9876543210",
        path: "team/spec",
      });
      expect(classifyOpenDocumentTarget(`ipab://team/${v1}`)).toEqual({
        kind: "swarm-uri",
        raw: `ipab://team/${v1}`,
        swarm: "team",
        path: v1,
      });

      // Formatting preserves safe percent-encoding without double-encoding or sentinel leakage
      expect(formatSwarmOpenUri("local", "notes/a b")).toBe(
        "ipab://local/notes/a%20b",
      );
      expect(formatSwarmOpenUri("", "notes/a b")).toBe("ipab:///notes/a%20b");
      expect(formatSwarmOpenUri("https://hub.example", "notes/a")).toBe(
        "ipab://https%3A%2F%2Fhub.example/notes/a",
      );
      expect(formatSwarmOpenUri("local", "")).toBe("ipab://local/");
    });

    it("rejects empty targets, legacy name:, traversal, empty segments, double slashes, percent in plain paths, and invalid IPAB URIs", () => {
      for (const bad of [
        "",
        "name:notes/a",
        "NAME:notes/a",
        "ipab://https://hub.example/notes/a",
        "ipab://local/notes/a//",
        "ipab://local/notes//a",
        "ipab://local/notes/../secret",
        "ipab://local/notes/%2e%2e/secret",
        "ipab://local/notes/a%2Fb",
        "ipab://local/notes/a?q=1",
        "ipab://local/notes/a#frag",
        "ipab://local/notes/a%2520b",
        "ipab://local/notes/a%",
      ]) {
        expect(() =>
          classifyOpenDocumentTarget(bad, { swarmExplicit: true }),
        ).toThrow(HostError);
      }

      // Plain relative paths with explicit swarm reject traversal, empty segments, trailing slash, backslash, and literal %
      for (const badRelative of [
        "notes/../secret",
        "notes/./a",
        "notes//a",
        "notes/a/",
        "notes/a%20b",
        "notes\\a",
        "notes/a ",
        "local:notes/a",
      ]) {
        expect(() =>
          classifyOpenDocumentTarget(badRelative, { swarmExplicit: true }),
        ).toThrow(
          expect.objectContaining({
            exitCode: 2,
            code: "INVALID_ARGUMENT",
          }),
        );
      }
    });

    it("keeps dot, dot-relative, drive, UNC, absolute, and .car paths as explicit local paths even with explicit Swarm", () => {
      const explicitPaths = [
        ".",
        "..",
        "./notes/a",
        "../notes/a",
        ".\\notes\\a",
        "..\\notes\\a",
        "C:\\Users\\alice\\bundle",
        "D:/notes/a",
        "\\\\server\\share\\bundle",
        "//server/share/bundle",
        "\\notes\\a",
        "demo.car",
        "notes/demo.car",
        "/abs/demo.CAR",
      ];
      for (const p of explicitPaths) {
        expect(isExplicitLocalDocumentPath(p), p).toBe(true);
        expect(
          classifyOpenDocumentTarget(p, { swarmExplicit: true }),
          p,
        ).toEqual({
          kind: "explicit-local-path",
          raw: p,
        });
      }

      // Single-leading-slash (non-.car) remains ambiguous-root-path for local-first disambiguation
      for (const slashPath of ["/", "/notes/a", "/tmp/my-bundle"]) {
        expect(isExplicitLocalDocumentPath(slashPath), slashPath).toBe(false);
        expect(
          classifyOpenDocumentTarget(slashPath, { swarmExplicit: true }),
          slashPath,
        ).toEqual({
          kind: "ambiguous-root-path",
          raw: slashPath,
        });
      }
    });

    it("validates builtin URIs and rejects non-schema builtin URIs with INVALID_BUILTIN_URI", () => {
      expect(classifyOpenDocumentTarget(BUILTIN_NODE_APP_SCHEMA_URI)).toEqual({
        kind: "builtin",
        raw: BUILTIN_NODE_APP_SCHEMA_URI,
        uri: BUILTIN_NODE_APP_SCHEMA_URI,
      });
      expect(
        classifyOpenDocumentTarget(BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI),
      ).toEqual({
        kind: "builtin",
        raw: BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI,
        uri: BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI,
      });
      expect(() => classifyOpenDocumentTarget("builtin://console")).toThrow(
        expect.objectContaining({
          exitCode: 2,
          code: "INVALID_BUILTIN_URI",
        }),
      );
    });

    it("normalizes bare CIDv0/CIDv1 and case-insensitive ipfs://<CID> identically and rejects malformed/subpath IPFS URIs (BUG-015)", async () => {
      const { v0, v1 } = await makeCidPair("immutable-doc-v0-v1");

      const bareV0 = classifyOpenDocumentTarget(v0);
      const bareV1 = classifyOpenDocumentTarget(v1);
      const uriV0 = classifyOpenDocumentTarget(`ipfs://${v0}`);
      const uriV1 = classifyOpenDocumentTarget(`ipfs://${v1}`);
      const uriUpper = classifyOpenDocumentTarget(`IPFS://${v1}`);
      const uriMixed = classifyOpenDocumentTarget(`IpFs://${v0}`);

      expect(bareV0).toEqual({
        kind: "cid",
        raw: v0,
        cid: v1,
        fromIpfsUri: false,
      });
      expect(bareV1).toEqual({
        kind: "cid",
        raw: v1,
        cid: v1,
        fromIpfsUri: false,
      });
      expect(uriV0).toEqual({
        kind: "cid",
        raw: `ipfs://${v0}`,
        cid: v1,
        fromIpfsUri: true,
      });
      expect(uriV1).toEqual({
        kind: "cid",
        raw: `ipfs://${v1}`,
        cid: v1,
        fromIpfsUri: true,
      });
      expect(uriUpper).toEqual({
        kind: "cid",
        raw: `IPFS://${v1}`,
        cid: v1,
        fromIpfsUri: true,
      });
      expect(uriMixed).toEqual({
        kind: "cid",
        raw: `IpFs://${v0}`,
        cid: v1,
        fromIpfsUri: true,
      });

      for (const badIpfs of [
        "ipfs://",
        "IPFS://",
        `ipfs:${v1}`,
        "ipfs://not-a-valid-cid",
        `ipfs:///${v1}`,
        `ipfs://${v1}/`,
        `ipfs://${v1}/subpath`,
        `IPFS://${v1}/data.json`,
        `ipfs://${v1}?format=car`,
        `ipfs://${v1}#anchor`,
        `ipfs://${v1}\\subpath`,
      ]) {
        expect(() => classifyOpenDocumentTarget(badIpfs), badIpfs).toThrow(
          expect.objectContaining({
            exitCode: 2,
            code: "INVALID_ARGUMENT",
          }),
        );
      }
    });

    it("resolveOpenOrExecTarget never probes cwd decoy for explicit Swarm relative paths, preserves explicit local errors, and normalizes ipfs://", async () => {
      const { v0, v1 } = await makeCidPair("cli-open-target-cid");
      const workDir = await makeTempDir("open-target-cwd");
      const decoyDir = join(workDir, "notes", "a");
      await mkdir(decoyDir, { recursive: true });
      await writeFile(join(decoyDir, "data.txt"), "decoy");

      const originalCwd = process.cwd();
      process.chdir(workDir);
      try {
        // Explicit swarm: ordinary relative path bypasses cwd decoy completely
        expect(await resolveOpenOrExecTarget("notes/a", "local")).toBe(
          "notes/a",
        );

        // Explicit local path (./notes/a and .\notes\a) with explicit swarm resolves caller cwd
        expect(await resolveOpenOrExecTarget("./notes/a", "local")).toBe(
          resolve("notes/a"),
        );
        if (process.platform === "win32") {
          expect(await resolveOpenOrExecTarget(".\\notes\\a", "local")).toBe(
            resolve("notes/a"),
          );
        } else {
          // On POSIX backslash is a literal filename char, not a Swarm path; still fails ENOENT locally
          await expect(
            resolveOpenOrExecTarget(".\\notes\\a", "local"),
          ).rejects.toMatchObject({ exitCode: 1, code: "ENOENT" });
        }

        // Missing explicit local path with explicit swarm throws ENOENT (never reinterpreted as Swarm)
        await expect(
          resolveOpenOrExecTarget("./notes/missing", "local"),
        ).rejects.toMatchObject({ exitCode: 1, code: "ENOENT" });

        // Implicit (no explicit swarm): relative path resolves existing cwd directory
        expect(await resolveOpenOrExecTarget("notes/a")).toBe(
          resolve("notes/a"),
        );

        // Implicit missing relative path throws ENOENT
        await expect(
          resolveOpenOrExecTarget("notes/missing"),
        ).rejects.toMatchObject({ exitCode: 1, code: "ENOENT" });

        // IPFS URI normalizes to canonical bare CIDv1
        expect(await resolveOpenOrExecTarget(`ipfs://${v0}`)).toBe(v1);
        expect(await resolveOpenOrExecTarget(`IPFS://${v1}`)).toBe(v1);

        // Explicit IPAB URI normalizes trailing slash
        expect(await resolveOpenOrExecTarget("ipab://local/notes/a/")).toBe(
          "ipab://local/notes/a",
        );
      } finally {
        process.chdir(originalCwd);
      }
    });
  },
);
