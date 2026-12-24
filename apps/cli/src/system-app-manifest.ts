import { CID } from "multiformats/cid";

export const DEFAULT_RELEASE_MANIFEST_URL =
  "https://github.com/silvermoon-work/ipab-apps/releases/download/system-apps-index/release-manifest.json";

export const OFFICIAL_SYSTEM_APP_NAMES = [
  "bundle-inspector",
  "system-console",
  "template-viewer",
  "webapp-viewer",
  "wiki-viewer",
] as const;

export const OFFICIAL_RELEASE_DOWNLOAD_PREFIX =
  "https://github.com/silvermoon-work/ipab-apps/releases/download/";

export const OFFICIAL_REDIRECT_ALLOWED_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

const APP_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const EXACT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const ALLOWED_SYSTEM_APP_KEYS = new Set([
  "format",
  "name",
  "version",
  "kernelAbi",
  "minKernelVersion",
  "l1ApiVersion",
  "bindings",
]);

const ALLOWED_RELEASE_ROOT_KEYS = new Set(["format", "generatedAt", "apps"]);

const ALLOWED_RELEASE_ENTRY_KEYS = new Set([
  "version",
  "cid",
  "sha256",
  "url",
  "kernelAbi",
  "minKernelVersion",
  "l1ApiVersion",
  "bindings",
]);

export type SystemAppBinding =
  | { readonly kind: "schema"; readonly schemaCid: string }
  | { readonly kind: "fallback" };

export interface SystemAppManifest {
  readonly format: 1;
  readonly name: string;
  readonly version: string;
  readonly kernelAbi: string;
  readonly minKernelVersion?: string;
  readonly l1ApiVersion?: string;
  readonly bindings: readonly SystemAppBinding[];
}

export interface ReleaseManifestEntry {
  readonly version: string;
  readonly cid: string;
  readonly sha256: string;
  readonly url: string;
  readonly kernelAbi: string;
  readonly minKernelVersion?: string;
  readonly l1ApiVersion?: string;
  readonly bindings: readonly SystemAppBinding[];
}

export interface ReleaseManifest {
  readonly format: 1;
  readonly generatedAt?: string;
  readonly apps: Readonly<Record<string, readonly ReleaseManifestEntry[]>>;
}

export interface ParsedSemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
  readonly build?: string;
}

export interface HostCompatibilityTarget {
  readonly kernelAbiVersion: string | null;
  readonly kernelVersion: string | null;
  readonly l1ApiVersion: string | null;
}

export interface CompatibilityResult {
  readonly compatible: boolean;
  readonly reasons: readonly string[];
}

export function assertNoDuplicateJsonKeys(jsonText: string): void {
  let i = 0;
  const len = jsonText.length;

  function skipWhitespace(): void {
    while (i < len) {
      const ch = jsonText.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  }

  function parseString(): string {
    if (jsonText[i] !== '"') {
      throw new SyntaxError(`Expected '"' at offset ${String(i)}`);
    }
    const start = i;
    i += 1;
    while (i < len) {
      const ch = jsonText[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return JSON.parse(jsonText.slice(start, i)) as string;
      }
      i += 1;
    }
    throw new SyntaxError("Unterminated JSON string");
  }

  function parseValue(): void {
    skipWhitespace();
    if (i >= len) throw new SyntaxError("Unexpected end of JSON input");
    const ch = jsonText[i];
    if (ch === "{") {
      i += 1;
      skipWhitespace();
      const seen = new Set<string>();
      if (jsonText[i] === "}") {
        i += 1;
        return;
      }
      while (i < len) {
        skipWhitespace();
        const key = parseString();
        if (seen.has(key)) {
          throw new Error(`Duplicate JSON key "${key}"`);
        }
        seen.add(key);
        skipWhitespace();
        if (jsonText[i] !== ":") {
          throw new SyntaxError(`Expected ':' at offset ${String(i)}`);
        }
        i += 1;
        parseValue();
        skipWhitespace();
        if (jsonText[i] === ",") {
          i += 1;
          continue;
        }
        if (jsonText[i] === "}") {
          i += 1;
          return;
        }
        throw new SyntaxError(`Expected ',' or '}' at offset ${String(i)}`);
      }
      throw new SyntaxError("Unterminated JSON object");
    }
    if (ch === "[") {
      i += 1;
      skipWhitespace();
      if (jsonText[i] === "]") {
        i += 1;
        return;
      }
      while (i < len) {
        parseValue();
        skipWhitespace();
        if (jsonText[i] === ",") {
          i += 1;
          continue;
        }
        if (jsonText[i] === "]") {
          i += 1;
          return;
        }
        throw new SyntaxError(`Expected ',' or ']' at offset ${String(i)}`);
      }
      throw new SyntaxError("Unterminated JSON array");
    }
    if (ch === '"') {
      parseString();
      return;
    }
    const rest = jsonText.slice(i);
    const primMatch =
      /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
        rest,
      );
    if (!primMatch) {
      throw new SyntaxError(`Unexpected token at offset ${String(i)}`);
    }
    i += primMatch[0].length;
  }

  parseValue();
  skipWhitespace();
  if (i !== len) {
    throw new SyntaxError(`Unexpected trailing token at offset ${String(i)}`);
  }
}

export function isValidCid(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    return false;
  }
  try {
    CID.parse(value);
    return true;
  } catch {
    return false;
  }
}

export function parseSemVer(value: string): ParsedSemVer | null {
  if (typeof value !== "string" || value.length > 128) return null;
  const match = EXACT_SEMVER_RE.exec(value);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease = match[4]
    ? match[4]
        .split(".")
        .map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major,
    minor,
    patch,
    prerelease,
    ...(match[5] !== undefined ? { build: match[5] } : {}),
  };
}

export function isPrereleaseSemVer(value: string): boolean {
  const parsed = parseSemVer(value);
  return parsed !== null && parsed.prerelease.length > 0;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  if (!pa || !pb) {
    throw new Error(`Invalid SemVer comparison: "${a}" vs "${b}"`);
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    if (typeof ai === "number" && typeof bi === "number") return ai - bi;
    if (typeof ai === "number") return -1;
    if (typeof bi === "number") return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

interface PrimitiveComparator {
  readonly op: "=" | ">" | ">=" | "<" | "<=";
  readonly version: ParsedSemVer;
}

const TOKEN_RE =
  /^(>=|<=|>|<|=|\^|~)?(0|[1-9]\d*|x|X|\*)(?:\.(0|[1-9]\d*|x|X|\*)(?:\.(0|[1-9]\d*|x|X|\*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?)?)?$/;

function compareParsed(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    if (typeof ai === "number" && typeof bi === "number") return ai - bi;
    if (typeof ai === "number") return -1;
    if (typeof bi === "number") return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function isWildcard(part: string | undefined): boolean {
  return part === undefined || part === "*" || part === "x" || part === "X";
}

function expandComparatorToken(token: string): PrimitiveComparator[] | null {
  const m = TOKEN_RE.exec(token);
  if (!m) return null;
  const op = (m[1] ?? "=") as "=" | ">" | ">=" | "<" | "<=" | "^" | "~";
  const majorRaw = m[2]!;
  const minorRaw = m[3];
  const patchRaw = m[4];
  const preRaw = m[5];

  const prerelease = preRaw
    ? preRaw.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p))
    : [];

  if (isWildcard(majorRaw)) {
    if (op === ">" || op === "<") return null;
    return [
      { op: ">=", version: { major: 0, minor: 0, patch: 0, prerelease: [] } },
    ];
  }

  const major = Number(majorRaw);
  const minorWild = isWildcard(minorRaw);
  const patchWild = isWildcard(patchRaw);
  const minor = minorWild ? 0 : Number(minorRaw);
  const patch = patchWild ? 0 : Number(patchRaw);

  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  const base: ParsedSemVer = { major, minor, patch, prerelease };

  if (op === "^") {
    let upper: ParsedSemVer;
    if (major > 0 || minorWild) {
      upper = { major: major + 1, minor: 0, patch: 0, prerelease: [0] };
    } else if (minor > 0 || patchWild) {
      upper = { major: 0, minor: minor + 1, patch: 0, prerelease: [0] };
    } else {
      upper = { major: 0, minor: 0, patch: patch + 1, prerelease: [0] };
    }
    return [
      { op: ">=", version: base },
      { op: "<", version: upper },
    ];
  }

  if (op === "~") {
    const upper: ParsedSemVer = minorWild
      ? { major: major + 1, minor: 0, patch: 0, prerelease: [0] }
      : { major, minor: minor + 1, patch: 0, prerelease: [0] };
    return [
      { op: ">=", version: base },
      { op: "<", version: upper },
    ];
  }

  if (op === "=") {
    if (minorWild) {
      return [
        { op: ">=", version: { major, minor: 0, patch: 0, prerelease: [] } },
        {
          op: "<",
          version: { major: major + 1, minor: 0, patch: 0, prerelease: [0] },
        },
      ];
    }
    if (patchWild) {
      return [
        { op: ">=", version: { major, minor, patch: 0, prerelease: [] } },
        {
          op: "<",
          version: { major, minor: minor + 1, patch: 0, prerelease: [0] },
        },
      ];
    }
    return [{ op: "=", version: base }];
  }

  if (op === ">" && minorWild) {
    return [
      {
        op: ">=",
        version: { major: major + 1, minor: 0, patch: 0, prerelease: [] },
      },
    ];
  }
  if (op === ">" && patchWild) {
    return [
      {
        op: ">=",
        version: { major, minor: minor + 1, patch: 0, prerelease: [] },
      },
    ];
  }
  if (op === "<=" && minorWild) {
    return [
      {
        op: "<",
        version: { major: major + 1, minor: 0, patch: 0, prerelease: [0] },
      },
    ];
  }
  if (op === "<=" && patchWild) {
    return [
      {
        op: "<",
        version: { major, minor: minor + 1, patch: 0, prerelease: [0] },
      },
    ];
  }

  return [{ op, version: base }];
}

export function isValidSemVerRange(range: string): boolean {
  if (typeof range !== "string") return false;
  const trimmed = range.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return false;
  const clauses = trimmed.split("||");
  for (const clause of clauses) {
    const tokens = clause.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return false;
    for (const token of tokens) {
      if (!expandComparatorToken(token)) return false;
    }
  }
  return true;
}

export function satisfiesSemVerRange(version: string, range: string): boolean {
  const parsed = parseSemVer(version);
  if (!parsed) return false;
  if (!isValidSemVerRange(range)) return false;

  const clauses = range.trim().split("||");
  for (const clause of clauses) {
    const tokens = clause.trim().split(/\s+/).filter(Boolean);
    const comparators: PrimitiveComparator[] = [];
    for (const token of tokens) {
      const expanded = expandComparatorToken(token);
      if (!expanded) return false;
      comparators.push(...expanded);
    }

    let matchesAll = true;
    for (const cmp of comparators) {
      const c = compareParsed(parsed, cmp.version);
      if (cmp.op === "=" && c !== 0) matchesAll = false;
      else if (cmp.op === ">" && c <= 0) matchesAll = false;
      else if (cmp.op === ">=" && c < 0) matchesAll = false;
      else if (cmp.op === "<" && c >= 0) matchesAll = false;
      else if (cmp.op === "<=" && c > 0) matchesAll = false;
      if (!matchesAll) break;
    }
    if (!matchesAll) continue;

    // SemVer prerelease rule: a prerelease version only satisfies a comparator set
    // if at least one comparator in that clause has a prerelease tag on the same [major, minor, patch] tuple.
    if (parsed.prerelease.length > 0) {
      const allowedByPrerelease = comparators.some(
        (cmp) =>
          cmp.version.prerelease.length > 0 &&
          cmp.version.major === parsed.major &&
          cmp.version.minor === parsed.minor &&
          cmp.version.patch === parsed.patch,
      );
      if (!allowedByPrerelease) continue;
    }

    return true;
  }

  return false;
}

function parseBindingsArray(raw: unknown, label: string): SystemAppBinding[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${label} must be an array`);
  }
  const seenSchemas = new Set<string>();
  let seenFallback = false;
  const result: SystemAppBinding[] = [];

  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`${label}[${String(i)}] must be an object`);
    }
    const obj = item as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (obj.kind === "schema") {
      if (keys.length !== 2 || !keys.includes("schemaCid")) {
        throw new Error(
          `${label}[${String(i)}] schema binding must have only "kind" and "schemaCid"`,
        );
      }
      if (typeof obj.schemaCid !== "string" || !isValidCid(obj.schemaCid)) {
        throw new Error(`${label}[${String(i)}].schemaCid must be a valid CID`);
      }
      if (seenSchemas.has(obj.schemaCid)) {
        throw new Error(
          `${label} contains duplicate schema binding "${obj.schemaCid}"`,
        );
      }
      seenSchemas.add(obj.schemaCid);
      result.push({ kind: "schema", schemaCid: obj.schemaCid });
    } else if (obj.kind === "fallback") {
      if (keys.length !== 1) {
        throw new Error(
          `${label}[${String(i)}] fallback binding must have only "kind"`,
        );
      }
      if (seenFallback) {
        throw new Error(`${label} contains duplicate fallback binding`);
      }
      seenFallback = true;
      result.push({ kind: "fallback" });
    } else {
      throw new Error(
        `${label}[${String(i)}].kind must be "schema" or "fallback"`,
      );
    }
  }

  return result;
}

export function validateSystemAppManifest(raw: unknown): SystemAppManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("system-app.json must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_SYSTEM_APP_KEYS.has(key)) {
      throw new Error(`system-app.json has unknown field "${key}"`);
    }
  }
  if (obj.format !== 1) {
    throw new Error("system-app.json format must be 1");
  }
  if (typeof obj.name !== "string" || !APP_NAME_RE.test(obj.name)) {
    throw new Error("system-app.json name is invalid");
  }
  if (typeof obj.version !== "string" || !parseSemVer(obj.version)) {
    throw new Error("system-app.json version must be a valid SemVer");
  }
  if (typeof obj.kernelAbi !== "string" || !isValidSemVerRange(obj.kernelAbi)) {
    throw new Error("system-app.json kernelAbi must be a valid SemVer range");
  }
  if (
    obj.minKernelVersion !== undefined &&
    (typeof obj.minKernelVersion !== "string" ||
      !parseSemVer(obj.minKernelVersion))
  ) {
    throw new Error(
      "system-app.json minKernelVersion must be a valid exact SemVer",
    );
  }
  if (
    obj.l1ApiVersion !== undefined &&
    (typeof obj.l1ApiVersion !== "string" ||
      !isValidSemVerRange(obj.l1ApiVersion))
  ) {
    throw new Error(
      "system-app.json l1ApiVersion must be a valid SemVer range",
    );
  }
  const bindings = parseBindingsArray(obj.bindings, "system-app.json bindings");
  return {
    format: 1,
    name: obj.name,
    version: obj.version,
    kernelAbi: obj.kernelAbi,
    ...(typeof obj.minKernelVersion === "string"
      ? { minKernelVersion: obj.minKernelVersion }
      : {}),
    ...(typeof obj.l1ApiVersion === "string"
      ? { l1ApiVersion: obj.l1ApiVersion }
      : {}),
    bindings,
  };
}

export function parseSystemAppManifestJson(text: string): SystemAppManifest {
  assertNoDuplicateJsonKeys(text);
  return validateSystemAppManifest(JSON.parse(text));
}

export function validateReleaseAssetUrl(
  urlText: string,
  opts?: { readonly requireOfficialPrefix?: boolean },
): void {
  if (typeof urlText !== "string" || urlText.length === 0) {
    throw new Error("release-manifest entry.url must be a non-empty URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch (err) {
    throw new Error(
      `release-manifest entry.url is not a valid URL: "${urlText}"`,
      {
        cause: err,
      },
    );
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `release-manifest entry.url must use https://: "${urlText}"`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      `release-manifest entry.url must not embed credentials: "${urlText}"`,
    );
  }
  if (parsed.pathname.includes("/releases/latest/download/")) {
    throw new Error(
      `release-manifest entry.url must use a fixed release tag, not /releases/latest/download/: "${urlText}"`,
    );
  }
  if (opts?.requireOfficialPrefix) {
    if (!urlText.startsWith(OFFICIAL_RELEASE_DOWNLOAD_PREFIX)) {
      throw new Error(
        `release-manifest entry.url must start with "${OFFICIAL_RELEASE_DOWNLOAD_PREFIX}": "${urlText}"`,
      );
    }
    const rest = urlText.slice(OFFICIAL_RELEASE_DOWNLOAD_PREFIX.length);
    const parts = rest.split("/");
    if (
      parts.length !== 2 ||
      !parts[0] ||
      !parts[1] ||
      parts[0] === "latest" ||
      !parts[1].endsWith(".car")
    ) {
      throw new Error(
        `release-manifest entry.url must point to a fixed tag .car asset: "${urlText}"`,
      );
    }
  }
}

export function validateReleaseManifest(
  raw: unknown,
  opts?: { readonly requireOfficialAssetUrls?: boolean },
): ReleaseManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("release-manifest.json must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_RELEASE_ROOT_KEYS.has(key)) {
      throw new Error(`release-manifest.json has unknown field "${key}"`);
    }
  }
  if (obj.format !== 1) {
    throw new Error("release-manifest.json format must be 1");
  }
  if (
    obj.generatedAt !== undefined &&
    (typeof obj.generatedAt !== "string" ||
      Number.isNaN(Date.parse(obj.generatedAt)))
  ) {
    throw new Error(
      "release-manifest.json generatedAt must be an ISO timestamp",
    );
  }
  if (
    typeof obj.apps !== "object" ||
    obj.apps === null ||
    Array.isArray(obj.apps)
  ) {
    throw new Error("release-manifest.json apps must be an object");
  }

  const appsOut: Record<string, ReleaseManifestEntry[]> = {};
  for (const [appName, rawEntries] of Object.entries(
    obj.apps as Record<string, unknown>,
  )) {
    if (!APP_NAME_RE.test(appName)) {
      throw new Error(
        `release-manifest.json has invalid app name "${appName}"`,
      );
    }
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
      throw new Error(
        `release-manifest.json apps["${appName}"] must be a non-empty array`,
      );
    }
    const seenVersions = new Set<string>();
    const entries: ReleaseManifestEntry[] = [];
    for (let i = 0; i < rawEntries.length; i += 1) {
      const item: unknown = rawEntries[i];
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw new Error(
          `release-manifest.json apps["${appName}"][${String(i)}] must be an object`,
        );
      }
      const entryObj = item as Record<string, unknown>;
      for (const key of Object.keys(entryObj)) {
        if (!ALLOWED_RELEASE_ENTRY_KEYS.has(key)) {
          throw new Error(
            `release-manifest.json apps["${appName}"][${String(i)}] has unknown field "${key}"`,
          );
        }
      }
      if (
        typeof entryObj.version !== "string" ||
        !parseSemVer(entryObj.version)
      ) {
        throw new Error(
          `release-manifest.json apps["${appName}"][${String(i)}].version must be a valid SemVer`,
        );
      }
      if (seenVersions.has(entryObj.version)) {
        throw new Error(
          `release-manifest.json apps["${appName}"] contains duplicate version "${entryObj.version}"`,
        );
      }
      seenVersions.add(entryObj.version);

      if (typeof entryObj.cid !== "string" || !isValidCid(entryObj.cid)) {
        throw new Error(
          `release-manifest.json apps["${appName}"][${String(i)}].cid must be a valid CID`,
        );
      }
      if (
        typeof entryObj.sha256 !== "string" ||
        !SHA256_RE.test(entryObj.sha256)
      ) {
        throw new Error(
          `release-manifest.json apps["${appName}"][${String(i)}].sha256 must be 64 lowercase hex chars`,
        );
      }
      if (typeof entryObj.url !== "string") {
        throw new Error(
          `release-manifest.json apps["${appName}"][${String(i)}].url must be a string`,
        );
      }
      validateReleaseAssetUrl(entryObj.url, {
        requireOfficialPrefix: opts?.requireOfficialAssetUrls ?? false,
      });

      if (
        typeof entryObj.kernelAbi !== "string" ||
        !isValidSemVerRange(entryObj.kernelAbi)
      ) {
        throw new Error(
          `release-manifest.json apps["${appName}"][${String(i)}].kernelAbi must be a valid SemVer range`,
        );
      }
      if (
        entryObj.minKernelVersion !== undefined &&
        (typeof entryObj.minKernelVersion !== "string" ||
          !parseSemVer(entryObj.minKernelVersion))
      ) {
        throw new Error(
          `release-manifest.json apps["${appName}"][${String(i)}].minKernelVersion must be a valid exact SemVer`,
        );
      }
      if (
        entryObj.l1ApiVersion !== undefined &&
        (typeof entryObj.l1ApiVersion !== "string" ||
          !isValidSemVerRange(entryObj.l1ApiVersion))
      ) {
        throw new Error(
          `release-manifest.json apps["${appName}"][${String(i)}].l1ApiVersion must be a valid SemVer range`,
        );
      }
      const bindings = parseBindingsArray(
        entryObj.bindings,
        `release-manifest.json apps["${appName}"][${String(i)}].bindings`,
      );
      entries.push({
        version: entryObj.version,
        cid: entryObj.cid,
        sha256: entryObj.sha256,
        url: entryObj.url,
        kernelAbi: entryObj.kernelAbi,
        ...(typeof entryObj.minKernelVersion === "string"
          ? { minKernelVersion: entryObj.minKernelVersion }
          : {}),
        ...(typeof entryObj.l1ApiVersion === "string"
          ? { l1ApiVersion: entryObj.l1ApiVersion }
          : {}),
        bindings,
      });
    }
    appsOut[appName] = entries;
  }

  return {
    format: 1,
    ...(typeof obj.generatedAt === "string"
      ? { generatedAt: obj.generatedAt }
      : {}),
    apps: appsOut,
  };
}

export function parseReleaseManifestJson(
  text: string,
  opts?: { readonly requireOfficialAssetUrls?: boolean },
): ReleaseManifest {
  assertNoDuplicateJsonKeys(text);
  return validateReleaseManifest(JSON.parse(text), opts);
}

export function evaluateSystemAppCompatibility(
  spec: {
    readonly kernelAbi: string;
    readonly minKernelVersion?: string;
    readonly l1ApiVersion?: string;
  },
  host: HostCompatibilityTarget,
): CompatibilityResult {
  const reasons: string[] = [];

  if (!host.kernelAbiVersion) {
    reasons.push("Host did not report kernel.abiVersion.");
  } else if (!satisfiesSemVerRange(host.kernelAbiVersion, spec.kernelAbi)) {
    reasons.push(
      `kernelAbi ${spec.kernelAbi} is incompatible with Kernel ABI ${host.kernelAbiVersion}.`,
    );
  }

  if (spec.minKernelVersion) {
    if (!host.kernelVersion) {
      reasons.push(
        `App requires minKernelVersion ${spec.minKernelVersion}, but Host did not report kernel implementation version.`,
      );
    } else if (!parseSemVer(host.kernelVersion)) {
      reasons.push(
        `Host kernel version "${host.kernelVersion}" is not a valid SemVer for minKernelVersion ${spec.minKernelVersion}.`,
      );
    } else if (compareSemver(host.kernelVersion, spec.minKernelVersion) < 0) {
      reasons.push(
        `Kernel version ${host.kernelVersion} is older than minKernelVersion ${spec.minKernelVersion}.`,
      );
    }
  }

  if (spec.l1ApiVersion) {
    if (!host.l1ApiVersion) {
      reasons.push(
        `App requires l1ApiVersion ${spec.l1ApiVersion}, but Host did not report l1ApiVersion.`,
      );
    } else if (!satisfiesSemVerRange(host.l1ApiVersion, spec.l1ApiVersion)) {
      reasons.push(
        `l1ApiVersion ${spec.l1ApiVersion} is incompatible with Host l1ApiVersion ${host.l1ApiVersion}.`,
      );
    }
  }

  return { compatible: reasons.length === 0, reasons };
}

export interface SelectReleaseEntryResult {
  readonly entry: ReleaseManifestEntry;
  readonly considered: number;
  readonly compatibility: CompatibilityResult;
}

export function selectReleaseManifestEntry(
  appName: string,
  entries: readonly ReleaseManifestEntry[],
  host: HostCompatibilityTarget,
  versionSpec?: string,
): SelectReleaseEntryResult {
  if (entries.length === 0) {
    throw new Error(`No release entries found for system app "${appName}".`);
  }

  let matching: ReleaseManifestEntry[];
  if (versionSpec !== undefined) {
    const trimmed = versionSpec.trim();
    if (parseSemVer(trimmed)) {
      matching = entries.filter((e) => e.version === trimmed);
    } else if (isValidSemVerRange(trimmed)) {
      matching = entries.filter((e) =>
        satisfiesSemVerRange(e.version, trimmed),
      );
    } else {
      throw new Error(
        `Invalid --version "${versionSpec}": expected an exact SemVer or SemVer range.`,
      );
    }
    if (matching.length === 0) {
      const available = entries.map((e) => e.version).join(", ");
      throw new Error(
        `No release of "${appName}" matches --version "${versionSpec}". Available: ${available}.`,
      );
    }
  } else {
    matching = entries.filter((e) => !isPrereleaseSemVer(e.version));
    if (matching.length === 0) {
      throw new Error(
        `No stable release found for "${appName}". Pass --version <exact> to install a prerelease.`,
      );
    }
  }

  const compatible: ReleaseManifestEntry[] = [];
  const incompatibilities: string[] = [];
  for (const entry of matching) {
    const compat = evaluateSystemAppCompatibility(entry, host);
    if (compat.compatible) {
      compatible.push(entry);
    } else {
      incompatibilities.push(`${entry.version}: ${compat.reasons.join(" ")}`);
    }
  }

  if (compatible.length === 0) {
    throw new Error(
      `No compatible release of "${appName}" for this Host/Kernel.\n${incompatibilities.join("\n")}`,
    );
  }

  compatible.sort((a, b) => compareSemver(b.version, a.version));
  if (
    compatible.length > 1 &&
    compareSemver(compatible[0]!.version, compatible[1]!.version) === 0
  ) {
    throw new Error(
      `Ambiguous release selection for "${appName}": multiple compatible entries share version ${compatible[0]!.version}.`,
    );
  }

  return {
    entry: compatible[0]!,
    considered: entries.length,
    compatibility: evaluateSystemAppCompatibility(compatible[0]!, host),
  };
}

export function bindingsEqual(
  a: readonly SystemAppBinding[],
  b: readonly SystemAppBinding[],
): boolean {
  if (a.length !== b.length) return false;
  const norm = (list: readonly SystemAppBinding[]): string[] =>
    list
      .map((item) =>
        item.kind === "fallback" ? "fallback" : `schema:${item.schemaCid}`,
      )
      .sort();
  const na = norm(a);
  const nb = norm(b);
  return na.every((val, idx) => val === nb[idx]);
}

export function systemAppManifestMatchesReleaseEntry(
  appName: string,
  manifest: SystemAppManifest,
  entry: ReleaseManifestEntry,
): string[] {
  const diffs: string[] = [];
  if (manifest.name !== appName) {
    diffs.push(
      `name mismatch: CAR has "${manifest.name}", expected "${appName}"`,
    );
  }
  if (manifest.version !== entry.version) {
    diffs.push(
      `version mismatch: CAR has "${manifest.version}", manifest has "${entry.version}"`,
    );
  }
  if (manifest.kernelAbi !== entry.kernelAbi) {
    diffs.push(
      `kernelAbi mismatch: CAR has "${manifest.kernelAbi}", manifest has "${entry.kernelAbi}"`,
    );
  }
  if (
    (manifest.minKernelVersion ?? undefined) !==
    (entry.minKernelVersion ?? undefined)
  ) {
    diffs.push(
      `minKernelVersion mismatch: CAR has "${manifest.minKernelVersion ?? "(none)"}", manifest has "${entry.minKernelVersion ?? "(none)"}"`,
    );
  }
  if (
    (manifest.l1ApiVersion ?? undefined) !== (entry.l1ApiVersion ?? undefined)
  ) {
    diffs.push(
      `l1ApiVersion mismatch: CAR has "${manifest.l1ApiVersion ?? "(none)"}", manifest has "${entry.l1ApiVersion ?? "(none)"}"`,
    );
  }
  if (!bindingsEqual(manifest.bindings, entry.bindings)) {
    diffs.push(
      "bindings mismatch between CAR system-app.json and release-manifest.json",
    );
  }
  return diffs;
}
