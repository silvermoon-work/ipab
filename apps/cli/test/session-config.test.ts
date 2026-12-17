import { describe, expect, it } from "vitest";
import {
  configKey,
  defaults,
  effectiveConfig,
  parseValue,
  resolveSessionPolicyConfig,
  validateUserConfig,
  type ConfigKey,
} from "../src/config.js";

describe(
  "session.* resource-pressure configuration (TC-13)",
  { tags: ["unit"] },
  () => {
    it("exposes all 12 session.* keys with exact spec defaults (memory triggers opt-in)", () => {
      const expectedDefaults: Record<
        Extract<ConfigKey, `session.${string}`>,
        number | boolean | null
      > = {
        "session.maxManaged": 8,
        "session.idleTimeoutMs": 600000,
        "session.viewportIdleTtlMs": 300000,
        "session.memoryLimitMb": null,
        "session.memoryPressureHighPercent": null,
        "session.memoryPressureLowPercent": 80,
        "session.memorySampleIntervalMs": 30000,
        "session.reclaimNegotiationTimeoutMs": 3000,
        "session.reclaimExitGraceMs": 2000,
        "session.retentionDefaultTtlSeconds": 1800,
        "session.retentionMaxTtlSeconds": 86400,
        "session.reclaimRetainedOnCritical": false,
      };

      for (const [key, expected] of Object.entries(expectedDefaults)) {
        const typedKey = configKey(key);
        expect(defaults[typedKey]).toBe(expected);
        expect(parseValue(typedKey, "default", true)).toBe(expected);
      }

      const items = effectiveConfig({}, { json: false }, {});
      for (const [key, expected] of Object.entries(expectedDefaults)) {
        expect(items.find((item) => item.key === key)).toEqual({
          key,
          value: expected,
          source: "default",
        });
      }
    });

    it("parses valid text and typed values including null/disable boundaries", () => {
      expect(parseValue("session.maxManaged", "1", true)).toBe(1);
      expect(parseValue("session.maxManaged", 16, false)).toBe(16);

      expect(parseValue("session.idleTimeoutMs", "0", true)).toBe(0);
      expect(parseValue("session.idleTimeoutMs", 120000, false)).toBe(120000);

      expect(parseValue("session.viewportIdleTtlMs", "0", true)).toBe(0);
      expect(parseValue("session.viewportIdleTtlMs", 60000, false)).toBe(60000);

      expect(parseValue("session.memoryLimitMb", "null", true)).toBeNull();
      expect(parseValue("session.memoryLimitMb", null, false)).toBeNull();
      expect(parseValue("session.memoryLimitMb", "2048", true)).toBe(2048);
      expect(parseValue("session.memoryLimitMb", 1, false)).toBe(1);

      expect(
        parseValue("session.memoryPressureHighPercent", "null", true),
      ).toBeNull();
      expect(
        parseValue("session.memoryPressureHighPercent", null, false),
      ).toBeNull();
      expect(parseValue("session.memoryPressureHighPercent", "50", true)).toBe(
        50,
      );
      expect(parseValue("session.memoryPressureHighPercent", 99, false)).toBe(
        99,
      );

      expect(parseValue("session.memoryPressureLowPercent", "40", true)).toBe(
        40,
      );
      expect(parseValue("session.memoryPressureLowPercent", 98, false)).toBe(
        98,
      );

      expect(parseValue("session.memorySampleIntervalMs", "0", true)).toBe(0);
      expect(parseValue("session.memorySampleIntervalMs", "5000", true)).toBe(
        5000,
      );
      expect(parseValue("session.memorySampleIntervalMs", 300000, false)).toBe(
        300000,
      );

      expect(
        parseValue("session.reclaimNegotiationTimeoutMs", "500", true),
      ).toBe(500);
      expect(
        parseValue("session.reclaimNegotiationTimeoutMs", 30000, false),
      ).toBe(30000);

      expect(parseValue("session.reclaimExitGraceMs", "500", true)).toBe(500);
      expect(parseValue("session.reclaimExitGraceMs", 30000, false)).toBe(
        30000,
      );

      expect(parseValue("session.retentionDefaultTtlSeconds", "1", true)).toBe(
        1,
      );
      expect(
        parseValue("session.retentionDefaultTtlSeconds", 86400, false),
      ).toBe(86400);

      expect(parseValue("session.retentionMaxTtlSeconds", "60", true)).toBe(60);
      expect(parseValue("session.retentionMaxTtlSeconds", 604800, false)).toBe(
        604800,
      );

      expect(
        parseValue("session.reclaimRetainedOnCritical", "true", true),
      ).toBe(true);
      expect(
        parseValue("session.reclaimRetainedOnCritical", "false", true),
      ).toBe(false);
      expect(parseValue("session.reclaimRetainedOnCritical", true, false)).toBe(
        true,
      );
    });

    it("rejects invalid, negative, NaN, and out-of-range values for all session.* keys", () => {
      const cases: readonly [
        Extract<ConfigKey, `session.${string}`>,
        readonly unknown[],
      ][] = [
        [
          "session.maxManaged",
          [
            0,
            "0",
            -1,
            "-1",
            1.5,
            "1.5",
            NaN,
            null,
            "null",
            "01",
            "",
            "abc",
            true,
          ],
        ],
        [
          "session.idleTimeoutMs",
          [-1, "-1", 1.5, NaN, Infinity, null, "null", "01", "", "abc", false],
        ],
        [
          "session.viewportIdleTtlMs",
          [-1, "-1", 0.5, NaN, null, "null", "00", "", "abc"],
        ],
        [
          "session.memoryLimitMb",
          [
            0,
            "0",
            -512,
            1.5,
            NaN,
            "",
            " 1024 ",
            "abc",
            false,
            Number.MAX_SAFE_INTEGER + 1,
          ],
        ],
        [
          "session.memoryPressureHighPercent",
          [49, "49", 100, "100", 0, -1, 85.5, NaN, "", "abc", true],
        ],
        [
          "session.memoryPressureLowPercent",
          [39, "39", 99, "99", 0, -1, null, "null", 80.5, NaN, "abc"],
        ],
        [
          "session.memorySampleIntervalMs",
          [
            1,
            "1",
            4999,
            "4999",
            300001,
            "300001",
            -1,
            null,
            "null",
            5000.5,
            "abc",
          ],
        ],
        [
          "session.reclaimNegotiationTimeoutMs",
          [0, 499, "499", 30001, "30001", -1, null, "null", 1000.5, "abc"],
        ],
        [
          "session.reclaimExitGraceMs",
          [0, 499, "499", 30001, "30001", -1, null, "null", 1000.5, "abc"],
        ],
        [
          "session.retentionDefaultTtlSeconds",
          [0, "0", 86401, "86401", -1, null, "null", 10.5, "abc"],
        ],
        [
          "session.retentionMaxTtlSeconds",
          [0, 59, "59", 604801, "604801", -1, null, "null", 60.5, "abc"],
        ],
        [
          "session.reclaimRetainedOnCritical",
          ["yes", "1", "0", 1, 0, null, "null", ""],
        ],
      ];

      for (const [key, invalidValues] of cases) {
        for (const bad of invalidValues) {
          expect(() => parseValue(key, bad, typeof bad === "string")).toThrow();
          if (typeof bad === "string") {
            expect(() => parseValue(key, bad, false)).toThrow();
          }
        }
      }
    });

    it("honors environment variable precedence (including legacy env vars) over user config and defaults", () => {
      const envCases: readonly [
        Extract<ConfigKey, `session.${string}`>,
        string,
        string,
        number | boolean | null,
        number | boolean | null,
      ][] = [
        ["session.maxManaged", "IPAB_MAX_MANAGED_SESSIONS", "12", 12, 4],
        [
          "session.idleTimeoutMs",
          "IPAB_SESSION_IDLE_TIMEOUT_MS",
          "0",
          0,
          120000,
        ],
        [
          "session.viewportIdleTtlMs",
          "IPAB_SESSION_VIEWPORT_IDLE_TTL_MS",
          "60000",
          60000,
          180000,
        ],
        [
          "session.memoryLimitMb",
          "IPAB_SESSION_MEMORY_LIMIT_MB",
          "2048",
          2048,
          1024,
        ],
        [
          "session.memoryPressureHighPercent",
          "IPAB_SESSION_MEMORY_PRESSURE_HIGH_PERCENT",
          "90",
          90,
          85,
        ],
        [
          "session.memoryPressureLowPercent",
          "IPAB_SESSION_MEMORY_PRESSURE_LOW_PERCENT",
          "75",
          75,
          70,
        ],
        [
          "session.memorySampleIntervalMs",
          "IPAB_SESSION_MEMORY_SAMPLE_INTERVAL_MS",
          "15000",
          15000,
          60000,
        ],
        [
          "session.reclaimNegotiationTimeoutMs",
          "IPAB_SESSION_RECLAIM_NEGOTIATION_TIMEOUT_MS",
          "5000",
          5000,
          4000,
        ],
        [
          "session.reclaimExitGraceMs",
          "IPAB_SESSION_RECLAIM_EXIT_GRACE_MS",
          "3500",
          3500,
          2500,
        ],
        [
          "session.retentionDefaultTtlSeconds",
          "IPAB_SESSION_RETENTION_DEFAULT_TTL_SECONDS",
          "900",
          900,
          600,
        ],
        [
          "session.retentionMaxTtlSeconds",
          "IPAB_SESSION_RETENTION_MAX_TTL_SECONDS",
          "3600",
          3600,
          7200,
        ],
        [
          "session.reclaimRetainedOnCritical",
          "IPAB_SESSION_RECLAIM_RETAINED_ON_CRITICAL",
          "true",
          true,
          false,
        ],
      ];

      for (const [key, envName, rawEnv, expectedEnv, userVal] of envCases) {
        const fromEnv = effectiveConfig(
          { [key]: userVal },
          { json: false },
          { [envName]: rawEnv },
        ).find((item) => item.key === key);
        expect(fromEnv).toEqual({
          key,
          value: expectedEnv,
          source: "env",
        });

        const fromUser = effectiveConfig(
          { [key]: userVal },
          { json: false },
          {},
        ).find((item) => item.key === key);
        expect(fromUser).toEqual({
          key,
          value: userVal,
          source: "user",
        });
      }

      // Invalid env value rejects cleanly
      expect(() =>
        effectiveConfig(
          {},
          { json: false },
          { IPAB_MAX_MANAGED_SESSIONS: "0" },
        ),
      ).toThrow("session.maxManaged");
      expect(() =>
        effectiveConfig(
          {},
          { json: false },
          { IPAB_SESSION_MEMORY_PRESSURE_HIGH_PERCENT: "40" },
        ),
      ).toThrow("50 to 99");
    });

    it("round-trips valid session.* keys through validateUserConfig and rejects malformed stored entries", () => {
      const valid = validateUserConfig({
        "session.maxManaged": 10,
        "session.memoryLimitMb": null,
        "session.memoryPressureHighPercent": 90,
        "session.memoryPressureLowPercent": 80,
        "session.reclaimRetainedOnCritical": true,
      });
      expect(valid).toEqual({
        "session.maxManaged": 10,
        "session.memoryLimitMb": null,
        "session.memoryPressureHighPercent": 90,
        "session.memoryPressureLowPercent": 80,
        "session.reclaimRetainedOnCritical": true,
      });

      expect(() => validateUserConfig({ "session.maxManaged": 0 })).toThrow(
        "Malformed user configuration",
      );
      expect(() =>
        validateUserConfig({ "session.reclaimRetainedOnCritical": "true" }),
      ).toThrow("Malformed user configuration");
    });

    it("clamps lowPercent >= highPercent and retentionDefault > retentionMax at runtime with diagnostic warnings", () => {
      // Defaults without warning
      const defaultWarnings: string[] = [];
      const defaultPolicy = resolveSessionPolicyConfig(
        effectiveConfig({}, { json: false }, {}),
        (msg) => {
          defaultWarnings.push(msg);
        },
      );
      expect(defaultWarnings).toEqual([]);
      expect(defaultPolicy).toEqual({
        maxManaged: 8,
        idleTimeoutMs: 600000,
        viewportIdleTtlMs: 300000,
        memoryLimitMb: null,
        memoryPressureHighPercent: null,
        memoryPressureLowPercent: 80,
        memorySampleIntervalMs: 30000,
        reclaimNegotiationTimeoutMs: 3000,
        reclaimExitGraceMs: 2000,
        retentionDefaultTtlSeconds: 1800,
        retentionMaxTtlSeconds: 86400,
        reclaimRetainedOnCritical: false,
      });

      // Partial item list falls back to defaults
      expect(resolveSessionPolicyConfig([]).maxManaged).toBe(8);

      // When highPercent is null, high lowPercent does NOT clamp or warn
      const noHighWarnings: string[] = [];
      const noHighPolicy = resolveSessionPolicyConfig(
        effectiveConfig(
          { "session.memoryPressureLowPercent": 98 },
          { json: false },
          {},
        ),
        (msg) => {
          noHighWarnings.push(msg);
        },
      );
      expect(noHighWarnings).toEqual([]);
      expect(noHighPolicy.memoryPressureLowPercent).toBe(98);

      // When low >= high, clamp to Math.max(40, high - 5) and warn
      const clampWarnings: string[] = [];
      const clampedPolicy = resolveSessionPolicyConfig(
        effectiveConfig(
          {
            "session.memoryPressureHighPercent": 75,
            "session.memoryPressureLowPercent": 80,
            "session.retentionDefaultTtlSeconds": 7200,
            "session.retentionMaxTtlSeconds": 3600,
          },
          { json: false },
          {},
        ),
        (msg) => {
          clampWarnings.push(msg);
        },
      );
      expect(clampedPolicy.memoryPressureHighPercent).toBe(75);
      expect(clampedPolicy.memoryPressureLowPercent).toBe(70);
      expect(clampedPolicy.retentionDefaultTtlSeconds).toBe(3600);
      expect(clampedPolicy.retentionMaxTtlSeconds).toBe(3600);
      expect(clampWarnings).toHaveLength(2);
      expect(clampWarnings[0]).toContain("clamped to 70");
      expect(clampWarnings[1]).toContain("clamped to 3600");

      // Equal low === high at 50 clamps to 45
      const eqWarnings: string[] = [];
      const eqPolicy = resolveSessionPolicyConfig(
        effectiveConfig(
          {
            "session.memoryPressureHighPercent": 50,
            "session.memoryPressureLowPercent": 50,
          },
          { json: false },
          {},
        ),
        (msg) => {
          eqWarnings.push(msg);
        },
      );
      expect(eqPolicy.memoryPressureLowPercent).toBe(45);
      expect(eqWarnings).toHaveLength(1);
    });
  },
);
