import { createInterface } from "node:readline/promises";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import stringWidth from "string-width";
import { rejectBuiltinAppReference } from "./app-reference.js";
import { isBuiltinReference, parseBuiltinUri } from "./builtin-uri.js";
import {
  COMMAND_SPECS,
  SESSION_STATUSES,
  SUBGROUPS,
  TOP_LEVEL_GROUPS,
  TOP_LEVEL_LEAVES,
  renderHelp,
} from "./cli-spec.js";
import {
  configKey,
  effectiveConfig,
  isLocalSwarm,
  LOCAL_SWARM_ALIAS,
  parseValue,
  stateLocation,
  storeConfiguration,
  storeDataDirOverride,
  visibleConfig,
  type ConfigKey,
  type GlobalOptions,
} from "./config.js";
import { getDefaultHubSwarmAlias } from "./hub-store.js";
import { HostError, object, syntax } from "./host-error.js";
import { visibleOutputCid } from "./space-path.js";
import { exactCid, State, type Association, type RunRecord } from "./state.js";
import type {
  inspectSwarmStatus,
  removeSwarmSkill,
  removeSwarmTemplate,
  searchNames,
  swarmMembers,
  swarmTemplates,
  swarmTypeSkills,
  SwarmContext,
  updateAccountProfile,
} from "./swarm.js";
import type { manageSkills } from "./skills.js";
import type { templateOutputTree } from "./template-presentation.js";
import type { SessionStatus } from "./daemon-session-registry.js";
import {
  formalName,
  formatNameReference,
  parseNameReference,
  templateName,
} from "./name-reference.js";
import {
  BINARY_SNIFF_BYTES,
  isBinaryBuffer,
  normalizeSwarmFsPath,
  parseFsReadTarget,
} from "./swarm-fs-path.js";
import { readSecretStream } from "./config-secret.js";
import {
  openCliClient,
  prepareCliAppReference,
  resolveLocalBindingTarget,
  resolveLocalPathIfPresent,
  resolveOpenOrExecTarget,
  resolveSwarmFromList,
  type CliClientHandle,
} from "./cli-daemon.js";

const FS_CAT_MAX_BYTES = 64 * 1024 * 1024;
const SEARCH_KINDS = new Set(["all", "bundle", "dir", "file"]);
const ROOT_USAGE = "Usage: ipab [--state-dir PATH] COMMAND [ARGS...]";
const PUBKEY_43_RE = /^[A-Za-z0-9_-]{43}$/;
const PUBKEY_DASH_PREFIX_RE = /^-[A-Za-z0-9_-]{42}$/;
const KEBAB_SKILL_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export interface IO {
  out(text: string): void;
  outBytes?(chunk: Uint8Array): void | Promise<void>;
  err(text: string, progress?: boolean): void;
  tty: boolean;
  stdoutIsTty?: boolean;
  columns?(): number | undefined;
  confirm(text: string, signal?: AbortSignal): Promise<boolean>;
  readSecret?(): Promise<string>;
  requestInput?(): AsyncIterable<string | Uint8Array>;
}

let progressLine = false;
export const processIO: IO = {
  out(text) {
    process.stdout.write(`${text}\n`);
  },
  outBytes(chunk) {
    if (chunk.byteLength === 0) return;
    if (!process.stdout.write(chunk)) {
      return new Promise<void>((resolveDrain) => {
        process.stdout.once("drain", resolveDrain);
      });
    }
    return;
  },
  err(text, progress = false) {
    if (progress && process.stderr.isTTY) {
      const width =
        (process.stderr.columns > 1 ? process.stderr.columns : 80) - 1;
      process.stderr.write(`\r\x1b[2K${text.slice(0, width)}`);
      progressLine = true;
    } else {
      process.stderr.write(`${progressLine ? "\n" : ""}${text}\n`);
      progressLine = false;
    }
  },
  tty: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  stdoutIsTty: Boolean(process.stdout.isTTY),
  columns() {
    return process.stdout.columns;
  },
  requestInput() {
    if (process.stdin.isTTY) {
      syntax("Pipe input into stdin or pass a file path.");
    }
    return process.stdin;
  },
  async readSecret() {
    if (process.stdin.isTTY) {
      syntax("Pipe secret input into stdin instead of passing it on the CLI.");
    }
    return readSecretStream(process.stdin);
  },
  async confirm(text, signal) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      const answer = await rl.question(`${text} [y/N] `, {
        ...(signal ? { signal } : {}),
      });
      return /^y(?:es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  },
};

export function help(path = ""): string {
  const rendered = renderHelp(path);
  if (!rendered) syntax(`Unknown command "${path}".`);
  return rendered;
}

function printable(text: string): string {
  return [...text]
    .map((char) =>
      char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127
        ? JSON.stringify(char).slice(1, -1)
        : char,
    )
    .join("");
}

export function formatSearchResults(
  matches: Awaited<ReturnType<typeof searchNames>>["matches"],
): string {
  return matches.length
    ? alignedRows(
        matches.map((match) => [
          match.alias ?? match.swarm,
          match.name,
          match.targetCid,
        ]),
      )
        .map((row, index) => {
          const match = matches[index]!;
          return `${row}\n  ipab fs get ${formatNameReference(match.alias ?? match.swarm, match.name)}`;
        })
        .join("\n")
    : "No matching Names.";
}

function runTime(value: string, field: "start" | "end"): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw new HostError(`Execution record has an invalid ${field} time.`);
  const pad = (part: number): string => String(part).padStart(2, "0");
  const day = [
    String(date.getFullYear()).padStart(4, "0"),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(pad)
    .join(":");
  const offset = -date.getTimezoneOffset();
  const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
  return `${day} ${time} ${zone}`;
}

function runDuration(record: Pick<RunRecord, "startedAt" | "endedAt">): string {
  const started = Date.parse(record.startedAt);
  if (!Number.isFinite(started))
    throw new HostError("Execution record has an invalid start time.");
  const duration = Date.parse(record.endedAt) - started;
  if (!Number.isFinite(duration) || duration < 0)
    throw new HostError("Execution record has an invalid duration.");
  return `${Math.floor(duration / 1000)}s`;
}

function storageBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let scaled = bytes;
  let unit = 0;
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit++;
  }
  const exact = bytes.toLocaleString("en-US");
  return unit === 0
    ? `${exact} bytes`
    : `${scaled.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${units[unit]} (${exact} bytes)`;
}

function alignedRows(rows: string[][]): string[] {
  const cells = rows.map((row) => row.map(printable));
  const widths = (cells[0] ?? []).map((_, column) =>
    cells.reduce((width, row) => Math.max(width, stringWidth(row[column]!)), 0),
  );
  return cells.map((row) =>
    row
      .map((cell, column) =>
        column === widths.length - 1
          ? cell
          : cell.padEnd(cell.length + widths[column]! - stringWidth(cell)),
      )
      .join("  "),
  );
}

function shortCid(cid: string): string {
  return cid.length > 18 ? `${cid.slice(0, 12)}…${cid.slice(-4)}` : cid;
}

function table(headers: string[], rows: string[][], empty: string): string {
  return rows.length ? alignedRows([headers, ...rows]).join("\n") : empty;
}

function runDetails(record: RunRecord): string {
  const fields: [string, string][] = [
    ["Run", record.id],
    ["Origin", record.origin],
    ["App CID", record.appCid],
    ["Argv", JSON.stringify(record.argv)],
    ["Started", runTime(record.startedAt, "start")],
    ["Ended", runTime(record.endedAt, "end")],
    ["Duration", runDuration(record)],
    ["Status", record.status],
    [
      "App exit",
      record.appExitCode === null ? "unavailable" : String(record.appExitCode),
    ],
    ["Output CID", record.outputCid ?? "none"],
    ["Mount", record.outputPath ? `ipab://local/${record.outputPath}` : "none"],
    [
      "Retention",
      `${record.retention.state} (${record.retention.owned ? "record-owned" : "not record-owned"})`,
    ],
    [
      "Error",
      record.error
        ? `${record.error.phase}/${record.error.code}: ${record.error.message}`
        : "none",
    ],
  ];
  if (record.retention.owner)
    fields.push(["Retention owner", record.retention.owner]);
  return fields.map(([key, value]) => `${key}: ${printable(value)}`).join("\n");
}

export interface Parsed {
  flags: GlobalOptions;
  path: string;
  positional: string[];
  options: Record<string, string | boolean>;
  parameters?: string[];
  bindingSwarms?: string[];
  agents?: string[];
  schemas?: string[];
  help: boolean;
  version: boolean;
}

function splitOptionToken(token: string): {
  rawName: string;
  inlineValue: string | undefined;
} {
  const eqIndex = token.indexOf("=");
  if (eqIndex === -1) {
    return { rawName: token, inlineValue: undefined };
  }
  return {
    rawName: token.slice(0, eqIndex),
    inlineValue: token.slice(eqIndex + 1),
  };
}

function assertSwarmTargetConsistent(
  uriSwarm: string | undefined,
  flagSwarm: string | undefined,
  resolveSwarmUrl: (ref: string) => string,
): void {
  if (uriSwarm === undefined || flagSwarm === undefined) return;
  let uriUrl: string | undefined;
  let flagUrl: string | undefined;
  try {
    uriUrl = resolveSwarmUrl(uriSwarm);
  } catch {
    uriUrl = undefined;
  }
  try {
    flagUrl = resolveSwarmUrl(flagSwarm);
  } catch {
    flagUrl = undefined;
  }
  if (uriUrl === undefined && flagUrl === undefined) {
    if (uriSwarm !== flagSwarm) {
      syntax(
        `Target URI selects Swarm "${uriSwarm}" which conflicts with --swarm "${flagSwarm}".`,
      );
    }
    return;
  }
  if (uriUrl !== flagUrl) {
    syntax(
      `Target URI selects Swarm "${uriSwarm}" which conflicts with --swarm "${flagSwarm}".`,
    );
  }
}

function validateSchemaRef(schema: string): void {
  if (isBuiltinReference(schema)) {
    const parsed = parseBuiltinUri(schema);
    if (!parsed) {
      syntax(
        `Invalid Schema reference "${schema}". Use a Schema CID or builtin://schema/<name>.`,
      );
    }
    return;
  }
  exactCid(schema, true);
}

function validateSessionStatus(value: string): SessionStatus {
  if (!(SESSION_STATUSES as readonly string[]).includes(value)) {
    syntax(
      `Invalid --status "${value}". Expected one of: ${SESSION_STATUSES.join(", ")}.`,
    );
  }
  return value as SessionStatus;
}

function parseNonNegativeInt(
  raw: string,
  flagName: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!/^\d+$/.test(raw)) {
    syntax(`Invalid ${flagName}; expected a non-negative integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    syntax(`Invalid ${flagName}; expected an integer between 0 and ${max}.`);
  }
  return value;
}

function parsePositiveInt(
  raw: string,
  flagName: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!/^\d+$/.test(raw)) {
    syntax(`Invalid ${flagName}; expected a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    syntax(`Invalid ${flagName}; expected an integer between 1 and ${max}.`);
  }
  return value;
}

function parseJsonObject(
  raw: string,
  sourceLabel: string,
): Record<string, unknown> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw) as unknown;
  } catch (cause) {
    syntax(
      `Invalid JSON in ${sourceLabel}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    Array.isArray(decoded)
  ) {
    syntax(`${sourceLabel} must be a JSON object.`);
  }
  return decoded as Record<string, unknown>;
}

export function parse(argv: readonly string[]): Parsed {
  const tokens = [...argv];
  const flags: GlobalOptions = { json: false };
  const swarms: string[] = [];
  let jsonSeen = false;
  let stateDirSeen = false;
  let storeDataDirSeen = false;

  const readOptionValue = (
    name: string,
    inlineValue: string | undefined,
  ): string => {
    const value = inlineValue ?? tokens.shift();
    if (
      value === undefined ||
      value === "" ||
      (inlineValue === undefined && value.startsWith("-"))
    ) {
      syntax(`--${name} needs a value.`);
    }
    return value;
  };

  const consumeStateDir = (inlineValue: string | undefined): void => {
    if (stateDirSeen) {
      syntax("Duplicate option --state-dir.");
    }
    stateDirSeen = true;
    flags.stateDir = readOptionValue("state-dir", inlineValue);
  };

  const consumeStoreDataDir = (inlineValue: string | undefined): void => {
    if (storeDataDirSeen) {
      syntax("Duplicate option --store-data-dir.");
    }
    storeDataDirSeen = true;
    flags.storeDataDir = readOptionValue("store-data-dir", inlineValue);
  };

  const consumeCommandScopedOption = (
    token: string,
    spec: (typeof COMMAND_SPECS)[string],
  ): boolean => {
    if (!token.startsWith("--")) return false;
    const { rawName, inlineValue } = splitOptionToken(token);
    const name = rawName.slice(2);
    if (name === "state-dir") {
      consumeStateDir(inlineValue);
      return true;
    }
    if (name === "store-data-dir") {
      consumeStoreDataDir(inlineValue);
      return true;
    }
    if (name === "json" && spec.acceptsJson) {
      if (inlineValue !== undefined) {
        syntax("--json does not take a value.");
      }
      if (jsonSeen) {
        syntax("Duplicate option --json.");
      }
      jsonSeen = true;
      flags.json = true;
      return true;
    }
    if (name === "swarm" && spec.acceptsSwarm !== "none") {
      if (spec.acceptsSwarm === "single" && swarms.length > 0) {
        syntax("Duplicate option --swarm.");
      }
      const value = readOptionValue("swarm", inlineValue);
      swarms.push(value);
      flags.swarm = value;
      return true;
    }
    return false;
  };

  function unknownCommandOption(
    token: string,
    spec: (typeof COMMAND_SPECS)[string],
  ): never {
    return syntax(
      `Unknown option "${token}".\nUsage: ${spec.usage}\nRun 'ipab ${spec.path} --help' for details.`,
    );
  }

  const makeEmpty = (
    path: string,
    helpFlag: boolean,
    versionFlag: boolean,
  ): Parsed => ({
    flags,
    path,
    positional: [],
    options: {},
    help: helpFlag,
    version: versionFlag,
  });

  // Phase 0 & Phase 1: Pre-command bootstrap options and top-level short-circuits.
  while (tokens.length > 0) {
    const token = tokens[0]!;
    if (token === "-h" || token === "--help") {
      return makeEmpty("", true, false);
    }
    if (token === "--version") {
      tokens.shift();
      if (tokens.length > 0) {
        syntax("--version does not accept additional arguments.");
      }
      return makeEmpty("", false, true);
    }
    if (token.startsWith("--")) {
      const { rawName, inlineValue } = splitOptionToken(token);
      if (rawName === "--state-dir") {
        tokens.shift();
        consumeStateDir(inlineValue);
        continue;
      }
      if (rawName === "--store-data-dir") {
        tokens.shift();
        consumeStoreDataDir(inlineValue);
        continue;
      }
    }
    if (token.startsWith("-")) {
      syntax(
        `Unknown option "${token}".\n${ROOT_USAGE}\nRun 'ipab --help' for details.`,
      );
    }
    break;
  }

  if (tokens.length === 0) {
    return makeEmpty("", true, false);
  }

  // Phase 2: Command path resolution (1 / 2 / 3 levels).
  const firstWord = tokens.shift()!;
  let path: string;
  let parentPath = "";
  if (TOP_LEVEL_LEAVES.has(firstWord)) {
    path = firstWord;
  } else if (Object.hasOwn(TOP_LEVEL_GROUPS, firstWord)) {
    if (tokens.length === 0 || tokens[0] === "-h" || tokens[0] === "--help") {
      return makeEmpty(firstWord, true, false);
    }
    const secondWord = tokens.shift()!;
    const twoLevel = `${firstWord} ${secondWord}`;
    if (Object.hasOwn(SUBGROUPS, twoLevel)) {
      if (tokens.length === 0 || tokens[0] === "-h" || tokens[0] === "--help") {
        return makeEmpty(twoLevel, true, false);
      }
      const thirdWord = tokens.shift()!;
      parentPath = twoLevel;
      path = `${twoLevel} ${thirdWord}`;
    } else {
      parentPath = firstWord;
      path = twoLevel;
    }
  } else {
    syntax(
      `Unknown command "${firstWord}".\n${ROOT_USAGE}\nRun 'ipab --help' for details.`,
    );
  }

  const spec = COMMAND_SPECS[path];
  if (!spec) {
    if (parentPath) {
      const noun = Object.hasOwn(SUBGROUPS, parentPath) ? "ACTION" : "COMMAND";
      syntax(
        `Unknown command "${path}".\nUsage: ipab [--state-dir PATH] ${parentPath} ${noun} [ARGS...]\nRun 'ipab ${parentPath} --help' for details.`,
      );
    }
    syntax(
      `Unknown command "${path}".\n${ROOT_USAGE}\nRun 'ipab --help' for details.`,
    );
  }

  const result: Parsed = {
    flags,
    path,
    positional: [],
    options: {},
    help: false,
    version: false,
  };

  // Phase 3: exec pass-through truncation state machine.
  if (path === "exec") {
    while (tokens.length > 0) {
      const token = tokens[0]!;
      if (token === "-h" || token === "--help") {
        result.help = true;
        return result;
      }
      if (!token.startsWith("-")) {
        result.positional.push(...tokens);
        tokens.length = 0;
        break;
      }
      tokens.shift();
      if (consumeCommandScopedOption(token, spec)) {
        continue;
      }
      const { rawName, inlineValue } = splitOptionToken(token);
      if (!rawName.startsWith("--")) {
        unknownCommandOption(token, spec);
      }
      const optName = rawName.slice(2);
      if (spec.booleans.includes(optName)) {
        if (inlineValue !== undefined) {
          syntax(`--${optName} does not take a value.`);
        }
        if (Object.hasOwn(result.options, optName)) {
          syntax(`Duplicate option --${optName}.`);
        }
        result.options[optName] = true;
        continue;
      }
      unknownCommandOption(token, spec);
    }
    if (result.positional.length === 0) {
      syntax(`Expected APP.\n${help("exec")}`);
    }
  } else {
    // Phase 4: General command option & positional scanning.
    let afterDoubleDash = false;
    while (tokens.length > 0) {
      const token = tokens.shift()!;
      if (afterDoubleDash) {
        result.positional.push(token);
        continue;
      }
      if (token === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (token === "-h" || token === "--help") {
        result.help = true;
        return result;
      }
      if (spec.allowPubkeyPositional && PUBKEY_DASH_PREFIX_RE.test(token)) {
        result.positional.push(token);
        continue;
      }
      if (token.startsWith("-") && token !== "-") {
        if (consumeCommandScopedOption(token, spec)) {
          continue;
        }
        const { rawName, inlineValue } = splitOptionToken(token);
        let optName: string;
        if (rawName.startsWith("--")) {
          optName = rawName.slice(2);
        } else {
          const shortKey = rawName.slice(1);
          const mapped = spec.shortAliases?.[shortKey];
          if (!mapped) {
            unknownCommandOption(token, spec);
          }
          optName = mapped;
        }

        if (spec.booleans.includes(optName)) {
          if (inlineValue !== undefined) {
            syntax(`--${optName} does not take a value.`);
          }
          if (Object.hasOwn(result.options, optName)) {
            syntax(`Duplicate option --${optName}.`);
          }
          result.options[optName] = true;
          continue;
        }

        if (spec.values.includes(optName)) {
          if (Object.hasOwn(result.options, optName)) {
            syntax(`Duplicate option --${optName}.`);
          }
          const val = inlineValue ?? tokens.shift();
          const allowEmpty = Boolean(spec.allowEmptyValues?.includes(optName));
          const allowPubkey = Boolean(
            spec.allowPubkeyValues?.includes(optName),
          );
          if (
            val === undefined ||
            (val === "" && !allowEmpty) ||
            (inlineValue === undefined &&
              val.startsWith("--") &&
              !(allowPubkey && PUBKEY_43_RE.test(val)))
          ) {
            syntax(`--${optName} needs a value.`);
          }
          result.options[optName] = val;
          continue;
        }

        if (spec.repeatableValues.includes(optName)) {
          const val = inlineValue ?? tokens.shift();
          if (
            val === undefined ||
            val === "" ||
            (inlineValue === undefined && val.startsWith("--"))
          ) {
            syntax(`--${optName} needs a value.`);
          }
          if (optName === "param") {
            const eq = val.indexOf("=");
            if (eq <= 0) {
              syntax("--param requires KEY=VALUE.");
            }
            (result.parameters ??= []).push(val);
          } else if (optName === "schema") {
            (result.schemas ??= []).push(val);
          } else if (optName === "agent") {
            (result.agents ??= []).push(val);
          }
          continue;
        }

        unknownCommandOption(token, spec);
      }

      result.positional.push(token);
    }
  }

  // Post-Phase 4 unified validation.
  if (spec.acceptsSwarm === "multi" && swarms.length > 0) {
    result.bindingSwarms = swarms;
  }

  if (result.options.refresh && result.options["no-refresh"]) {
    syntax("--refresh and --no-refresh are mutually exclusive.");
  }
  if (result.options.browser && result.options["no-browser"]) {
    syntax("--browser and --no-browser are mutually exclusive.");
  }

  const [minPos, maxPos] = spec.positionalRange;
  if (result.positional.length < minPos || result.positional.length > maxPos) {
    syntax(`Invalid arguments.\n${help(path)}`);
  }

  // Command-specific syntactic validations.
  switch (path) {
    case "fs ls": {
      if (result.positional[0] !== undefined) {
        parseFsReadTarget(result.positional[0], {
          allowRoot: true,
          allowTrailingSlash: true,
        });
      }
      break;
    }
    case "fs stat": {
      parseFsReadTarget(result.positional[0], {
        allowRoot: true,
        allowTrailingSlash: true,
      });
      break;
    }
    case "fs cat": {
      parseFsReadTarget(result.positional[0], {
        allowRoot: true,
        allowTrailingSlash: false,
      });
      if (typeof result.options.offset === "string") {
        parseNonNegativeInt(result.options.offset, "--offset");
      }
      if (typeof result.options.bytes === "string") {
        parsePositiveInt(result.options.bytes, "--bytes", FS_CAT_MAX_BYTES);
      }
      break;
    }
    case "fs get": {
      const target = result.positional[0]!;
      if (isBuiltinReference(target)) {
        parseBuiltinUri(target);
      } else {
        try {
          CID.parse(target);
        } catch {
          parseFsReadTarget(target, {
            allowRoot: true,
            allowTrailingSlash: true,
          });
        }
      }
      break;
    }
    case "fs search": {
      if (result.options.current && flags.swarm !== undefined) {
        syntax("--current and --swarm are mutually exclusive.");
      }
      if (
        result.options["all-swarms"] &&
        (result.options.current || flags.swarm !== undefined)
      ) {
        syntax(
          "--all-swarms is mutually exclusive with --current and --swarm.",
        );
      }
      if (
        typeof result.options.kind === "string" &&
        !SEARCH_KINDS.has(result.options.kind)
      ) {
        syntax(
          `Invalid --kind "${result.options.kind}". Expected one of: all, bundle, dir, file.`,
        );
      }
      if (typeof result.options.schema === "string") {
        validateSchemaRef(result.options.schema);
      }
      if (typeof result.options.limit === "string") {
        parsePositiveInt(result.options.limit, "--limit", 100);
      }
      if (typeof result.options.offset === "string") {
        parseNonNegativeInt(result.options.offset, "--offset");
      }
      break;
    }
    case "fs set": {
      normalizeSwarmFsPath(result.positional[0], {
        allowRoot: false,
        allowTrailingSlash: false,
      });
      if (
        (result.positional[1] !== undefined) ===
        (result.options.source !== undefined)
      ) {
        syntax("fs set requires exactly one CID or --source SOURCE.");
      }
      if (result.positional[1] !== undefined) {
        exactCid(result.positional[1]);
      }
      if (typeof result.options.expect === "string") {
        exactCid(result.options.expect);
      }
      if (result.options.expect !== undefined && result.options.replace) {
        syntax("--expect and --replace are mutually exclusive.");
      }
      break;
    }
    case "fs publish": {
      formalName(result.positional[0]!);
      if (typeof result.options.expect === "string") {
        exactCid(result.options.expect);
      }
      break;
    }
    case "fs rm": {
      normalizeSwarmFsPath(result.positional[0], {
        allowRoot: false,
        allowTrailingSlash: false,
      });
      if (typeof result.options.expect === "string") {
        exactCid(result.options.expect);
      }
      break;
    }
    case "app set": {
      if (typeof result.options.expect === "string") {
        exactCid(result.options.expect);
      }
      if (result.options.expect !== undefined && result.options.replace) {
        syntax("--expect and --replace are mutually exclusive.");
      }
      break;
    }
    case "app rm": {
      if (typeof result.options.expect === "string") {
        exactCid(result.options.expect);
      }
      break;
    }
    case "session list": {
      if (typeof result.options.status === "string") {
        validateSessionStatus(result.options.status);
      }
      if (typeof result.options.limit === "string") {
        parseValue("history.limit", result.options.limit, true);
      }
      break;
    }
    case "session call": {
      if (
        result.options.args !== undefined &&
        result.options["args-file"] !== undefined
      ) {
        syntax("--args and --args-file are mutually exclusive.");
      }
      if (typeof result.options.args === "string") {
        parseJsonObject(result.options.args, "--args");
      }
      break;
    }
    case "session close": {
      if (result.options.save || result.options.discard) {
        throw new HostError(
          '--save and --discard are no longer supported on "ipab session close"; call the application\'s own save tool before closing, or run "ipab session close <SESSION_ID>" for graceful shutdown negotiation.',
          2,
          "VALIDATION_ERROR",
          "cli",
        );
      }
      break;
    }
    case "session retain": {
      if (
        typeof result.options.reason !== "string" ||
        result.options.reason.trim().length === 0
      ) {
        syntax("session retain requires a non-empty --reason TEXT.");
      }
      if (typeof result.options.ttl === "string") {
        const raw = result.options.ttl.trim();
        if (!/^[1-9]\d*$/.test(raw)) {
          syntax(
            'Option "--ttl" must be a positive integer number of seconds.',
          );
        }
        const parsedTtl = Number(raw);
        if (!Number.isSafeInteger(parsedTtl) || parsedTtl < 1) {
          syntax(
            'Option "--ttl" must be a positive integer number of seconds.',
          );
        }
      }
      break;
    }
    case "session rm": {
      if (typeof result.options.status === "string") {
        validateSessionStatus(result.options.status);
      }
      const hasFilters = ["app", "status", "since", "until"].some((key) =>
        Object.hasOwn(result.options, key),
      );
      if (
        (!hasFilters && result.positional.length === 0) ||
        (hasFilters && result.positional.length > 0)
      ) {
        syntax(
          "session rm requires explicit SESSION_IDs OR filters, not both.",
        );
      }
      break;
    }
    case "swarm join":
    case "swarm connect": {
      if (typeof result.options["owner-key"] !== "string") {
        syntax(`${path} requires --owner-key OWNER_PUBLIC_KEY.`);
      }
      break;
    }
    case "swarm member list":
    case "swarm member set":
    case "swarm member rm":
    case "swarm request list":
    case "swarm request approve":
    case "swarm request reject":
    case "swarm authority update": {
      const hasUrl = result.options["hub-url"] !== undefined;
      const hasOwner = result.options["owner-key"] !== undefined;
      if (hasUrl !== hasOwner) {
        syntax(
          "Specify both --hub-url and --owner-key, or select a Hub Swarm with --swarm.",
        );
      }
      if (hasUrl && flags.swarm !== undefined) {
        syntax("--hub-url/--owner-key cannot be combined with --swarm.");
      }
      break;
    }
    case "template show":
    case "template publish":
    case "template rm": {
      templateName(result.positional[0]!);
      if (typeof result.options.expect === "string") {
        exactCid(result.options.expect);
      }
      if (path === "template rm" && !result.options.expect) {
        syntax("template rm requires --expect OLD_TARGET_CID.");
      }
      break;
    }
    case "skill set": {
      if (!result.options.global && !(result.schemas?.length ?? 0)) {
        syntax(
          "skill set requires --global and/or at least one --schema SCHEMA.",
        );
      }
      for (const schema of result.schemas ?? []) {
        validateSchemaRef(schema);
      }
      break;
    }
    case "skill rm": {
      const globalName = result.positional[0];
      if (globalName === undefined && !(result.schemas?.length ?? 0)) {
        syntax("skill rm requires NAME and/or at least one --schema SCHEMA.");
      }
      if (
        globalName !== undefined &&
        (!KEBAB_SKILL_RE.test(globalName) || globalName.length > 64)
      ) {
        syntax(
          `Invalid global Skill name "${globalName}". Expected lowercase kebab-case (1..64 characters).`,
        );
      }
      for (const schema of result.schemas ?? []) {
        validateSchemaRef(schema);
      }
      break;
    }
    case "profile set": {
      if (
        result.options.name === undefined &&
        result.options.description === undefined
      ) {
        syntax(
          `profile set requires at least one of --name or --description.\nUsage: ${spec.usage}`,
        );
      }
      break;
    }
    case "bundle build":
    case "bundle assemble": {
      if (result.options.output === "-") {
        syntax(
          "CAR output requires a file path; binary stdout is not supported.",
        );
      }
      break;
    }
    case "config get":
    case "config set":
    case "config reset": {
      if (result.positional[0] !== undefined) {
        if (!(path === "config get" && result.positional[0] === "state-dir")) {
          configKey(result.positional[0]);
        }
      }
      if (path === "config set") {
        parseValue(
          configKey(result.positional[0]!),
          result.positional[1],
          true,
        );
      }
      break;
    }
    case "doctor": {
      if (result.options.yes && !result.options.fix) {
        syntax("doctor --yes requires --fix.");
      }
      break;
    }
    default:
      break;
  }

  return result;
}

async function closeStore(
  store: IpfsStore | undefined,
  appExitCode: number | undefined,
): Promise<void> {
  try {
    await store?.close();
  } catch (error) {
    const { message } = await import("./errors.js");
    throw new HostError(
      `Store cleanup failed: ${message(error)}`,
      appExitCode || 1,
      "CLEANUP_FAILED",
      "cleanup",
    );
  }
}

async function performCli(
  argv: readonly string[],
  io: IO,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let cliHandle: CliClientHandle | undefined;
  let daemonStore: IpfsStore | undefined;
  const doubleDashIndex = argv.indexOf("--");
  let jsonOutput = (
    doubleDashIndex === -1 ? argv : argv.slice(0, doubleDashIndex)
  ).includes("--json");
  try {
    const parsed = parse(argv);
    jsonOutput = Boolean(parsed.flags.json);
    if (parsed.help) {
      io.out(help(parsed.path));
      return 0;
    }
    if (parsed.version) {
      const pkg = object(
        JSON.parse(
          await readFile(new URL("../package.json", import.meta.url), "utf8"),
        ) as unknown,
        "CLI package",
      );
      if (typeof pkg.version !== "string" || !pkg.version.trim()) {
        throw new HostError("CLI package is missing its version.");
      }
      io.out(pkg.version);
      return 0;
    }

    const emitDirect = (result: unknown, human: string) => {
      io.out(parsed.flags.json ? JSON.stringify(result) : human);
    };

    const stateDir = stateLocation(parsed.flags, env).path;
    const resolvedStoreDataDir = storeDataDirOverride(parsed.flags, env);
    if (resolvedStoreDataDir !== undefined) {
      env = { ...env, IPAB_STORE_DIR: resolvedStoreDataDir };
    }

    // ---- Exempt command: doctor (never auto-starts Daemon) ----
    if (parsed.path === "doctor") {
      const { doctorDevice, doctorText } = await import("./doctor.js");
      const controller = new AbortController();
      const interrupt = () => {
        controller.abort(new HostError("Doctor interrupted.", 130, "ABORTED"));
      };
      const terminate = () => {
        controller.abort(new HostError("Doctor terminated.", 143, "ABORTED"));
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
      try {
        const result = await doctorDevice(stateDir, env, {
          diagnostic: (text, progress) => {
            io.err(text, progress);
          },
          signal: controller.signal,
          fix: Boolean(parsed.options.fix),
          yes: Boolean(parsed.options.yes),
          tty: io.tty,
          confirm: (text, signal) => io.confirm(text, signal),
        });
        emitDirect(result, doctorText(result));
        return result.ready ? 0 : 1;
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
      }
    }

    // ---- Exempt commands: daemon start|stop|restart|status|run ----
    if (parsed.path === "daemon start") {
      const { startDaemon } = await import("./daemon.js");
      const result = await startDaemon(stateDir, env, (text) => {
        io.err(text);
      });
      emitDirect(
        result,
        result.status === "already_running"
          ? `Daemon is already running (pid ${result.pid}, port ${result.port}, state-dir: ${result.stateDir}).`
          : `Started daemon (pid ${result.pid}, port ${result.port}, state-dir: ${result.stateDir}).`,
      );
      return 0;
    }

    if (parsed.path === "daemon stop") {
      const { stopDaemon } = await import("./daemon.js");
      const result = await stopDaemon(stateDir, {
        ...(parsed.options.force ? { force: true } : {}),
      });
      if (!result.stopped) {
        io.err(`Daemon is not running for ${result.stateDir}.`);
        if (parsed.flags.json) {
          io.out(JSON.stringify(result));
        }
        return 1;
      }
      emitDirect(
        result,
        `Stopped daemon (pid ${String(result.pid)}, state-dir: ${result.stateDir}).`,
      );
      return 0;
    }

    if (parsed.path === "daemon restart") {
      const { startDaemon, stopDaemon } = await import("./daemon.js");
      const stopped = await stopDaemon(stateDir, { ignoreNotRunning: true });
      const started = await startDaemon(stateDir, env, (text) => {
        io.err(text);
      });
      const payload = {
        status: "restarted" as const,
        previousPid: stopped.pid,
        pid: started.pid,
        port: started.port,
        stateDir: started.stateDir,
      };
      emitDirect(
        payload,
        `Restarted daemon (pid ${started.pid}, port ${started.port}, state-dir: ${started.stateDir}).`,
      );
      return 0;
    }

    if (parsed.path === "daemon status") {
      const { daemonStatus } = await import("./daemon.js");
      const status = await daemonStatus(stateDir);
      if (!status.running) {
        emitDirect(
          status,
          `Daemon is not running (state-dir: ${status.stateDir}).`,
        );
        return 1;
      }
      let enrichedStatus: Record<string, unknown> = { ...status };
      try {
        const { DaemonClient } = await import("./daemon-client.js");
        const directClient = new DaemonClient({
          stateDir,
          env,
          autoStart: false,
        });
        const full = await directClient.daemon.status();
        enrichedStatus = { ...status, ...full };
      } catch {
        // Fallback to basic daemonStatus result when direct fetch fails.
      }
      const lines = [
        "Daemon is running",
        `  PID: ${status.pid}`,
        `  Port: ${status.port}`,
        `  State Dir: ${status.stateDir}`,
        `  Started At: ${status.startedAt}`,
        `  Uptime: ${Math.floor(status.uptimeMs / 1000)}s`,
        `  Sessions: ${status.activeSessions} active / ${status.totalSessions} total`,
      ];
      if (
        typeof enrichedStatus.activeSlots === "number" &&
        typeof enrichedStatus.maxSessions === "number"
      ) {
        const mgmt = enrichedStatus.managementSlotInUse
          ? " (+1 management slot)"
          : "";
        lines.push(
          `  Slots: ${String(enrichedStatus.activeSlots)}/${String(enrichedStatus.maxSessions)}${mgmt}`,
        );
      }
      const tiers = enrichedStatus.tierCounts as
        | {
            foreground?: number;
            backgroundRetained?: number;
            backgroundReclaimable?: number;
          }
        | undefined;
      if (tiers && typeof tiers.foreground === "number") {
        lines.push(
          `  Tiers: foreground=${String(tiers.foreground)}, background_retained=${String(tiers.backgroundRetained ?? 0)}, background_reclaimable=${String(tiers.backgroundReclaimable ?? 0)}`,
        );
      }
      const mp = enrichedStatus.memoryPressure as
        | {
            state?: string;
            managedSessionsMemoryBytes?: number;
            daemonRssBytes?: number;
            unknownMemorySessions?: number;
          }
        | undefined;
      if (mp && typeof mp.state === "string") {
        const managedMiB =
          typeof mp.managedSessionsMemoryBytes === "number"
            ? `${(mp.managedSessionsMemoryBytes / (1024 * 1024)).toFixed(1)} MiB`
            : "unknown";
        const daemonMiB =
          typeof mp.daemonRssBytes === "number"
            ? `${(mp.daemonRssBytes / (1024 * 1024)).toFixed(1)} MiB`
            : "unknown";
        const unknownNote =
          typeof mp.unknownMemorySessions === "number" &&
          mp.unknownMemorySessions > 0
            ? `, unknown=${String(mp.unknownMemorySessions)}`
            : "";
        lines.push(
          `  Memory Pressure: ${mp.state} (managed=${managedMiB}, daemonRss=${daemonMiB}${unknownNote})`,
        );
      }
      if (typeof enrichedStatus.recentReclaimsCount === "number") {
        lines.push(
          `  Recent Reclaims: ${String(enrichedStatus.recentReclaimsCount)}`,
        );
      }
      lines.push(`  Swarms: ${status.swarmsCount}`);
      emitDirect(enrichedStatus, lines.join("\n"));
      return 0;
    }

    if (parsed.path === "daemon run") {
      const [
        { createDaemonSignalShutdownHandler, serveDaemon },
        { swarmDaemon },
        { syncDaemonSwarm },
      ] = await Promise.all([
        import("./daemon.js"),
        import("./swarm.js"),
        import("./skills.js"),
      ]);
      const bootState = new State(stateDir, env);
      let items;
      try {
        items = effectiveConfig(
          bootState.config({ includeSecrets: true }),
          parsed.flags,
          env,
          (reference) => bootState.resolveSwarm(reference),
        );
      } finally {
        bootState.close();
      }
      const val = (key: ConfigKey) =>
        items.find((item) => item.key === key)!.value;
      const storeConfig = await storeConfiguration(val("store.gateway"), env);
      const context: SwarmContext = {
        get store() {
          return daemonStore!;
        },
        set store(next) {
          daemonStore = next;
        },
        storeConfig,
        env,
        stateDir,
        cacheTtl: Number(val("swarm.cacheTtl")),
        syncInterval: Number(val("swarm.syncInterval")),
        daemonReady: (status, onListen, extra) =>
          serveDaemon(stateDir, {
            port: Number(val("daemon.uiPort")),
            env,
            ...(status ? { status } : {}),
            ...(onListen ? { onListen } : {}),
            ...(extra ?? {}),
          }),
        forceRefresh: Boolean(val("swarm.forceRefresh")),
        diagnostic: (text) => {
          io.err(text);
        },
      };
      const controller = new AbortController();
      let signalHandler:
        ((signalName: "SIGINT" | "SIGTERM") => void) | undefined;
      context.onShutdownController = (shutdownCtrl) => {
        signalHandler = shutdownCtrl
          ? createDaemonSignalShutdownHandler({
              requestShutdown: shutdownCtrl.requestShutdown,
              onAccepted: shutdownCtrl.stop,
              onForce: () => {
                controller.abort();
              },
              onDiagnostic: (text) => {
                io.err(text);
              },
            })
          : undefined;
      };
      const onSigInt = () => {
        if (signalHandler) {
          signalHandler("SIGINT");
        } else {
          controller.abort();
        }
      };
      const onSigTerm = () => {
        if (signalHandler) {
          signalHandler("SIGTERM");
        } else {
          controller.abort();
        }
      };
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);
      try {
        await swarmDaemon(context, controller.signal, (ctx, url, report) =>
          syncDaemonSwarm(ctx, url, undefined, report),
        );
      } catch (cause) {
        if (!controller.signal.aborted) throw cause;
      } finally {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
      }
      return 0;
    }

    // ---- Stateless local build/assemble when --no-import is set ----
    if (
      (parsed.path === "bundle assemble" || parsed.path === "bundle build") &&
      Boolean(parsed.options["no-import"])
    ) {
      const [{ assembleBundle }, { buildBundle }] = await Promise.all([
        import("./assembly.js"),
        import("./authoring.js"),
      ]);
      let savedConfig: Partial<
        Record<ConfigKey, string | number | boolean | null>
      > = {};
      if (existsSync(join(stateDir, "state.sqlite"))) {
        const localState = new State(stateDir, env);
        try {
          savedConfig = localState.config({ includeSecrets: false });
        } finally {
          localState.close();
        }
      }
      const outputDirOpt = String(
        effectiveConfig(savedConfig, parsed.flags, env).find(
          (item) => item.key === "bundle.outputDir",
        )!.value,
      );
      const outputOpt =
        typeof parsed.options.output === "string"
          ? resolve(parsed.options.output)
          : undefined;
      const controller = new AbortController();
      let cancelled = 0;
      const interrupt = () => {
        cancelled = 130;
        controller.abort(new Error("Interrupted."));
      };
      const terminate = () => {
        cancelled = 143;
        controller.abort(new Error("Terminated."));
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
      try {
        const commonOpts = {
          signal: controller.signal,
          diagnostic: (text: string) => {
            io.err(text);
          },
          replace: Boolean(parsed.options.replace),
          ...(outputOpt !== undefined ? { output: outputOpt } : {}),
          outputDir: outputDirOpt,
        };
        let built;
        if (parsed.path === "bundle assemble") {
          const sourcePath = parsed.positional[0]
            ? resolve(parsed.positional[0])
            : process.cwd();
          io.err("Assembling and validating Bundle (no compilation)...");
          built = await assembleBundle(sourcePath, commonOpts);
        } else {
          const sourcePath = await resolveLocalPathIfPresent(
            parsed.positional[0]!,
          );
          io.err("Validating and building bundle...");
          built = await buildBundle(sourcePath, {
            ...commonOpts,
            schemaOnly: Boolean(parsed.options["schema-only"]),
          });
        }
        controller.signal.throwIfAborted();
        const result = { ...built, imported: false };
        const validation = (
          result as { validation?: { status?: string } | null }
        ).validation;
        const human = `CID: ${result.cid}\nSchema CID: ${result.schemaCid}\nCAR: ${result.output}${validation !== undefined ? `\nEntry validation: ${validation?.status ?? "not-applicable"}` : ""}\nStore: not imported (--no-import)`;
        emitDirect(result, human);
        return 0;
      } catch (cause) {
        if (cancelled) {
          const { message } = await import("./errors.js");
          io.err(message(cause));
          return cancelled;
        }
        throw cause;
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
      }
    }

    // ---- Stateless local CAR inspection ----
    if (parsed.path === "bundle inspect") {
      const target = parsed.positional[0]!;
      const looksLikeCarPath =
        !target.startsWith("ipab://") &&
        !isBuiltinReference(target) &&
        target.toLowerCase().endsWith(".car");
      if (looksLikeCarPath) {
        const resolvedCar = resolve(target);
        let isLocalFile = false;
        try {
          isLocalFile = (await lstat(resolvedCar)).isFile();
        } catch {
          isLocalFile = false;
        }
        if (isLocalFile) {
          const { inspectBundle } = await import("./authoring.js");
          const controller = new AbortController();
          let cancelled = 0;
          const interrupt = () => {
            cancelled = 130;
            controller.abort(new Error("Interrupted."));
          };
          const terminate = () => {
            cancelled = 143;
            controller.abort(new Error("Terminated."));
          };
          process.once("SIGINT", interrupt);
          process.once("SIGTERM", terminate);
          try {
            const result = await inspectBundle(resolvedCar, {
              signal: controller.signal,
              diagnostic: (text: string) => {
                io.err(text);
              },
            });
            controller.signal.throwIfAborted();
            const manifest = result.manifest;
            const human = `Kind: ${result.kind}\n${manifest ? `Title: ${printable(manifest.title)}\nEntry: ${manifest.entry}\nType file: ${manifest.type}\n` : ""}Type CID: ${result.schemaCid}\nContent type: ${result.type.contentType}\nDefinition validation: passed\nStorage verification: ${result.validation.storage}\nEntry validation: ${result.validation.entry?.status ?? "not-applicable"}`;
            emitDirect(result, human);
            return 0;
          } catch (cause) {
            if (cancelled) {
              const { message } = await import("./errors.js");
              io.err(message(cause));
              return cancelled;
            }
            throw cause;
          } finally {
            process.removeListener("SIGINT", interrupt);
            process.removeListener("SIGTERM", terminate);
          }
        }
      }
    }

    // ---- Exempt Owner/direct Hub admin commands (Daemon-free) ----
    if (
      parsed.path === "swarm member set" ||
      parsed.path === "swarm member rm" ||
      parsed.path === "swarm request list" ||
      parsed.path === "swarm request approve" ||
      parsed.path === "swarm request reject" ||
      parsed.path === "swarm authority update" ||
      (parsed.path === "swarm member list" &&
        (parsed.options["hub-url"] !== undefined ||
          parsed.options["owner-key"] !== undefined))
    ) {
      if (
        parsed.flags.swarm &&
        (parsed.flags.swarm === "local" || isLocalSwarm(parsed.flags.swarm))
      ) {
        throw new HostError(
          `Local Swarm does not support "${parsed.path}". Select a Hub Swarm with --swarm or pass --hub-url and --owner-key.`,
          2,
          "INVALID_ARGUMENT",
        );
      }
      const { runHubCommand } = await import("./hub-cli.js");
      return await runHubCommand(parsed, stateDir, io, env);
    }

    // ---- MCP stdio proxy ----
    if (parsed.path === "mcp") {
      const [{ daemonClientEndpoint }, { runMcpStdioProxy }] =
        await Promise.all([import("./daemon.js"), import("./mcp-bridge.js")]);
      const existing = await daemonClientEndpoint(stateDir);
      const useEphemeral =
        !existing &&
        process.env.VITEST === "true" &&
        env.IPAB_DAEMON_AUTOSTART !== "1";
      if (useEphemeral) {
        cliHandle = await openCliClient(
          stateDir,
          env,
          parsed.flags,
          (text, prog) => {
            io.err(text, prog);
          },
        );
        const ephemeralEndpoint = await cliHandle.client.resolveEndpoint();
        await runMcpStdioProxy({
          endpoint: ephemeralEndpoint,
          stderr: process.stderr,
          onDiagnostic: (text, prog) => {
            io.err(text, prog);
          },
        });
      } else {
        await runMcpStdioProxy({
          stateDir,
          env,
          stderr: process.stderr,
          onDiagnostic: (text, prog) => {
            io.err(text, prog);
          },
        });
      }
      return 0;
    }

    // ---- All remaining commands go through local Daemon HTTP loopback API ----
    cliHandle = await openCliClient(
      stateDir,
      env,
      parsed.flags,
      (text, prog) => {
        io.err(text, prog);
      },
      { lightweight: parsed.path === "swarm list" },
    );
    const { client } = cliHandle;
    const emit = (result: unknown, human: string) => {
      io.out(parsed.flags.json ? JSON.stringify(result) : human);
    };

    const includeConfigSecrets = ![
      "swarm member list",
      "profile show",
      "profile set",
      "swarm status",
      "swarm sync",
      "swarm join",
      "swarm connect",
    ].includes(parsed.path);
    const [configSnapshot, swarmsSnapshot] = await Promise.all([
      client.host.getConfig(undefined, {
        includeSecrets: includeConfigSecrets,
      }),
      client.swarms.list(),
    ]);
    const registeredSwarms = swarmsSnapshot.swarms;
    const resolveSwarm = (reference: string) =>
      resolveSwarmFromList(registeredSwarms, reference);

    // Check explicit URI swarm vs --swarm flag conflict before resolving global flags,
    // so conflicting flags report a syntax error (exit code 2) even if one ref is unregistered.
    if (
      parsed.flags.swarm !== undefined &&
      (parsed.path === "fs ls" ||
        parsed.path === "fs stat" ||
        parsed.path === "fs cat" ||
        parsed.path === "fs get") &&
      parsed.positional[0] !== undefined &&
      !isBuiltinReference(parsed.positional[0])
    ) {
      let isBareCid = false;
      try {
        CID.parse(parsed.positional[0]);
        isBareCid = true;
      } catch {
        isBareCid = false;
      }
      if (!isBareCid) {
        const targetCheck = parseFsReadTarget(parsed.positional[0], {
          allowRoot: true,
          allowTrailingSlash: parsed.path !== "fs cat",
          allowEmpty: parsed.path === "fs ls",
        });
        if (targetCheck.mode === "swarm" && targetCheck.swarm !== undefined) {
          let uriResolved: string | undefined;
          let flagResolved: string | undefined;
          try {
            uriResolved = resolveSwarm(targetCheck.swarm);
          } catch {
            uriResolved = undefined;
          }
          try {
            flagResolved = resolveSwarm(parsed.flags.swarm);
          } catch {
            flagResolved = undefined;
          }
          if (
            uriResolved === undefined ||
            flagResolved === undefined ||
            uriResolved !== flagResolved
          ) {
            syntax(
              `Target URI selects Swarm "${targetCheck.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
            );
          }
        }
      }
    }

    if (
      parsed.flags.swarm !== undefined &&
      (parsed.path === "exec" || parsed.path === "open") &&
      parsed.positional[0] !== undefined
    ) {
      const namedTarget = parseNameReference(parsed.positional[0]);
      assertSwarmTargetConsistent(
        namedTarget?.swarm,
        parsed.flags.swarm,
        resolveSwarm,
      );
    }

    const savedConfig = { ...(configSnapshot.saved ?? {}) };
    if (savedConfig["swarm.default"] === undefined) {
      const legacyHubDefault = await getDefaultHubSwarmAlias(stateDir);
      if (legacyHubDefault) {
        const matchedHub = registeredSwarms.find(
          (entry) => entry.hub && entry.alias === legacyHubDefault,
        );
        if (matchedHub) {
          savedConfig["swarm.default"] = matchedHub.cid;
        }
      }
    }
    const computedItems = effectiveConfig(
      savedConfig,
      parsed.flags,
      env,
      resolveSwarm,
    );
    const items = computedItems.map(visibleConfig);
    const value = (key: ConfigKey) =>
      items.find((item) => item.key === key)!.value;

    const selection = (
      savedOverride?: string | null,
    ): {
      savedCurrent: string | null;
      effectiveCurrent: string | null;
      source: string;
    } => {
      const saved =
        savedOverride !== undefined
          ? { ...savedConfig, "swarm.default": savedOverride }
          : savedConfig;
      const current = effectiveConfig(
        saved,
        parsed.flags,
        env,
        resolveSwarm,
      ).find((item) => item.key === "swarm.default")!;
      return {
        savedCurrent:
          saved["swarm.default"] === undefined
            ? null
            : (saved["swarm.default"] as string | null),
        effectiveCurrent: current.value === null ? null : String(current.value),
        source: current.source,
      };
    };

    const selectedSwarm = selection().effectiveCurrent ?? undefined;
    const requireSwarm = () => {
      if (!selectedSwarm) {
        syntax(
          "Select a Swarm with --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS.",
        );
      }
      return selectedSwarm;
    };

    const explicitRefresh: boolean | undefined = parsed.options.refresh
      ? true
      : parsed.options["no-refresh"]
        ? false
        : undefined;

    const [first, second] = parsed.positional;

    // ---- swarm list ----
    if (parsed.path === "swarm list") {
      const result = { swarms: registeredSwarms, ...selection() };
      const jsonSwarms = result.swarms.map((entry) => ({
        configUrl: entry.cid,
        alias: entry.alias,
        local: Boolean(entry.local),
        ...(entry.hub
          ? {
              hub: true,
              owner: entry.owner,
              ...(entry.swarmId !== undefined
                ? { swarmId: entry.swarmId }
                : {}),
            }
          : {}),
      }));
      emit(
        {
          ...result,
          swarms: jsonSwarms,
        },
        [
          ...alignedRows(
            result.swarms.map((entry) => [
              `${entry.cid === result.effectiveCurrent ? "*" : " "} ${entry.alias ?? entry.cid}${entry.local ? " [local]" : entry.hub ? " [hub]" : ""}`,
              entry.cid,
            ]),
          ),
          ...(result.source === "flag" &&
          result.effectiveCurrent !== result.savedCurrent
            ? [
                `Selected via --swarm: ${printable(String(jsonSwarms.find((entry) => entry.configUrl === result.effectiveCurrent)?.alias ?? result.effectiveCurrent ?? "(none)"))}; saved default: ${printable(String(jsonSwarms.find((entry) => entry.configUrl === result.savedCurrent)?.alias ?? result.savedCurrent ?? "(none)"))}.`,
              ]
            : []),
        ].join("\n"),
      );
      return 0;
    }

    // ---- template list/show/set/rm ----
    if (
      parsed.path.startsWith("template ") &&
      parsed.path !== "template render"
    ) {
      const configUrl = requireSwarm();
      const expected =
        typeof parsed.options.expect === "string"
          ? parsed.options.expect
          : undefined;
      if (parsed.path === "template list") {
        const response = (await client.swarms.fsLs(
          {
            swarm: configUrl,
            kind: "templates",
            refresh: explicitRefresh,
          },
          { ndjson: true },
        )) as unknown as {
          items: Awaited<ReturnType<typeof swarmTemplates>>;
          alias: string | null;
        };
        emit(
          { items: response.items },
          `Swarm: ${response.alias ? printable(response.alias) : "(no local alias)"}\nConfig URL: ${configUrl}\nTemplates: ${response.items.length}\n\n${table(
            ["NAME", "TITLE", "TARGET CID", "TEMPLATE CID"],
            response.items.map((item) => [
              item.selector,
              item.title,
              item.targetCid,
              item.templateCid,
            ]),
            "No templates registered in this Swarm.\nAdd a template: ipab template publish NAME SOURCE",
          )}`,
        );
      } else if (parsed.path === "template show") {
        const { templateRenderExample, templateParameterRows } =
          await import("./template-presentation.js");
        const response = (await client.swarms.fsStat(
          {
            swarm: configUrl,
            kind: "template",
            name: first!,
            includeTree: !parsed.flags.json,
            refresh: explicitRefresh,
          },
          { ndjson: true },
        )) as unknown as {
          item: Awaited<ReturnType<typeof swarmTemplates>>[number];
          tree?: Awaited<ReturnType<typeof templateOutputTree>>;
          alias: string | null;
        };
        const { item, tree, alias } = response;
        if (parsed.flags.json) io.out(JSON.stringify(item));
        else {
          const previewTree = tree ?? { entries: [], truncated: null };
          const swarm = alias ?? configUrl;
          const reference = formatNameReference(swarm, item.name);
          const shell = process.platform === "win32" ? "powershell" : "posix";
          io.out(
            [
              `${printable(item.selector)} — ${printable(item.title)}`,
              printable(item.description) || "(No description.)",
              "",
              "Location",
              `  Swarm: ${printable(swarm)}`,
              `  Name: ${printable(item.name)}`,
              "",
              `Create a project (${shell === "powershell" ? "PowerShell" : "POSIX shell"})`,
              `  ${templateRenderExample(reference, swarm, item.definition, shell)}`,
              "  Replace example parameter values as needed. No code is run by show.",
              "",
              "Parameters",
              table(
                ["NAME", "TYPE", "REQUIRED", "DEFAULT", "INPUT"],
                templateParameterRows(item.definition),
                "No parameters declared.",
              ),
              "Required means an input is needed when no default is declared.",
              "",
              "Output files (from project/)",
              "  my-project/",
              ...previewTree.entries.map(
                (entry) =>
                  `${"  ".repeat(entry.path.split("/").length + 1)}${printable(entry.path.split("/").at(-1)!)}${entry.kind === "directory" ? "/" : ""}`,
              ),
              ...(previewTree.truncated
                ? [
                    `  ... truncated: ${previewTree.truncated}; more files may exist.`,
                  ]
                : previewTree.entries.length
                  ? []
                  : ["    (no output files)"]),
              "",
              "Versions",
              `  Template CID: ${item.templateCid}`,
              `  Reference: ${reference}`,
              ...(item.targetCid !== item.templateCid
                ? [`  Target CID (--expect): ${item.targetCid}`]
                : []),
            ].join("\n"),
          );
        }
      } else if (parsed.path === "template publish") {
        const source = await resolveLocalPathIfPresent(second!);
        const item = await client.swarms.fsSet(
          {
            swarm: configUrl,
            kind: "template",
            name: first!,
            source,
            expect: expected,
          },
          { ndjson: true },
        );
        emit(
          item,
          `${item.reference} → ${item.targetCid} (Template ${item.templateCid})`,
        );
      } else {
        const item = (await client.swarms.fsRm(
          {
            swarm: configUrl,
            kind: "template",
            name: first!,
            expect: expected!,
          },
          { ndjson: true },
        )) as unknown as Awaited<ReturnType<typeof removeSwarmTemplate>>;
        emit(
          { removed: item },
          `Removed ${item.reference}; content and history are retained.`,
        );
      }
      return 0;
    }

    // ---- app list/inspect/set/rm ----
    if (parsed.path.startsWith("app ")) {
      if (parsed.path === "app list") {
        const cid = requireSwarm();
        const query =
          typeof parsed.options.query === "string"
            ? parsed.options.query
            : undefined;
        const result = await client.swarms.appsList(
          {
            swarm: cid,
            ...(query !== undefined ? { query } : {}),
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
          },
          { ndjson: true },
        );
        emit(
          result,
          [
            `Swarm: ${result.alias ? printable(result.alias) : "(no local alias)"}`,
            `Config URL: ${result.swarm}`,
            `App Path: ${result.appPath}`,
            `Apps: ${result.apps.length}`,
            "",
            table(
              ["NAME", "TITLE", "MODE", "TYPES (DEFAULT)", "SOURCE", "CID"],
              result.apps.map((app) => [
                app.appName ? printable(app.appName) : "(unregistered)",
                app.title ? printable(app.title) : printable(app.name),
                app.discovery?.mode ?? "-",
                `${String(app.supportedTypes.length)} (${String(app.defaultForSchemas.length)})`,
                app.source,
                shortCid(app.cid),
              ]),
              query?.trim()
                ? `No Apps matching query "${printable(query.trim())}" in this Swarm.`
                : "No Apps registered in this Swarm.\nRegister an App: ipab app set NAME SOURCE_OR_CID",
            ),
          ].join("\n"),
        );
        return 0;
      }

      if (parsed.path === "app inspect") {
        const preparedApp = await prepareCliAppReference(first!);
        const named = parseNameReference(first!);
        assertSwarmTargetConsistent(
          named?.swarm,
          parsed.flags.swarm,
          resolveSwarm,
        );
        const swarm = named?.swarm ? resolveSwarm(named.swarm) : requireSwarm();
        const result = await client.swarms.appsInspect(
          {
            swarm,
            app: preparedApp.app,
            ...(preparedApp.appLocalFallbackPath !== undefined
              ? { appLocalFallbackPath: preparedApp.appLocalFallbackPath }
              : {}),
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
          },
          { ndjson: true },
        );
        const app = result.app;
        const lines = [
          `Title: ${app.title ? printable(app.title) : printable(app.name)}`,
          ...(app.appName ? [`Name: ${printable(app.appName)}`] : []),
          ...(app.appNames.length > 1
            ? [`Aliases: ${app.appNames.map((n) => printable(n)).join(", ")}`]
            : []),
          `Path: ${app.path ?? "(not registered under ipab/apps)"}`,
          `CID: ${app.cid}`,
          ...(app.version ? [`Version: ${printable(app.version)}`] : []),
          `Source: ${app.source}`,
          ...(app.description
            ? [`Description: ${printable(app.description)}`]
            : []),
          ...(app.author
            ? [
                `Author: ${printable(app.author.name)}${app.author.email ? ` <${printable(app.author.email)}>` : ""}`,
              ]
            : []),
          ...(app.license ? [`License: ${printable(app.license)}`] : []),
          ...(app.discovery
            ? [
                `Discovery Mode: ${app.discovery.mode ?? "-"}`,
                ...(app.discovery.capabilities.length
                  ? [`Capabilities: ${app.discovery.capabilities.join(", ")}`]
                  : []),
                ...(app.discovery.tags.length
                  ? [`Tags: ${app.discovery.tags.join(", ")}`]
                  : []),
                ...(app.discovery.summary
                  ? [`Summary: ${printable(app.discovery.summary)}`]
                  : []),
              ]
            : app.discoveryStatus === "invalid"
              ? [
                  `Discovery: invalid (${printable(app.discoveryError ?? app.degradedReason ?? "invalid resources/ipab-discovery.v1.json")})`,
                ]
              : []),
          "",
          table(
            ["TYPE / SCHEMA", "DEFAULT", "SKILL"],
            app.supportedTypes.map((type) => [
              type.title
                ? `${printable(type.title)} (${shortCid(type.schemaCid)})`
                : type.contentType
                  ? `${printable(type.contentType)} (${shortCid(type.schemaCid)})`
                  : shortCid(type.schemaCid),
              type.isDefault ? "yes" : "no",
              type.skill ? printable(type.skill.name) : "-",
            ]),
            "No supported Bundle Types declared.",
          ),
        ];
        emit(result, lines.join("\n"));
        return 0;
      }

      if (parsed.path === "app set") {
        const cid = requireSwarm();
        if (isBuiltinReference(second!.trim())) {
          rejectBuiltinAppReference(second!.trim());
        }
        const sourceRef = await resolveLocalPathIfPresent(second!);
        const expect =
          typeof parsed.options.expect === "string"
            ? parsed.options.expect
            : undefined;
        const result = await client.swarms.appsSet(
          {
            swarm: cid,
            name: first!,
            source: sourceRef,
            replace: Boolean(parsed.options.replace),
            ...(expect !== undefined ? { expect } : {}),
          },
          { ndjson: true },
        );
        const lines = [
          `${result.path} → ${result.cid}${result.updated ? "" : " (unchanged)"}`,
          ...(result.app.discoveryStatus === "invalid"
            ? [
                `Warning: App discovery metadata (resources/ipab-discovery.v1.json) is invalid: ${printable(result.app.discoveryError ?? result.app.degradedReason ?? "validation failed")}`,
              ]
            : []),
        ];
        emit(result, lines.join("\n"));
        return 0;
      }

      if (parsed.path === "app rm") {
        const cid = requireSwarm();
        const expect =
          typeof parsed.options.expect === "string"
            ? parsed.options.expect
            : undefined;
        const result = await client.swarms.appsRm(
          {
            swarm: cid,
            name: first!,
            ...(expect !== undefined ? { expect } : {}),
          },
          { ndjson: true },
        );
        const lines = [
          `Removed ${result.path} (${result.removedCid}).`,
          ...(result.warning ? [`Warning: ${result.warning}`] : []),
        ];
        emit(result, lines.join("\n"));
        return 0;
      }
    }

    // ---- binding list/inspect/resolve/set/rm ----
    if (parsed.path.startsWith("binding ")) {
      const displaySwarm = (url: string): string =>
        isLocalSwarm(url) ? LOCAL_SWARM_ALIAS : url;

      if (parsed.path === "binding inspect") {
        const targetOrSchema = resolveLocalBindingTarget(first!);
        const named = parseNameReference(first!);
        assertSwarmTargetConsistent(
          named?.swarm,
          parsed.flags.swarm,
          resolveSwarm,
        );
        const swarm = named?.swarm ? resolveSwarm(named.swarm) : requireSwarm();
        const inspected = await client.swarms.bindingsInspect(
          {
            swarm,
            targetOrSchema,
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
          },
          { ndjson: true },
        );
        const lines = [
          ...(inspected.target ? [`Target: ${inspected.target}`] : []),
          `Schema CID: ${inspected.schemaCid}`,
          ...(inspected.schemaTitle
            ? [`Title: ${printable(inspected.schemaTitle)}`]
            : []),
          ...(inspected.contentType
            ? [`Content Type: ${printable(inspected.contentType)}`]
            : []),
          ...(inspected.schemaDescription
            ? [`Description: ${printable(inspected.schemaDescription)}`]
            : []),
          `Default App: ${inspected.defaultApp ? `${printable(inspected.defaultApp.name)} (${inspected.defaultApp.cid})` : "(none)"}`,
          ...(inspected.candidateApps.length
            ? [
                "Candidate Apps:",
                ...inspected.candidateApps.map(
                  (app) =>
                    `  - ${printable(app.name)}${app.appName ? ` [${printable(app.appName)}]` : ""}${app.isDefault ? " (default)" : ""} (${shortCid(app.cid)})`,
                ),
              ]
            : ["Candidate Apps: (none)"]),
          ...(inspected.skill
            ? [
                `Type Skill: ${printable(inspected.skill.name)} (${shortCid(inspected.skill.cid)})`,
                ...(inspected.skill.description
                  ? [`  ${printable(inspected.skill.description)}`]
                  : []),
                `  Hint: ${inspected.skill.getHint}`,
              ]
            : ["Type Skill: (none)"]),
          ...(inspected.bundleType
            ? [
                "",
                "JSON Schema:",
                JSON.stringify(inspected.bundleType.schema, null, 2),
              ]
            : []),
        ];
        emit(inspected, lines.join("\n"));
        return 0;
      }

      if (parsed.path === "binding resolve") {
        const targetOrSchema = resolveLocalBindingTarget(first!);
        const named = parseNameReference(first!);
        assertSwarmTargetConsistent(
          named?.swarm,
          parsed.flags.swarm,
          resolveSwarm,
        );
        const swarm = named?.swarm ? resolveSwarm(named.swarm) : selectedSwarm;
        const resolved = await client.swarms.resolveBinding(
          {
            targetOrSchema,
            ...(swarm !== undefined ? { swarm } : {}),
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
          },
          { ndjson: true },
        );
        emit(
          resolved,
          [
            ...(resolved.target ? [`Target: ${resolved.target}`] : []),
            `Schema CID: ${resolved.schemaCid}`,
            ...(resolved.schema?.title
              ? [`Schema Title: ${printable(resolved.schema.title)}`]
              : []),
            `App CID: ${resolved.appCid}`,
            ...(resolved.appName && resolved.appName !== resolved.appCid
              ? [`App: ${printable(resolved.appName)}`]
              : []),
            `Source: ${displaySwarm(resolved.source)}`,
            ...(resolved.candidateApps && resolved.candidateApps.length > 0
              ? [
                  `Candidates: ${resolved.candidateApps.map((app) => printable(app.appName ?? app.name)).join(", ")}`,
                ]
              : []),
            ...(resolved.skill
              ? [`Skill: ${printable(resolved.skill.name)}`]
              : []),
          ].join("\n"),
        );
        return 0;
      }

      const references = parsed.bindingSwarms?.length
        ? parsed.bindingSwarms
        : selectedSwarm
          ? [selectedSwarm]
          : [];
      if (!references.length) {
        throw new HostError(
          "Binding requires a selected Swarm. Pass --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS.",
        );
      }
      const targets = [
        ...new Set(references.map((reference) => resolveSwarm(reference))),
      ];
      const results: (
        | { items: readonly unknown[] }
        | { association: Association }
        | { removed: string[] }
      )[] = [];
      const completed: string[] = [];
      const human: string[] = [];
      const preparedBindingApp =
        parsed.path === "binding set"
          ? await prepareCliAppReference(second!)
          : undefined;
      if (parsed.path === "binding set" && targets.length > 1) {
        const batch = await client.swarms.fsSet(
          {
            swarm: targets[0]!,
            swarms: [targets[0]!, ...targets.slice(1)],
            kind: "register",
            schema: first!,
            app: preparedBindingApp!.app,
            ...(preparedBindingApp?.appLocalFallbackPath !== undefined
              ? {
                  appLocalFallbackPath: preparedBindingApp.appLocalFallbackPath,
                }
              : {}),
            argv: ["%"],
            replace: Boolean(parsed.options.replace),
          },
          { ndjson: true },
        );
        for (let i = 0; i < targets.length; i++) {
          const association = batch.associations[i]!;
          results.push({ association });
          human.push(
            `${displaySwarm(targets[i]!)}: ${association.schemaCid} → ${association.appCid}`,
          );
        }
        emit(
          {
            swarms: results.map((result, index) => ({
              configUrl: targets[index],
              ...result,
            })),
          },
          human.join("\n\n"),
        );
        return 0;
      }
      for (const configUrl of targets) {
        try {
          if (parsed.path === "binding list") {
            const query =
              typeof parsed.options.query === "string"
                ? parsed.options.query
                : undefined;
            const onlyBound = !parsed.options.all;
            const response = await client.swarms.bindingsList(
              {
                swarm: configUrl,
                onlyBound,
                ...(query !== undefined ? { query } : {}),
                ...(explicitRefresh !== undefined
                  ? { refresh: explicitRefresh }
                  : {}),
              },
              { ndjson: true },
            );
            results.push({ items: response.items });
            const trimmedQuery = query?.trim();
            const countLabel = onlyBound ? "Bindings" : "Types";
            const emptyMessage = trimmedQuery
              ? onlyBound
                ? `No bound types matching query "${printable(trimmedQuery)}" in this Swarm.\nTip: pass --all to also search unbound candidate types declared by Apps.`
                : `No Bundle Types matching query "${printable(trimmedQuery)}" in this Swarm.`
              : onlyBound
                ? "No bindings registered in this Swarm.\nTip: pass --all to view unbound candidate types declared by Apps, or bind one with: ipab binding set SCHEMA APP --swarm URL_OR_ALIAS"
                : "No Bundle Types found in this Swarm.\nRegister an App or bind a Schema: ipab binding set SCHEMA APP --swarm URL_OR_ALIAS";
            const cidHint =
              response.items.length > 0
                ? "\n\nTip: pass --json to view full Schema and App CIDs."
                : "";
            human.push(
              `Swarm: ${response.alias ? printable(response.alias) : "(no local alias)"}\nConfig URL: ${configUrl}\n${countLabel}: ${response.items.length}\n\n${table(
                ["TYPE / SCHEMA", "DEFAULT APP", "CANDIDATES", "SKILL"],
                response.items.map((item) => [
                  item.schemaTitle
                    ? `${printable(item.schemaTitle)} (${shortCid(item.schemaCid)})`
                    : item.contentType
                      ? `${printable(item.contentType)} (${shortCid(item.schemaCid)})`
                      : shortCid(item.schemaCid),
                  item.defaultApp
                    ? `${printable(item.defaultApp.appName ?? item.defaultApp.name)} (${shortCid(item.defaultApp.cid)})`
                    : "(unbound)",
                  String(item.candidateApps.length),
                  item.skill ? printable(item.skill.name) : "-",
                ]),
                emptyMessage,
              )}${cidHint}`,
            );
          } else if (parsed.path === "binding set") {
            const association = await client.swarms.fsSet(
              {
                swarm: configUrl,
                kind: "register",
                schema: first!,
                app: preparedBindingApp!.app,
                ...(preparedBindingApp?.appLocalFallbackPath !== undefined
                  ? {
                      appLocalFallbackPath:
                        preparedBindingApp.appLocalFallbackPath,
                    }
                  : {}),
                argv: ["%"],
                replace: Boolean(parsed.options.replace),
              },
              { ndjson: true },
            );
            results.push({ association });
            human.push(
              `${displaySwarm(configUrl)}: ${association.schemaCid} → ${association.appCid}`,
            );
          } else {
            const response = (await client.swarms.fsRm(
              { swarm: configUrl, kind: "register", schema: first! },
              { ndjson: true },
            )) as unknown as { removed: string };
            results.push({ removed: [response.removed] });
            human.push(
              `${displaySwarm(configUrl)}: removed binding for ${response.removed}.`,
            );
          }
          completed.push(configUrl);
        } catch (cause) {
          const { message } = await import("./errors.js");
          const displayTarget = displaySwarm(configUrl);
          const displayCompleted = completed.map(displaySwarm);
          throw new HostError(
            parsed.path === "binding list"
              ? `Cannot list bindings for Swarm ${displayTarget}: ${message(cause)}`
              : `Binding operation failed for ${displayTarget}: ${message(cause)}. Completed Swarms: ${displayCompleted.length ? displayCompleted.join(", ") : "(none)"}. Multiple Swarm edits are not atomic.`,
            cause instanceof HostError ? cause.exitCode : 1,
            cause instanceof HostError ? cause.code : "REGISTRY_FAILED",
            "publication",
          );
        }
      }
      emit(
        {
          swarms: results.map((result, index) => ({
            configUrl: targets[index],
            ...result,
          })),
        },
        human.join("\n\n"),
      );
      return 0;
    }

    switch (parsed.path) {
      // ---- profile show / profile set (account-level when --swarm omitted; Hub member-level when Hub --swarm passed) ----
      case "profile show":
      case "profile set": {
        const isSet = parsed.path === "profile set";
        if (parsed.flags.swarm !== undefined) {
          if (
            parsed.flags.swarm === "local" ||
            isLocalSwarm(parsed.flags.swarm)
          ) {
            throw new HostError(
              "Local swarm uses the account profile directly. Omit --swarm to view or update your account profile.",
              2,
              "INVALID_ARGUMENT",
            );
          }
          const targetUrl = resolveSwarm(parsed.flags.swarm);
          const hubEntry = registeredSwarms.find(
            (entry) => entry.hub && entry.cid === targetUrl,
          );
          if (!hubEntry) {
            throw new HostError(
              `Unknown Hub Swarm "${parsed.flags.swarm}". Connect first with ipab swarm connect <hub-url> --owner-key <owner-pubkey> --alias <alias>.`,
            );
          }
          const hubRef = hubEntry.alias ?? targetUrl;
          const identity = (await client.swarms.identity({
            ndjson: true,
          })) as {
            publicKey: string;
          };
          if (!isSet) {
            const membersResult = (await client.swarms.members(
              { swarm: hubRef },
              { ndjson: true },
            )) as {
              members: Array<{
                publicKey: string;
                profile?: { name?: string; description?: string };
              }>;
            };
            const self = membersResult.members.find(
              (m) => m.publicKey === identity.publicKey,
            );
            const name = self?.profile?.name ?? "";
            const description = self?.profile?.description ?? "";
            emit(
              {
                scope: "swarm",
                swarm: targetUrl,
                alias: hubRef,
                publicKey: identity.publicKey,
                name,
                description,
              },
              [
                `Swarm: ${hubRef} (${targetUrl})`,
                `Name: ${name}`,
                `Description: ${description}`,
                `Public key: ${identity.publicKey}`,
              ].join("\n"),
            );
            break;
          }
          const nameOpt =
            typeof parsed.options.name === "string"
              ? parsed.options.name
              : undefined;
          const descriptionOpt =
            typeof parsed.options.description === "string"
              ? parsed.options.description
              : undefined;
          let resolvedName = nameOpt;
          if (!resolvedName) {
            const membersResult = (await client.swarms.members(
              { swarm: hubRef },
              { ndjson: true },
            )) as {
              members: Array<{
                publicKey: string;
                profile?: { name?: string; description?: string };
              }>;
            };
            const self = membersResult.members.find(
              (m) => m.publicKey === identity.publicKey,
            );
            resolvedName = self?.profile?.name;
          }
          if (!resolvedName) {
            syntax(
              "Hub Swarm profile update requires --name NAME when no existing member name is set.",
            );
          }
          const result = await client.swarms.hubProfile({
            swarm: hubRef,
            name: resolvedName,
            ...(descriptionOpt !== undefined
              ? { description: descriptionOpt }
              : {}),
          });
          emit(
            {
              scope: "swarm",
              swarm: targetUrl,
              alias: hubRef,
              publicKey: identity.publicKey,
              name: result.name,
              ...(descriptionOpt !== undefined
                ? { description: descriptionOpt }
                : {}),
              seq: result.seq,
              headCid: result.headCid,
            },
            `Updated Hub profile "${result.name}" on ${hubRef} (seq ${result.seq}, HEAD ${result.headCid}).`,
          );
          break;
        }
        if (!isSet) {
          const profile = (await client.swarms.identity({
            ndjson: true,
          })) as {
            name: string;
            description: string;
            publicKey: string;
            updatedAt: string | null;
          };
          emit(
            {
              scope: "account",
              publicKey: profile.publicKey,
              name: profile.name,
              description: profile.description,
              profile,
              localPersisted: profile.updatedAt !== null,
            },
            `Name: ${printable(profile.name)}\nDescription: ${printable(profile.description)}\nPublic key: ${profile.publicKey}`,
          );
        } else {
          const changes = {
            ...(typeof parsed.options.name === "string"
              ? { name: parsed.options.name }
              : {}),
            ...(typeof parsed.options.description === "string"
              ? { description: parsed.options.description }
              : {}),
          };
          const result = (await client.swarms.governance("profile", changes, {
            ndjson: true,
          })) as Awaited<ReturnType<typeof updateAccountProfile>>;
          emit(
            {
              scope: "account",
              publicKey: result.profile.publicKey,
              name: result.profile.name,
              description: result.profile.description,
              ...result,
            },
            [
              `Name: ${printable(result.profile.name)}`,
              `Description: ${printable(result.profile.description)}`,
              "Personal profile saved locally.",
              ...result.swarms.map(
                (entry) =>
                  `${entry.configUrl}: ${entry.synchronized ? "synchronized" : `FAILED: ${entry.error}`}`,
              ),
            ].join("\n"),
          );
          if (result.swarms.some((entry) => !entry.synchronized)) {
            io.err(
              "Profile saved locally, but some Swarms failed. Retry the profile update to synchronize.",
            );
            return 1;
          }
        }
        break;
      }

      // ---- swarm join / connect / use / rm / status / sync / member list ----
      case "swarm join": {
        const result = await client.swarms.hubJoin({
          url: first!,
          owner: String(parsed.options["owner-key"]),
          ...(typeof parsed.options.name === "string"
            ? { name: parsed.options.name }
            : {}),
          ...(typeof parsed.options.note === "string"
            ? { note: parsed.options.note }
            : {}),
          ...(typeof parsed.options["join-code"] === "string"
            ? { joinCode: parsed.options["join-code"] }
            : {}),
          ...(typeof parsed.options.alias === "string"
            ? { alias: parsed.options.alias }
            : {}),
          ...(typeof parsed.options["swarm-id"] === "string"
            ? { swarmId: parsed.options["swarm-id"] }
            : {}),
        });
        emit(
          result,
          [
            `Submitted join request ${result.requestId} to ${result.url}`,
            `  Alias: ${result.alias}`,
            `  Public Key: ${result.publicKey}`,
            `  Expires At: ${result.expiresAt}`,
          ].join("\n"),
        );
        break;
      }

      case "swarm connect": {
        const result = await client.swarms.hubConnect({
          url: first!,
          owner: String(parsed.options["owner-key"]),
          ...(typeof parsed.options.alias === "string"
            ? { alias: parsed.options.alias }
            : {}),
          ...(typeof parsed.options["swarm-id"] === "string"
            ? { swarmId: parsed.options["swarm-id"] }
            : {}),
        });
        emit(
          result,
          [
            `Connected to Hub Swarm "${result.name}" (${result.alias})`,
            `  URL: ${result.url}`,
            `  Swarm ID: ${result.swarmId}`,
            `  Authority Epoch: ${result.authorityEpoch}`,
            `  HEAD (seq ${result.seq}): ${result.headCid}`,
          ].join("\n"),
        );
        break;
      }

      case "swarm use": {
        const resolvedUrl = resolveSwarm(first!);
        const registered = registeredSwarms.find(
          (entry) => entry.cid === resolvedUrl,
        );
        if (!registered) {
          throw new HostError(
            `Unknown Swarm "${first!}". Run ipab swarm list or connect a Hub Swarm with ipab swarm connect.`,
          );
        }
        await client.host.setConfig("swarm.default", resolvedUrl, {
          fromString: true,
        });
        const result = selection(resolvedUrl);
        emit(
          registered.hub
            ? {
                ...result,
                alias: registered.alias,
                hub: true,
              }
            : result,
          registered.hub
            ? `Saved current Hub swarm: ${registered.alias} (${resolvedUrl})`
            : `Saved current swarm: ${result.savedCurrent}`,
        );
        if (result.source === "flag" || result.source === "env") {
          io.err(
            `The saved default is overridden by ${result.source}: ${result.effectiveCurrent}.`,
          );
        }
        break;
      }

      case "swarm rm": {
        const result = (await client.swarms.remove({
          swarm: first!,
        })) as {
          removed: string;
          savedCurrent: string | null;
          hub?: boolean;
        };
        emit(
          result,
          result.hub
            ? `Removed Hub Swarm registration ${result.removed}.`
            : `Removed registration ${result.removed}. Credentials, content and remote membership are unchanged.`,
        );
        break;
      }

      case "swarm status": {
        const cid = requireSwarm();
        const status = (await client.swarms.status(
          {
            swarm: cid,
            refresh: Boolean(parsed.options.refresh),
          },
          { ndjson: true },
        )) as
          | (Awaited<ReturnType<typeof inspectSwarmStatus>> & {
              meta?: {
                appPath?: string;
                bindingPath?: string;
                templatePath?: string;
                registryPath?: string;
                skillPath?: string;
                rootVersion?: 7 | 8;
              } | null;
            })
          | {
              mode: "hub";
              alias: string;
              url: string;
              swarmId: string;
              name: string;
              owner: string;
              hubPublicKey: string | null;
              authorityEpoch: number;
              seq: number;
              headCid: string;
              fsRootCid: string;
              limits: Record<string, unknown>;
              meta?: {
                appPath?: string;
                bindingPath?: string;
                templatePath?: string;
                registryPath?: string;
                skillPath?: string;
                rootVersion?: 7 | 8;
              } | null;
              offline?: boolean;
            };
        if ("mode" in status && status.mode === "hub") {
          const meta = status.meta ?? null;
          emit(
            status,
            [
              "Swarm",
              `  Mode: hub${status.offline ? " (offline verified cache)" : " (Daemon-managed HTTP client)"}`,
              `  Alias: ${status.alias}`,
              `  Name: ${status.name}`,
              `  URL: ${status.url}`,
              `  Swarm ID: ${status.swarmId}`,
              `  Owner: ${status.owner}`,
              ...(status.hubPublicKey
                ? [`  Hub Public Key: ${status.hubPublicKey}`]
                : []),
              `  Authority Epoch: ${status.authorityEpoch}`,
              `  HEAD (seq ${status.seq}): ${status.headCid}`,
              `  FS Root: ${status.fsRootCid}`,
              ...(meta
                ? [
                    "",
                    "Meta",
                    ...(meta.rootVersion !== undefined
                      ? [`  Root Version: v${meta.rootVersion}`]
                      : []),
                    ...(meta.appPath ? [`  App Path: ${meta.appPath}`] : []),
                    ...(meta.bindingPath || meta.registryPath
                      ? [
                          `  Binding Path: ${meta.bindingPath ?? meta.registryPath}`,
                        ]
                      : []),
                    ...(meta.templatePath
                      ? [`  Template Path: ${meta.templatePath}`]
                      : []),
                    ...(meta.skillPath
                      ? [`  Skill Path: ${meta.skillPath}`]
                      : []),
                  ]
                : []),
            ].join("\n"),
          );
        } else {
          const meta = status.meta ?? null;
          emit(
            {
              mode: "local",
              configUrl: cid,
              root: status.head.root,
              valueCid: status.head.cid,
              properties: {
                name: status.config.name,
                description: status.config.description,
              },
              local: status.local,
              meta,
            },
            [
              "Swarm",
              "  Mode: local (built-in single-machine Swarm)",
              `  Name: ${printable(status.config.name)}`,
              `  Description: ${printable(status.config.description)}`,
              "  Config URL:",
              `    ${cid}`,
              "",
              "Content",
              "  HEAD (publication root):",
              `    ${status.head.root}`,
              "  Content CID (HEAD value):",
              `    ${status.head.cid}`,
              `  Names: ${status.local.names} (Apps: ${status.local.apps}, Templates: ${status.local.templates}, Skills: ${status.local.skills} [global: ${status.local.globalSkills}, types: ${status.local.typeSkills}], Bindings: ${status.local.registrations})`,
              ...(meta
                ? [
                    "",
                    "Meta",
                    ...(meta.rootVersion !== undefined
                      ? [`  Root Version: v${meta.rootVersion}`]
                      : []),
                    ...(meta.appPath ? [`  App Path: ${meta.appPath}`] : []),
                    ...(meta.bindingPath || meta.registryPath
                      ? [
                          `  Binding Path: ${meta.bindingPath ?? meta.registryPath}`,
                        ]
                      : []),
                    ...(meta.templatePath
                      ? [`  Template Path: ${meta.templatePath}`]
                      : []),
                    ...(meta.skillPath
                      ? [`  Skill Path: ${meta.skillPath}`]
                      : []),
                  ]
                : []),
            ].join("\n"),
          );
        }
        break;
      }

      case "swarm sync": {
        const cid = requireSwarm();
        const result = await client.swarms.sync(
          { swarm: cid },
          { ndjson: true },
        );
        emit(
          result,
          result.updated
            ? `Synced Swarm "${result.swarm}": ${result.previousHeadCid ?? "(none)"} -> ${result.headCid}.`
            : `Swarm "${result.swarm}" is up to date at ${result.headCid}.`,
        );
        break;
      }

      case "swarm member list": {
        const result = (await client.swarms.members(
          {
            swarm: requireSwarm(),
            refresh: Boolean(parsed.options.refresh),
          },
          { ndjson: true },
        )) as
          | Awaited<ReturnType<typeof swarmMembers>>
          | {
              mode: "hub";
              alias: string;
              url: string;
              members: Array<{
                publicKey: string;
                permissions: string[];
                profile?: { name?: string };
              }>;
            };
        if ("mode" in result && result.mode === "hub") {
          emit(
            result,
            result.members.length === 0
              ? "No members."
              : result.members
                  .map(
                    (m) =>
                      `${m.publicKey}\t${m.permissions.join(",")}\t${m.profile?.name ?? "-"}`,
                  )
                  .join("\n"),
          );
        } else {
          emit(
            result,
            [
              "Swarm: local (Built-in single-machine Swarm)",
              "Mode: local",
              "Members: local user only (single-machine; no remote collaborators)",
            ].join("\n"),
          );
        }
        break;
      }

      // ---- fs ls / stat / cat / get / search / set / publish / rm ----
      case "fs ls": {
        const parsedTarget = parseFsReadTarget(first, {
          allowRoot: true,
          allowTrailingSlash: true,
          allowEmpty: true,
        });
        let requestParams: {
          target?: string;
          swarm?: string;
          path?: string;
        };
        if (parsedTarget.mode === "cid") {
          requestParams = {
            target: first!,
            ...(parsed.flags.swarm !== undefined
              ? { swarm: resolveSwarm(parsed.flags.swarm) }
              : {}),
          };
        } else {
          assertSwarmTargetConsistent(
            parsedTarget.swarm,
            parsed.flags.swarm,
            resolveSwarm,
          );
          const targetSwarm =
            parsedTarget.swarm !== undefined
              ? resolveSwarm(parsedTarget.swarm)
              : requireSwarm();
          requestParams = {
            swarm: targetSwarm,
            path: parsedTarget.path,
          };
        }
        const result = await client.swarms.fsLs(
          {
            ...requestParams,
            all: Boolean(parsed.options.all),
            recursive: Boolean(parsed.options.recursive),
            refresh: explicitRefresh,
          },
          { ndjson: true },
        );
        const text = result.entries.length
          ? result.entries
              .map(
                (entry) =>
                  `${result.recursive ? entry.path : entry.name}\t${entry.cid ?? "<dir>"}\t${entry.size !== null ? String(entry.size) : entry.kind}`,
              )
              .join("\n")
          : "No entries.";
        emit(result, text);
        if (result.truncated || result.skippedSubtrees > 0) {
          io.err(
            `Listing incomplete: truncated=${String(result.truncated)}, skippedSubtrees=${String(result.skippedSubtrees)}.`,
          );
        }
        break;
      }

      case "fs stat": {
        const parsedTarget = parseFsReadTarget(first, {
          allowRoot: true,
          allowTrailingSlash: true,
        });
        let requestParams: {
          target?: string;
          swarm?: string;
          path?: string;
        };
        if (parsedTarget.mode === "cid") {
          requestParams = {
            ...(first !== undefined ? { target: first } : {}),
            ...(parsed.flags.swarm !== undefined
              ? { swarm: resolveSwarm(parsed.flags.swarm) }
              : {}),
          };
        } else {
          assertSwarmTargetConsistent(
            parsedTarget.swarm,
            parsed.flags.swarm,
            resolveSwarm,
          );
          const targetSwarm =
            parsedTarget.swarm !== undefined
              ? resolveSwarm(parsedTarget.swarm)
              : requireSwarm();
          requestParams = {
            swarm: targetSwarm,
            path: parsedTarget.path,
          };
        }
        const result = await client.swarms.fsStat(
          {
            ...requestParams,
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
          },
          { ndjson: true },
        );
        const statRecord = result as unknown as {
          path: string;
          cid: string | null;
          kind: string;
          size: number | null;
          isBundle?: boolean;
          entryCount?: number;
          entryFile?: string;
          title?: string;
          swarm?: string;
          alias?: string;
          rootCid?: string;
          snapshotVersion?: string;
          headCid?: string;
          seq?: number;
        };
        const lines = [
          `Path: ${statRecord.path || "/"}`,
          `CID: ${statRecord.cid ?? "(virtual)"}`,
          `Kind: ${statRecord.kind}`,
          `Size: ${statRecord.size !== null ? String(statRecord.size) : "unavailable"}`,
          ...(statRecord.kind === "directory" &&
          statRecord.isBundle !== undefined
            ? [`Bundle: ${statRecord.isBundle ? "yes" : "no"}`]
            : []),
          ...(statRecord.title ? [`Title: ${statRecord.title}`] : []),
          ...(statRecord.entryFile ? [`Entry: ${statRecord.entryFile}`] : []),
          ...(statRecord.kind === "directory" &&
          statRecord.entryCount !== undefined
            ? [`Entries: ${statRecord.entryCount}`]
            : []),
          statRecord.snapshotVersion === "cid"
            ? `Source: ipfs://${statRecord.rootCid}`
            : statRecord.snapshotVersion === "hub"
              ? `Swarm: ${statRecord.alias ?? ""} (${statRecord.swarm ?? ""})`
              : `Swarm: ${statRecord.swarm}`,
          ...(statRecord.snapshotVersion === "hub" && statRecord.headCid
            ? [
                `HEAD: ${statRecord.headCid} (seq ${String(statRecord.seq ?? "?")})`,
              ]
            : [
                `Snapshot: ${
                  statRecord.snapshotVersion === "cid"
                    ? "direct CID (read-only)"
                    : "unixfs"
                }`,
              ]),
        ];
        emit(result, lines.join("\n"));
        break;
      }

      case "fs cat": {
        const parsedTarget = parseFsReadTarget(first, {
          allowRoot: true,
          allowTrailingSlash: false,
        });
        const entry = Boolean(parsed.options.entry);
        const raw = Boolean(parsed.options.raw);
        const offset =
          typeof parsed.options.offset === "string"
            ? Number(parsed.options.offset)
            : undefined;
        const bytes =
          typeof parsed.options.bytes === "string"
            ? Number(parsed.options.bytes)
            : undefined;

        let requestParams: {
          target?: string;
          swarm?: string;
          path?: string;
        };
        if (parsedTarget.mode === "cid") {
          requestParams = {
            ...(first !== undefined ? { target: first } : {}),
            ...(parsed.flags.swarm !== undefined
              ? { swarm: resolveSwarm(parsed.flags.swarm) }
              : {}),
          };
        } else {
          assertSwarmTargetConsistent(
            parsedTarget.swarm,
            parsed.flags.swarm,
            resolveSwarm,
          );
          const targetSwarm =
            parsedTarget.swarm !== undefined
              ? resolveSwarm(parsedTarget.swarm)
              : requireSwarm();
          requestParams = {
            ...(first !== undefined ? { target: first } : {}),
            swarm: targetSwarm,
          };
        }

        const writeRaw = async (chunk: Uint8Array): Promise<void> => {
          if (chunk.byteLength === 0) return;
          if (io.outBytes) {
            await io.outBytes(chunk);
          } else {
            process.stdout.write(chunk);
          }
        };

        const catResponse = await client.swarms.fsCat({
          ...requestParams,
          ...(offset !== undefined ? { offset } : {}),
          ...(bytes !== undefined ? { limit: bytes } : {}),
          ...(entry ? { entry: true } : {}),
          raw,
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
        });

        const stdoutIsTty = io.stdoutIsTty ?? io.tty;
        if (!raw && stdoutIsTty) {
          const sniffChunks: Uint8Array[] = [];
          let sniffBytes = 0;
          let sniffPassed = false;
          for await (const chunk of catResponse.stream) {
            if (sniffPassed) {
              await writeRaw(chunk);
              continue;
            }
            sniffChunks.push(chunk);
            sniffBytes += chunk.byteLength;
            if (sniffBytes >= BINARY_SNIFF_BYTES) {
              const combined = Buffer.concat(sniffChunks);
              if (
                isBinaryBuffer(combined.subarray(0, BINARY_SNIFF_BYTES), false)
              ) {
                catResponse.abort();
                throw new HostError(
                  "Refusing to write binary content to a terminal. Redirect output, pipe to another command, or pass --raw.",
                  1,
                  "BINARY_OUTPUT",
                  "state",
                );
              }
              sniffPassed = true;
              await writeRaw(combined);
              sniffChunks.length = 0;
            }
          }
          if (!sniffPassed && sniffChunks.length > 0) {
            const combined = Buffer.concat(sniffChunks);
            if (isBinaryBuffer(combined, true)) {
              throw new HostError(
                "Refusing to write binary content to a terminal. Redirect output, pipe to another command, or pass --raw.",
                1,
                "BINARY_OUTPUT",
                "state",
              );
            }
            await writeRaw(combined);
          }
        } else {
          for await (const chunk of catResponse.stream) {
            await writeRaw(chunk);
          }
        }
        break;
      }

      case "fs get": {
        const destination =
          typeof parsed.options.output === "string"
            ? resolve(parsed.options.output)
            : undefined;
        let uriSwarm: string | undefined;
        if (!isBuiltinReference(first!)) {
          try {
            CID.parse(first!);
          } catch {
            const parsedTarget = parseFsReadTarget(first, {
              allowRoot: true,
              allowTrailingSlash: true,
            });
            if (parsedTarget.mode === "swarm") {
              uriSwarm = parsedTarget.swarm;
            }
          }
        }
        assertSwarmTargetConsistent(uriSwarm, parsed.flags.swarm, resolveSwarm);
        const targetSwarm =
          uriSwarm !== undefined ? resolveSwarm(uriSwarm) : selectedSwarm;
        const result = await client.store.export(
          {
            mode: "get",
            target: first!,
            ref: first!,
            ...(destination !== undefined ? { destination } : {}),
            ...(targetSwarm ? { swarm: targetSwarm } : {}),
            raw: Boolean(parsed.options.raw),
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
          },
          { ndjson: true },
        );
        const closing = cliHandle;
        cliHandle = undefined;
        await closing.close();
        const destPath = result.destination;
        const kindLabel = result.kind ?? "content";
        const filesCount = result.filesWritten;
        const bytesCount = result.bytesWritten;
        emit(
          result,
          filesCount !== undefined && bytesCount !== undefined
            ? `Exported ${kindLabel} (${filesCount} file(s), ${storageBytes(bytesCount)}) to ${destPath}`
            : destPath,
        );
        break;
      }

      case "fs search": {
        const result = (await client.swarms.search(
          {
            ...(parsed.options["all-swarms"]
              ? { swarms: registeredSwarms.map((entry) => entry.cid) }
              : { swarm: requireSwarm() }),
            q: first!,
            ...(typeof parsed.options.prefix === "string"
              ? { prefix: parsed.options.prefix }
              : {}),
            ...(typeof parsed.options.kind === "string"
              ? {
                  kind: parsed.options.kind as
                    "all" | "bundle" | "dir" | "file",
                }
              : {}),
            ...(typeof parsed.options.schema === "string"
              ? { schemaCid: parsed.options.schema }
              : {}),
            ...(typeof parsed.options.limit === "string"
              ? { limit: parsed.options.limit }
              : {}),
            ...(typeof parsed.options.offset === "string"
              ? { offset: parsed.options.offset }
              : {}),
            refresh: explicitRefresh,
          },
          { ndjson: true },
        )) as Awaited<ReturnType<typeof searchNames>>;
        emit(result, formatSearchResults(result.matches));
        break;
      }

      case "fs set": {
        const target =
          typeof parsed.options.source === "string"
            ? { source: await resolveLocalPathIfPresent(parsed.options.source) }
            : { cid: second! };
        const result = await client.swarms.fsSet(
          {
            swarm: requireSwarm(),
            path: first!,
            ...target,
            ...(typeof parsed.options.expect === "string"
              ? { expect: parsed.options.expect }
              : {}),
            ...(parsed.options.replace ? { replace: true } : {}),
          },
          { ndjson: true },
        );
        emit(
          result,
          result.changed
            ? `Set ${result.path} -> ${result.cid} (HEAD ${result.headCid})`
            : `Unchanged ${result.path} -> ${result.cid} (HEAD ${result.headCid})`,
        );
        break;
      }

      case "fs publish": {
        const named = parseNameReference(first!);
        const targetSwarm = named?.swarm
          ? resolveSwarm(named.swarm)
          : requireSwarm();
        const source = await resolveLocalPathIfPresent(second!);
        const result = await client.swarms.fsSet(
          {
            swarm: targetSwarm,
            kind: "publish",
            name: first!,
            source,
            ...(typeof parsed.options.expect === "string"
              ? { expect: parsed.options.expect }
              : {}),
          },
          { ndjson: true },
        );
        emit(result, result.cid);
        break;
      }

      case "fs rm": {
        const result = await client.swarms.fsRm(
          {
            swarm: requireSwarm(),
            path: first!,
            ...(typeof parsed.options.expect === "string"
              ? { expect: parsed.options.expect }
              : {}),
          },
          { ndjson: true },
        );
        emit(
          result,
          `Removed ${result.path} (was ${result.removedCid}, HEAD ${result.headCid})`,
        );
        break;
      }

      // ---- skill list/show/set/rm/sync ----
      case "skill list": {
        const targetSwarm = requireSwarm();
        const result = (await client.swarms.fsLs(
          {
            swarm: targetSwarm,
            kind: "skills",
            names: [],
            agents: [],
            refresh: explicitRefresh,
          },
          { ndjson: true },
        )) as unknown as Awaited<ReturnType<typeof manageSkills>> & {
          typeSkills: Awaited<ReturnType<typeof swarmTypeSkills>>;
        };
        const globalLines = [
          table(
            ["NAME", "PAYLOAD CID", "INSTALL NAME", "STATUS"],
            result.items.map((skill) => [
              skill.name,
              skill.cid,
              skill.identity,
              skill.status,
            ]),
            "No Global Skills.",
          ),
          ...result.items.flatMap((skill) => skill.problems),
          ...result.orphaned.map(
            (skill) =>
              `Source removed: ${skill.name} ${skill.cid} (${skill.path}); installation retained.`,
          ),
        ];
        const typeLines = [
          "Type Skills:",
          table(
            ["SCHEMA CID", "SKILL NAME", "SKILL CID"],
            result.typeSkills.map((entry) => [
              entry.schemaCid,
              entry.identity,
              entry.cid,
            ]),
            "No Type Skills.",
          ),
        ];
        emit(result, [...globalLines, "", ...typeLines].join("\n"));
        if (!result.ok) return 1;
        break;
      }

      case "skill resolve": {
        const named = parseNameReference(first!);
        assertSwarmTargetConsistent(
          named?.swarm,
          parsed.flags.swarm,
          resolveSwarm,
        );
        const targetSwarm = named?.swarm
          ? resolveSwarm(named.swarm)
          : requireSwarm();
        const ref = await resolveLocalPathIfPresent(first!);
        const payload = (await client.swarms.fsStat(
          {
            swarm: targetSwarm,
            kind: "skill",
            ref,
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
          },
          { ndjson: true },
        )) as unknown as {
          swarm: string;
          schemaCid: string;
          resolvedFrom: string;
          contentCid?: string;
          reference?: string;
          name: string;
          cid: string;
          identity: string;
          description: string;
        };
        const lines = [
          `Swarm: ${payload.swarm}`,
          `Schema: ${payload.schemaCid}`,
          ...(payload.contentCid ? [`Content CID: ${payload.contentCid}`] : []),
          `Skill: ${payload.identity}`,
          `Skill CID: ${payload.cid}`,
          `Path: ${payload.name}`,
          `Description: ${payload.description}`,
        ];
        emit(payload, lines.join("\n"));
        break;
      }

      case "skill set": {
        const targetSwarm = requireSwarm();
        const skill = await resolveLocalPathIfPresent(first!);
        const result = await client.swarms.fsSet(
          {
            swarm: targetSwarm,
            kind: "skill",
            skill,
            global: Boolean(parsed.options.global),
            types: parsed.schemas ?? [],
            replace: Boolean(parsed.options.replace),
          },
          { ndjson: true },
        );
        const text = result.changed
          ? [
              `Skill: ${result.identity} (${result.cid})`,
              `HEAD: ${result.headCid}`,
              ...result.targets.map((target) => {
                const status = !target.changed
                  ? "unchanged"
                  : target.previousCid
                    ? "updated"
                    : "created";
                return target.scope === "global"
                  ? `  global -> ${target.name} (${status})`
                  : `  type ${target.schemaCid} -> ${target.name} (${status})`;
              }),
            ].join("\n")
          : `Unchanged: ${result.identity} (${result.cid}) (HEAD ${result.headCid})`;
        emit(result, text);
        break;
      }

      case "skill rm": {
        const targetSwarm = requireSwarm();
        const result = (await client.swarms.fsRm(
          {
            swarm: targetSwarm,
            kind: "skill",
            ...(first !== undefined ? { globalName: first } : {}),
            types: parsed.schemas ?? [],
          },
          { ndjson: true },
        )) as unknown as Awaited<ReturnType<typeof removeSwarmSkill>>;
        const lines = [
          `Removed ${result.removed.length} Skill association(s) (HEAD ${result.headCid}):`,
          ...result.removed.map((entry) =>
            entry.scope === "global"
              ? `  global ${entry.name} (was ${entry.removedCid})`
              : `  type ${entry.schemaCid} ${entry.name} (was ${entry.removedCid})`,
          ),
        ];
        emit(result, lines.join("\n"));
        break;
      }

      case "skill sync": {
        const targetSwarm = requireSwarm();
        const syncParams = {
          swarm: targetSwarm,
          names: parsed.positional,
          agents: parsed.agents ?? [],
          overrideExisting: Boolean(parsed.options.replace),
          refresh: explicitRefresh,
        };
        let result: Awaited<ReturnType<typeof manageSkills>>;
        if (parsed.options["dry-run"] || parsed.options.yes || !io.tty) {
          result = (await client.host.syncSkills(
            {
              ...syncParams,
              dryRun: Boolean(parsed.options["dry-run"]),
              yes: Boolean(parsed.options.yes),
            },
            { ndjson: true },
          )) as Awaited<ReturnType<typeof manageSkills>>;
        } else {
          const preview = (await client.host.syncSkills(
            {
              ...syncParams,
              dryRun: true,
              yes: false,
            },
            { ndjson: true },
          )) as Awaited<ReturnType<typeof manageSkills>>;
          if (!preview.ok) {
            result = preview;
          } else {
            const selected = preview.items.filter(
              (skill) =>
                !parsed.positional.length ||
                parsed.positional.includes(skill.name) ||
                parsed.positional.includes(skill.identity),
            );
            const hasChanges = selected.some((skill) =>
              skill.agents.some((agent) => agent.status !== "current"),
            );
            if (!selected.length) {
              result = { ...preview, dryRun: false };
            } else {
              if (
                hasChanges &&
                !(await io.confirm(
                  `Authorize ${preview.installer} and the changes above?`,
                ))
              ) {
                throw new HostError(
                  "Skill sync requires --yes or interactive consent. Use --replace to authorize replacing existing Skills; source and link conflicts remain protected.",
                );
              }
              result = (await client.host.syncSkills(
                {
                  ...syncParams,
                  dryRun: false,
                  yes: true,
                  quietPreview: true,
                },
                { ndjson: true },
              )) as Awaited<ReturnType<typeof manageSkills>>;
            }
          }
        }
        emit(
          result,
          [
            table(
              ["NAME", "PAYLOAD CID", "INSTALL NAME", "STATUS"],
              result.items.map((skill) => [
                skill.name,
                skill.cid,
                skill.identity,
                skill.status,
              ]),
              "No Skills.",
            ),
            ...result.items.flatMap((skill) => skill.problems),
            ...result.orphaned.map(
              (skill) =>
                `Source removed: ${skill.name} ${skill.cid} (${skill.path}); installation retained.`,
            ),
            ...result.results.map(
              (entry) =>
                `${entry.name} / ${entry.agent}: ${entry.status}${entry.error ? `: ${entry.error}` : ""}`,
            ),
          ].join("\n"),
        );
        if (!result.ok) return 1;
        break;
      }
      // ---- store usage / gc ----
      case "store usage": {
        const result = await client.store.usage();
        emit(
          result,
          `Cached blocks: ${storageBytes(result.cachedBytes)}\nRetained blocks (deduplicated): ${storageBytes(result.pinnedBytes)}`,
        );
        break;
      }

      case "store gc": {
        const result = await client.store.gc({ ndjson: true });
        emit(
          result,
          `Removed ${result.removedBlocks} blocks; reclaimed ${storageBytes(result.reclaimedBytes)}.`,
        );
        break;
      }

      // ---- template render & bundle build/assemble/inspect/import ----
      case "template render":
      case "bundle assemble":
      case "bundle build":
      case "bundle inspect":
      case "bundle import": {
        const controller = new AbortController();
        let cancelled = 0;
        const interrupt = () => {
          cancelled = 130;
          controller.abort(new Error("Interrupted."));
        };
        const terminate = () => {
          cancelled = 143;
          controller.abort(new Error("Terminated."));
        };
        process.once("SIGINT", interrupt);
        process.once("SIGTERM", terminate);
        try {
          const requestOpts = { signal: controller.signal, ndjson: true };
          const outputOpt =
            typeof parsed.options.output === "string"
              ? resolve(parsed.options.output)
              : undefined;
          const outputDirOpt = String(value("bundle.outputDir"));
          let result: Record<string, unknown>;
          if (parsed.path === "template render") {
            const template = await resolveLocalPathIfPresent(first!);
            let destination: string;
            if (outputOpt !== undefined) {
              destination = outputOpt;
            } else {
              const { assertSafeDefaultDirectoryName } =
                await import("./app-authoring.js");
              destination = resolve(assertSafeDefaultDirectoryName(second!));
            }
            const parameters = [
              ...(parsed.parameters ?? []),
              ...(typeof parsed.options.description === "string"
                ? [`description=${parsed.options.description}`]
                : []),
            ];
            result = await client.store.export(
              {
                mode: "render-template",
                template,
                name: second!,
                destination,
                parameters,
                swarm: selectedSwarm,
                refresh: explicitRefresh,
              },
              requestOpts,
            );
          } else if (parsed.path === "bundle assemble") {
            const sourcePath = first ? resolve(first) : process.cwd();
            result = (await client.store.import(
              {
                mode: "assemble",
                path: sourcePath,
                replace: Boolean(parsed.options.replace),
                output: outputOpt,
                outputDir: outputDirOpt,
                autoImport: !parsed.options["no-import"],
              },
              requestOpts,
            )) as Record<string, unknown>;
          } else if (parsed.path === "bundle build") {
            const sourcePath = await resolveLocalPathIfPresent(first!);
            result = (await client.store.import(
              {
                mode: "build",
                path: sourcePath,
                schemaOnly: Boolean(parsed.options["schema-only"]),
                replace: Boolean(parsed.options.replace),
                output: outputOpt,
                outputDir: outputDirOpt,
                autoImport: !parsed.options["no-import"],
              },
              requestOpts,
            )) as Record<string, unknown>;
          } else if (parsed.path === "bundle import") {
            const sourcePath = resolve(first!);
            result = (await client.store.import(
              { mode: "car", path: sourcePath },
              requestOpts,
            )) as Record<string, unknown>;
          } else {
            const sourceRef = await resolveLocalPathIfPresent(first!);
            result = (await client.store.inspect(
              {
                ref: sourceRef,
                swarm: selectedSwarm,
              },
              requestOpts,
            )) as Record<string, unknown>;
          }

          controller.signal.throwIfAborted();

          if ("output" in result) {
            const importing = Boolean(result.imported);
            const validation = result.validation as
              { status?: string } | null | undefined;
            emit(
              result,
              `CID: ${String(result.cid)}\nSchema CID: ${String(result.schemaCid)}\nCAR: ${String(result.output)}${validation !== undefined ? `\nEntry validation: ${validation?.status ?? "not-applicable"}` : ""}\nStore: ${importing ? "imported" : "not imported (--no-import)"}`,
            );
          } else if (result.kind === "bundle-import") {
            const source = String(result.source);
            const validation = result.validation as
              { status?: string } | null | undefined;
            emit(
              result,
              `Imported CID: ${String(result.cid)}\nSchema CID: ${String(result.schemaCid)}\nBlocks: ${String(result.blocks)}\n${source.toLowerCase().endsWith(".car") ? "CAR" : "Source"}: ${source}\nEntry validation: ${validation?.status ?? "not-applicable"}`,
            );
          } else if (result.kind === "project-init") {
            const directory = String(result.directory);
            const files = Array.isArray(result.files)
              ? (result.files as string[])
              : [];
            const templateCid =
              typeof result.templateCid === "string"
                ? result.templateCid
                : undefined;
            emit(
              result,
              `Created project: ${directory}${templateCid ? `\nTemplate CID: ${templateCid}` : ""}`,
            );
            if (
              files.includes("package.json") &&
              (files.includes("ipab.yaml") || files.includes("ipab.json"))
            ) {
              io.err(
                `Next: install declared dependencies in ${JSON.stringify(directory)}; run pnpm build or ipab bundle assemble.`,
              );
            } else if (files.includes(".bundle.yaml")) {
              io.err(`Next: ipab bundle build ${JSON.stringify(directory)}`);
            }
          } else {
            const manifest = result.manifest as
              { title: string; entry: string; type: string } | undefined;
            const type = result.type as { contentType: string };
            const validation = result.validation as {
              storage: string;
              entry?: { status: string } | null;
            };
            emit(
              result,
              `Kind: ${String(result.kind)}\n${manifest ? `Title: ${printable(manifest.title)}\nEntry: ${manifest.entry}\nType file: ${manifest.type}\n` : ""}Type CID: ${String(result.schemaCid)}\nContent type: ${type.contentType}\nDefinition validation: passed\nStorage verification: ${validation.storage}\nEntry validation: ${validation.entry?.status ?? "not-applicable"}`,
            );
          }
        } catch (cause) {
          if (cancelled) {
            const { message } = await import("./errors.js");
            throw new HostError(
              message(cause),
              cancelled,
              "ABORTED",
              "authoring",
            );
          }
          throw cause;
        } finally {
          process.removeListener("SIGINT", interrupt);
          process.removeListener("SIGTERM", terminate);
        }
        break;
      }

      // ---- config get / set / reset ----
      case "config get": {
        const selected = first
          ? items.filter((item) => item.key === first)
          : items;
        emit(
          { items: selected },
          table(
            ["KEY", "VALUE", "SOURCE"],
            selected.map((item) => [item.key, String(item.value), item.source]),
            "No configuration values.",
          ),
        );
        break;
      }

      case "config set": {
        const key = configKey(first!);
        const rawInput = second!;
        parseValue(key, rawInput, true);
        const updated = await client.host.setConfig(key, rawInput, {
          fromString: true,
        });
        const currentSource = items.find((item) => item.key === key)!.source;
        const maskSource =
          currentSource === "env" || currentSource === "flag"
            ? currentSource
            : updated.effectiveSource === "env" ||
                updated.effectiveSource === "flag"
              ? updated.effectiveSource
              : undefined;
        if (maskSource) {
          io.err(`Warning: saved user value is masked by ${maskSource}.`);
        }
        const display = {
          key: updated.key,
          value: updated.value,
          source: updated.source,
        };
        emit(
          display,
          `Saved ${key} = ${printable(String(display.value))} (user).`,
        );
        break;
      }

      case "config reset": {
        await client.host.resetConfig(configKey(first!));
        emit({ reset: [first] }, `Reset user override: ${first}.`);
        break;
      }

      // ---- session list / show / note / view / call / close / kill / rm ----
      case "session list": {
        const formatNoteSummary = (rawNote: unknown): string => {
          if (typeof rawNote !== "string" || rawNote.length === 0) return "-";
          const collapsed = rawNote.replace(/\s+/g, " ").trim();
          if (!collapsed) return "-";
          const chars = Array.from(collapsed);
          return chars.length <= 40
            ? collapsed
            : `${chars.slice(0, 39).join("")}\u2026`;
        };
        const page = await client.sessions.list({
          ...(parsed.options.all ? { all: true } : {}),
          ...(typeof parsed.options.status === "string"
            ? { status: parsed.options.status as SessionStatus }
            : {}),
          ...(typeof parsed.options.app === "string"
            ? { app: parsed.options.app }
            : {}),
          ...(typeof parsed.options.since === "string"
            ? { since: parsed.options.since }
            : {}),
          ...(typeof parsed.options.until === "string"
            ? { until: parsed.options.until }
            : {}),
          limit: Number(parsed.options.limit ?? value("history.limit")),
          ...(typeof parsed.options.before === "string"
            ? { before: parsed.options.before }
            : {}),
        });
        const formatSessionMemory = (
          bytes: unknown,
          status: string,
        ): string => {
          if (typeof bytes === "number" && Number.isFinite(bytes)) {
            return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
          }
          if (
            status === "finished" ||
            status === "interrupted" ||
            status === "crashed"
          ) {
            return "-";
          }
          return "unknown";
        };
        const formatSessionTier = (s: Record<string, unknown>): string => {
          const tier =
            typeof s.lifecycleTier === "string" ? s.lifecycleTier : "-";
          const ret = s.backgroundRetention as
            | { readonly active?: boolean; readonly owner?: string }
            | null
            | undefined;
          if (ret?.active) {
            return `${tier} (retained:${ret.owner ?? "operator"})`;
          }
          return tier;
        };
        emit(
          page,
          table(
            [
              "SESSION",
              "MODE",
              "STATUS",
              "TIER",
              "MEMORY",
              "APP CID",
              "TARGET",
              "NOTE",
            ],
            page.sessions.map((s) => [
              s.sessionId,
              s.mode,
              s.status,
              formatSessionTier(s),
              formatSessionMemory(s.memoryBytes, s.status),
              s.appCid ?? "-",
              s.target ?? "-",
              formatNoteSummary(s.note),
            ]),
            "No matching sessions.",
          ) +
            (page.nextBefore
              ? `\nMore matches; use --before ${page.nextBefore} with the same filters.`
              : ""),
        );
        break;
      }

      case "session show": {
        const detail = await client.sessions.inspect(first!);
        const s = detail.session;
        const formatBytesMiB = (bytes: number | null | undefined): string =>
          typeof bytes === "number" && Number.isFinite(bytes)
            ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
            : "unknown";
        const lines: string[] = [
          `Session: ${s.sessionId}`,
          `Mode: ${s.mode}`,
          `Status: ${s.status}`,
          ...(s.lifecycleTier !== undefined && s.lifecycleTier !== null
            ? [`Lifecycle Tier: ${s.lifecycleTier}`]
            : []),
          ...(typeof s.reclaimable === "boolean"
            ? [`Reclaimable: ${s.reclaimable ? "yes" : "no"}`]
            : []),
          ...(s.backgroundRetention
            ? [
                `Background Retention: active (owner=${s.backgroundRetention.owner}, until=${s.backgroundRetention.expiresAt}, reason=${s.backgroundRetention.reason})`,
              ]
            : []),
          ...(s.memoryBytes !== undefined || s.memorySource !== undefined
            ? [
                `Memory: ${formatBytesMiB(s.memoryBytes)}${s.memorySource ? ` (${s.memorySource})` : ""}`,
              ]
            : []),
          ...(s.lastActivityAt ? [`Last Activity: ${s.lastActivityAt}`] : []),
          ...(s.detachedAt ? [`Detached At: ${s.detachedAt}`] : []),
          ...(s.reason ? [`Reason: ${s.reason.code}`] : []),
          ...(s.endedAt ? [`Ended At: ${s.endedAt}`] : []),
          ...(s.pid !== null ? [`PID: ${s.pid}`] : []),
          `App CID: ${s.appCid}`,
          ...(s.target ? [`Target: ${s.target}`] : []),
          ...(s.webUrl ? [`Web URL: ${s.webUrl}`] : []),
          `Revision: ${String(s.revision ?? 0)}`,
          `Checkpoints: ${String(Array.isArray(s.checkpoints) ? s.checkpoints.length : 0)}`,
        ];
        if (typeof s.note === "string" && s.note.length > 0) {
          lines.push(
            "",
            `Note: ${s.note}`,
            ...(s.noteUpdatedAt ? [`Note Updated At: ${s.noteUpdatedAt}`] : []),
            ...(typeof s.noteVersion === "number"
              ? [`Note Version: ${String(s.noteVersion)}`]
              : []),
          );
        }
        if (detail.views.length > 0) {
          lines.push(
            "",
            "Views:",
            ...detail.views.map(
              (v) => `  ${v.uri}${v.name ? ` (${v.name})` : ""}`,
            ),
          );
        }
        if (detail.tools.length > 0) {
          lines.push(
            "",
            "Tools:",
            ...detail.tools.map(
              (t) => `  ${t.name}${t.description ? ` — ${t.description}` : ""}`,
            ),
          );
        }
        if (detail.run) {
          lines.push("", "Run:", runDetails(detail.run));
        }
        emit(detail, lines.join("\n"));
        break;
      }

      case "session note get":
      case "session note set":
      case "session note clear":
      case "session note history": {
        const sessionId = first!;

        const parseStrictIntFlag = (
          raw: string,
          flagName: string,
          min: number,
          max?: number,
        ): number => {
          if (!/^-?\d+$/.test(raw.trim())) {
            syntax(`Option "${flagName}" must be an integer.`);
          }
          const n = Number(raw.trim());
          if (
            !Number.isSafeInteger(n) ||
            n < min ||
            (max !== undefined && n > max)
          ) {
            syntax(
              max !== undefined
                ? `Option "${flagName}" must be an integer between ${String(min)} and ${String(max)}.`
                : `Option "${flagName}" must be an integer >= ${String(min)}.`,
            );
          }
          return n;
        };

        if (parsed.path === "session note history") {
          const limitRaw =
            typeof parsed.options.limit === "string"
              ? parsed.options.limit
              : undefined;
          const orderRaw =
            typeof parsed.options.order === "string"
              ? parsed.options.order
              : undefined;
          const beforeSeqRaw =
            typeof parsed.options["before-seq"] === "string"
              ? parsed.options["before-seq"]
              : undefined;
          const afterSeqRaw =
            typeof parsed.options["after-seq"] === "string"
              ? parsed.options["after-seq"]
              : undefined;
          if (beforeSeqRaw !== undefined && afterSeqRaw !== undefined) {
            syntax("Cannot specify both --before-seq and --after-seq.");
          }
          let order: "desc" | "asc" | undefined;
          if (orderRaw !== undefined) {
            if (orderRaw !== "desc" && orderRaw !== "asc") {
              syntax('Option "--order" must be "asc" or "desc".');
            }
            order = orderRaw;
          }
          const effectiveOrder = order ?? "desc";
          if (beforeSeqRaw !== undefined && effectiveOrder !== "desc") {
            syntax('Option "--before-seq" requires --order desc.');
          }
          if (afterSeqRaw !== undefined && effectiveOrder !== "asc") {
            syntax('Option "--after-seq" requires --order asc.');
          }
          const limit =
            limitRaw !== undefined
              ? parseStrictIntFlag(limitRaw, "--limit", 1, 200)
              : undefined;
          const beforeSeq =
            beforeSeqRaw !== undefined
              ? parseStrictIntFlag(beforeSeqRaw, "--before-seq", 1)
              : undefined;
          const afterSeq =
            afterSeqRaw !== undefined
              ? parseStrictIntFlag(afterSeqRaw, "--after-seq", 0)
              : undefined;
          const history = await client.sessions.noteHistory(sessionId, {
            ...(limit !== undefined ? { limit } : {}),
            ...(order !== undefined ? { order } : {}),
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            ...(afterSeq !== undefined ? { afterSeq } : {}),
          });
          const cursorHint =
            history.nextCursorSeq !== null
              ? `\nMore events; use ${history.order === "asc" ? `--after-seq ${String(history.nextCursorSeq)}` : `--before-seq ${String(history.nextCursorSeq)}`}.`
              : "";
          emit(
            history,
            table(
              ["SEQ", "TIME", "BEFORE", "AFTER"],
              history.events.map((ev) => [
                `#${String(ev.seq)}`,
                ev.createdAt,
                ev.previousNote ?? "(none)",
                ev.nextNote ?? "(none)",
              ]),
              "No note history events.",
            ) + cursorHint,
          );
          break;
        }

        if (parsed.path === "session note get") {
          const current = await client.sessions.noteGet(sessionId);
          emit(
            current,
            current.note === null
              ? `No note set (version: ${String(current.noteVersion)}).`
              : [
                  `Note: ${current.note}`,
                  `Note Updated At: ${current.noteUpdatedAt ?? "-"}`,
                  `Note Version: ${String(current.noteVersion)}`,
                ].join("\n"),
          );
          break;
        }

        const isClear = parsed.path === "session note clear";
        const noteText = isClear ? null : parsed.positional[1]!;
        const expectVersionRaw =
          typeof parsed.options["expect-version"] === "string"
            ? parsed.options["expect-version"]
            : undefined;
        const expectedNoteVersion =
          expectVersionRaw !== undefined
            ? parseStrictIntFlag(expectVersionRaw, "--expect-version", 0)
            : (await client.sessions.noteGet(sessionId)).noteVersion;

        try {
          const updated = await client.sessions.noteSet(sessionId, {
            note: noteText,
            expectedNoteVersion,
          });
          emit(
            updated,
            !updated.changed
              ? `Session ${updated.sessionId} note unchanged (version: ${String(updated.noteVersion)}).`
              : updated.note === null
                ? `Cleared note for session ${updated.sessionId} (version: ${String(updated.noteVersion)}).`
                : `Updated note for session ${updated.sessionId} (version: ${String(updated.noteVersion)}).`,
          );
        } catch (cause) {
          if (
            cause instanceof HostError &&
            cause.code === "NOTE_VERSION_CONFLICT"
          ) {
            const d = cause.details ?? {};
            const curVer =
              typeof d.currentNoteVersion === "number"
                ? String(d.currentNoteVersion)
                : "unknown";
            const curNote =
              d.currentNote === null
                ? "(none)"
                : typeof d.currentNote === "string"
                  ? JSON.stringify(d.currentNote)
                  : "unknown";
            throw new HostError(
              `NOTE_VERSION_CONFLICT: expected version ${String(expectedNoteVersion)}, current version is ${curVer} (current note: ${curNote}).`,
              3,
              "NOTE_VERSION_CONFLICT",
              "session",
              cause.details,
            );
          }
          throw cause;
        }
        break;
      }

      case "session view": {
        const viewUri =
          typeof parsed.options["view-uri"] === "string"
            ? parsed.options["view-uri"]
            : undefined;
        const viewed = await client.sessions.view(first!, {
          ...(viewUri !== undefined ? { viewUri } : {}),
        });
        let effectiveWebUrl = viewed.webUrl;
        if (!effectiveWebUrl && viewed.browserHostPath) {
          const endpoint = await client.resolveEndpoint();
          effectiveWebUrl = `http://127.0.0.1:${endpoint.port}${viewed.browserHostPath}`;
        }
        if (!parsed.options["no-browser"] && effectiveWebUrl) {
          try {
            const { openBrowserSessionUrl } = await import("./daemon.js");
            openBrowserSessionUrl(effectiveWebUrl, env);
          } catch (cause) {
            const { message } = await import("./errors.js");
            io.err(`Warning: failed to open browser: ${message(cause)}`);
          }
        }
        emit(
          { ...viewed, webUrl: effectiveWebUrl },
          effectiveWebUrl
            ? `Session ${viewed.sessionId} view: ${effectiveWebUrl}`
            : `Session ${viewed.sessionId} has no web view.`,
        );
        break;
      }

      case "session call": {
        let toolArgs: Record<string, unknown> = {};
        if (typeof parsed.options.args === "string") {
          toolArgs = parseJsonObject(parsed.options.args, "--args");
        } else if (typeof parsed.options["args-file"] === "string") {
          const argsFile = resolve(parsed.options["args-file"]);
          let rawText: string;
          try {
            rawText = await readFile(argsFile, "utf8");
          } catch (cause) {
            throw new HostError(
              `Failed to read --args-file "${argsFile}": ${cause instanceof Error ? cause.message : String(cause)}`,
              1,
              "ENOENT",
            );
          }
          toolArgs = parseJsonObject(rawText, "--args-file");
        }
        const result = await client.sessions.call(first!, {
          tool: second!,
          arguments: toolArgs,
        });
        const formatToolContent = (items: readonly unknown[]): string =>
          items
            .map((item) =>
              typeof item === "object" &&
              item !== null &&
              "text" in item &&
              typeof item.text === "string"
                ? item.text
                : JSON.stringify(item),
            )
            .join("\n");
        if (result.isError) {
          if (parsed.flags.json) {
            io.out(JSON.stringify(result));
          }
          const errText = formatToolContent(result.content);
          io.err(errText || `Tool "${second!}" returned an error.`);
          return 1;
        }
        const humanText = formatToolContent(result.content);
        emit(result, humanText || "OK");
        break;
      }

      case "session close": {
        const publishTarget =
          typeof parsed.options.publish === "string"
            ? parsed.options.publish
            : undefined;
        const result = await client.sessions.close(first!, {
          ...(publishTarget !== undefined ? { publishTarget } : {}),
        });
        const displayOutputCid = visibleOutputCid(result.outputCid);
        const appSummary = result.negotiation.appReason
          ? ` — ${result.negotiation.appReason}`
          : "";
        emit(
          result,
          displayOutputCid
            ? `Closed session ${result.sessionId} (outputCid: ${displayOutputCid})${appSummary}.`
            : `Closed session ${result.sessionId}${appSummary}.`,
        );
        break;
      }

      case "session kill": {
        const result = await client.sessions.kill(first!);
        emit(
          result,
          result.killed
            ? `Killed session ${result.sessionId} (status: ${result.status}).`
            : `Session ${result.sessionId} was already ${result.status}.`,
        );
        break;
      }

      case "session retain": {
        const reason = String(parsed.options.reason);
        const ttlSeconds =
          typeof parsed.options.ttl === "string"
            ? Number(parsed.options.ttl.trim())
            : undefined;
        const result = await client.setSessionRetention(first!, {
          reason,
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
        });
        emit(
          result,
          `Retained session ${result.sessionId} until ${result.retention.expiresAt} (tier: ${String(result.lifecycleTier ?? "none")}, reason: ${result.retention.reason}).`,
        );
        break;
      }

      case "session unretain": {
        const result = await client.releaseSessionRetention(first!);
        emit(
          result,
          result.released
            ? `Released background retention for session ${result.sessionId} (tier: ${String(result.lifecycleTier ?? "none")}).`
            : `Session ${result.sessionId} had no active background retention (tier: ${String(result.lifecycleTier ?? "none")}).`,
        );
        break;
      }

      case "session pressure": {
        const snapshot = await client.getSessionPressure({
          refresh: Boolean(parsed.options.refresh),
        });
        const formatMiB = (bytes: number | null): string =>
          bytes === null
            ? "unknown"
            : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
        const mp = snapshot.memoryPressure;
        const lines: string[] = [
          `Session Pressure (${snapshot.sampledAt})`,
          `  Slots: ${String(snapshot.activeSlots)}/${String(snapshot.maxSessions)} (normal=${String(snapshot.normalActiveSlots)}, managementSlotInUse=${snapshot.managementSlotInUse ? "yes" : "no"})`,
          `  Tiers: foreground=${String(snapshot.tierCounts.foreground)}, background_retained=${String(snapshot.tierCounts.backgroundRetained)}, background_reclaimable=${String(snapshot.tierCounts.backgroundReclaimable)}`,
          `  Memory State: ${mp.state} (budget=${mp.budgetState}, host=${mp.hostState})`,
          `  Daemon RSS: ${formatMiB(mp.daemonRssBytes)}`,
          `  Managed Sessions Memory: ${formatMiB(mp.managedSessionsMemoryBytes)} (known=${String(mp.knownMemorySessions)}, unknown=${String(mp.unknownMemorySessions)}${mp.memoryLimitMb !== null ? `, limit=${String(mp.memoryLimitMb)} MiB` : ""})`,
          `  Host Memory: available=${formatMiB(mp.hostMemoryAvailableBytes)} / total=${formatMiB(mp.hostMemoryTotalBytes)}${mp.hostMemoryUsedPercent !== null ? ` (${mp.hostMemoryUsedPercent.toFixed(1)}% used)` : " (unknown)"}`,
        ];
        if (snapshot.quotaCandidates.length > 0) {
          lines.push(
            "",
            "Quota Reclaim Candidates:",
            table(
              ["RANK", "SESSION", "TIER", "MEMORY", "REASON"],
              snapshot.quotaCandidates.map((c) => [
                String(c.rank),
                c.sessionId,
                c.lifecycleTier,
                formatMiB(c.memoryBytes),
                c.reasonSummary,
              ]),
              "No quota reclaim candidates.",
            ),
          );
        }
        if (snapshot.recentReclaims.length > 0) {
          lines.push(
            "",
            `Recent Reclaims (${String(snapshot.recentReclaims.length)}):`,
            table(
              ["TIME", "SESSION", "TRIGGER", "OUTCOME", "MEMORY"],
              snapshot.recentReclaims
                .slice(-10)
                .map((r) => [
                  r.timestamp,
                  r.sessionId,
                  r.trigger,
                  r.outcome,
                  formatMiB(r.memoryBytes),
                ]),
              "No recent reclaims.",
            ),
          );
        }
        emit(snapshot, lines.join("\n"));
        break;
      }

      case "session rm": {
        const deleteOutput = Boolean(parsed.options["delete-output"]);
        const isFilterMode = parsed.positional.length === 0;
        const needsConfirm = deleteOutput || isFilterMode;
        const filterObj = {
          ...(typeof parsed.options.app === "string"
            ? { app: parsed.options.app }
            : {}),
          ...(typeof parsed.options.status === "string"
            ? { status: parsed.options.status as SessionStatus }
            : {}),
          ...(typeof parsed.options.since === "string"
            ? { since: parsed.options.since }
            : {}),
          ...(typeof parsed.options.until === "string"
            ? { until: parsed.options.until }
            : {}),
        };
        let frozenIds: string[] | undefined;
        if (needsConfirm && !parsed.options.yes) {
          if (!io.tty) {
            syntax(
              "Non-interactive session rm with filters or --delete-output requires --yes.",
            );
          }
          if (isFilterMode) {
            const preview = await client.sessions.list({
              all: true,
              ...filterObj,
            });
            frozenIds = preview.sessions.map((s) => s.sessionId);
            if (frozenIds.length === 0) {
              const emptyResult = {
                removedSessions: [] as string[],
                removedRuns: [] as string[],
                deletedOutputs: [] as string[],
                failed: [] as Array<{ id: string; error: string }>,
              };
              emit(emptyResult, "Removed 0 session(s) and 0 run record(s).");
              break;
            }
          }
          const count = frozenIds ? frozenIds.length : parsed.positional.length;
          const promptText = deleteOutput
            ? `Remove ${count} session(s) and unmount recorded outputs from local Swarm?`
            : `Remove ${count} session(s)? Mounted outputs in local Swarm are kept unless --delete-output is passed.`;
          if (!(await io.confirm(promptText))) {
            throw new HostError("Session removal cancelled.");
          }
        }
        const rmParams = frozenIds
          ? {
              ids: frozenIds,
              deleteOutput,
            }
          : isFilterMode
            ? {
                filters: filterObj,
                deleteOutput,
              }
            : {
                ids: parsed.positional,
                deleteOutput,
              };
        const result = await client.sessions.rm(rmParams, { ndjson: true });
        const summary = [
          `Removed ${result.removedSessions.length} session(s) and ${result.removedRuns.length} run record(s).`,
          ...(result.deletedOutputs.length
            ? [`Deleted outputs: ${result.deletedOutputs.join(", ")}`]
            : []),
          ...(result.failed.length
            ? [
                `Failed (${result.failed.length}):`,
                ...result.failed.map((f) => `  ${f.id}: ${f.error}`),
              ]
            : []),
        ].join("\n");
        emit(result, summary);
        if (result.failed.length > 0) return 1;
        break;
      }

      // ---- open & exec ----
      case "exec":
      case "open": {
        const named = parseNameReference(first!);
        assertSwarmTargetConsistent(
          named?.swarm,
          parsed.flags.swarm,
          resolveSwarm,
        );
        if (parsed.path === "open") {
          const registrySwarm = named?.swarm
            ? resolveSwarm(named.swarm)
            : selectedSwarm;
          if (!registrySwarm && typeof parsed.options.app !== "string") {
            throw new HostError(
              "Open requires a selected Swarm. Use ipab://URL_OR_ALIAS/PATH, pass --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS. To select an App directly, use ipab exec.",
            );
          }
        }
        if (parsed.options.log && !value("history.enabled")) {
          throw new HostError(
            "Execution logging requires history.enabled=true.",
          );
        }
        const swarmExplicit = parsed.flags.swarm !== undefined;
        const waitForExit = Boolean(parsed.options.wait);

        const waitWithDetach = async (sessionId: string) => {
          const waitController = new AbortController();
          const onSignal = () => {
            waitController.abort(
              new HostError("Detached from session.", 130, "CANCELLED", "cli"),
            );
          };
          process.on("SIGINT", onSignal);
          process.on("SIGTERM", onSignal);
          try {
            const waited = await client.sessions.wait(sessionId, {
              signal: waitController.signal,
            });
            return { detached: false as const, waited };
          } catch (cause) {
            if (waitController.signal.aborted) {
              return { detached: true as const };
            }
            throw cause;
          } finally {
            process.off("SIGINT", onSignal);
            process.off("SIGTERM", onSignal);
          }
        };

        const openBrowserIfNeeded = async (
          shouldOpen: boolean,
          webUrl: string | null,
        ): Promise<void> => {
          if (!shouldOpen || !webUrl) return;
          try {
            const { openBrowserSessionUrl } = await import("./daemon.js");
            openBrowserSessionUrl(webUrl, env);
          } catch (cause) {
            const { message } = await import("./errors.js");
            io.err(`Warning: failed to open browser: ${message(cause)}`);
          }
        };

        if (parsed.path === "open") {
          const resolvedFirst = await resolveOpenOrExecTarget(
            first!,
            parsed.flags.swarm,
          );
          const preparedApp =
            typeof parsed.options.app === "string"
              ? await prepareCliAppReference(parsed.options.app, {
                  verifyExplicitPathExists: true,
                })
              : undefined;
          const opened = await client.sessions.open({
            target: resolvedFirst,
            ...(selectedSwarm &&
            (swarmExplicit ||
              !(
                resolvedFirst.startsWith("/") && !resolvedFirst.startsWith("//")
              ))
              ? { swarm: selectedSwarm }
              : {}),
            swarmExplicit,
            ...(preparedApp !== undefined ? { app: preparedApp.app } : {}),
            ...(preparedApp?.appLocalFallbackPath !== undefined
              ? { appLocalFallbackPath: preparedApp.appLocalFallbackPath }
              : {}),
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
            ...(parsed.options.new ? { newSession: true } : {}),
            ...(parsed.options.raw ? { raw: true } : {}),
            ...(parsed.options.log ? { log: true } : {}),
            openBrowser: false,
          });
          let effectiveWebUrl = opened.session.webUrl;
          if (!effectiveWebUrl && opened.browserHostPath) {
            const endpoint = await client.resolveEndpoint();
            effectiveWebUrl = `http://127.0.0.1:${endpoint.port}${opened.browserHostPath}`;
          }
          await openBrowserIfNeeded(
            !parsed.options["no-browser"],
            effectiveWebUrl,
          );

          const basePayload = {
            sessionId: opened.session.sessionId,
            mode: "open" as const,
            reused: opened.reused,
            status: opened.session.status,
            target: opened.session.target,
            bundleCid: opened.session.bundleCid,
            appCid: opened.session.appCid,
            webUrl: effectiveWebUrl,
            viewUri: opened.session.viewUri,
          };

          if (!waitForExit) {
            emit(
              basePayload,
              `Opened session ${opened.session.sessionId}${opened.reused ? " (reused)" : ""}${effectiveWebUrl ? `: ${effectiveWebUrl}` : ""}`,
            );
            return 0;
          }

          const outcome = await waitWithDetach(opened.session.sessionId);
          if (outcome.detached) {
            io.err(
              `Detached from session ${opened.session.sessionId}; session remains running in Daemon.`,
            );
            return 130;
          }
          const { waited } = outcome;
          const finalPayload = {
            ...basePayload,
            status: waited.status,
            exitCode: waited.exitCode,
            saved: waited.saved,
            outputCid: waited.outputCid,
            error: waited.error,
          };
          if (waited.exitCode !== 0 && waited.error) {
            if (parsed.flags.json) {
              io.out(JSON.stringify(finalPayload, null, 2));
            }
            io.err(`Error: ${waited.error}`);
            return waited.exitCode;
          }
          const displayOutputCid = visibleOutputCid(waited.outputCid);
          emit(
            finalPayload,
            displayOutputCid
              ? `Session ${waited.sessionId} ${waited.status} (outputCid: ${displayOutputCid}).`
              : `Session ${waited.sessionId} ${waited.status}.`,
          );
          return waited.exitCode;
        }

        // exec
        const preparedApp = await prepareCliAppReference(first!, {
          verifyExplicitPathExists: true,
        });
        const appArgv = parsed.positional.slice(1);
        const execNoBrowser = Boolean(parsed.options["no-browser"]);
        const launched = await client.sessions.exec({
          app: preparedApp.app,
          ...(preparedApp.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: preparedApp.appLocalFallbackPath }
            : {}),
          ...(appArgv.length ? { argv: appArgv } : {}),
          ...(selectedSwarm ? { swarm: selectedSwarm } : {}),
          swarmExplicit,
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
          ...(parsed.options.log ? { log: true } : {}),
          openBrowser: false,
        });
        let effectiveWebUrl = launched.session.webUrl;
        if (!effectiveWebUrl && launched.browserHostPath) {
          const endpoint = await client.resolveEndpoint();
          effectiveWebUrl = `http://127.0.0.1:${endpoint.port}${launched.browserHostPath}`;
        }
        await openBrowserIfNeeded(!execNoBrowser, effectiveWebUrl);

        const basePayload = {
          sessionId: launched.session.sessionId,
          runId: launched.session.runId,
          mode: "exec" as const,
          reused: launched.reused,
          status: launched.session.status,
          appCid: launched.session.appCid,
          webUrl: effectiveWebUrl,
          viewUri: launched.session.viewUri,
          tools: launched.tools,
          views: launched.views,
        };

        if (!waitForExit) {
          emit(
            basePayload,
            `${launched.reused ? "Reused" : "Started"} exec session ${launched.session.sessionId} (${launched.session.status})${effectiveWebUrl ? `: ${effectiveWebUrl}` : ""}`,
          );
          return 0;
        }

        const outcome = await waitWithDetach(launched.session.sessionId);
        if (outcome.detached) {
          io.err(
            `Detached from session ${launched.session.sessionId}; session remains running in Daemon.`,
          );
          return 130;
        }
        const { waited } = outcome;
        const finalPayload = {
          ...basePayload,
          status: waited.status,
          exitCode: waited.exitCode,
          saved: waited.saved,
          outputCid: waited.outputCid,
          error: waited.error,
        };
        if (waited.exitCode !== 0 && waited.error) {
          if (parsed.flags.json) {
            io.out(JSON.stringify(finalPayload, null, 2));
          }
          io.err(`Error: ${waited.error}`);
          return waited.exitCode;
        }
        const displayOutputCid = visibleOutputCid(waited.outputCid);
        emit(
          finalPayload,
          displayOutputCid
            ? `Session ${waited.sessionId} ${waited.status} (outputCid: ${displayOutputCid}).`
            : `Session ${waited.sessionId} ${waited.status}.`,
        );
        return waited.exitCode;
      }

      default:
        syntax("Unknown command.");
    }
    return 0;
  } catch (error) {
    if (error instanceof HostError) {
      if (jsonOutput) {
        const details = error.details ?? {};
        const conflicts = Array.isArray(details.conflicts)
          ? (details.conflicts as Array<Record<string, unknown>>)
          : [];
        const single = conflicts.length === 1 ? conflicts[0] : undefined;
        const payload: Record<string, unknown> = {
          error: error.message,
          code: error.code,
          exitCode: error.exitCode,
          phase: error.phase,
          ...(error.code === "PATH_CONFLICT"
            ? {
                ...(typeof details.path === "string"
                  ? { path: details.path }
                  : typeof single?.path === "string"
                    ? { path: single.path }
                    : {}),
                ...(details.baseCid !== undefined
                  ? { baseCid: details.baseCid }
                  : single?.baseCid !== undefined
                    ? { baseCid: single.baseCid }
                    : single?.expectedCid !== undefined
                      ? { baseCid: single.expectedCid }
                      : {}),
                ...(details.oursCid !== undefined
                  ? { oursCid: details.oursCid }
                  : single?.oursCid !== undefined
                    ? { oursCid: single.oursCid }
                    : {}),
                ...(details.theirsCid !== undefined
                  ? { theirsCid: details.theirsCid }
                  : single?.theirsCid !== undefined
                    ? { theirsCid: single.theirsCid }
                    : single?.actualCid !== undefined
                      ? { theirsCid: single.actualCid }
                      : {}),
                ...(details.expectedCid !== undefined
                  ? { expectedCid: details.expectedCid }
                  : single?.expectedCid !== undefined
                    ? { expectedCid: single.expectedCid }
                    : {}),
                ...(details.actualCid !== undefined
                  ? { actualCid: details.actualCid }
                  : single?.actualCid !== undefined
                    ? { actualCid: single.actualCid }
                    : {}),
                ...(details.seq !== undefined ? { seq: details.seq } : {}),
                ...(details.headCid !== undefined
                  ? { headCid: details.headCid }
                  : {}),
                ...(conflicts.length > 0 ? { conflicts } : {}),
              }
            : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
        };
        io.out(JSON.stringify(payload));
      }
      io.err(`Error: ${error.message}`);
      return error.exitCode;
    }
    const { message } = await import("./errors.js");
    const errMessage = message(error);
    if (jsonOutput) {
      io.out(
        JSON.stringify({
          error: errMessage,
          code: "INTERNAL_ERROR",
          exitCode: 1,
          phase: "cli",
        }),
      );
    }
    io.err(`Error: ${errMessage}`);
    return 1;
  } finally {
    try {
      await cliHandle?.close();
    } finally {
      await closeStore(daemonStore, undefined);
    }
  }
}

export async function runCli(
  argv: readonly string[],
  io: IO = processIO,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  try {
    return await performCli(argv, io, env);
  } catch (error) {
    if (error instanceof HostError) {
      io.err(`Error: ${error.message}`);
      return error.exitCode;
    }
    const { message } = await import("./errors.js");
    io.err(`Error: ${message(error)}`);
    return 1;
  }
}
