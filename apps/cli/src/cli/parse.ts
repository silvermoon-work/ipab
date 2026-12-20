import { CID } from "multiformats/cid";
import { isBuiltinReference, parseBuiltinUri } from "../builtin-uri.js";
import {
  COMMAND_SPECS,
  SESSION_STATUSES,
  SUBGROUPS,
  TOP_LEVEL_GROUPS,
  TOP_LEVEL_LEAVES,
} from "../cli-spec.js";
import {
  LOCAL_SWARM_ALIAS,
  configKey,
  parseValue,
  rejectLegacySwarmCid,
  swarmDefaultValue,
  type GlobalOptions,
} from "../config.js";
import type { SessionStatus } from "../daemon-session-registry.js";
import { HostError, syntax } from "../host-error.js";
import { isValidHubSwarmAlias } from "../hub-store.js";
import { templateName } from "../name-reference.js";
import { validateSearchQuery } from "../search-query.js";
import { exactCid } from "../state.js";
import { normalizeSwarmFsPath, parseFsReadTarget } from "../swarm-fs-path.js";
import { help } from "./format.js";

export const FS_CAT_MAX_BYTES = 64 * 1024 * 1024;
const SEARCH_KINDS = new Set(["all", "bundle", "dir", "file"]);
const ROOT_USAGE = "Usage: ipab [--state-dir PATH] COMMAND [ARGS...]";
const PUBKEY_43_RE = /^[A-Za-z0-9_-]{43}$/;
const PUBKEY_DASH_PREFIX_RE = /^-[A-Za-z0-9_-]{42}$/;
const KEBAB_SKILL_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function validateSwarmDefaultSelector(value: string): void {
  if (value === "default" || value === LOCAL_SWARM_ALIAS) {
    return;
  }
  rejectLegacySwarmCid(value);
  if (
    value.includes("://") ||
    URI_SCHEME_RE.test(value) ||
    !isValidHubSwarmAlias(value)
  ) {
    swarmDefaultValue(value);
  }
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

export function assertSwarmTargetConsistent(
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

export function parseJsonObject(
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
      validateSearchQuery(result.positional[0]);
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
        const key = configKey(result.positional[0]!);
        if (key === "swarm.default") {
          validateSwarmDefaultSelector(result.positional[1]!);
        } else {
          parseValue(key, result.positional[1], true);
        }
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
