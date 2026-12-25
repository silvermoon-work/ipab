import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RELEASE_MANIFEST_URL,
  OFFICIAL_RELEASE_DOWNLOAD_PREFIX,
  assertNoDuplicateJsonKeys,
  bindingsEqual,
  compareSemver,
  evaluateSystemAppCompatibility,
  isPrereleaseSemVer,
  isValidCid,
  isValidSemVerRange,
  parseReleaseManifestJson,
  parseSemVer,
  parseSystemAppManifestJson,
  satisfiesSemVerRange,
  selectReleaseManifestEntry,
  systemAppManifestMatchesReleaseEntry,
  validateReleaseAssetUrl,
  type HostCompatibilityTarget,
  type ReleaseManifest,
  type SystemAppManifest,
} from "../src/system-app-manifest.js";
import {
  fetchStrictHttpsBytes,
  loadReleaseManifest,
  planBindingChanges,
  type FetchLike,
} from "../src/system-app-lifecycle.js";

const VALID_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const OTHER_CID = "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const VALID_SHA = "a".repeat(64);
const VALID_URL = `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.1.0/console.car`;

function makeSystemAppManifest(
  overrides: Partial<Record<string, unknown>> = {},
): SystemAppManifest {
  return parseSystemAppManifestJson(
    JSON.stringify({
      format: 1,
      name: "console",
      version: "0.1.0",
      kernelAbi: "^1.0.0",
      minKernelVersion: "0.3.0",
      l1ApiVersion: "^1.0.0",
      bindings: [
        { kind: "schema", schemaCid: VALID_CID },
        { kind: "fallback" },
      ],
      ...overrides,
    }),
  );
}

function makeReleaseManifest(
  overrides: Partial<Record<string, unknown>> = {},
): ReleaseManifest {
  return parseReleaseManifestJson(
    JSON.stringify({
      format: 1,
      generatedAt: "2026-04-20T00:00:00Z",
      apps: {
        console: [
          {
            version: "0.1.0",
            cid: VALID_CID,
            sha256: VALID_SHA,
            url: VALID_URL,
            kernelAbi: "^1.0.0",
            minKernelVersion: "0.3.0",
            l1ApiVersion: "^1.0.0",
            bindings: [
              { kind: "schema", schemaCid: VALID_CID },
              { kind: "fallback" },
            ],
          },
          {
            version: "0.2.0",
            cid: OTHER_CID,
            sha256: "b".repeat(64),
            url: `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.2.0/console.car`,
            kernelAbi: "^1.0.0",
            minKernelVersion: "0.3.0",
            l1ApiVersion: "^1.0.0",
            bindings: [{ kind: "schema", schemaCid: VALID_CID }],
          },
          {
            version: "0.3.0-rc.1",
            cid: OTHER_CID,
            sha256: "c".repeat(64),
            url: `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v0.3.0-rc.1/console.car`,
            kernelAbi: "^1.0.0",
            minKernelVersion: "0.3.0",
            l1ApiVersion: "^1.0.0",
            bindings: [],
          },
          {
            version: "2.0.0",
            cid: OTHER_CID,
            sha256: "d".repeat(64),
            url: `${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}console-v2.0.0/console.car`,
            kernelAbi: "^2.0.0",
            minKernelVersion: "2.0.0",
            l1ApiVersion: "^2.0.0",
            bindings: [],
          },
        ],
      },
      ...overrides,
    }),
  );
}

describe("system-app-manifest unit tests", { tags: ["unit"] }, () => {
  it.each([
    ["", /Unexpected end/],
    ["{noQuotes:0}", /Expected '"'/],
    ['{"key" 0}', /:/],
    ['{"key":tru}', /token/],
    ['{"key":1 "other":2}', /Expected ',' or '}'/],
    ["[1 2]", /Expected ',' or '\]'/],
    ["{} []", /Unexpected/],
  ])(
    "rejects malformed JSON %j during duplicate-key scanning",
    (text, error) => {
      expect(() => {
        assertNoDuplicateJsonKeys(text);
      }).toThrow(error);
    },
  );

  it("accepts empty containers and treats escaped member names as the same key", () => {
    expect(() => {
      assertNoDuplicateJsonKeys('{"a":[],"b":{},"c":[{}]}');
    }).not.toThrow();
    expect(() => {
      assertNoDuplicateJsonKeys('{"a":1,"\\u0061":2}');
    }).toThrow(/duplicate/i);
  });

  it.each([
    ["1.0.0", "1.0.0-rc", 1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-7", "1.0.0-beta", -1],
    ["1.0.0-beta", "1.0.0-alpha", 1],
    ["1.0.0-beta", "1.0.0-beta+other-build", 0],
  ])("compares prerelease precedence for %s and %s", (a, b, order) => {
    expect(Math.sign(compareSemver(a, b))).toBe(order);
    expect(Math.sign(compareSemver(b, a))).toBe(-order || 0);
    expect(satisfiesSemVerRange(a, `=${b}`)).toBe(order === 0);
    expect(satisfiesSemVerRange(b, `=${a}`)).toBe(order === 0);
  });

  it.each([
    [">1", "2.0.0", "1.99.0"],
    [">1.2", "1.3.0", "1.2.99"],
    ["<=1", "1.99.0", "2.0.0"],
    ["<=1.2", "1.2.99", "1.3.0"],
    ["<=1.2.0", "1.2.0", "1.2.1"],
    [">1.2.0", "1.2.1", "1.2.0"],
    ["1", "1.99.0", "2.0.0"],
    ["1.2.X", "1.2.99", "1.3.0"],
    ["~1", "1.99.0", "2.0.0"],
    ["^0.x", "0.99.0", "1.0.0"],
    [">=1.0.0-rc.2 <1.0.0", "1.0.0-rc.10", "1.0.0-rc.1"],
    ["*", "1.2.0", "1.2.0-rc"],
  ])("applies the boundary of range %s", (range, accepted, rejected) => {
    expect(satisfiesSemVerRange(accepted, range)).toBe(true);
    expect(satisfiesSemVerRange(rejected, range)).toBe(false);
  });

  it.each(["<*", ">X", "1 || ", "9007199254740992.0.0"])(
    "rejects invalid comparator range %j",
    (range) => {
      expect(isValidSemVerRange(range)).toBe(false);
      expect(satisfiesSemVerRange("1.0.0", range)).toBe(false);
    },
  );

  it("rejects versions too large to compare reliably", () => {
    expect(parseSemVer("9007199254740992.0.0")).toBeNull();
    expect(parseSemVer(`1.0.0+${"x".repeat(129)}`)).toBeNull();
    expect(() => compareSemver("invalid", "1.0.0")).toThrow(/Invalid SemVer/);
  });

  it.each([
    [{ extra: true }, /unknown field/],
    [{ kernelAbi: null }, /kernelAbi/],
    [{ minKernelVersion: 1 }, /minKernelVersion/],
    [{ l1ApiVersion: false }, /l1ApiVersion/],
    [{ bindings: null }, /must be an array/],
    [{ bindings: [null] }, /must be an object/],
    [
      { bindings: [{ kind: "schema", key: VALID_CID }] },
      /only "kind" and "schemaCid"/,
    ],
    [
      { bindings: [{ kind: "fallback" }, { kind: "fallback" }] },
      /duplicate fallback/,
    ],
    [{ bindings: [{ kind: "wildcard" }] }, /must be "schema" or "fallback"/],
  ])("rejects invalid system app metadata %j", (overrides, error) => {
    expect(() => makeSystemAppManifest(overrides)).toThrow(error);
  });

  it("rejects an array in place of bundle metadata", () => {
    expect(() => parseSystemAppManifestJson("[]")).toThrow(
      /must be a JSON object/,
    );
  });

  it.each([
    [null, /JSON object/],
    [[], /JSON object/],
    [{ format: 1, apps: {}, extra: true }, /unknown field/],
    [{ format: 2, apps: {} }, /format must be 1/],
    [{ format: 1, apps: null }, /apps must be an object/],
    [{ format: 1, apps: { "Not valid": [{}] } }, /invalid app name/],
    [{ format: 1, apps: { console: [] } }, /non-empty array/],
    [{ format: 1, apps: { console: [null] } }, /must be an object/],
  ])("rejects invalid release catalog shape %j", (raw, error) => {
    expect(() => parseReleaseManifestJson(JSON.stringify(raw))).toThrow(error);
  });

  it.each([
    [{ extra: true }, /unknown field/],
    [{ version: 1 }, /version must be/],
    [{ cid: 0 }, /cid must be/],
    [{ sha256: null }, /sha256 must be/],
    [{ url: false }, /url must be a string/],
    [{ kernelAbi: false }, /kernelAbi must be/],
    [{ minKernelVersion: "^1.0.0" }, /minKernelVersion/],
    [{ l1ApiVersion: null }, /l1ApiVersion/],
  ])("rejects invalid release entry fields %j", (overrides, error) => {
    const entry = makeReleaseManifest().apps.console![0]!;
    expect(() =>
      makeReleaseManifest({ apps: { console: [{ ...entry, ...overrides }] } }),
    ).toThrow(error);
  });

  it.each([
    ["", /non-empty/],
    [
      "https://example.test/releases/latest/download/app.car",
      /fixed release tag/,
    ],
    [`${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}v1/app.zip`, /fixed tag .car/],
    [`${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}/app.car`, /fixed tag .car/],
  ])("rejects nonimmutable or unofficial asset paths %j", (url, error) => {
    expect(() => {
      validateReleaseAssetUrl(url, { requireOfficialPrefix: true });
    }).toThrow(error);
  });

  it("explains missing and unusable Host compatibility metadata", () => {
    const manifest = makeSystemAppManifest();
    expect(
      evaluateSystemAppCompatibility(manifest, {
        kernelAbiVersion: null,
        kernelVersion: "custom",
        l1ApiVersion: null,
      }),
    ).toEqual({
      compatible: false,
      reasons: [
        "Host did not report kernel.abiVersion.",
        'Host kernel version "custom" is not a valid SemVer for minKernelVersion 0.3.0.',
        "App requires l1ApiVersion ^1.0.0, but Host did not report l1ApiVersion.",
      ],
    });
  });

  it("distinguishes invalid selectors, absent versions, prerelease-only catalogs and ambiguous precedence", () => {
    const entries = makeReleaseManifest().apps.console!;
    const host = {
      kernelAbiVersion: "1.1.0",
      kernelVersion: "1.0.0",
      l1ApiVersion: "1.1.0",
    };
    expect(() =>
      selectReleaseManifestEntry("console", entries, host, "bad"),
    ).toThrow(/Invalid --version/);
    expect(() =>
      selectReleaseManifestEntry("console", entries, host, "3.x"),
    ).toThrow(/No release .* matches/);
    expect(() =>
      selectReleaseManifestEntry("console", [entries[2]!], host),
    ).toThrow(/No stable release/);
    expect(
      selectReleaseManifestEntry("console", entries, host, "0.2.x").entry
        .version,
    ).toBe("0.2.0");
    const release = entries[0]!;
    expect(() =>
      selectReleaseManifestEntry(
        "console",
        [release, { ...release, version: `${release.version}+rebuild` }],
        host,
      ),
    ).toThrow(/Ambiguous release/);
  });

  it("reports both directions of missing compatibility metadata in CAR/catalog disagreements", () => {
    const entry = makeReleaseManifest().apps.console![0]!;
    const minimal = makeSystemAppManifest({
      name: "different",
      kernelAbi: "*",
      minKernelVersion: undefined,
      l1ApiVersion: undefined,
    });
    expect(
      systemAppManifestMatchesReleaseEntry("console", minimal, entry),
    ).toEqual([
      'name mismatch: CAR has "different", expected "console"',
      'kernelAbi mismatch: CAR has "*", manifest has "^1.0.0"',
      'minKernelVersion mismatch: CAR has "(none)", manifest has "0.3.0"',
      'l1ApiVersion mismatch: CAR has "(none)", manifest has "^1.0.0"',
    ]);
    const sparse = makeReleaseManifest({
      apps: {
        console: [
          { ...entry, minKernelVersion: undefined, l1ApiVersion: undefined },
        ],
      },
    }).apps.console![0]!;
    expect(
      systemAppManifestMatchesReleaseEntry(
        "console",
        makeSystemAppManifest(),
        sparse,
      ),
    ).toEqual([
      'minKernelVersion mismatch: CAR has "0.3.0", manifest has "(none)"',
      'l1ApiVersion mismatch: CAR has "^1.0.0", manifest has "(none)"',
    ]);
  });

  it("detects duplicate JSON keys at root and nested objects while ignoring strings", () => {
    expect(() => {
      assertNoDuplicateJsonKeys(
        '{"a": 1, "b": "{\\"a\\": 2, \\"a\\": 3}", "c": [{"d": 1}, {"d": 2}]}',
      );
    }).not.toThrow();
    expect(() => {
      assertNoDuplicateJsonKeys('{"a": 1, "a": 2}');
    }).toThrow(/Duplicate JSON key/);
    expect(() => {
      assertNoDuplicateJsonKeys('{"nested": {"k": 1, "k": 2}}');
    }).toThrow(/Duplicate JSON key/);
    expect(() => {
      assertNoDuplicateJsonKeys('{"a": [1, true, null, -3.5e+2]}');
    }).not.toThrow();
  });

  it("validates CIDs and SemVer parsing, comparison, and ranges", () => {
    expect(isValidCid(VALID_CID)).toBe(true);
    expect(isValidCid("not-a-cid")).toBe(false);
    expect(isValidCid("")).toBe(false);

    expect(parseSemVer("1.2.3")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
    });
    expect(parseSemVer("1.2.3-rc.1+build.9")?.prerelease).toEqual(["rc", 1]);
    expect(parseSemVer("v1.2.3")).toBeNull();
    expect(parseSemVer("01.2.3")).toBeNull();
    expect(isPrereleaseSemVer("1.0.0-alpha.1")).toBe(true);
    expect(isPrereleaseSemVer("1.0.0")).toBe(false);

    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0")).toBeLessThan(0);
    expect(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10")).toBeLessThan(0);
    expect(compareSemver("1.0.0-1", "1.0.0-alpha")).toBeLessThan(0);
    expect(compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);

    expect(isValidSemVerRange("^1.2.0")).toBe(true);
    expect(isValidSemVerRange(">=0.3.0 <1.0.0 || ^2.0.0")).toBe(true);
    expect(isValidSemVerRange("~1.2.3")).toBe(true);
    expect(isValidSemVerRange("")).toBe(false);
    expect(isValidSemVerRange("invalid")).toBe(false);

    expect(satisfiesSemVerRange("1.5.0", "^1.2.0")).toBe(true);
    expect(satisfiesSemVerRange("2.0.0", "^1.2.0")).toBe(false);
    expect(satisfiesSemVerRange("0.2.5", "^0.2.3")).toBe(true);
    expect(satisfiesSemVerRange("0.3.0", "^0.2.3")).toBe(false);
    expect(satisfiesSemVerRange("0.0.3", "^0.0.3")).toBe(true);
    expect(satisfiesSemVerRange("0.0.4", "^0.0.3")).toBe(false);
    expect(satisfiesSemVerRange("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfiesSemVerRange("1.3.0", "~1.2.3")).toBe(false);
    expect(satisfiesSemVerRange("0.4.0", ">=0.3.0 <1.0.0")).toBe(true);
    expect(satisfiesSemVerRange("0.2.9", ">=0.3.0 <1.0.0")).toBe(false);
    expect(satisfiesSemVerRange("1.0.0", ">0.9.0 <=1.0.0")).toBe(true);
    expect(satisfiesSemVerRange("1.0.0", "=1.0.0")).toBe(true);
    expect(satisfiesSemVerRange("2.1.0", "^1.0.0 || ^2.0.0")).toBe(true);
    expect(satisfiesSemVerRange("1.2.4-rc.1", "^1.2.0")).toBe(false);
    expect(satisfiesSemVerRange("1.2.3-rc.2", ">=1.2.3-rc.1 <1.2.4")).toBe(
      true,
    );
    expect(satisfiesSemVerRange("bad", "^1.0.0")).toBe(false);
  });

  it("validates SystemAppManifest and ReleaseManifest schemas strictly", () => {
    const manifest = makeSystemAppManifest();
    expect(manifest.name).toBe("console");
    expect(manifest.bindings).toHaveLength(2);

    expect(() =>
      parseSystemAppManifestJson(JSON.stringify({ format: 2 })),
    ).toThrow(/format/);
    expect(() => makeSystemAppManifest({ name: "Bad_Name!" })).toThrow(/name/);
    expect(() => makeSystemAppManifest({ version: "not-semver" })).toThrow(
      /version/,
    );
    expect(() =>
      makeSystemAppManifest({
        bindings: [{ kind: "schema", schemaCid: "not-a-cid" }],
      }),
    ).toThrow(/schemaCid/);
    expect(() =>
      makeSystemAppManifest({
        bindings: [{ kind: "fallback", extra: "bad" }],
      }),
    ).toThrow(/only "kind"/i);
    expect(() =>
      makeSystemAppManifest({
        bindings: [
          { kind: "schema", schemaCid: VALID_CID },
          { kind: "schema", schemaCid: VALID_CID },
        ],
      }),
    ).toThrow(/duplicate/i);

    expect(DEFAULT_RELEASE_MANIFEST_URL).toMatch(/^https:\/\//);
    expect(() => {
      validateReleaseAssetUrl(VALID_URL, { requireOfficialPrefix: true });
    }).not.toThrow();
    expect(() => {
      validateReleaseAssetUrl("https://example.com/a.car", {
        requireOfficialPrefix: true,
      });
    }).toThrow(/must start with/i);
    expect(() => {
      validateReleaseAssetUrl("https://example.com/a.car", {
        requireOfficialPrefix: false,
      });
    }).not.toThrow();
    expect(() => {
      validateReleaseAssetUrl("http://example.com/a.car", {
        requireOfficialPrefix: false,
      });
    }).toThrow(/HTTPS/i);
    expect(() => {
      validateReleaseAssetUrl("https://user:pass@example.com/a.car", {
        requireOfficialPrefix: false,
      });
    }).toThrow(/credentials/i);

    const rm = makeReleaseManifest();
    expect(rm.apps.console).toHaveLength(4);
    expect(() =>
      parseReleaseManifestJson(
        JSON.stringify({
          format: 1,
          generatedAt: "2026-04-20T00:00:00Z",
          apps: { console: [rm.apps.console![0], rm.apps.console![0]] },
        }),
      ),
    ).toThrow(/duplicate/i);

    const deterministic = parseReleaseManifestJson(
      JSON.stringify({
        format: 1,
        apps: { console: [rm.apps.console![0]] },
      }),
    );
    expect(deterministic.generatedAt).toBeUndefined();
    expect(deterministic.apps.console).toHaveLength(1);

    expect(() =>
      parseReleaseManifestJson(
        JSON.stringify({
          format: 1,
          generatedAt: "not-a-timestamp",
          apps: { console: [rm.apps.console![0]] },
        }),
      ),
    ).toThrow(/generatedAt/i);
  });

  it("evaluates host compatibility and selects the highest compatible release", () => {
    const host: HostCompatibilityTarget = {
      kernelAbiVersion: "1.0.0",
      kernelVersion: "0.3.0",
      l1ApiVersion: "1.0.0",
    };
    const manifest = makeSystemAppManifest();
    expect(evaluateSystemAppCompatibility(manifest, host).compatible).toBe(
      true,
    );

    const mismatch = evaluateSystemAppCompatibility(manifest, {
      kernelAbiVersion: "2.0.0",
      kernelVersion: null,
      l1ApiVersion: "0.1.0",
    });
    expect(mismatch.compatible).toBe(false);
    expect(mismatch.reasons).toHaveLength(3);

    const releaseManifest = makeReleaseManifest();
    const consoleEntries = releaseManifest.apps.console!;
    const selected = selectReleaseManifestEntry(
      "console",
      consoleEntries,
      host,
    );
    expect(selected.entry.version).toBe("0.2.0");

    const explicit = selectReleaseManifestEntry(
      "console",
      consoleEntries,
      host,
      "0.1.0",
    );
    expect(explicit.entry.version).toBe("0.1.0");

    const prerelease = selectReleaseManifestEntry(
      "console",
      consoleEntries,
      host,
      "0.3.0-rc.1",
    );
    expect(prerelease.entry.version).toBe("0.3.0-rc.1");

    expect(() =>
      selectReleaseManifestEntry("console", consoleEntries, host, "2.0.0"),
    ).toThrow(/compatible/i);

    expect(() => selectReleaseManifestEntry("missing-app", [], host)).toThrow(
      /no release/i,
    );
  });

  it.each([
    ["a non-object root", null, /must be a JSON object/],
    [
      "an unknown root field",
      { format: 1, extra: true },
      /unknown field "extra"/,
    ],
    ["no apps object", { format: 1, apps: [] }, /apps must be an object/],
    [
      "an unsafe app name",
      { format: 1, apps: { "../console": [] } },
      /invalid app name/,
    ],
    [
      "an empty release history",
      { format: 1, apps: { console: [] } },
      /non-empty array/,
    ],
    [
      "an invalid release entry",
      { format: 1, apps: { console: [null] } },
      /console.*must be an object/,
    ],
  ] as const)("rejects %s in a release manifest", (_, input, error) => {
    expect(() => parseReleaseManifestJson(JSON.stringify(input))).toThrow(
      error,
    );
  });

  it.each([
    ["version", 1, /version must be a valid SemVer/],
    ["cid", "not-a-cid", /cid must be a valid CID/],
    ["sha256", "A".repeat(64), /sha256 must be 64 lowercase hex chars/],
    ["url", null, /url must be a string/],
    ["url", "not a URL", /not a valid URL/],
    [
      "url",
      "https://example.com/releases/latest/download/app.car",
      /fixed release tag/,
    ],
    ["kernelAbi", "any ABI", /kernelAbi must be a valid SemVer range/],
    [
      "minKernelVersion",
      "^0.3.0",
      /minKernelVersion must be a valid exact SemVer/,
    ],
    ["l1ApiVersion", false, /l1ApiVersion must be a valid SemVer range/],
    [
      "bindings",
      [{ kind: "fallback" }, { kind: "fallback" }],
      /duplicate fallback binding/,
    ],
    ["unexpected", true, /unknown field "unexpected"/],
  ] as const)(
    "rejects malformed release entry field %s (%j)",
    (key, value, error) => {
      const valid = makeReleaseManifest().apps.console![0]!;
      expect(() =>
        makeReleaseManifest({
          apps: { console: [{ ...valid, [key]: value }] },
        }),
      ).toThrow(error);
    },
  );

  it("rejects ambiguous release precedence but lets an explicit version select a build", () => {
    const entry = makeReleaseManifest().apps.console![0]!;
    const versions = [
      { ...entry, version: "0.1.0+first" },
      { ...entry, version: "0.1.0+second", cid: OTHER_CID },
    ];
    const host: HostCompatibilityTarget = {
      kernelAbiVersion: "1.0.0",
      kernelVersion: "0.3.0",
      l1ApiVersion: "1.0.0",
    };

    expect(() => selectReleaseManifestEntry("console", versions, host)).toThrow(
      /ambiguous release selection/i,
    );
    expect(
      selectReleaseManifestEntry("console", versions, host, "0.1.0+second")
        .entry.cid,
    ).toBe(OTHER_CID);
    expect(() =>
      selectReleaseManifestEntry("console", versions, host, "^2.0.0"),
    ).toThrow(/No release of "console" matches --version.*Available:/);
    expect(() =>
      selectReleaseManifestEntry("console", versions, host, "nightly"),
    ).toThrow(/Invalid --version "nightly"/);
    expect(() =>
      selectReleaseManifestEntry(
        "console",
        [{ ...entry, version: "0.1.0-rc.1" }],
        host,
      ),
    ).toThrow(/No stable release found.*--version <exact>/);
  });

  it("requires a pinned official CAR for the default manifest but allows custom HTTPS sources", async () => {
    const valid = makeReleaseManifest().apps.console![0]!;
    const fetchImpl = vi.fn<FetchLike>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            format: 1,
            apps: {
              console: [{ ...valid, url: "https://custom.example/app.car" }],
            },
          }),
        ),
      ),
    );
    await expect(loadReleaseManifest({}, { fetchImpl })).rejects.toThrow(
      /must start with/,
    );
    const manifestUrl = "https://custom.example/release-manifest.json";
    await expect(
      loadReleaseManifest({ manifestUrl }, { fetchImpl }),
    ).resolves.toMatchObject({
      source: manifestUrl,
      isOfficial: false,
      manifest: {
        apps: { console: [{ url: "https://custom.example/app.car" }] },
      },
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      DEFAULT_RELEASE_MANIFEST_URL,
      manifestUrl,
    ]);
  });

  it("compares bindings, checks manifest agreement, and plans CAS binding diffs", () => {
    const manifest = makeSystemAppManifest();
    const rm = makeReleaseManifest();
    const entry = rm.apps.console![0]!;
    expect(bindingsEqual(manifest.bindings, entry.bindings)).toBe(true);
    expect(
      systemAppManifestMatchesReleaseEntry("console", manifest, entry),
    ).toEqual([]);

    const diffs = systemAppManifestMatchesReleaseEntry(
      "console",
      makeSystemAppManifest({ version: "9.9.9", bindings: [] }),
      entry,
    );
    expect(diffs.length).toBeGreaterThanOrEqual(2);

    const plan = planBindingChanges({
      operation: "upgrade",
      targetBindings: [
        { kind: "schema", schemaCid: VALID_CID },
        { kind: "fallback" },
      ],
      currentBindingsMap: new Map([
        [`schema:${VALID_CID}`, VALID_CID],
        [`schema:${OTHER_CID}`, VALID_CID],
        ["fallback", OTHER_CID],
      ]),
      previousAppCid: VALID_CID,
      targetAppCid: OTHER_CID,
      noBindings: false,
      forceBindings: false,
    });
    expect(
      plan.filter((item) => item.action === "switch-same-app"),
    ).toHaveLength(2);
    expect(
      plan
        .filter((item) => item.action === "switch-same-app")
        .every((item) => item.willApply),
    ).toBe(true);
    expect(plan.find((item) => item.action === "unchanged")?.willApply).toBe(
      false,
    );

    const rollbackPlan = planBindingChanges({
      operation: "rollback",
      targetBindings: [{ kind: "schema", schemaCid: VALID_CID }],
      currentBindingsMap: new Map([
        [`schema:${VALID_CID}`, OTHER_CID],
        [`schema:${OTHER_CID}`, OTHER_CID],
      ]),
      previousAppCid: OTHER_CID,
      targetAppCid: VALID_CID,
      noBindings: false,
      forceBindings: false,
      rollbackSourceReceipt: {
        format: 3,
        receiptId: "rcpt-test-1",
        operation: "upgrade",
        status: "completed",
        workbenchScope: "workbench:test-device:test-state",
        name: "console",
        createdAt: "2026-04-20T00:00:00.000Z",
        updatedAt: "2026-04-20T00:00:01.000Z",
        manifestSource: "https://example.com/manifest.json",
        from: {
          cid: VALID_CID,
          version: "1.0.0",
          sha256: null,
          carPath: null,
          manifest: null,
        },
        to: {
          cid: OTHER_CID,
          version: "1.1.0",
          sha256: null,
          carPath: null,
          manifest: null,
        },
        beforeHead: null,
        afterRegistrationHead: null,
        afterHead: null,
        registrationOutcome: "applied",
        bindingsPolicy: "applied",
        bindingTransitions: [
          {
            route: `schema(${OTHER_CID})`,
            binding: { kind: "schema", schemaCid: OTHER_CID },
            before: null,
            expected: null,
            target: OTHER_CID,
            action: "create",
            outcome: "applied",
            observedAfter: OTHER_CID,
            provenNullToTarget: true,
          },
        ],
      },
    });
    expect(
      rollbackPlan.find((item) => item.route === `schema(${OTHER_CID})`),
    ).toMatchObject({
      action: "cleanup-added",
      willApply: false,
      currentAppCid: OTHER_CID,
      targetAppCid: null,
    });
  });

  it("fails closed on bad redirect responses and follows no unbounded redirects", async () => {
    const options = {
      maxBytes: 16,
      timeoutMs: 5_000,
      label: "manifest",
      allowedHosts: new Set(["github.com"]),
    };
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 307,
          headers: { location: "/loop" },
        }),
      ),
    );
    await expect(
      fetchStrictHttpsBytes("https://github.com/loop", {
        ...options,
        fetchImpl,
      }),
    ).rejects.toThrow(/Too many redirects/);
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
    expect(fetchImpl.mock.calls.length).toBeLessThan(20);

    await expect(
      fetchStrictHttpsBytes("https://github.com/moved", {
        ...options,
        fetchImpl: () => Promise.resolve(new Response(null, { status: 308 })),
      }),
    ).rejects.toThrow(/missing Location header/);
    await expect(
      fetchStrictHttpsBytes("https://github.com/missing", {
        ...options,
        fetchImpl: () =>
          Promise.resolve(
            new Response("not a manifest", {
              status: 404,
              statusText: "Not Found",
            }),
          ),
      }),
    ).rejects.toThrow(/Failed to fetch manifest \(404 Not Found\)/);
  });

  it("forwards caller cancellation to manifest transport", async () => {
    const caller = new AbortController();
    const fetchImpl = vi.fn((_url: string | URL, request?: RequestInit) => {
      caller.abort(new Error("cancelled by caller"));
      request?.signal?.throwIfAborted();
      return Promise.resolve(new Response("unexpected successful transfer"));
    });
    await expect(
      fetchStrictHttpsBytes("https://github.com/manifest", {
        maxBytes: 1024,
        timeoutMs: 5_000,
        label: "manifest",
        allowedHosts: null,
        signal: caller.signal,
        fetchImpl,
      }),
    ).rejects.toThrow(/Failed to fetch manifest.*cancelled by caller/);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("enforces HTTPS-only, redirect allowlists, and byte limits in fetchStrictHttpsBytes", async () => {
    await expect(
      fetchStrictHttpsBytes("http://example.com/manifest.json", {
        maxBytes: 1024,
        timeoutMs: 5000,
        label: "manifest",
        allowedHosts: new Set(["example.com"]),
      }),
    ).rejects.toThrow(/HTTPS/i);

    let calls = 0;
    const redirectFetch: typeof fetch = (input) => {
      calls += 1;
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (calls === 1) {
        expect(url).toBe("https://github.com/a");
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              location: "https://objects.githubusercontent.com/b",
            },
          }),
        );
      }
      expect(url).toBe("https://objects.githubusercontent.com/b");
      return Promise.resolve(new Response("ok-bytes", { status: 200 }));
    };
    const bytes = await fetchStrictHttpsBytes("https://github.com/a", {
      maxBytes: 1024,
      timeoutMs: 5000,
      label: "asset",
      allowedHosts: new Set(["github.com", "objects.githubusercontent.com"]),
      fetchImpl: redirectFetch,
    });
    expect(new TextDecoder().decode(bytes)).toBe("ok-bytes");

    await expect(
      fetchStrictHttpsBytes("https://github.com/a", {
        maxBytes: 1024,
        timeoutMs: 5000,
        label: "asset",
        allowedHosts: new Set(["github.com", "objects.githubusercontent.com"]),
        fetchImpl: () =>
          Promise.resolve(
            new Response(null, {
              status: 302,
              headers: { location: "https://evil.example.com/b" },
            }),
          ),
      }),
    ).rejects.toThrow(/host/i);

    await expect(
      fetchStrictHttpsBytes("https://github.com/big", {
        maxBytes: 10,
        timeoutMs: 5000,
        label: "asset",
        allowedHosts: new Set(["github.com"]),
        fetchImpl: () =>
          Promise.resolve(
            new Response("0123456789abcdef", {
              status: 200,
              headers: { "content-length": "16" },
            }),
          ),
      }),
    ).rejects.toThrow(/exceed|limit|large/i);

    await expect(
      fetchStrictHttpsBytes("https://github.com/stream-big", {
        maxBytes: 5,
        timeoutMs: 5000,
        label: "asset",
        allowedHosts: new Set(["github.com"]),
        fetchImpl: () =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array([1, 2, 3, 4]));
                  controller.enqueue(new Uint8Array([5, 6, 7, 8]));
                  controller.close();
                },
              }),
              { status: 200 },
            ),
          ),
      }),
    ).rejects.toThrow(/exceed|limit|large/i);
  });
});
