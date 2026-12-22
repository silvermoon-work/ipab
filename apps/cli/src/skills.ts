import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CID } from "multiformats/cid";
import { relativePath } from "./space.js";
import { CaseCollisionTracker } from "./space-path.js";
import { swarmUrl } from "./config.js";
import type { AgentInfo } from "skills";
import { HostError, message, object } from "./errors.js";
import { protectedPath } from "./identity.js";
import { redactText } from "./redaction.js";
import type { DaemonSyncSummary } from "./daemon-ui.js";
import { nodeError, scaffoldFiles } from "./authoring.js";
import { resolveNpxCommand } from "./path-tools.js";
import type { bundledSkillSource } from "./skill-source.js";
import { getBundle, readBundleFiles } from "./get.js";
import {
  privateDirectory,
  readPrivate,
  withPrivateLock,
  writePrivate,
} from "./swarm-files.js";
import {
  swarmHeader,
  swarmSkills,
  swarmTypeSkills,
  syncSwarmRegistry,
  syncSwarmTemplates,
  syncSwarmTypeSkills,
  type SharedSkill,
  type SwarmContext,
  type TypeSkillAssociation,
} from "./swarm.js";

export const skillsInstaller = "skills@1.9.1";
export const bundledSkillOrigin = "bundled:ipab";
type Fingerprint = Record<string, string>;
interface Installation extends Omit<SharedSkill, "description"> {
  swarm: string;
  path: string;
  agents: string[];
  files: Fingerprint;
  pending?: { before: Fingerprint | null; expected: Fingerprint };
  retentions?: { store: string; roots: string[] }[];
}
interface Ledger {
  v: 1;
  installations: Record<string, Installation>;
}
const ledgerBytes = 64 * 1024 * 1024;
const INSTALLER_STDERR_LIMIT = 1000;
const BASIC_AUTH_PATTERN =
  /\b(Basic\s+)(?!\[REDACTED\])[A-Za-z0-9+/=._~:-]{4,}/gi;
const NPM_AUTH_PATTERN =
  /((?:^|[\s,:;])_auth(?:Token)?\s*=\s*)(?!\[REDACTED\])[^\s,;"'&}#]+/gi;
const EXTRA_CREDENTIAL_KEY_NAME =
  "(?:[A-Za-z0-9_.-]*(?:secret|token|password|passwd|passphrase|credentials?|cookie)|[A-Za-z0-9_.-]*(?:api|access|secret|private|signing|auth|client|master|encryption)[_-]?key|proxy[_-]?authorization)";
const EXTRA_JSON_CREDENTIAL_KV_PATTERN = new RegExp(
  `("${EXTRA_CREDENTIAL_KEY_NAME}"\\s*:\\s*")(?!(?:(?:Bearer|Basic)\\s+)?\\[(?:REDACTED|redacted)\\])((?:\\\\.|[^"\\\\])+)(")`,
  "gi",
);
const EXTRA_CREDENTIAL_KV_PATTERN = new RegExp(
  `((?:(?<![A-Za-z0-9_.-])|--?)${EXTRA_CREDENTIAL_KEY_NAME}\\s*[:=]\\s*)(?!(?:Bearer|Basic)\\s+)(?!"\\[(?:REDACTED|redacted)\\]")(?:'(?!\\[(?:REDACTED|redacted)\\])(?:\\\\.|[^'\\\\])*'|"(?!\\[(?:REDACTED|redacted)\\])(?:\\\\.|[^"\\\\])*"|(?!\\[(?:REDACTED|redacted)\\])[^\\s,;"'&}#]+)`,
  "gi",
);
const CLI_FLAG_CREDENTIAL_PATTERN =
  /((?<![A-Za-z0-9_.-])--[A-Za-z0-9_-]*(?:secret|token|password|passwd|passphrase|credentials?|api[_-]?key)\s+)(?!-)(?!\[(?:REDACTED|redacted)\])(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^\s"'&}#]+)/gi;
const URL_PARAM_SEGMENT_PATTERN = /([?&#;])([^?&#;\s"'<>]+)=([^&#;\s"'<>]*)/g;
const SENSITIVE_URL_PARAM_KEY_PATTERN =
  /(?:^|[_.\s-])(?:secret|token|password|passwd|pass|passphrase|credentials?|cookie|auth|key|sig(?:nature)?|jwt|bearer|sas)(?:$|[_.\s-])|(?:secret|token|password|passwd|passphrase|credentials?|cookie|auth|key|signature|jwt)$/i;
const KNOWN_TOKEN_PREFIX_PATTERN =
  /\b(?:npm_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g;

function decodeParamKey(rawKey: string): string {
  let current = rawKey.replace(/\+/g, " ");
  for (let pass = 0; pass < 2; pass++) {
    const decoded = current.replace(
      /%([0-9a-fA-F]{2})/g,
      (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

function redactUrlParams(text: string): string {
  return text.replace(
    URL_PARAM_SEGMENT_PATTERN,
    (full, delim: string, rawKey: string, rawValue: string) => {
      if (!rawValue) return full;
      const decodedKey = decodeParamKey(rawKey);
      return SENSITIVE_URL_PARAM_KEY_PATTERN.test(decodedKey)
        ? `${delim}${rawKey}=[REDACTED]`
        : full;
    },
  );
}

function stripControlCharacters(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x1b) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < text.length) {
          const byte = text.charCodeAt(i);
          if (byte >= 0x40 && byte <= 0x7e) break;
          i++;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < text.length) {
          const byte = text.charCodeAt(i);
          if (byte === 0x07) break;
          if (byte === 0x1b && text.charCodeAt(i + 1) === 0x5c) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (next >= 0x40 && next <= 0x5f) i++;
      continue;
    }
    if (code === 0x9b) {
      i++;
      while (i < text.length) {
        const byte = text.charCodeAt(i);
        if (byte >= 0x40 && byte <= 0x7e) break;
        i++;
      }
      continue;
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    out += text[i]!;
  }
  return out.replace(/\s+/g, " ").trim();
}

export function sanitizeInstallerStderr(
  stderr: string,
  maxChars = INSTALLER_STDERR_LIMIT,
): string {
  const cleaned = stripControlCharacters(stderr);
  if (!cleaned) return "";
  const preRedacted = redactUrlParams(
    cleaned.replace(BASIC_AUTH_PATTERN, "$1[REDACTED]"),
  );
  const redacted = redactText(preRedacted, [], {
    placeholder: "[REDACTED]",
    redactLongLines: false,
  })
    .replace(EXTRA_JSON_CREDENTIAL_KV_PATTERN, "$1[REDACTED]$3")
    .replace(EXTRA_CREDENTIAL_KV_PATTERN, "$1[REDACTED]")
    .replace(CLI_FLAG_CREDENTIAL_PATTERN, "$1[REDACTED]")
    .replace(NPM_AUTH_PATTERN, "$1[REDACTED]")
    .replace(KNOWN_TOKEN_PREFIX_PATTERN, "[REDACTED]");
  return redacted.length > maxChars
    ? redacted.slice(-maxChars).trimStart()
    : redacted;
}

export interface InstallerOutcomeInput {
  readonly installed: {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
  };
  readonly identity: string;
  readonly expectedPathKey: string;
  readonly expectedAgentName: string;
  readonly expectedFiles: Fingerprint;
  readonly readFingerprint: () => Promise<Fingerprint | null>;
}

export async function verifyInstallerOutcome(
  input: InstallerOutcomeInput,
): Promise<Fingerprint> {
  const { installed } = input;
  if (installed.code === 130 || installed.code === 143) {
    throw new HostError(
      "Skill sync interrupted; pending attribution and source content were preserved. Retry the same sync.",
      installed.code,
      "ABORTED",
    );
  }
  if (installed.code !== 0) {
    const detail = sanitizeInstallerStderr(installed.stderr);
    const suffix = detail ? ` ${detail}` : "";
    throw new HostError(
      `Official installer failed (exit ${installed.code}). Pending attribution preserved; retry the same sync.${suffix}`,
    );
  }
  let receipts: unknown;
  try {
    receipts = JSON.parse(installed.stdout);
  } catch {
    throw new HostError(
      "Official installer returned an invalid receipt (malformed JSON); pending attribution preserved; retry the same sync.",
    );
  }
  if (!Array.isArray(receipts) || receipts.length !== 1) {
    throw new HostError(
      "Official installer returned an invalid receipt; pending attribution preserved; retry the same sync.",
    );
  }
  let receipt: Record<string, unknown>;
  try {
    receipt = object(receipts[0], "Official installer receipt");
  } catch {
    throw new HostError(
      "Official installer returned an invalid receipt; pending attribution preserved; retry the same sync.",
    );
  }
  if (
    receipt.status !== "installed" ||
    receipt.name !== input.identity ||
    typeof receipt.path !== "string" ||
    !isAbsolute(receipt.path) ||
    pathKey(receipt.path) !== input.expectedPathKey ||
    !Array.isArray(receipt.agents) ||
    !receipt.agents.includes(input.expectedAgentName)
  ) {
    const detail = sanitizeInstallerStderr(installed.stderr);
    const suffix = detail ? ` ${detail}` : "";
    throw new HostError(
      `Official installer did not confirm the expected installation (exit ${installed.code}). Pending attribution preserved; retry the same sync.${suffix}`,
    );
  }
  const actual = await input.readFingerprint();
  if (!actual || !equal(actual, input.expectedFiles)) {
    const detail = sanitizeInstallerStderr(installed.stderr);
    const suffix = detail ? ` ${detail}` : "";
    throw new HostError(
      `Official installer did not produce the expected Skill files (exit ${installed.code}). Pending attribution preserved; retry the same sync.${suffix}`,
    );
  }
  return actual;
}
async function saveLedger(directory: string, ledger: Ledger): Promise<void> {
  if (Buffer.byteLength(JSON.stringify(ledger)) > ledgerBytes)
    throw new HostError(
      "Skills attribution exceeds its 64 MiB limit; preserve the existing ledger and installations.",
    );
  await writePrivate(directory, "installations.json", ledger);
}
export interface SkillsPort {
  home: string;
  catalog: () => Promise<{
    supported: readonly AgentInfo[];
    detected: readonly AgentInfo[];
  }>;
  install: (
    source: string,
    identity: string,
    agent: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
}
export function requireSkillsNode(version = process.versions.node): void {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 20))
    throw new HostError(
      "Skills operations require Node >=22.20.0, the minimum supported IPAB runtime, for the pinned official skills@1.9.1 installer.",
    );
}
async function npxCommand(): Promise<{ command: string; prefix: string[] }> {
  // Avoid cmd.exe interpolation of local paths; use npm's actual npx entry.
  return resolveNpxCommand({ inspect: lstat });
}
function resolveSkillsHome(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.HOME || env.USERPROFILE;
  return value ? resolve(value) : homedir();
}
export function officialSkillsPortFor(
  env: NodeJS.ProcessEnv = process.env,
): SkillsPort {
  const home = resolveSkillsHome(env);
  return home === officialSkillsPort.home
    ? officialSkillsPort
    : { ...officialSkillsPort, home };
}
export const officialSkillsPort: SkillsPort = {
  get home() {
    return resolveSkillsHome(process.env);
  },
  async catalog() {
    requireSkillsNode();
    const api = await import("skills");
    return {
      supported: api.getSupportedAgents(),
      detected: (await api.detectAgents({ cwd: process.cwd() })).agents,
    };
  },
  async install(source, identity, agent, env) {
    requireSkillsNode();
    const { command, prefix } = await npxCommand();
    return new Promise((accept, reject) => {
      const child = spawn(
        command,
        [
          ...prefix,
          "--yes",
          "--package",
          skillsInstaller,
          "skills",
          "add",
          source,
          "--global",
          "--agent",
          agent,
          "--skill",
          identity,
          "--copy",
          "--yes",
          "--json",
        ],
        {
          shell: false,
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          windowsHide: true,
          detached: process.platform !== "win32",
          env: {
            ...env,
            DISABLE_TELEMETRY: "1",
            DO_NOT_TRACK: "1",
            npm_config_ignore_scripts: "true",
            NPM_CONFIG_IGNORE_SCRIPTS: "true",
            npm_config_audit: "false",
            NPM_CONFIG_AUDIT: "false",
            npm_config_fund: "false",
            NPM_CONFIG_FUND: "false",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      let excessive = false;
      let interrupted = 0;
      let failure: Error | undefined;
      let stopping: Promise<void> | undefined;
      const stop = () => {
        if (!child.pid || stopping) return;
        const pid = child.pid;
        stopping = (async () => {
          if (process.platform === "win32") {
            try {
              await promisify(execFile)(
                join(
                  process.env.SystemRoot ?? "C:\\Windows",
                  "System32",
                  "taskkill.exe",
                ),
                ["/PID", String(pid), "/T", "/F"],
                { windowsHide: true },
              );
            } catch (cause) {
              if (child.exitCode === null && child.signalCode === null)
                throw cause;
            }
          } else {
            try {
              process.kill(-pid, "SIGKILL");
            } catch (cause) {
              if (!nodeError(cause, "ESRCH")) throw cause;
            }
          }
        })();
        void stopping.catch((cause: unknown) => {
          failure =
            cause instanceof Error
              ? cause
              : new Error("Cannot stop Skills installer process tree.", {
                  cause,
                });
        });
      };
      const fail = (cause: unknown) => {
        failure ??=
          cause instanceof Error
            ? cause
            : new Error("Skills installer failed.", { cause });
        stop();
      };
      const interrupt = () => {
        interrupted = 130;
        stop();
      };
      const terminate = () => {
        interrupted = 143;
        stop();
      };
      const cleanup = () => {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
      const collect = (chunk: Buffer, error: boolean) => {
        if (stdout.length + stderr.length + chunk.length > 1024 * 1024) {
          excessive = true;
          stop();
        } else if (error) stderr += chunk.toString();
        else stdout += chunk.toString();
      };
      child.stdout.on("data", (chunk: Buffer) => {
        collect(chunk, false);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        collect(chunk, true);
      });
      child.stdout.once("error", fail);
      child.stderr.once("error", fail);
      child.once("error", fail);
      child.once("close", (code) => {
        cleanup();
        void (async () => {
          await stopping;
          if (failure) throw failure;
          if (excessive)
            throw new HostError(
              "Skills installer output exceeded its limit; pending attribution was preserved.",
            );
          accept({ code: interrupted || (code ?? 1), stdout, stderr });
        })().catch(reject);
      });
    });
  },
};
function pathKey(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}
async function safeAncestors(path: string): Promise<void> {
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new HostError(
          `Protected Skill path crosses a symlink, junction or file: ${current}`,
        );
    } catch (cause) {
      if (!nodeError(cause, "ENOENT")) throw cause;
    }
    if (current === dirname(current)) return;
  }
}
function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
export async function skillFingerprint(
  path: string,
): Promise<Fingerprint | null> {
  await safeAncestors(path);
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new HostError(
        `Protected Skill path is not a regular directory: ${path}`,
      );
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return null;
    throw cause;
  }
  const files = new Map<string, string>();
  let total = 0;
  const visit = async (
    directory: string,
    prefix: string,
    depth: number,
  ): Promise<void> => {
    if (depth > 64) throw new HostError("Installed Skill exceeds depth limit.");
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (files.size >= 4096)
        throw new HostError("Installed Skill exceeds file limit.");
      if (entry.isSymbolicLink())
        throw new HostError(
          `Protected Skill contains a symlink/junction: ${join(directory, entry.name)}`,
        );
      if (entry.isDirectory()) {
        files.set(`${name}/`, "directory");
        await visit(join(directory, entry.name), `${name}/`, depth + 1);
      } else if (entry.isFile()) {
        if (
          (await lstat(join(directory, entry.name))).size + total >
          64 * 1024 * 1024
        )
          throw new HostError("Installed Skill exceeds byte limit.");
        const data = await readFile(join(directory, entry.name));
        total += data.length;
        if (total > 64 * 1024 * 1024)
          throw new HostError("Installed Skill exceeds byte limit.");
        files.set(name, hash(data));
      } else
        throw new HostError(`Protected Skill contains a special file: ${name}`);
    }
  };
  await visit(path, "", 0);
  return Object.fromEntries(files);
}
function equal(left: Fingerprint | null, right: Fingerprint | null): boolean {
  if (!left || !right) return left === right;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key] === right[key])
  );
}
// Version-specific prediction is only for interruption/conflict checks. The
// official installer alone writes agent destinations.
function filterExpectedInstallerFiles(files: Fingerprint): Fingerprint {
  const filtered: Fingerprint = { ...files };
  for (const path of Object.keys(filtered)) {
    const parts = path.replace(/\/$/, "").split("/");
    if (
      parts.some(
        (part, index) =>
          part === "metadata.json" ||
          ((index < parts.length - 1 || path.endsWith("/")) &&
            [".git", "__pycache__", "__pypackages__"].includes(part)),
      )
    )
      delete filtered[path];
  }
  return filtered;
}
async function expectedFiles(source: string): Promise<Fingerprint> {
  return filterExpectedInstallerFiles((await skillFingerprint(source))!);
}
export async function expectedFilesFromEntries(
  entries: ReadonlyMap<string, string | Uint8Array | AsyncIterable<Uint8Array>>,
): Promise<Fingerprint> {
  const seenPaths = new CaseCollisionTracker("scaffold path");
  const files = new Map<string, string>();
  let total = 0;
  for (const [rawPath, content] of entries) {
    const validated = relativePath(rawPath);
    const parts = validated.split("/");
    if (parts.length - 1 > 64) {
      throw new HostError("Installed Skill exceeds depth limit.");
    }
    for (let i = 1; i < parts.length; i++) {
      const dirRel = parts.slice(0, i).join("/");
      const dirKey = `${dirRel}/`;
      if (!files.has(dirKey)) {
        seenPaths.add(dirRel, "directory");
        if (files.size >= 4096) {
          throw new HostError("Installed Skill exceeds file limit.");
        }
        files.set(dirKey, "directory");
      }
    }
    seenPaths.add(validated, "file");
    if (files.size >= 4096) {
      throw new HostError("Installed Skill exceeds file limit.");
    }
    const hasher = createHash("sha256");
    if (typeof content === "string") {
      const bytes = Buffer.from(content, "utf8");
      total += bytes.length;
      if (total > 64 * 1024 * 1024) {
        throw new HostError("Installed Skill exceeds byte limit.");
      }
      hasher.update(bytes);
    } else if (content instanceof Uint8Array) {
      total += content.byteLength;
      if (total > 64 * 1024 * 1024) {
        throw new HostError("Installed Skill exceeds byte limit.");
      }
      hasher.update(content);
    } else {
      for await (const chunk of content) {
        total += chunk.byteLength;
        if (total > 64 * 1024 * 1024) {
          throw new HostError("Installed Skill exceeds byte limit.");
        }
        hasher.update(chunk);
      }
    }
    files.set(validated, hasher.digest("hex"));
  }
  return filterExpectedInstallerFiles(Object.fromEntries(files));
}
export async function readSkillsLedgerReadOnly(home: string): Promise<Ledger> {
  const directory = join(home, ".ipab", "skills");
  await safeAncestors(directory);
  for (const candidate of [join(home, ".ipab"), directory]) {
    try {
      await protectedPath(candidate, true);
    } catch (cause) {
      if (!nodeError(cause, "ENOENT")) throw cause;
    }
  }
  return parseSkillsLedger(
    await readPrivate<unknown>(
      directory,
      "installations.json",
      [],
      ledgerBytes,
    ),
  );
}
function recoverable(
  files: Fingerprint | null,
  installation: Installation,
): boolean {
  const pending = installation.pending;
  return Boolean(
    pending &&
    (!files ||
      Object.entries(files).every(
        ([path, value]) =>
          value === pending.expected[path] || value === pending.before?.[path],
      )),
  );
}
function targetPath(agent: AgentInfo, identity: string, home: string): string {
  // Pinned v1.9.1 API exposes declared directories; these two universal agents
  // explicitly opt out of global canonical reads in that exact installer.
  const canonical =
    agent.universal && !["antigravity", "antigravity-cli"].includes(agent.id);
  return join(
    canonical ? join(home, ".agents", "skills") : agent.globalSkillsDir!,
    identity,
  );
}
function locations(
  supported: readonly AgentInfo[],
  home: string,
  identity: string,
): string[] {
  return [
    ...new Map(
      [
        join(home, ".agents", "skills", identity),
        ...supported
          .filter((agent) => agent.globalSkillsDir)
          .flatMap((agent) => [
            join(agent.globalSkillsDir!, identity),
            targetPath(agent, identity, home),
          ]),
      ].map((path) => [pathKey(path), path]),
    ).values(),
  ];
}
function ledgerString(value: unknown, label: string, maximum = 4096): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > maximum ||
    [...value].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    throw new HostError(`Invalid ${label} in Skills attribution ledger.`);
  return value;
}
function ledgerStrings(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 4096)
    throw new HostError(`Invalid ${label} in Skills attribution ledger.`);
  const values = value.map((item: unknown) => ledgerString(item, label));
  if (new Set(values).size !== values.length)
    throw new HostError(`Duplicate ${label} in Skills attribution ledger.`);
  return values;
}
function ledgerCid(value: unknown): string {
  const cid = ledgerString(value, "payload CID", 128);
  try {
    CID.parse(cid);
  } catch {
    throw new HostError("Invalid payload CID in Skills attribution ledger.");
  }
  return cid;
}
function ledgerFingerprint(value: unknown, label: string): Fingerprint {
  const data = object(value, label);
  if (Object.keys(data).length > 4096)
    throw new HostError(`Oversized ${label}.`);
  const entries = Object.entries(data).map(
    ([path, digest]): [string, string] => {
      relativePath(path.endsWith("/") ? path.slice(0, -1) : path);
      if (
        typeof digest !== "string" ||
        (path.endsWith("/")
          ? digest !== "directory"
          : !/^[a-f0-9]{64}$/u.test(digest))
      )
        throw new HostError(`Invalid ${label} entry "${path}".`);
      return [path, digest];
    },
  );
  const files = Object.fromEntries(entries);
  for (const [path] of entries) {
    const parts = path.replace(/\/$/u, "").split("/");
    for (let count = 1; count < parts.length; count++)
      if (files[`${parts.slice(0, count).join("/")}/`] !== "directory")
        throw new HostError(`Invalid ${label} parent directory.`);
  }
  return files;
}
export function parseSkillsLedger(value: unknown): Ledger {
  if (value === undefined) return { v: 1, installations: {} };
  const data = object(value, "Skills attribution ledger");
  if (data.v !== 1)
    throw new HostError(
      "Unsupported Skills attribution ledger; preserve it before recovery.",
    );
  const installations: Record<string, Installation> = {};
  for (const [key, value] of Object.entries(
    object(data.installations, "Skills installations"),
  )) {
    const item = object(value, "Skill installation");
    const path = ledgerString(item.path, "installation path");
    const identity = ledgerString(item.identity, "installation identity", 64);
    if (
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(identity) ||
      !isAbsolute(path) ||
      basename(path) !== identity ||
      key !== pathKey(path)
    )
      throw new HostError(
        "Invalid Skills attribution identity/path; refusing to overwrite installs.",
      );
    const installation: Installation = {
      swarm:
        item.swarm === bundledSkillOrigin
          ? bundledSkillOrigin
          : swarmUrl(ledgerString(item.swarm, "Swarm URL")),
      path,
      identity,
      name: relativePath(ledgerString(item.name, "shared Name", 256)),
      cid: ledgerCid(item.cid),
      agents: ledgerStrings(item.agents, "agent IDs"),
      files: ledgerFingerprint(item.files, "Installed Skill fingerprint"),
    };
    if (
      installation.agents.some(
        (agent) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(agent),
      )
    )
      throw new HostError("Invalid agent ID in Skills attribution ledger.");
    if (item.pending !== undefined) {
      const pending = object(item.pending, "Pending Skill installation");
      installation.pending = {
        before:
          pending.before === null
            ? null
            : ledgerFingerprint(pending.before, "Previous Skill fingerprint"),
        expected: ledgerFingerprint(
          pending.expected,
          "Expected Skill fingerprint",
        ),
      };
      if (
        !/^[a-f0-9]{64}$/u.test(installation.pending.expected["SKILL.md"] ?? "")
      )
        throw new HostError(
          "Expected Skill fingerprint requires a regular root SKILL.md.",
        );
    } else if (!/^[a-f0-9]{64}$/u.test(installation.files["SKILL.md"] ?? ""))
      throw new HostError(
        "Installed Skill fingerprint requires a regular root SKILL.md.",
      );
    if (item.retentions !== undefined) {
      if (!Array.isArray(item.retentions))
        throw new HostError("Invalid Skill Store retentions.");
      const stores = new Set<string>();
      installation.retentions = item.retentions.map((value: unknown) => {
        const receipt = object(value, "Skill Store retention");
        const store = ledgerString(receipt.store, "Store identity", 64);
        if (!/^[a-f0-9]{64}$/u.test(store) || stores.has(store))
          throw new HostError("Invalid or duplicate Skill Store identity.");
        stores.add(store);
        return {
          store,
          roots: ledgerStrings(receipt.roots, "retained roots").map(ledgerCid),
        };
      });
    }
    installations[key] = installation;
  }
  return { v: 1, installations };
}
export interface SkillDiscoveryAdapter {
  readonly discover: () => Promise<SharedSkill[]>;
  readonly expectedFiles?: (skill: SharedSkill) => Promise<Fingerprint>;
  readonly stageSkill?: (
    skill: SharedSkill,
    destination: string,
  ) => Promise<string>;
}
export interface SkillsOptions {
  sync: boolean;
  names: readonly string[];
  agents: readonly string[];
  overrideExisting: boolean;
  dryRun: boolean;
  yes: boolean;
  tty: boolean;
  confirm: (text: string) => Promise<boolean>;
  preview: (text: string) => void;
  discovery?: SkillDiscoveryAdapter;
}
export async function syncDaemonSkills(
  context: SwarmContext,
  swarm: string,
  port: SkillsPort = officialSkillsPortFor(context.env),
  refresh = true,
): Promise<number> {
  if (refresh) await swarmHeader(context, swarm, true, "local-first");
  context.forceRefresh = false;
  const result = await manageSkills(
    context,
    swarm,
    {
      sync: true,
      names: [],
      agents: [],
      overrideExisting: false,
      dryRun: false,
      yes: true,
      tty: false,
      confirm: () => Promise.resolve(false),
      preview: (text) => context.diagnostic?.(`[${swarm}] ${text}`),
    },
    port,
  );
  for (const entry of result.results)
    context.diagnostic?.(
      `[${swarm}] Skill ${entry.name} (${entry.agent}): ${entry.status}${entry.error ? `: ${entry.error}` : ""}`,
    );
  if (!result.ok)
    throw new HostError(
      "Skills synchronization failed; inspect conflicts and installer diagnostics above. Existing protected installations were preserved.",
    );
  return result.items.length;
}
export async function syncDaemonSwarm(
  context: SwarmContext,
  swarm: string,
  port: SkillsPort = officialSkillsPortFor(context.env),
  report?: (summary: DaemonSyncSummary) => void,
): Promise<DaemonSyncSummary> {
  const header = await swarmHeader(context, swarm, true, "local-first");
  context.forceRefresh = false;
  const headerInfo = header as Partial<{
    head?: { root?: string };
    stateCid?: string;
  }>;
  const summary: DaemonSyncSummary = {
    headCid: headerInfo.head?.root ?? null,
    stateCid: headerInfo.stateCid ?? null,
    skills: { status: "skipped", count: 0, error: null },
    typeSkills: { status: "skipped", count: 0, error: null },
    templates: { status: "skipped", count: 0, error: null },
    registry: { status: "skipped", count: 0, error: null },
  };
  const errors: string[] = [];
  for (const [label, task] of [
    ["skills", () => syncDaemonSkills(context, swarm, port, false)],
    ["typeSkills", () => syncSwarmTypeSkills(context, swarm, header)],
    ["templates", () => syncSwarmTemplates(context, swarm, header)],
    ["registry", () => syncSwarmRegistry(context, swarm, header)],
  ] as const) {
    try {
      const count = await task();
      summary[label] = {
        status: "ok",
        count: typeof count === "number" ? count : 0,
        error: null,
      };
    } catch (cause) {
      const detail = message(cause);
      context.diagnostic?.(`[${swarm}] ${label} sync failed: ${detail}`);
      summary[label] = { status: "error", count: 0, error: detail };
      errors.push(`${label}: ${detail}`);
    }
  }
  report?.(summary);
  if (errors.length)
    throw new HostError(`Swarm sync incomplete (${errors.join("; ")}).`);
  return summary;
}
function installRetention(path: string): string {
  return `skills-install:${hash(Buffer.from(pathKey(path)))}`;
}
function storeIdentity(context: SwarmContext): string {
  const configuration = context.store.configuration;
  return hash(
    Buffer.from(
      JSON.stringify([
        pathKey(configuration.dataDir),
        pathKey(
          configuration.coordinationDir ??
            join(configuration.dataDir, "retention"),
        ),
      ]),
    ),
  );
}
function recordRetention(
  installation: Installation,
  store: string,
  roots: readonly string[],
): void {
  installation.retentions = [
    ...(installation.retentions ?? []).filter(
      (receipt) => receipt.store !== store,
    ),
    { store, roots: [...new Set(roots)] },
  ];
}
export interface SkillStatus extends SharedSkill {
  status: string;
  agents: {
    id: string;
    path: string;
    status: string;
    previousCid?: string;
    changes?: { added: string[]; updated: string[]; removed: string[] };
  }[];
  problems: string[];
}
export interface SkillsResult {
  swarm: string;
  installer: string;
  agents: string[];
  dryRun: boolean;
  items: SkillStatus[];
  orphaned: (Installation & { status: "source removed" })[];
  results: {
    name: string;
    agent: string;
    status: string;
    path: string;
    error?: string;
  }[];
  ok: boolean;
}
export interface SkillsListResult extends SkillsResult {
  typeSkills: TypeSkillAssociation[];
}
export async function listSwarmSkills(
  context: SwarmContext,
  swarm: string,
  options: SkillsOptions,
  port: SkillsPort = officialSkillsPortFor(context.env),
  refresh?: { forceRefresh?: boolean },
): Promise<SkillsListResult> {
  const result = await manageSkills(context, swarm, options, port);
  const typeSkills = await swarmTypeSkills(context, swarm, {
    mode: "local-first",
    ...(refresh?.forceRefresh !== undefined
      ? { forceRefresh: refresh.forceRefresh }
      : {}),
  });
  return {
    swarm: result.swarm,
    installer: result.installer,
    agents: result.agents,
    dryRun: result.dryRun,
    items: result.items,
    typeSkills,
    orphaned: result.orphaned,
    results: result.results,
    ok: result.ok,
  };
}
export async function inspectBundledSkill(
  source: Awaited<ReturnType<typeof bundledSkillSource>>,
  port: SkillsPort,
) {
  const catalog = await port.catalog();
  const supported = catalog.supported.filter(
    (agent) => agent.globalSkillsDir !== null,
  );
  const agents = catalog.detected.filter((agent) =>
    supported.some((entry) => entry.id === agent.id),
  );
  if (!agents.length)
    return {
      status: "not-checked" as const,
      repairable: false,
      message:
        "No globally supported Agents detected for the bundled IPAB Skill.",
      guidance: "Install an Agent, then run ipab doctor --fix.",
    };
  const directory = join(port.home, ".ipab", "skills");
  await safeAncestors(directory);
  const ledger = parseSkillsLedger(
    await readPrivate<unknown>(
      directory,
      "installations.json",
      [],
      ledgerBytes,
    ),
  );
  const current = new Map<string, Fingerprint | null>();
  const problems: string[] = [];
  for (const saved of Object.values(ledger.installations))
    if (saved.identity === "ipab" && saved.swarm !== bundledSkillOrigin)
      problems.push(
        `IPAB Skill belongs to ${saved.swarm}; use skills sync for that source.`,
      );
  for (const path of locations(supported, port.home, "ipab")) {
    const files = await skillFingerprint(path);
    current.set(pathKey(path), files);
    const saved = ledger.installations[pathKey(path)];
    if (
      files &&
      (!saved || (!equal(files, saved.files) && !recoverable(files, saved)))
    )
      problems.push(`Custom or locally edited IPAB Skill: ${path}`);
  }
  const targets = agents.map((agent) => {
    const path = targetPath(agent, "ipab", port.home);
    const saved = ledger.installations[pathKey(path)];
    return {
      path,
      id: agent.id,
      current: Boolean(
        current.get(pathKey(path)) &&
        saved?.cid === source.cid &&
        saved.agents.includes(agent.id) &&
        !saved.pending,
      ),
    };
  });
  const description = targets
    .map((target) => `${target.id} (${target.path})`)
    .join(", ");
  return {
    status: problems.length
      ? ("invalid" as const)
      : targets.every((target) => target.current)
        ? ("ok" as const)
        : ("missing" as const),
    repairable: !problems.length && targets.some((target) => !target.current),
    message: `Bundled IPAB Skill ${source.cid}, installer ${skillsInstaller}: ${description}.${problems.length ? ` ${problems.join(" ")}` : ""}`,
    guidance: problems.length
      ? "Preserve the existing installation; resolve its ownership or local edits before retrying. --yes never overrides conflicts."
      : targets.every((target) => target.current)
        ? ""
        : "Run ipab doctor --fix to install/update the CLI-bundled Skill globally for these Agents (no Swarm required; hooks/scripts are not executed).",
  };
}
export interface PlanSkillsInput {
  readonly swarm: string;
  readonly discovered: readonly SharedSkill[];
  readonly agents: readonly AgentInfo[];
  readonly supported: readonly AgentInfo[];
  readonly ids: readonly string[];
  readonly home: string;
  readonly ledger: Ledger;
  readonly options: Pick<
    SkillsOptions,
    "sync" | "names" | "overrideExisting" | "dryRun"
  >;
  readonly expectedFilesFor?: (skill: SharedSkill) => Promise<Fingerprint>;
}

export interface PlannedSkillsState {
  readonly result: SkillsResult;
  readonly selected: readonly SkillStatus[];
  readonly changes: readonly string[];
  readonly snapshots: Map<string, Fingerprint | null>;
  readonly previewText: string;
}

export async function planSkillsStatus(
  input: PlanSkillsInput,
): Promise<PlannedSkillsState> {
  const { swarm, discovered, agents, supported, ids, home, ledger, options } =
    input;
  const items: SkillStatus[] = [];
  const snapshots = new Map<string, Fingerprint | null>();
  for (const skill of discovered) {
    const problems: string[] = [];
    const targets = new Set(
      agents.map((agent) => pathKey(targetPath(agent, skill.identity, home))),
    );
    const canOverride = (path: string) =>
      options.sync && options.overrideExisting && targets.has(pathKey(path));
    for (const saved of Object.values(ledger.installations).filter(
      (entry) => entry.identity === skill.identity,
    ))
      if (saved.swarm !== swarm || saved.name !== skill.name)
        problems.push(
          `Cross-source collision with ${saved.swarm} / ${saved.name} at ${saved.path}`,
        );
    const paths = [
      ...new Set([
        ...locations(supported, home, skill.identity),
        ...Object.values(ledger.installations)
          .filter((entry) => entry.identity === skill.identity)
          .map((entry) => entry.path),
      ]),
    ];
    const current = new Map<string, Fingerprint | null>();
    for (const path of paths) {
      try {
        const files = await skillFingerprint(path);
        current.set(pathKey(path), files);
        snapshots.set(pathKey(path), files);
        const saved = ledger.installations[pathKey(path)];
        if (files && !saved && !canOverride(path))
          problems.push(`Non-IPAB-managed installation: ${path}`);
        if (
          saved &&
          files &&
          !canOverride(path) &&
          !equal(files, saved.files) &&
          !recoverable(files, saved)
        )
          problems.push(`Local edits or removed managed installation: ${path}`);
      } catch (cause) {
        problems.push(message(cause));
      }
    }
    const statuses = agents.map((agent) => {
      const path = targetPath(agent, skill.identity, home);
      const saved = ledger.installations[pathKey(path)];
      const files = current.get(pathKey(path)) ?? null;
      return {
        id: agent.id,
        path,
        ...(saved ? { previousCid: saved.cid } : {}),
        status: !files
          ? "not installed"
          : canOverride(path) &&
              (!saved ||
                (!equal(files, saved.files) && !recoverable(files, saved)))
            ? "overwrite"
            : saved?.pending
              ? "pending"
              : saved?.cid === skill.cid && saved.agents.includes(agent.id)
                ? "current"
                : "update",
      };
    });
    const own = Object.values(ledger.installations).filter(
      (entry) =>
        entry.swarm === swarm &&
        entry.name === skill.name &&
        current.get(pathKey(entry.path)) !== null,
    );
    items.push({
      ...skill,
      agents: statuses,
      problems,
      status: problems.length
        ? "conflict / local edits"
        : statuses.length
          ? statuses.every((agent) => agent.status === "current")
            ? "current"
            : statuses.some(
                  (agent) =>
                    agent.status === "update" ||
                    agent.status === "pending" ||
                    agent.status === "overwrite",
                )
              ? "update"
              : "not installed"
          : own.length
            ? own.every((entry) => entry.cid === skill.cid && !entry.pending)
              ? "current"
              : "update"
            : "not installed",
    });
  }
  const result: SkillsResult = {
    swarm,
    installer: skillsInstaller,
    agents: [...ids],
    dryRun: options.dryRun,
    items,
    orphaned: Object.values(ledger.installations)
      .filter(
        (entry) =>
          entry.swarm === swarm &&
          !discovered.some(
            (skill) =>
              skill.name === entry.name && skill.identity === entry.identity,
          ),
      )
      .map((installation) => ({
        ...installation,
        status: "source removed",
      })),
    results: [],
    ok: true,
  };
  if (!options.sync) {
    return {
      result,
      selected: [],
      changes: [],
      snapshots,
      previewText: "",
    };
  }
  const selected = items.filter(
    (skill) =>
      !options.names.length ||
      options.names.includes(skill.name) ||
      options.names.includes(skill.identity),
  );
  for (const skill of selected) {
    let cachedAfter: Fingerprint | undefined;
    for (const agent of skill.agents) {
      if (agent.status === "current" || skill.problems.length) continue;
      const before = (await skillFingerprint(agent.path)) ?? {};
      if (!cachedAfter && input.expectedFilesFor) {
        cachedAfter = await input.expectedFilesFor(skill);
      }
      const after = cachedAfter ?? {};
      agent.changes = {
        added: Object.keys(after).filter(
          (path) => !Object.hasOwn(before, path),
        ),
        updated: Object.keys(after).filter(
          (path) => Object.hasOwn(before, path) && before[path] !== after[path],
        ),
        removed: Object.keys(before).filter(
          (path) => !Object.hasOwn(after, path),
        ),
      };
    }
  }
  const changes = selected.flatMap((skill) =>
    skill.agents
      .filter((agent) => agent.status !== "current")
      .map(
        (agent) =>
          `${skill.name} ${agent.previousCid ?? "(none)"} → ${skill.cid}: ${agent.status} → ${agent.id} (${agent.path})${agent.changes ? `\n  add: ${agent.changes.added.join(", ") || "(none)"}; change: ${agent.changes.updated.join(", ") || "(none)"}; remove: ${agent.changes.removed.join(", ") || "(none)"}` : ""}`,
      ),
  );
  const previewText = [
    `Source ${swarm === bundledSkillOrigin ? "CLI" : "Swarm"}: ${swarm}`,
    `Official installer: npx --yes --package ${skillsInstaller} skills add LOCAL --global --copy --yes --json`,
    `Agents: ${ids.join(", ")}`,
    ...changes,
    ...selected.flatMap((skill) =>
      skill.problems.map((problem) => `CONFLICT ${skill.name}: ${problem}`),
    ),
    "Downloaded Skill hooks/scripts are not executed. The authorized third-party installer runs with your permissions; IPAB is not a sandbox.",
  ].join("\n");
  if (selected.some((skill) => skill.problems.length)) {
    result.ok = false;
  }
  return {
    result,
    selected,
    changes,
    snapshots,
    previewText,
  };
}

export async function planSwarmSkillsReadOnly(params: {
  readonly swarm: string;
  readonly discovered: readonly SharedSkill[];
  readonly options: Pick<
    SkillsOptions,
    "sync" | "names" | "agents" | "overrideExisting" | "dryRun"
  >;
  readonly env?: NodeJS.ProcessEnv;
  readonly port?: SkillsPort;
  readonly expectedFilesFor?: (skill: SharedSkill) => Promise<Fingerprint>;
}): Promise<PlannedSkillsState> {
  const port = params.port ?? officialSkillsPortFor(params.env);
  const catalog = await port.catalog();
  const supported = catalog.supported.filter(
    (agent) => agent.globalSkillsDir !== null,
  );
  const ids = [
    ...new Set(
      params.options.agents.length ? params.options.agents : ["universal"],
    ),
  ];
  const agents = ids.map((id) => {
    const agent = supported.find((entry) => entry.id === id);
    if (!agent)
      throw new HostError(
        `Agent "${id}" is not globally supported by ${skillsInstaller}.`,
      );
    return agent;
  });
  const ledger = await readSkillsLedgerReadOnly(port.home);
  return planSkillsStatus({
    swarm: params.swarm,
    discovered: params.discovered,
    agents,
    supported,
    ids,
    home: port.home,
    ledger,
    options: params.options,
    ...(params.expectedFilesFor
      ? { expectedFilesFor: params.expectedFilesFor }
      : {}),
  });
}

export async function manageSkills(
  context:
    | SwarmContext
    | {
        env: NodeJS.ProcessEnv;
        bundledSkill: Awaited<ReturnType<typeof bundledSkillSource>>;
      },
  swarm: string,
  options: SkillsOptions,
  port: SkillsPort = officialSkillsPortFor(context.env),
): Promise<SkillsResult> {
  const catalog = await port.catalog();
  const supported = catalog.supported.filter(
    (agent) => agent.globalSkillsDir !== null,
  );
  const ids = [
    ...new Set(options.agents.length ? options.agents : ["universal"]),
  ];
  const agents = ids.map((id) => {
    const agent = supported.find((agent) => agent.id === id);
    if (!agent)
      throw new HostError(
        `Agent "${id}" is not globally supported by ${skillsInstaller}.`,
      );
    return agent;
  });

  // Read-only listing and dry-run previews must never create HOME directories,
  // acquire mutating lock files, stage files on disk, or invoke the installer.
  if (!options.sync || options.dryRun) {
    const ledger = await readSkillsLedgerReadOnly(port.home);
    const owner = `skills-discovery:${hash(Buffer.from(swarm))}:${randomUUID()}`;
    try {
      const discovered = options.discovery
        ? await options.discovery.discover()
        : "bundledSkill" in context
          ? [
              {
                name: "ipab",
                identity: "ipab",
                cid: context.bundledSkill.cid,
                description: context.bundledSkill.description,
              },
            ]
          : await swarmSkills(context, swarm, options.names, owner);
      const planned = await planSkillsStatus({
        swarm,
        discovered,
        agents,
        supported,
        ids,
        home: port.home,
        ledger,
        options,
        ...(options.sync
          ? {
              expectedFilesFor: async (skill) =>
                options.discovery?.expectedFiles
                  ? options.discovery.expectedFiles(skill)
                  : "bundledSkill" in context
                    ? expectedFilesFromEntries(context.bundledSkill.files)
                    : expectedFilesFromEntries(
                        await readBundleFiles(context.store, skill.cid),
                      ),
            }
          : {}),
      });
      if (options.sync) {
        options.preview(planned.previewText);
      }
      return planned.result;
    } finally {
      if (!("bundledSkill" in context) && !options.discovery) {
        await context.store.recoverOwner(owner, []);
        await context.store.reconcile(owner, []);
      }
    }
  }

  const parent = await privateDirectory(port.home, ".ipab");
  const directory = await privateDirectory(parent, "skills");
  await safeAncestors(directory);
  return withPrivateLock(directory, async () => {
    const ledger = parseSkillsLedger(
      await readPrivate<unknown>(
        directory,
        "installations.json",
        [],
        ledgerBytes,
      ),
    );
    const currentStore =
      "bundledSkill" in context ? undefined : storeIdentity(context);
    const retainInstallation = async (installation: Installation) => {
      if ("bundledSkill" in context) return;
      const owner = installRetention(installation.path);
      await context.store.retain(owner, [installation.cid]);
      await context.store.confirmRetained(owner, [installation.cid]);
    };
    const commitInstallation = async (
      installation: Installation,
      files: Fingerprint,
    ) => {
      await retainInstallation(installation);
      installation.files = files;
      delete installation.pending;
      if (currentStore)
        recordRetention(installation, currentStore, [installation.cid]);
      await saveLedger(directory, ledger);
      if ("bundledSkill" in context) return;
      const owner = installRetention(installation.path);
      await context.store.recoverOwner(owner, [installation.cid]);
      await context.store.reconcile(owner, [installation.cid]);
    };
    const owner = `skills-discovery:${hash(Buffer.from(swarm))}:${randomUUID()}`;
    let staging: string | undefined;
    try {
      const discovered = options.discovery
        ? await options.discovery.discover()
        : "bundledSkill" in context
          ? [
              {
                name: "ipab",
                identity: "ipab",
                cid: context.bundledSkill.cid,
                description: context.bundledSkill.description,
              },
            ]
          : await swarmSkills(context, swarm, options.names, owner);
      staging = join(directory, `source-${randomUUID()}`);
      await mkdir(staging, { mode: 0o700 });
      const sources = new Map<string, string>();
      const stageSkill = async (skill: SharedSkill): Promise<string> => {
        const existingSource = sources.get(skill.identity);
        if (existingSource) return existingSource;
        const source = options.discovery?.stageSkill
          ? await options.discovery.stageSkill(
              skill,
              join(staging!, skill.identity),
            )
          : "bundledSkill" in context
            ? await scaffoldFiles(
                join(staging!, skill.identity),
                context.bundledSkill.files,
              )
            : await getBundle(
                context.store,
                skill.cid,
                join(staging!, skill.identity),
              );
        sources.set(skill.identity, source);
        return source;
      };
      const planned = await planSkillsStatus({
        swarm,
        discovered,
        agents,
        supported,
        ids,
        home: port.home,
        ledger,
        options,
        expectedFilesFor: async (skill) =>
          expectedFiles(await stageSkill(skill)),
      });
      const { result, selected, changes, snapshots, previewText } = planned;
      for (const skill of selected) {
        if (!sources.has(skill.identity)) {
          await stageSkill(skill);
        }
      }
      options.preview(previewText);
      if (!result.ok) {
        return result;
      }
      if (
        changes.length &&
        !options.yes &&
        (!options.tty ||
          !(await options.confirm(
            `Authorize ${skillsInstaller} and the changes above?`,
          )))
      )
        throw new HostError(
          "Skill sync requires --yes or interactive consent. Use --override-existing to authorize replacing existing Skills; source and link conflicts remain protected.",
        );
      for (const skill of selected) {
        const source = sources.get(skill.identity)!;
        const targets = new Set(
          skill.agents.map((agent) => pathKey(agent.path)),
        );
        const canOverride = (path: string) =>
          options.overrideExisting && targets.has(pathKey(path));
        for (const agent of skill.agents) {
          const key = pathKey(agent.path);
          try {
            await safeAncestors(agent.path);
            let before = await skillFingerprint(agent.path);
            const old = ledger.installations[key];
            if (
              canOverride(agent.path) &&
              !equal(before, snapshots.get(key) ?? null)
            )
              throw new HostError(
                `Installation changed since preview: ${agent.path}`,
              );
            if (agent.status === "current") {
              if (!old || !before || !equal(before, old.files))
                throw new HostError(
                  `Installation changed since preview: ${agent.path}`,
                );
              await commitInstallation(old, before);
              continue;
            }
            const expected = await expectedFiles(source);
            if (
              old?.pending &&
              equal(before, old.pending.expected) &&
              old.cid === skill.cid &&
              old.swarm === swarm &&
              old.name === skill.name
            ) {
              old.agents = [...new Set([...old.agents, agent.id])];
              await commitInstallation(old, before!);
              agent.status = "current";
              skill.status = skill.agents.every(
                (entry) => entry.status === "current",
              )
                ? "current"
                : "update";
              result.results.push({
                name: skill.name,
                agent: agent.id,
                status: "recovered",
                path: agent.path,
              });
              continue;
            }
            if (
              before &&
              ((!old && !canOverride(agent.path)) ||
                (old &&
                  (old.swarm !== swarm ||
                    old.name !== skill.name ||
                    (!canOverride(agent.path) &&
                      !equal(before, old.files) &&
                      !recoverable(before, old)))))
            )
              throw new HostError(
                `Installation changed since preview: ${agent.path}`,
              );
            // Recheck every alias/collateral location immediately before invoking
            // the overwriting installer, not merely before the consent prompt.
            for (const path of locations(
              supported,
              port.home,
              skill.identity,
            )) {
              const files = await skillFingerprint(path);
              const saved = ledger.installations[pathKey(path)];
              if (
                canOverride(path) &&
                !equal(files, snapshots.get(pathKey(path)) ?? null)
              )
                throw new HostError(
                  `Protected installation changed since preview: ${path}`,
                );
              if (
                files &&
                ((!saved && !canOverride(path)) ||
                  (saved &&
                    (saved.swarm !== swarm ||
                      saved.name !== skill.name ||
                      (!canOverride(path) &&
                        !equal(files, saved.files) &&
                        !recoverable(files, saved)))))
              )
                throw new HostError(
                  `Protected installation changed since preview: ${path}`,
                );
            }
            before = await skillFingerprint(agent.path);
            if (
              canOverride(agent.path) &&
              !equal(before, snapshots.get(key) ?? null)
            )
              throw new HostError(
                `Installation changed since preview: ${agent.path}`,
              );
            const pending: Installation = {
              name: skill.name,
              cid: skill.cid,
              identity: skill.identity,
              swarm,
              path: agent.path,
              agents: [...new Set([...(old?.agents ?? []), agent.id])],
              files: old?.files ?? {},
              pending: { before, expected },
              retentions: (old?.retentions ?? []).map((receipt) => ({
                store: receipt.store,
                roots: [...receipt.roots],
              })),
            };
            const previousRoots =
              pending.retentions?.find(
                (receipt) => receipt.store === currentStore,
              )?.roots ?? [];
            if (currentStore)
              recordRetention(pending, currentStore, [
                ...previousRoots,
                skill.cid,
              ]);
            ledger.installations[key] = pending;
            await retainInstallation(pending);
            await saveLedger(directory, ledger);
            const installed = await port.install(
              source,
              skill.identity,
              agent.id,
              context.env,
            );
            const actual = await verifyInstallerOutcome({
              installed,
              identity: skill.identity,
              expectedPathKey: key,
              expectedAgentName: supported.find(
                (entry) => entry.id === agent.id,
              )!.name,
              expectedFiles: expected,
              readFingerprint: () => skillFingerprint(agent.path),
            });
            await commitInstallation(pending, actual);
            snapshots.set(key, actual);
            agent.status = "current";
            skill.status = skill.agents.every(
              (entry) => entry.status === "current",
            )
              ? "current"
              : "update";
            result.results.push({
              name: skill.name,
              agent: agent.id,
              status: "installed",
              path: agent.path,
            });
          } catch (cause) {
            result.ok = false;
            agent.status = "failed";
            skill.status = skill.agents.some(
              (entry) => entry.status === "current",
            )
              ? "partial / failed"
              : "failed";
            result.results.push({
              name: skill.name,
              agent: agent.id,
              status: "failed",
              path: agent.path,
              error: message(cause),
            });
            if (cause instanceof HostError && cause.code === "ABORTED")
              return result;
          }
        }
      }
      return result;
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true });
      if (!("bundledSkill" in context) && !options.discovery) {
        await context.store.recoverOwner(owner, []);
        await context.store.reconcile(owner, []);
      }
    }
  });
}
