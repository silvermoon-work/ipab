#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const REGISTRY = "https://registry.npmjs.org/";
export const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;
export const PACKAGE_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
export const SHA_PATTERN = /^[0-9a-f]{40}$/;
export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const RELEASE_BRANCH_PATTERN = /^release\/.+$/;
export const RELEASE_REF_PATTERN = /^refs\/heads\/release\/.+$/;
export const RELEASE_REMOTE_REF_PREFIX = "refs/remotes/origin/release/";

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const NUMERIC_ID_PATTERN = /^(0|[1-9]\d*)$/;

function requireValue(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function asObject(value, message = "Expected an object in release metadata.") {
  requireValue(
    value !== null && typeof value === "object" && !Array.isArray(value),
    message,
  );
  return value;
}

function asList(value, message = "Expected a list in release metadata.") {
  requireValue(Array.isArray(value), message);
  return value;
}

function isSameRealPath(targetPath) {
  const real = realpathSync(targetPath);
  if (process.platform === "win32") {
    return real.toLowerCase() === targetPath.toLowerCase();
  }
  return real === targetPath;
}

export function isReleaseBranch(branch) {
  return typeof branch === "string" && RELEASE_BRANCH_PATTERN.test(branch);
}

export function isReleaseRef(ref) {
  return typeof ref === "string" && RELEASE_REF_PATTERN.test(ref);
}

export function resolveDistTag(version) {
  requireValue(
    typeof version === "string" &&
      VERSION_PATTERN.test(version) &&
      semverValid(version) === version,
    `Invalid canonical release version: ${String(version)}`,
  );
  return version.includes("-rc.") ? "rc" : "latest";
}

export function parseSemver(input) {
  if (typeof input !== "string") return null;
  const match = SEMVER_PATTERN.exec(input);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4]
    ? match[4]
        .split(".")
        .map((id) => (NUMERIC_ID_PATTERN.test(id) ? Number(id) : id))
    : [];
  const build = match[5] ? match[5].split(".") : [];
  return { major, minor, patch, prerelease, build };
}

export function semverValid(input) {
  const parsed = parseSemver(input);
  if (!parsed) return null;
  const pre =
    parsed.prerelease.length > 0 ? `-${parsed.prerelease.join(".")}` : "";
  return `${parsed.major}.${parsed.minor}.${parsed.patch}${pre}`;
}

export function semverPrerelease(input) {
  const parsed = parseSemver(input);
  if (!parsed || parsed.prerelease.length === 0) return null;
  return parsed.prerelease;
}

export function compareSemver(a, b) {
  const pa = typeof a === "string" ? parseSemver(a) : a;
  const pb = typeof b === "string" ? parseSemver(b) : b;
  requireValue(pa !== null && pb !== null, "Cannot compare invalid SemVer.");
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = typeof ai === "number";
    const bNum = typeof bi === "number";
    if (aNum && bNum) return ai < bi ? -1 : 1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

function isWildcardPart(part) {
  return part === undefined || part === "*" || part === "x" || part === "X";
}

function parsePartialVersion(raw) {
  const cleaned =
    raw.startsWith("v") || raw.startsWith("=") ? raw.slice(1) : raw;
  const match =
    /^([0-9]+|x|X|\*)(?:\.([0-9]+|x|X|\*)(?:\.([0-9]+|x|X|\*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?)?)?$/.exec(
      cleaned,
    );
  if (!match) return null;
  const [, rawMajor, rawMinor, rawPatch, rawPre] = match;
  for (const part of [rawMajor, rawMinor, rawPatch]) {
    if (
      part !== undefined &&
      !isWildcardPart(part) &&
      !NUMERIC_ID_PATTERN.test(part)
    ) {
      return null;
    }
  }
  const major = isWildcardPart(rawMajor) ? null : Number(rawMajor);
  const minor = isWildcardPart(rawMinor) ? null : Number(rawMinor);
  const patch = isWildcardPart(rawPatch) ? null : Number(rawPatch);
  if (major === null && (minor !== null || patch !== null)) return null;
  if (minor === null && patch !== null) return null;
  const prerelease = rawPre
    ? rawPre
        .split(".")
        .map((id) => (NUMERIC_ID_PATTERN.test(id) ? Number(id) : id))
    : [];
  if (prerelease.length > 0 && patch === null) return null;
  return { major, minor, patch, prerelease };
}

function makeVersion(major, minor, patch, prerelease = []) {
  return { major, minor, patch, prerelease, build: [] };
}

function expandComparatorToken(token) {
  if (token === "*" || token === "x" || token === "X") {
    return [{ op: ">=", version: makeVersion(0, 0, 0) }];
  }
  if (token.startsWith("^")) {
    const p = parsePartialVersion(token.slice(1));
    if (!p) return null;
    if (p.major === null) {
      return [{ op: ">=", version: makeVersion(0, 0, 0) }];
    }
    const lower = makeVersion(
      p.major,
      p.minor ?? 0,
      p.patch ?? 0,
      p.prerelease,
    );
    let upper;
    if (p.major > 0) {
      upper = makeVersion(p.major + 1, 0, 0, [0]);
    } else if (p.minor === null) {
      upper = makeVersion(1, 0, 0, [0]);
    } else if (p.minor > 0) {
      upper = makeVersion(0, p.minor + 1, 0, [0]);
    } else if (p.patch === null) {
      upper = makeVersion(0, 1, 0, [0]);
    } else {
      upper = makeVersion(0, 0, p.patch + 1, [0]);
    }
    return [
      { op: ">=", version: lower },
      { op: "<", version: upper },
    ];
  }
  if (token.startsWith("~")) {
    const p = parsePartialVersion(token.slice(1));
    if (!p) return null;
    if (p.major === null) {
      return [{ op: ">=", version: makeVersion(0, 0, 0) }];
    }
    const lower = makeVersion(
      p.major,
      p.minor ?? 0,
      p.patch ?? 0,
      p.prerelease,
    );
    const upper =
      p.minor === null
        ? makeVersion(p.major + 1, 0, 0, [0])
        : makeVersion(p.major, p.minor + 1, 0, [0]);
    return [
      { op: ">=", version: lower },
      { op: "<", version: upper },
    ];
  }
  const opMatch = /^(>=|<=|>|<|=)?(.+)$/.exec(token);
  if (!opMatch) return null;
  const op = opMatch[1] ?? "";
  const p = parsePartialVersion(opMatch[2]);
  if (!p) return null;

  if (op === "" || op === "=") {
    if (p.major === null) {
      return [{ op: ">=", version: makeVersion(0, 0, 0) }];
    }
    if (p.minor === null) {
      return [
        { op: ">=", version: makeVersion(p.major, 0, 0) },
        { op: "<", version: makeVersion(p.major + 1, 0, 0, [0]) },
      ];
    }
    if (p.patch === null) {
      return [
        { op: ">=", version: makeVersion(p.major, p.minor, 0) },
        { op: "<", version: makeVersion(p.major, p.minor + 1, 0, [0]) },
      ];
    }
    return [
      {
        op: "=",
        version: makeVersion(p.major, p.minor, p.patch, p.prerelease),
      },
    ];
  }
  if (op === ">=") {
    if (p.major === null) return [{ op: ">=", version: makeVersion(0, 0, 0) }];
    return [
      {
        op: ">=",
        version: makeVersion(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease),
      },
    ];
  }
  if (op === ">") {
    if (p.major === null)
      return [{ op: "<", version: makeVersion(0, 0, 0, [0]) }];
    if (p.minor === null) {
      return [{ op: ">=", version: makeVersion(p.major + 1, 0, 0) }];
    }
    if (p.patch === null) {
      return [{ op: ">=", version: makeVersion(p.major, p.minor + 1, 0) }];
    }
    return [
      {
        op: ">",
        version: makeVersion(p.major, p.minor, p.patch, p.prerelease),
      },
    ];
  }
  if (op === "<") {
    if (p.major === null)
      return [{ op: "<", version: makeVersion(0, 0, 0, [0]) }];
    if (p.minor === null) {
      return [{ op: "<", version: makeVersion(p.major, 0, 0, [0]) }];
    }
    if (p.patch === null) {
      return [{ op: "<", version: makeVersion(p.major, p.minor, 0, [0]) }];
    }
    return [
      {
        op: "<",
        version: makeVersion(p.major, p.minor, p.patch, p.prerelease),
      },
    ];
  }
  if (op === "<=") {
    if (p.major === null) return [{ op: ">=", version: makeVersion(0, 0, 0) }];
    if (p.minor === null) {
      return [{ op: "<", version: makeVersion(p.major + 1, 0, 0, [0]) }];
    }
    if (p.patch === null) {
      return [{ op: "<", version: makeVersion(p.major, p.minor + 1, 0, [0]) }];
    }
    return [
      {
        op: "<=",
        version: makeVersion(p.major, p.minor, p.patch, p.prerelease),
      },
    ];
  }
  return null;
}

function parseRange(rangeStr) {
  if (typeof rangeStr !== "string") return null;
  const trimmed = rangeStr.trim();
  if (trimmed === "") return null;
  const unionParts = trimmed.split("||");
  const comparatorSets = [];
  for (const rawPart of unionParts) {
    const part = rawPart.trim();
    if (part === "") return null;
    const hyphenMatch = /^(\S+)\s+-\s+(\S+)$/.exec(part);
    if (hyphenMatch) {
      const lo = parsePartialVersion(hyphenMatch[1]);
      const hi = parsePartialVersion(hyphenMatch[2]);
      if (!lo || !hi) return null;
      const set = [];
      if (lo.major !== null) {
        set.push({
          op: ">=",
          version: makeVersion(
            lo.major,
            lo.minor ?? 0,
            lo.patch ?? 0,
            lo.prerelease,
          ),
        });
      }
      if (hi.major !== null) {
        if (hi.minor === null) {
          set.push({ op: "<", version: makeVersion(hi.major + 1, 0, 0, [0]) });
        } else if (hi.patch === null) {
          set.push({
            op: "<",
            version: makeVersion(hi.major, hi.minor + 1, 0, [0]),
          });
        } else {
          set.push({
            op: "<=",
            version: makeVersion(hi.major, hi.minor, hi.patch, hi.prerelease),
          });
        }
      }
      if (set.length === 0) {
        set.push({ op: ">=", version: makeVersion(0, 0, 0) });
      }
      comparatorSets.push(set);
      continue;
    }
    const normalized = part.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    const set = [];
    for (const token of tokens) {
      const expanded = expandComparatorToken(token);
      if (!expanded) return null;
      set.push(...expanded);
    }
    comparatorSets.push(set);
  }
  return comparatorSets;
}

export function semverValidRange(rangeStr) {
  return parseRange(rangeStr) !== null ? rangeStr.trim() : null;
}

function testComparator(version, comparator) {
  const cmp = compareSemver(version, comparator.version);
  switch (comparator.op) {
    case "=":
      return cmp === 0;
    case ">":
      return cmp > 0;
    case ">=":
      return cmp >= 0;
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
    default:
      return false;
  }
}

export function semverSatisfies(versionStr, rangeStr) {
  const version = parseSemver(versionStr);
  const sets = parseRange(rangeStr);
  if (!version || !sets) return false;
  for (const set of sets) {
    if (!set.every((comp) => testComparator(version, comp))) {
      continue;
    }
    if (version.prerelease.length > 0) {
      const allowedPrerelease = set.some(
        (comp) =>
          comp.version.prerelease.length > 0 &&
          comp.version.major === version.major &&
          comp.version.minor === version.minor &&
          comp.version.patch === version.patch,
      );
      if (!allowedPrerelease) {
        continue;
      }
    }
    return true;
  }
  return false;
}

function stripYamlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          quote = null;
        }
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  requireValue(quote === null, "Unterminated quoted string in YAML.");
  return line.trimEnd();
}

function parseYamlScalar(raw) {
  const value = raw.trim();
  requireValue(
    !value.startsWith("&") && !value.startsWith("*"),
    "YAML anchors and aliases are not supported.",
  );
  if (value === "") return "";
  if (value.startsWith('"')) {
    requireValue(
      value.endsWith('"') && value.length >= 2,
      `Invalid double-quoted YAML scalar: ${value}`,
    );
    return JSON.parse(value);
  }
  if (value.startsWith("'")) {
    requireValue(
      value.endsWith("'") && value.length >= 2,
      `Invalid single-quoted YAML scalar: ${value}`,
    );
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith("[")) {
    requireValue(value.endsWith("]"), `Invalid inline YAML array: ${value}`);
    const inner = value.slice(1, -1).trim();
    if (inner === "") return [];
    const items = [];
    let current = "";
    let quote = null;
    let escaped = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (quote === '"') {
        current += ch;
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quote = null;
      } else if (quote === "'") {
        current += ch;
        if (ch === "'") {
          if (inner[i + 1] === "'") {
            current += "'";
            i += 1;
          } else {
            quote = null;
          }
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
      } else if (ch === ",") {
        items.push(parseYamlScalar(current));
        current = "";
      } else {
        current += ch;
      }
    }
    requireValue(quote === null, "Unterminated quoted item in YAML array.");
    items.push(parseYamlScalar(current));
    return items;
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return value;
}

function splitYamlMappingLine(text) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (
      ch === ":" &&
      (i + 1 === text.length || /\s/.test(text[i + 1]))
    ) {
      const rawKey = text.slice(0, i).trim();
      const rawVal = text.slice(i + 1).trim();
      requireValue(rawKey.length > 0, "Empty key in YAML mapping.");
      const key =
        rawKey.startsWith('"') || rawKey.startsWith("'")
          ? String(parseYamlScalar(rawKey))
          : rawKey;
      return { key, rawVal };
    }
  }
  return null;
}

export function parseYaml(source, label = "<yaml>") {
  requireValue(typeof source === "string", `Invalid YAML input: ${label}`);
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const indentMatch = /^([ \t]*)/.exec(raw);
    const indentStr = indentMatch ? indentMatch[1] : "";
    requireValue(
      !indentStr.includes("\t"),
      `Invalid or unsupported YAML (tab indentation): ${label}`,
    );
    const stripped = stripYamlComment(raw);
    if (stripped.trim() === "" || stripped.trim() === "---") continue;
    lines.push({
      indent: indentStr.length,
      text: stripped.slice(indentStr.length),
      raw,
      lineIndex: i,
    });
  }
  if (lines.length === 0) return {};

  let pos = 0;

  function consumeBlockScalar(parentIndent, indicator) {
    const startLine = lines[pos - 1].lineIndex;
    const collected = [];
    let blockIndent = null;
    for (let rawIdx = startLine + 1; rawIdx < rawLines.length; rawIdx += 1) {
      const rawLine = rawLines[rawIdx];
      if (rawLine.trim() === "") {
        collected.push("");
        continue;
      }
      const lineIndent = /^ */.exec(rawLine)[0].length;
      if (lineIndent <= parentIndent) break;
      if (blockIndent === null) blockIndent = lineIndent;
      collected.push(rawLine.slice(Math.min(blockIndent, lineIndent)));
      while (pos < lines.length && lines[pos].lineIndex <= rawIdx) {
        pos += 1;
      }
    }
    const folded = indicator.startsWith(">");
    const joined = folded ? collected.join(" ").trim() : collected.join("\n");
    return joined;
  }

  function parseBlock(expectedIndent) {
    requireValue(pos < lines.length, `Unexpected end of YAML: ${label}`);
    if (lines[pos].text === "-" || lines[pos].text.startsWith("- ")) {
      return parseSequence(expectedIndent);
    }
    return parseMapping(expectedIndent);
  }

  function parseSequence(expectedIndent) {
    const result = [];
    while (pos < lines.length) {
      const entry = lines[pos];
      if (entry.indent < expectedIndent) break;
      requireValue(
        entry.indent === expectedIndent &&
          (entry.text === "-" || entry.text.startsWith("- ")),
        `Invalid or unsupported YAML sequence: ${label}`,
      );
      const rest = entry.text.slice(1).trim();
      pos += 1;
      if (rest === "") {
        if (pos < lines.length && lines[pos].indent > expectedIndent) {
          result.push(parseBlock(lines[pos].indent));
        } else {
          result.push(null);
        }
        continue;
      }
      const inlineMap = splitYamlMappingLine(rest);
      if (inlineMap) {
        const obj = Object.create(null);
        const itemIndent = entry.indent + 2;
        if (inlineMap.rawVal === "") {
          if (pos < lines.length && lines[pos].indent > itemIndent) {
            obj[inlineMap.key] = parseBlock(lines[pos].indent);
          } else {
            obj[inlineMap.key] = null;
          }
        } else if (/^[|>][+-]?$/.test(inlineMap.rawVal)) {
          obj[inlineMap.key] = consumeBlockScalar(itemIndent, inlineMap.rawVal);
        } else {
          obj[inlineMap.key] = parseYamlScalar(inlineMap.rawVal);
        }
        if (pos < lines.length && lines[pos].indent === itemIndent) {
          const extra = parseMapping(itemIndent);
          for (const [k, v] of Object.entries(extra)) {
            requireValue(
              !Object.hasOwn(obj, k),
              `Invalid or unsupported YAML (duplicate key "${k}"): ${label}`,
            );
            obj[k] = v;
          }
        }
        result.push({ ...obj });
      } else {
        result.push(parseYamlScalar(rest));
      }
    }
    return result;
  }

  function parseMapping(expectedIndent) {
    const obj = Object.create(null);
    while (pos < lines.length) {
      const entry = lines[pos];
      if (entry.indent < expectedIndent) break;
      requireValue(
        entry.indent === expectedIndent,
        `Invalid or unsupported YAML indentation: ${label}`,
      );
      const pair = splitYamlMappingLine(entry.text);
      requireValue(
        pair !== null,
        `Invalid or unsupported YAML mapping entry: ${label}`,
      );
      requireValue(
        !Object.hasOwn(obj, pair.key),
        `Invalid or unsupported YAML (duplicate key "${pair.key}"): ${label}`,
      );
      pos += 1;
      if (/^[|>][+-]?$/.test(pair.rawVal)) {
        obj[pair.key] = consumeBlockScalar(expectedIndent, pair.rawVal);
      } else if (pair.rawVal !== "") {
        obj[pair.key] = parseYamlScalar(pair.rawVal);
      } else if (pos < lines.length && lines[pos].indent > expectedIndent) {
        const nextLine = lines[pos];
        const isNextSeq =
          nextLine.text === "-" || nextLine.text.startsWith("- ");
        const isNextMap = splitYamlMappingLine(nextLine.text) !== null;
        if (isNextSeq || isNextMap) {
          obj[pair.key] = parseBlock(nextLine.indent);
        } else {
          const scalarIndent = nextLine.indent;
          const parts = [];
          while (pos < lines.length && lines[pos].indent >= scalarIndent) {
            parts.push(lines[pos].text);
            pos += 1;
          }
          obj[pair.key] = parseYamlScalar(parts.join(" "));
        }
      } else {
        obj[pair.key] = null;
      }
    }
    return { ...obj };
  }

  const parsed = parseBlock(lines[0].indent);
  requireValue(
    pos === lines.length,
    `Invalid or unsupported YAML trailing content: ${label}`,
  );
  return asObject(parsed, `Invalid or unsupported YAML root object: ${label}`);
}

function readYamlFile(path) {
  return parseYaml(readFileSync(path, "utf8"), path);
}

function defaultGitRunner(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 1_048_576,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

function defaultPackageManager(cwd, env, allowPathFallback, ...args) {
  const cli = env.npm_execpath;
  if (!cli) {
    requireValue(
      allowPathFallback,
      "The lifecycle package-manager executable is unavailable.",
    );
    const bin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    return execFileSync(bin, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1_048_576,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
      windowsHide: true,
    }).trim();
  }
  const javascript = /\.[cm]?js$/i.test(cli);
  return execFileSync(
    javascript ? process.execPath : cli,
    javascript ? [cli, ...args] : args,
    {
      cwd,
      env,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1_048_576,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  ).trim();
}

export async function requestJson(url, token, allowAbsent = false, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const response = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: token ? "application/vnd.github+json" : "application/json",
      "cache-control": "no-cache",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  const date = Date.parse(response.headers.get("date") ?? "");
  const age = Number(response.headers.get("age") ?? "0");
  requireValue(
    Number.isFinite(date) &&
      Math.abs(now() - date) <= 3_600_000 &&
      Number.isFinite(age) &&
      age >= 0 &&
      age <= 3600,
    "Registry/API freshness could not be confirmed.",
  );
  requireValue(response.body, "Registry/API response body is missing.");
  requireValue(
    !token || !/rel\s*=\s*"?next\b/i.test(response.headers.get("link") ?? ""),
    "Registry/API pagination is incomplete.",
  );
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = asObject(await reader.read());
      if (chunk.done === true) break;
      const value = chunk.value;
      requireValue(
        value instanceof Uint8Array,
        "Unsupported API response chunk.",
      );
      size += value.byteLength;
      requireValue(size <= 16_777_216, "Registry/API response exceeds 16MiB.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const value = asObject(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (allowAbsent && response.status === 404) {
    requireValue(value.error === "Not found", "Unconfirmed registry absence.");
    return null;
  }
  requireValue(response.ok, `Registry/API HTTP ${response.status}.`);
  return value;
}

export function deliveryDeclaration(root, directory) {
  requireValue(
    !existsSync(join(root, "silvermoon.yaml")),
    "Migrate root silvermoon.yaml to per-package deliverable.yaml; legacy delivery declarations are not supported.",
  );
  const path = join(directory, "deliverable.yaml");
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  requireValue(
    info.isFile() &&
      !info.isSymbolicLink() &&
      isSameRealPath(path) &&
      info.size <= 1_048_576,
    "deliverable.yaml must be a regular non-redirected file of at most 1MiB.",
  );
  const declaration = readYamlFile(path);
  requireValue(
    typeof declaration.type === "string" &&
      /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(declaration.type) &&
      !["path", "packageId", "deliverables"].some((key) =>
        Object.hasOwn(declaration, key),
      ),
    "Declare a valid type in this package's deliverable.yaml; path and packageId are derived, not configurable.",
  );
  return declaration;
}

export function parsePackageIdentity(manifest) {
  const pkg = asObject(manifest);
  const { name, version } = pkg;
  requireValue(
    typeof name === "string" &&
      PACKAGE_PATTERN.test(name) &&
      !/template|your[-_]|example|^@workspace\//i.test(name) &&
      (pkg.private === undefined || pkg.private === false) &&
      typeof version === "string" &&
      VERSION_PATTERN.test(version) &&
      semverValid(version) === version,
    "Expected a public npm package with a canonical stable or rc version.",
  );
  return {
    manifest: pkg,
    name,
    version,
    channel: resolveDistTag(version),
  };
}

function packageIdentity(directory) {
  const manifest = asObject(
    JSON.parse(readFileSync(join(directory, "package.json"), "utf8")),
  );
  return parsePackageIdentity(manifest);
}

export function parseTagRef(ref) {
  if (typeof ref !== "string" || !ref.startsWith("refs/tags/")) {
    return null;
  }
  const tag = ref.slice("refs/tags/".length);
  const atIndex = tag.lastIndexOf("@");
  if (atIndex <= 0) return null;
  const name = tag.slice(0, atIndex);
  const version = tag.slice(atIndex + 1);
  if (!PACKAGE_PATTERN.test(name) || !VERSION_PATTERN.test(version)) {
    return null;
  }
  return {
    tag,
    name,
    version,
    channel: resolveDistTag(version),
  };
}

function listReleaseRemoteRefs(root, gitRunner) {
  const output = gitRunner(
    root,
    "for-each-ref",
    "--format=%(refname)",
    RELEASE_REMOTE_REF_PREFIX,
  );
  return output
    .split(/\r?\n/)
    .map((ref) => ref.trim())
    .filter(
      (ref) =>
        ref.startsWith(RELEASE_REMOTE_REF_PREFIX) &&
        ref.length > RELEASE_REMOTE_REF_PREFIX.length,
    );
}

function isAncestor(root, sha, ref, gitRunner) {
  try {
    gitRunner(root, "merge-base", "--is-ancestor", sha, ref);
    return true;
  } catch {
    return false;
  }
}

export function verifyReleaseBranchAncestry(
  root,
  sha,
  options = {},
  deps = {},
) {
  const gitRunner = deps.git ?? defaultGitRunner;
  const autoFetch = deps.autoFetchReleaseRefs !== false;
  const requiredBranch = options.requiredBranch;

  const findMatchingRefs = () => {
    const refs = listReleaseRemoteRefs(root, gitRunner);
    if (requiredBranch !== undefined) {
      requireValue(
        isReleaseBranch(requiredBranch),
        `Releases publish exclusively from release/* branches (got "${String(requiredBranch)}").`,
      );
      const expectedRef = `refs/remotes/origin/${requiredBranch}`;
      return refs.includes(expectedRef) &&
        isAncestor(root, sha, expectedRef, gitRunner)
        ? [expectedRef]
        : [];
    }
    return refs.filter((ref) => isAncestor(root, sha, ref, gitRunner));
  };

  let matching = findMatchingRefs();
  if (matching.length === 0 && autoFetch) {
    try {
      gitRunner(
        root,
        "fetch",
        "--no-tags",
        "origin",
        "+refs/heads/release/*:refs/remotes/origin/release/*",
      );
    } catch {
      // Fail closed below if no matching origin/release/* ref is available.
    }
    matching = findMatchingRefs();
  }

  if (requiredBranch !== undefined) {
    requireValue(
      matching.length > 0,
      `Commit ${sha} is not an ancestor of origin/${requiredBranch}; IPAB releases publish exclusively from release/* branches.`,
    );
  } else {
    requireValue(
      matching.length > 0,
      `Commit ${sha} is not an ancestor of any origin/release/* branch; IPAB releases publish exclusively from release/* branches (never directly from main).`,
    );
  }
  return matching;
}

export function selectPublishTarget(
  cwd = process.cwd(),
  env = process.env,
  deps = {},
) {
  const gitRunner = deps.git ?? defaultGitRunner;
  const pmRunner =
    deps.packageManager ??
    ((dir, processEnv, ...args) =>
      defaultPackageManager(dir, processEnv, true, ...args));

  requireValue(
    env.GITHUB_ACTIONS === "true" &&
      (env.GITHUB_EVENT_NAME === "push" ||
        env.GITHUB_EVENT_NAME === "workflow_dispatch"),
    "Target selection requires a GitHub Actions tag push or manual dispatch.",
  );
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    requireValue(
      isReleaseRef(env.GITHUB_REF),
      `Manual publish dispatch must run from a release/* branch (refs/heads/release/*); "${String(env.GITHUB_REF ?? "")}" is forbidden.`,
    );
  }
  const root = resolve(gitRunner(cwd, "rev-parse", "--show-toplevel"));
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.TARGET_SHA) {
    const head = gitRunner(root, "rev-parse", "HEAD^{commit}");
    requireValue(
      SHA_PATTERN.test(head) &&
        env.TARGET_SHA === head &&
        (!env.GITHUB_SHA || env.GITHUB_SHA === head),
      "Workflow dispatch input SHA must match GITHUB_SHA and checkout HEAD.",
    );
  }
  const paths = existsSync(join(root, "pnpm-workspace.yaml"))
    ? asList(
        JSON.parse(
          pmRunner(
            root,
            env,
            "list",
            "--recursive",
            "--include-workspace-root",
            "--depth",
            "-1",
            "--json",
          ),
        ),
      ).map((entry) => {
        const path = asObject(entry).path;
        requireValue(
          typeof path === "string",
          "Workspace member path is unavailable.",
        );
        return resolve(path);
      })
    : [];
  const names = new Set();
  const candidates = [...new Set([root, ...paths])]
    .flatMap((directory) => {
      const path = relative(root, directory).split(sep).join("/") || ".";
      requireValue(
        path !== ".." &&
          !path.startsWith("../") &&
          !path.includes(":") &&
          !path.startsWith("/") &&
          isSameRealPath(directory),
        "Publishing directories must be non-redirected package directories inside the repository.",
      );
      if (deliveryDeclaration(root, directory)?.type !== "npm") return [];
      const { name, version, channel } = packageIdentity(directory);
      requireValue(!names.has(name), `Duplicate npm delivery name: ${name}`);
      names.add(name);
      return [{ directory: path, name, version, channel }];
    })
    .filter((entry) =>
      env.GITHUB_EVENT_NAME === "push"
        ? env.GITHUB_REF_TYPE === "tag" &&
          env.GITHUB_REF === `refs/tags/${entry.name}@${entry.version}`
        : env.PACKAGE_INPUT === entry.name,
    );
  requireValue(
    candidates.length === 1,
    "Release event must select exactly one registered npm package and version.",
  );
  return candidates[0];
}

function pnpmDependencyResolver(root, env, pmRunner) {
  let projects;
  let catalog;
  return (name, range) => {
    if (range === "catalog:") {
      catalog ??= asObject(
        readYamlFile(join(root, "pnpm-workspace.yaml")).catalog,
      );
      return catalog[name];
    }
    if (range === "workspace:*") {
      projects ??= asList(
        JSON.parse(
          pmRunner(root, env, "list", "--recursive", "--depth", "-1", "--json"),
        ),
      ).map((item) => asObject(item));
      const matches = projects.filter((project) => project.name === name);
      requireValue(
        matches.length === 1,
        `Workspace dependency ${name} must identify exactly one member.`,
      );
      const version = matches[0].version;
      requireValue(
        typeof version === "string" && semverValid(version) === version,
        `Workspace dependency ${name} needs an exact version.`,
      );
      return version;
    }
    return range;
  };
}

function verifyLegacyRun(run, sha) {
  requireValue(
    run.head_sha === sha &&
      isReleaseBranch(run.head_branch) &&
      run.event === "push" &&
      run.path === ".github/workflows/ci.yaml" &&
      run.status === "completed" &&
      run.conclusion === "success" &&
      Number.isSafeInteger(run.id) &&
      Number(run.id) > 0 &&
      Number.isSafeInteger(run.run_attempt) &&
      Number(run.run_attempt) > 0,
    "The latest exact-commit release/* push CI must have succeeded.",
  );
}

export function workflowFilenames(workflows) {
  requireValue(
    Array.isArray(workflows) && workflows.length >= 1 && workflows.length <= 8,
    "Declare 1..8 required workflows with repeated --workflow <filename>.",
  );
  const filenames = workflows.map((workflow) => {
    requireValue(
      typeof workflow === "string",
      "Each --workflow must be a workflow filename or .github/workflows/<filename>.",
    );
    const filename = workflow.startsWith(".github/workflows/")
      ? workflow.slice(".github/workflows/".length)
      : workflow;
    requireValue(
      filename.length <= 255 &&
        /^[A-Za-z0-9_][A-Za-z0-9._-]*\.ya?ml$/.test(filename),
      `Invalid workflow filename: ${workflow}. Use a .yaml/.yml filename, not a display name, URL or ref.`,
    );
    return filename;
  });
  requireValue(
    new Set(filenames).size === filenames.length,
    "Duplicate required workflow filenames are not allowed.",
  );
  return filenames;
}

export function workflowIdentity(metadata, path) {
  requireValue(
    Number.isSafeInteger(metadata.id) &&
      Number(metadata.id) > 0 &&
      metadata.path === path,
    `Workflow identity could not be confirmed: ${path}`,
  );
  return { id: Number(metadata.id), path };
}

export function verifyWorkflowRun(run, workflow, sha, repo) {
  requireValue(
    Number.isSafeInteger(run.id) &&
      Number(run.id) > 0 &&
      Number.isSafeInteger(run.run_attempt) &&
      Number(run.run_attempt) > 0 &&
      run.workflow_id === workflow.id &&
      run.path === workflow.path &&
      run.head_sha === sha &&
      asObject(run.repository).full_name === repo &&
      asObject(run.head_repository).full_name === repo,
    `Exact-SHA workflow run identity could not be confirmed: ${workflow.path}`,
  );
}

export function verifyWorkflowBranchAndEvent(run, filename, workflow) {
  requireValue(
    isReleaseBranch(run.head_branch),
    `Required workflow run must execute on a release/* branch (got "${String(run.head_branch ?? "")}"): ${workflow.path}`,
  );
  if (filename === "ci.yaml") {
    requireValue(
      run.event === "push",
      `Required ci.yaml workflow run must be a release/* push event (got "${String(run.event ?? "")}"): ${workflow.path}`,
    );
  }
}

export function successfulWorkflowRun(run, workflow) {
  requireValue(
    run.status === "completed" && run.conclusion === "success",
    `The latest exact-SHA workflow run must have succeeded: ${workflow.path}`,
  );
}

export function unchangedWorkflowRun(before, after, workflow) {
  requireValue(
    after.id === before.id && after.run_attempt === before.run_attempt,
    `Workflow run/attempt changed during verification: ${workflow.path}. Retry after the evidence is stable.`,
  );
}

async function latestWorkflowRun(api, workflow, sha, repo, token, deps) {
  const history = asObject(
    await requestJson(
      `${api}/workflows/${workflow.id}/runs?head_sha=${sha}&per_page=100`,
      token,
      false,
      deps,
    ),
  );
  const runs = asList(history.workflow_runs).map((entry) => asObject(entry));
  requireValue(
    runs.length > 0 &&
      runs.length <= 100 &&
      history.total_count === runs.length &&
      new Set(runs.map((run) => run.id)).size === runs.length,
    `Exact-SHA workflow history is missing, duplicate or incomplete: ${workflow.path}`,
  );
  for (const run of runs) verifyWorkflowRun(run, workflow, sha, repo);
  return runs.reduce((a, b) => (Number(a.id) > Number(b.id) ? a : b));
}

async function verifyWorkflows(filenames, sha, repo, token, deps) {
  const api = `https://api.github.com/repos/${repo}/actions`;
  const snapshots = [];
  for (const filename of filenames) {
    const workflow = workflowIdentity(
      asObject(
        await requestJson(`${api}/workflows/${filename}`, token, false, deps),
      ),
      `.github/workflows/${filename}`,
    );
    const latest = await latestWorkflowRun(
      api,
      workflow,
      sha,
      repo,
      token,
      deps,
    );
    successfulWorkflowRun(latest, workflow);
    verifyWorkflowBranchAndEvent(latest, filename, workflow);
    const before = asObject(
      await requestJson(`${api}/runs/${String(latest.id)}`, token, false, deps),
    );
    verifyWorkflowRun(before, workflow, sha, repo);
    unchangedWorkflowRun(latest, before, workflow);
    successfulWorkflowRun(before, workflow);
    verifyWorkflowBranchAndEvent(before, filename, workflow);
    snapshots.push({ filename, workflow, before });
  }
  return async () => {
    for (const { filename, workflow, before } of snapshots) {
      const identity = workflowIdentity(
        asObject(
          await requestJson(`${api}/workflows/${filename}`, token, false, deps),
        ),
        workflow.path,
      );
      requireValue(
        identity.id === workflow.id,
        `Workflow identity changed during verification: ${workflow.path}`,
      );
      const after = asObject(
        await requestJson(
          `${api}/runs/${String(before.id)}`,
          token,
          false,
          deps,
        ),
      );
      verifyWorkflowRun(after, workflow, sha, repo);
      unchangedWorkflowRun(before, after, workflow);
      successfulWorkflowRun(after, workflow);
      verifyWorkflowBranchAndEvent(after, filename, workflow);
      const latest = await latestWorkflowRun(
        api,
        workflow,
        sha,
        repo,
        token,
        deps,
      );
      unchangedWorkflowRun(before, latest, workflow);
      successfulWorkflowRun(latest, workflow);
      verifyWorkflowBranchAndEvent(latest, filename, workflow);
    }
  };
}

async function verifyLegacyCi(root, sha, repo, token, deps) {
  const workflow = readYamlFile(join(root, ".github", "workflows", "ci.yaml"));
  const nodes = asList(
    asObject(
      asObject(asObject(asObject(workflow.jobs).compatibility).strategy).matrix,
    )["node-version"],
  );
  requireValue(
    nodes.length >= 2 &&
      nodes.length <= 8 &&
      new Set(nodes).size === nodes.length &&
      nodes.every(
        (node) =>
          typeof node === "string" &&
          semverValid(node) === node &&
          semverPrerelease(node) === null,
      ),
    "CI must declare 2..8 unique exact stable Node versions.",
  );
  const api = `https://api.github.com/repos/${repo}/actions`;
  const history = asObject(
    await requestJson(
      `${api}/workflows/ci.yaml/runs?event=push&head_sha=${sha}&per_page=100`,
      token,
      false,
      deps,
    ),
  );
  const runs = asList(history.workflow_runs).map((entry) => asObject(entry));
  requireValue(
    runs.length > 0 &&
      runs.length <= 100 &&
      history.total_count === runs.length &&
      runs.every((run) => Number.isSafeInteger(run.id) && Number(run.id) > 0),
    "Exact-commit CI history is missing or incomplete.",
  );
  const latest = runs.reduce((a, b) => (Number(a.id) > Number(b.id) ? a : b));
  const before = asObject(
    await requestJson(`${api}/runs/${String(latest.id)}`, token, false, deps),
  );
  verifyLegacyRun(before, sha);
  requireValue(before.id === latest.id, "CI run identity changed.");
  const page = asObject(
    await requestJson(
      `${api}/runs/${String(before.id)}/attempts/${String(before.run_attempt)}/jobs?per_page=100`,
      token,
      false,
      deps,
    ),
  );
  const jobs = asList(page.jobs).map((entry) => asObject(entry));
  requireValue(
    jobs.length <= 100 && page.total_count === jobs.length,
    "CI job pagination is incomplete.",
  );
  for (const name of [
    "Quality default",
    ...nodes.map((node) => `Node.js ${String(node)}`),
    "CI verification (v2)",
  ]) {
    const matches = jobs.filter((job) => job.name === name);
    requireValue(
      matches.length === 1 &&
        matches[0]?.status === "completed" &&
        matches[0].conclusion === "success",
      `Required CI job did not succeed uniquely: ${name}`,
    );
  }
  const aggregate = jobs.find((job) => job.name === "CI verification (v2)");
  const steps = asList(aggregate.steps)
    .map((step) => asObject(step))
    .filter((step) => step.name === "Confirm required checks succeeded");
  requireValue(
    steps.length === 1 &&
      steps[0]?.status === "completed" &&
      steps[0].conclusion === "success",
    "CI aggregate confirmation step did not succeed uniquely.",
  );
  const after = asObject(
    await requestJson(`${api}/runs/${String(before.id)}`, token, false, deps),
  );
  verifyLegacyRun(after, sha);
  requireValue(
    after.id === before.id && after.run_attempt === before.run_attempt,
    "CI attempt changed during verification; retry after CI is stable.",
  );
}

export function verifyUnpublished(version, metadata) {
  const counter = semverPrerelease(version)?.[1];
  if (metadata === null) {
    requireValue(
      counter === undefined || counter === 0,
      "First RC must be rc.0.",
    );
    return;
  }
  const versions = asObject(metadata.versions);
  const time = asObject(metadata.time);
  requireValue(
    typeof time.created === "string" &&
      typeof time.modified === "string" &&
      !time.unpublished &&
      Object.keys(versions).every((v) => typeof time[v] === "string") &&
      Object.keys(time)
        .filter((v) => semverValid(v))
        .every((v) => Object.hasOwn(versions, v)),
    "Registry publication history is incomplete.",
  );
  requireValue(
    !Object.hasOwn(versions, version) && !Object.hasOwn(time, version),
    "Version already exists on npm.",
  );
  if (counter === undefined) return;
  const base = `${version.split("-rc.")[0]}-rc.`;
  const prior = Object.keys(versions)
    .filter((v) => v.startsWith(base))
    .map((v) => {
      requireValue(VERSION_PATTERN.test(v), "Invalid RC publication history.");
      return Number(v.slice(base.length));
    })
    .sort((a, b) => a - b);
  requireValue(
    prior.every((n, i) => n === i) && counter === prior.length,
    "RC history must be contiguous from zero.",
  );
}

export async function checkPublishContext(
  cwd = process.cwd(),
  env = process.env,
  workflows,
  deps = {},
) {
  const gitRunner = deps.git ?? defaultGitRunner;
  const pmRunner =
    deps.packageManager ??
    ((dir, processEnv, ...args) =>
      defaultPackageManager(dir, processEnv, false, ...args));

  const filenames =
    workflows === undefined ? undefined : workflowFilenames(workflows);
  requireValue(
    env.GITHUB_ACTIONS === "true" &&
      env.npm_command === "publish" &&
      env.npm_lifecycle_event === "prepublishOnly",
    "Run publish-gate check from npm/pnpm publish's prepublishOnly hook in GitHub Actions.",
  );
  requireValue(
    !env.NPM_TOKEN &&
      !env.NODE_AUTH_TOKEN &&
      env.ACTIONS_ID_TOKEN_REQUEST_URL &&
      env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    "npm Trusted Publishing OIDC is required; stored npm tokens are forbidden.",
  );
  const repo = env.GITHUB_REPOSITORY;
  requireValue(
    REPO_PATTERN.test(repo ?? "") &&
      repo &&
      env.GITHUB_TOKEN &&
      env.GITHUB_WORKFLOW_REF ===
        `${repo}/.github/workflows/publish-npm.yaml@${env.GITHUB_REF}`,
    "Expected the repository's publish-npm.yaml workflow and GITHUB_TOKEN.",
  );
  cwd = resolve(cwd);
  const root = resolve(gitRunner(cwd, "rev-parse", "--show-toplevel"));
  const directory = relative(root, cwd).split(sep).join("/") || ".";
  requireValue(
    directory !== ".." &&
      !directory.startsWith("../") &&
      !directory.includes(":") &&
      isSameRealPath(cwd) &&
      isSameRealPath(root),
    "Publish from a non-redirected package directory inside the repository.",
  );
  requireValue(
    gitRunner(root, "status", "--porcelain", "--untracked-files=normal") === "",
    "Commit or remove tracked changes and untracked files before publishing.",
  );
  const sha = gitRunner(root, "rev-parse", "HEAD^{commit}");
  requireValue(
    SHA_PATTERN.test(sha) && env.GITHUB_SHA === sha,
    "Checkout HEAD must match the exact GitHub event SHA.",
  );

  const { manifest, name, version, channel } = packageIdentity(cwd);
  requireValue(
    deliveryDeclaration(root, cwd)?.type === "npm",
    "Declare type: npm in this package's deliverable.yaml.",
  );
  const pnpm = env.npm_config_user_agent?.startsWith("pnpm/") === true;
  const option = (optionName) =>
    env[
      pnpm
        ? `PNPM_CONFIG_${optionName.toUpperCase()}`
        : `npm_config_${optionName}`
    ];
  const config = asObject(manifest.publishConfig);
  requireValue(
    Object.keys(config).every((key) =>
      ["registry", "access", "tag"].includes(key),
    ) &&
      config.registry === REGISTRY &&
      config.access === "public" &&
      config.directory === undefined &&
      (config.tag === undefined || config.tag === channel) &&
      option("registry") === REGISTRY &&
      option("access") === "public" &&
      option("tag") === channel &&
      option("provenance") === "true" &&
      option("force") !== "true",
    `Use ${pnpm ? "PNPM_CONFIG_* publishing options" : "npm publish options"} for public ${REGISTRY}, --tag=${channel} and provenance, without --force; publishConfig must agree.`,
  );
  if (name.startsWith("@")) {
    requireValue(env.npm_execpath, "The lifecycle executable is unavailable.");
    const scopedRegistry = pmRunner(
      cwd,
      env,
      "config",
      "get",
      `${name.split("/")[0]}:registry`,
    );
    requireValue(
      scopedRegistry === "undefined" || scopedRegistry === REGISTRY,
      "A scope-specific registry must not redirect publication away from public npm.",
    );
  }
  const dryRun = option("dry_run") === "true";
  let releaseBranches;
  if (env.GITHUB_EVENT_NAME === "push") {
    const tag = `${name}@${version}`;
    requireValue(
      env.GITHUB_REF_TYPE === "tag" &&
        env.GITHUB_REF === `refs/tags/${tag}` &&
        gitRunner(root, "rev-parse", `refs/tags/${tag}^{commit}`) === sha,
      "Release tag must be <full-package-name>@<version> and match the checkout SHA.",
    );
    releaseBranches = verifyReleaseBranchAncestry(root, sha, {}, deps);
  } else if (env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    requireValue(
      isReleaseRef(env.GITHUB_REF),
      `Manual publish dispatch must run from a release/* branch (refs/heads/release/*); "${String(env.GITHUB_REF ?? "")}" is forbidden.`,
    );
    requireValue(
      dryRun && env.PACKAGE_INPUT === name,
      "Manual dispatch is dry-run only and must select this full npm package name.",
    );
    if (env.TARGET_SHA !== undefined && env.TARGET_SHA !== "") {
      requireValue(
        env.TARGET_SHA === sha,
        "Workflow dispatch input SHA must match GITHUB_SHA and checkout HEAD.",
      );
    }
    if (env.TARGET_VERSION !== undefined && env.TARGET_VERSION !== "") {
      requireValue(
        env.TARGET_VERSION === version,
        "Workflow dispatch input version must match package.json version.",
      );
    }
    const dispatchBranch = env.GITHUB_REF.slice("refs/heads/".length);
    releaseBranches = verifyReleaseBranchAncestry(
      root,
      sha,
      { requiredBranch: dispatchBranch },
      deps,
    );
  } else {
    throw new Error(
      `Unsupported GitHub Actions event for publishing: ${String(env.GITHUB_EVENT_NAME ?? "")}.`,
    );
  }

  const confirmWorkflows =
    filenames === undefined
      ? undefined
      : await verifyWorkflows(filenames, sha, repo, env.GITHUB_TOKEN, deps);
  if (filenames === undefined) {
    await verifyLegacyCi(root, sha, repo, env.GITHUB_TOKEN, deps);
  }

  const metadata = await requestJson(
    `${REGISTRY}${encodeURIComponent(name)}`,
    undefined,
    true,
    deps,
  );
  requireValue(
    metadata === null || metadata.name === name,
    "Registry package identity mismatch.",
  );
  verifyUnpublished(version, metadata);

  const resolvePnpmDependency = pnpmDependencyResolver(root, env, pmRunner);
  let queries = 0;
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    const dependencies = manifest[field];
    if (dependencies === undefined) continue;
    for (const [dependency, declaration] of Object.entries(
      asObject(dependencies),
    )) {
      const range = pnpm
        ? resolvePnpmDependency(dependency, declaration)
        : declaration;
      requireValue(++queries <= 64, "Dependency verification budget exceeded.");
      requireValue(
        PACKAGE_PATTERN.test(dependency) &&
          typeof range === "string" &&
          semverValidRange(range) !== null &&
          !/^(?:workspace|file|link|portal|npm):/.test(range),
        `Dependency ${dependency} must use a registry SemVer range; only native pnpm supports catalog: and workspace:* here.`,
      );
      const published = await requestJson(
        `${REGISTRY}${encodeURIComponent(dependency)}`,
        undefined,
        true,
        deps,
      );
      requireValue(
        published?.name === dependency &&
          Object.keys(asObject(published.versions)).some((v) =>
            semverSatisfies(v, range),
          ),
        `Dependency ${dependency} must already be published separately.`,
      );
    }
  }
  await confirmWorkflows?.();
  return { name, version, channel, sha, dryRun, releaseBranches };
}

function usageText() {
  return [
    "Usage: node scripts/lib/publish-gate.mjs <command> [options]",
    "",
    "IPAB release-branch-only npm publish gate (origin/release/*).",
    "",
    "Commands:",
    "  target [--json]                      Select the single declared npm package for this event.",
    "  check [--workflow <filename>...]     Verify release/* ancestry, exact-SHA workflows, OIDC, and npm eligibility.",
    "",
    "Example:",
    "  node ../../scripts/lib/publish-gate.mjs check --workflow ci.yaml --workflow release-validation.yaml",
    "",
  ].join("\n");
}

function parseCliArgs(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help" };
  }
  const [command, ...rest] = argv;
  if (command === "target") {
    let json = false;
    for (const arg of rest) {
      if (arg === "--json") {
        json = true;
      } else {
        throw new Error(`Unknown option for target: ${arg}`);
      }
    }
    return { command: "target", json };
  }
  if (command === "check") {
    const workflows = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--workflow") {
        const value = rest[i + 1];
        requireValue(
          value !== undefined && !value.startsWith("-"),
          "Expected a workflow filename after --workflow, not another option.",
        );
        workflows.push(value);
        i += 1;
      } else if (arg.startsWith("--workflow=")) {
        const value = arg.slice("--workflow=".length);
        requireValue(
          value.length > 0 && !value.startsWith("-"),
          "Expected a workflow filename after --workflow=, not another option.",
        );
        workflows.push(value);
      } else {
        throw new Error(`Unknown option for check: ${arg}`);
      }
    }
    return {
      command: "check",
      workflows: workflows.length > 0 ? workflows : undefined,
    };
  }
  throw new Error(`Unknown command: ${command}`);
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  try {
    const parsed = parseCliArgs(argv);
    if (parsed.command === "help") {
      stdout.write(usageText());
      return 0;
    }
    if (parsed.command === "target") {
      const result = selectPublishTarget(cwd, env, deps);
      stdout.write(
        parsed.json
          ? `${JSON.stringify(result)}\n`
          : `${result.name}@${result.version} (${result.directory}, ${result.channel})\n`,
      );
      return 0;
    }
    const result = await checkPublishContext(cwd, env, parsed.workflows, deps);
    stdout.write(
      `Publish gate passed: ${result.name}@${result.version} (${result.channel}${result.dryRun ? ", dry-run" : ""}).\n`,
    );
    return 0;
  } catch (error) {
    stderr.write(
      `publish-gate: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  process.exitCode = await main();
}
