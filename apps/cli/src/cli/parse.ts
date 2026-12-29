import {
  COMMAND_SPECS,
  SUBGROUPS,
  TOP_LEVEL_GROUPS,
  TOP_LEVEL_LEAVES,
} from "../cli-spec.js";
import { configKey, parseValue, type GlobalOptions } from "@ipab/host-client";
import { syntax } from "@ipab/host-client";
import { exactCid } from "../path-tools.js";
import { validateRemoteName } from "../workbench-client.js";
import { help } from "./format.js";

export const FS_CAT_MAX_BYTES = 64 * 1024 * 1024;
const ROOT_USAGE =
  "Usage: ipab [--state-dir PATH | --remote NAME] [--json] COMMAND [ARGS...]";
const SPACE_OPTIONS = ["private", "from-space", "to-space", "expose"];

export interface Parsed {
  flags: GlobalOptions;
  path: string;
  positional: string[];
  passthrough?: string[];
  options: Record<string, string | boolean>;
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

export function parse(argv: readonly string[]): Parsed {
  const tokens = [...argv];
  const flags: GlobalOptions = { json: false };
  const remaining: string[] = [];

  let i = 0;
  let afterDoubleDash = false;
  let wantHelp = false;
  let wantVersion = false;

  // First pass: extract global flags (--state-dir, --json, -h/--help, -V/--version)
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (afterDoubleDash) {
      remaining.push(token);
      i += 1;
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      remaining.push(token);
      i += 1;
      continue;
    }
    if (token === "-h" || token === "--help") {
      wantHelp = true;
      i += 1;
      continue;
    }
    if (token === "-V" || (token === "--version" && remaining.length === 0)) {
      wantVersion = true;
      i += 1;
      continue;
    }
    if (token === "--json") {
      flags.json = true;
      i += 1;
      continue;
    }
    if (token === "--state-dir" || token.startsWith("--state-dir=")) {
      const { inlineValue } = splitOptionToken(token);
      const val = inlineValue ?? tokens[i + 1];
      if (val === undefined || (!inlineValue && val.startsWith("-"))) {
        syntax("Option --state-dir requires a path value.");
      }
      flags.stateDir = val;
      i += inlineValue === undefined ? 2 : 1;
      continue;
    }
    if (token === "--remote" || token.startsWith("--remote=")) {
      if (flags.remote !== undefined) {
        syntax("Option --remote may only be specified once.");
      }
      const { inlineValue } = splitOptionToken(token);
      const val = inlineValue ?? tokens[i + 1];
      if (val === undefined || (!inlineValue && val.startsWith("-"))) {
        syntax("Option --remote requires a workbench name.");
      }
      flags.remote = validateRemoteName(val);
      i += inlineValue === undefined ? 2 : 1;
      continue;
    }
    remaining.push(token);
    i += 1;
  }

  if (flags.remote !== undefined && flags.stateDir !== undefined) {
    syntax("Options --remote and --state-dir are mutually exclusive.");
  }

  if (wantVersion) {
    return {
      flags,
      path: "",
      positional: [],
      options: {},
      help: false,
      version: true,
    };
  }

  // Resolve command path from leading non-option tokens
  const cmdTokens: string[] = [];
  let cursor = 0;
  while (cursor < remaining.length) {
    const tok = remaining[cursor]!;
    if (tok === "--" || tok.startsWith("-")) break;
    cmdTokens.push(tok);
    cursor += 1;
    const candidate = cmdTokens.join(" ");
    if (TOP_LEVEL_LEAVES.has(candidate)) break;
    if (COMMAND_SPECS[candidate]) break;
    if (cmdTokens.length === 1 && !TOP_LEVEL_GROUPS[candidate]) break;
    if (cmdTokens.length === 2 && !SUBGROUPS[candidate]) break;
  }

  const commandPath = cmdTokens.join(" ");

  if (wantHelp) {
    if (
      commandPath &&
      !COMMAND_SPECS[commandPath] &&
      !TOP_LEVEL_GROUPS[commandPath] &&
      !SUBGROUPS[commandPath]
    ) {
      syntax(`Unknown command "${commandPath}".\n${ROOT_USAGE}`);
    }
    return {
      flags,
      path: commandPath,
      positional: [],
      options: {},
      help: true,
      version: false,
    };
  }

  if (!commandPath) {
    syntax(`Missing command.\n${help("")}`);
  }

  if (TOP_LEVEL_GROUPS[commandPath] || SUBGROUPS[commandPath]) {
    syntax(`Missing subcommand for "${commandPath}".\n${help(commandPath)}`);
  }

  const spec = COMMAND_SPECS[commandPath];
  if (!spec) {
    syntax(`Unknown command "${commandPath}".\n${ROOT_USAGE}`);
  }

  if (flags.json && !spec.acceptsJson) {
    syntax(`Option --json is not supported by "${commandPath}".`);
  }

  const options: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const passthrough: string[] = [];
  const rest = remaining.slice(cursor);
  let posOnly = false;

  for (let idx = 0; idx < rest.length; idx++) {
    const token = rest[idx]!;
    if (posOnly) {
      if (spec.acceptsPassthroughArgs) {
        passthrough.push(token);
      } else {
        positional.push(token);
      }
      continue;
    }
    if (token === "--") {
      posOnly = true;
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      const { rawName, inlineValue } = splitOptionToken(token);
      let optName: string;
      if (rawName.startsWith("--")) {
        optName = rawName.slice(2);
      } else if (rawName.length === 2 && spec.shortAliases?.[rawName[1]!]) {
        optName = spec.shortAliases[rawName[1]!]!;
      } else {
        syntax(`Unknown option "${rawName}" for "${commandPath}".`);
      }

      if (SPACE_OPTIONS.includes(optName) && Object.hasOwn(options, optName)) {
        syntax(`Option --${optName} can only be specified once.`);
      }

      if (spec.booleans.includes(optName)) {
        if (inlineValue !== undefined) {
          syntax(`Boolean option --${optName} does not take a value.`);
        }
        options[optName] = true;
        continue;
      }

      if (spec.values.includes(optName)) {
        const val = inlineValue ?? rest[idx + 1];
        if (
          val === undefined ||
          (inlineValue === undefined &&
            val.startsWith("--") &&
            SPACE_OPTIONS.includes(splitOptionToken(val).rawName.slice(2)))
        ) {
          syntax(`Option --${optName} requires a value.`);
        }
        options[optName] = val;
        if (inlineValue === undefined) idx += 1;
        continue;
      }

      syntax(`Unknown option "${rawName}" for "${commandPath}".`);
    }
    positional.push(token);
  }

  const [minPos, maxPos] = spec.positionalRange;
  if (positional.length < minPos || positional.length > maxPos) {
    syntax(
      `Invalid argument count for "${commandPath}" (expected ${minPos === maxPos ? String(minPos) : `${String(minPos)}..${String(maxPos)}`}, got ${String(positional.length)}).\nUsage: ${spec.usage}`,
    );
  }

  // Command-specific syntax validations
  if (options.expect !== undefined && options.replace === true) {
    syntax("Options --expect and --replace are mutually exclusive.");
  }
  if (typeof options.expect === "string") {
    exactCid(options.expect, true);
  }
  if (typeof options["expected-head"] === "string") {
    exactCid(options["expected-head"], true);
  }
  if (commandPath === "fs cat") {
    if (typeof options.offset === "string") {
      parseNonNegativeInt(options.offset, "--offset");
    }
    if (typeof options.bytes === "string") {
      parseNonNegativeInt(options.bytes, "--bytes", FS_CAT_MAX_BYTES);
    }
  }
  if (commandPath === "config get" || commandPath === "config unset") {
    configKey(positional[0]!);
  }
  if (commandPath === "config set") {
    const key = configKey(positional[0]!);
    parseValue(key, positional[1]!, true);
  }

  return {
    flags,
    path: commandPath,
    positional,
    ...(spec.acceptsPassthroughArgs ? { passthrough } : {}),
    options,
    help: false,
    version: false,
  };
}
