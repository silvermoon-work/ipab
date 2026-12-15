import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as appSdk from "../src/index.js";
import * as appSdkProtocol from "../src/protocol.js";
import {
  IPAB_ABI_VERSION,
  IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES,
  IPAB_SHUTDOWN_CODE_MAX_CHARS,
  IPAB_SHUTDOWN_GRACE_MAX_MS,
  IPAB_SHUTDOWN_GRACE_MIN_MS,
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IPAB_SHUTDOWN_REASON_MAX_CHARS,
  IpabAbiError,
  type IpabAppContext,
} from "../src/index.js";

const packageRoot = resolve(import.meta.dirname, "..");

describe(
  "TC-01: package boundary, constants, and IpabAbiError",
  { tags: ["unit"] },
  () => {
    it("declares zero runtime dependencies, Node >=22.20.0, and required exports", async () => {
      const raw = await readFile(resolve(packageRoot, "package.json"), "utf8");
      const manifest = JSON.parse(raw) as {
        name?: string;
        private?: boolean;
        dependencies?: Record<string, string>;
        engines?: { node?: string };
        exports?: Record<string, unknown>;
      };

      expect(manifest.name).toBe("@ipab/app-sdk");
      expect(manifest.private).toBe(false);
      expect(
        manifest.dependencies === undefined ||
          Object.keys(manifest.dependencies).length === 0,
      ).toBe(true);
      expect(manifest.engines?.node).toBe(">=22.20.0");
      expect(manifest.exports).toEqual({
        ".": {
          types: "./dist/index.d.ts",
          import: "./dist/index.js",
        },
        "./protocol": {
          types: "./dist/protocol.d.ts",
          import: "./dist/protocol.js",
        },
        "./package.json": "./package.json",
      });
    });

    it("exports authoritative ABI constants and does not export BundleInspection", () => {
      expect(IPAB_ABI_VERSION).toBe(1);
      expect(IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES).toBe(1_048_576);
      expect(IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY).toBe("shutdown-negotiation");
      expect(IPAB_SHUTDOWN_REASON_MAX_CHARS).toBe(1024);
      expect(IPAB_SHUTDOWN_CODE_MAX_CHARS).toBe(64);
      expect(IPAB_SHUTDOWN_GRACE_MIN_MS).toBe(500);
      expect(IPAB_SHUTDOWN_GRACE_MAX_MS).toBe(30_000);
      expect("BundleInspection" in appSdk).toBe(false);
    });

    it("exports shutdown negotiation helpers and protocol guards from main and protocol entries", () => {
      expect(typeof appSdk.hasShutdownNegotiation).toBe("function");
      expect(typeof appSdk.registerShutdownHandler).toBe("function");

      for (const symbol of [
        "IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY",
        "IPAB_SHUTDOWN_REASON_MAX_CHARS",
        "IPAB_SHUTDOWN_CODE_MAX_CHARS",
        "IPAB_SHUTDOWN_GRACE_MIN_MS",
        "IPAB_SHUTDOWN_GRACE_MAX_MS",
        "IPAB_SHUTDOWN_REQUEST_ID_MAX_CHARS",
        "IPAB_SHUTDOWN_CODE_PATTERN",
        "isShutdownRequestReason",
        "isShutdownRequestFrame",
        "isShutdownCancelFrame",
        "isShutdownResponseFrame",
        "sanitizeShutdownReason",
        "sanitizeShutdownCode",
      ] as const) {
        expect(symbol in appSdk).toBe(true);
        expect(symbol in appSdkProtocol).toBe(true);
      }
    });

    it("constructs IpabAbiError with code, name, message, and optional cause", () => {
      const rootCause = new Error("policy denied");
      const err = new IpabAbiError("CHANNEL_FORBIDDEN", "Access denied", {
        cause: rootCause,
      });

      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(IpabAbiError);
      expect(err.name).toBe("IpabAbiError");
      expect(err.code).toBe("CHANNEL_FORBIDDEN");
      expect(err.message).toBe("Access denied");
      expect(err.cause).toBe(rootCause);

      const noCause = new IpabAbiError("OPERATION_FAILED", "Bad input");
      expect(noCause.cause).toBeUndefined();
    });

    it("keeps IpabAppContext strictly to the 6 orthogonal Layer 0 primitives", async () => {
      const typesSource = await readFile(
        resolve(packageRoot, "src/types.ts"),
        "utf8",
      );
      const match = /export interface IpabAppContext \{([\s\S]*?)\n\}/.exec(
        typesSource,
      );
      expect(match).not.toBeNull();
      const body = match![1]!;

      // Verify 6 primitives exist
      expect(body).toContain("readonly abiVersion: number;");
      expect(body).toContain("readonly appCid: string;");
      expect(body).toContain("readonly capabilities: ReadonlySet<string>;");
      expect(body).toContain("get(");
      expect(body).toContain("put(");
      expect(body).toContain("openChannel(");

      // Verify legacy / privileged members are absent from IpabAppContext
      for (const forbidden of [
        "inspectBundle",
        "readFile",
        "readBlock",
        "output",
        "beginOpenSession",
        "deriveBundle",
        "submitBundleResult",
        "cancelOpenSession",
        "reportOpenSession",
        "explorerRead",
        "systemConsole",
        "BundleInspection",
      ]) {
        expect(body).not.toContain(forbidden);
      }

      // Type-level check: exact key set of IpabAppContext is the 6 primitives
      type ExpectedKeys =
        | "abiVersion"
        | "appCid"
        | "capabilities"
        | "get"
        | "put"
        | "openChannel";
      type AssertExactKeys<
        T extends ExpectedKeys,
        U extends keyof IpabAppContext,
      > = [T] extends [U] ? ([U] extends [T] ? true : never) : never;
      const exact: AssertExactKeys<keyof IpabAppContext, ExpectedKeys> = true;
      expect(exact).toBe(true);
    });
  },
);
