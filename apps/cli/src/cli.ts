import { createInterface } from "node:readline/promises";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { IpfsStore } from "@ipab/ipfs-store";
import stringWidth from "string-width";
import {
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  configKey,
  effectiveConfig,
  isLocalSwarm,
  parseValue,
  publicUrl,
  stateLocation,
  storeConfiguration,
  swarmUrl,
  visibleConfig,
  type ConfigKey,
  type GlobalOptions,
} from "./config.js";
import {
  getDefaultHubSwarmAlias,
  getHubSwarm,
  listHubSwarms,
  resolveHubSwarm,
  setDefaultHubSwarmAlias,
} from "./hub-store.js";
import { HostError, object, syntax } from "./host-error.js";
import {
  exactCid,
  swarmAlias,
  State,
  type Association,
  type RegisteredSwarm,
  type RunRecord,
} from "./state.js";
import type {
  inspectSwarmStatus,
  searchNames,
  swarmMembers,
  swarmTemplates,
  updateAccountProfile,
  updateSwarm,
  replicateSwarm,
  requestMembership,
  grantPivotAuthority,
  removeSwarmTemplate,
  removeSwarmSkill,
  swarmTypeSkills,
  SwarmContext,
} from "./swarm.js";
import type { manageSkills } from "./skills.js";
import type { templateOutputTree } from "./template-presentation.js";
import {
  formatNameReference,
  parseNameReference,
  formalName,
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
  resolveLocalPathIfPresent,
  resolveSwarmFromList,
  runPreparedApp,
  type CliClientHandle,
} from "./cli-daemon.js";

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
    if (process.stdin.isTTY)
      syntax(
        "Pipe Request JSON into swarm approve - --yes, or pass a Request file.",
      );
    return process.stdin;
  },
  async readSecret() {
    if (process.stdin.isTTY)
      syntax(
        "Pipe the API key through stdin; interactive echo is not permitted.",
      );
    process.stdin.setEncoding("utf8");
    return readSecretStream(process.stdin as AsyncIterable<string>);
  },
  async confirm(text, signal) {
    const reader = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      return /^(y|yes)$/i.test(
        (
          await reader.question(`${text} [y/N] `, signal ? { signal } : {})
        ).trim(),
      );
    } finally {
      reader.close();
    }
  },
};
const commands: Record<string, string> = {
  daemon: "daemon",
  "daemon ui": "daemon ui [--open]",
  "skills list": "skills list [--refresh | --no-refresh]",
  "skills show": "skills show SCHEMA_OR_CONTENT [--refresh | --no-refresh]",
  "skills set": "skills set SKILL [--global] [--type SCHEMA]... [--replace]",
  "skills remove": "skills remove [--global NAME] [--type SCHEMA]...",
  "skills sync":
    "skills sync [NAMES...] [--agent AGENT]... [--override-existing] [--dry-run] [--yes] [--refresh | --no-refresh]",
  doctor: "doctor [--fix [--yes]]",
  profile: "profile [--name NAME] [--description TEXT]",
  "swarm create": "swarm create [--service URL] [--resume OPERATION]",
  "swarm request": "swarm request URL_OR_ALIAS [--pivot] [--output FILE]",
  "swarm export": "swarm export --output FILE",
  "swarm approve": "swarm approve REQUEST_FILE [--pivot] [--again] --yes",
  "swarm pivot grant": "swarm pivot grant MEMBER_PUBLIC_KEY --yes",
  "swarm exclude": "swarm exclude MEMBER_PUBLIC_KEY --yes",
  "swarm resume": "swarm resume",
  "swarm profile": "swarm profile [--address MULTIADDR] [--pivot true|false]",
  "swarm status": "swarm status [--refresh | --no-refresh]",
  "swarm replicate": "swarm replicate [--pivot MEMBER]",
  "swarm members": "swarm members [--refresh | --no-refresh]",
  "swarm list": "swarm list",
  "swarm set": "swarm set ALIAS CONFIG_URL [--yes]",
  "swarm use": "swarm use URL_OR_ALIAS",
  "swarm remove": "swarm remove URL_OR_ALIAS",
  "swarm update": "swarm update [--name TEXT] [--description TEXT]",
  "swarm join":
    "swarm join HUB_URL --owner OWNER_PUBLIC_KEY [--swarm-id ID] [--name NAME] [--note TEXT] [--code JOIN_CODE] [--alias ALIAS]",
  "swarm connect":
    "swarm connect HUB_URL --owner OWNER_PUBLIC_KEY [--swarm-id ID] [--alias ALIAS]",
  "hub init": "hub init [--name NAME] [--dir DIR] [--max-history N]",
  "hub serve":
    "hub serve [--dir DIR] [--listen HOST:PORT] [--trust-proxy] [--join-code CODE] [--no-join-requests]",
  "hub ui":
    "hub ui [HUB_URL] [--hub-url URL] [--owner PUBKEY] [--swarm ALIAS] [--hub-dir DIR] [--port PORT] [--open] [--read-only]",
  "hub request list": "hub request list",
  "hub request review":
    "hub request review REQUEST_ID (--approve | --reject) [--permissions PERMS]",
  "hub member list": "hub member list",
  "hub member add": "hub member add PUBLIC_KEY [--permissions PERMS]",
  "hub member remove": "hub member remove PUBLIC_KEY",
  "hub authority update": "hub authority update HUB_PUBLIC_KEY...",
  publish: "publish NAME SOURCE [--expect OLD_CID]",
  get: "get REF [--raw] [--refresh | --no-refresh] [-o DIRECTORY]",
  search:
    "search QUERY [--all | --current] [--prefix PATH] [--kind all|bundle|dir|file] [--schema CID] [--limit N] [--offset N] [--refresh | --no-refresh]",
  "templates render": "templates render TEMPLATE NAME [DIR] [OPTIONS]",
  build: "build [SOURCE] [OPTIONS]",
  "bundle build": "bundle build SOURCE [OPTIONS]",
  "bundle inspect": "bundle inspect SOURCE",
  "bundle import": "bundle import SOURCE",
  exec: "exec [--log] [--refresh | --no-refresh] APP [APP_ARGS...]",
  open: "open [--log] [--raw] [--refresh | --no-refresh] CONTENT",
  mcp: "mcp",
  pin: "pin REF [--refresh | --no-refresh]",
  unpin: "unpin REF",
  "pin list": "pin list",
  "pin show": "pin show REF",
  "register list": "register list [--swarm URL_OR_ALIAS]",
  "register set":
    "register set SCHEMA APP [--swarm URL_OR_ALIAS]... [--replace]",
  "register remove": "register remove SCHEMA [--swarm URL_OR_ALIAS]...",
  "templates list": "templates list [--refresh | --no-refresh]",
  "templates show": "templates show NAME [--refresh | --no-refresh]",
  "templates set": "templates set NAME SOURCE [--expect OLD_TARGET_CID]",
  "templates remove": "templates remove NAME --expect OLD_TARGET_CID",
  "config get": "config get [KEY]",
  "config set":
    "config set KEY VALUE\n       ipab config set pointers.apiKey - < protected-key-file",
  "config reset": "config reset KEY",
  "store usage": "store usage",
  "store gc": "store gc",
  "fs ls": "fs ls [TARGET] [--all] [--recursive] [--refresh | --no-refresh]",
  "fs stat": "fs stat TARGET [--refresh | --no-refresh]",
  "fs cat":
    "fs cat TARGET [--offset N] [--limit N] [--raw] [--refresh | --no-refresh]",
  "fs set":
    "fs set PATH CID [--expect OLD_CID | --replace]\n       ipab fs set PATH --source SOURCE [--expect OLD_CID | --replace]",
  "fs rm": "fs rm PATH [--expect OLD_CID]",
  "history list": "history list [OPTIONS]",
  "history show": "history show RUN_ID",
  "history remove":
    "history remove RUN_ID... [--delete-output] [--yes]\n       ipab history remove FILTERS [--delete-output] [--yes]",
};
const groups: Record<string, string> = {
  skills: "Discover, associate, and synchronize Swarm Skills",
  swarm: "Create, authorize, select and manage personal swarms",
  hub: "Initialize, serve, and administer a self-hosted Swarm Hub",
  "hub request": "Inspect and review Hub join requests",
  "hub member": "List, add, update, and remove Hub Swarm members",
  "hub authority": "Update Owner-signed Hub authority keys",
  bundle: "Create, inspect and import content bundles",
  pin: "Retain an exact CID or follow a shared Swarm Name",
  register: "Associate content types with Apps",
  templates: "Inspect, render and manage Template Bundles",
  fs: "Bind raw CIDs in a Swarm UnixFS tree, without Artifact wrapping",
  config: "Manage local configuration",
  store: "Query local storage and collect unreferenced blocks",
  history: "View and remove execution history",
};
const commandHelp: Record<
  string,
  {
    summary: string;
    examples: string[];
    arguments?: string[];
    options?: string[];
    notes?: string[];
  }
> = {
  daemon: {
    summary: "Manage all registered private Swarm nodes in the foreground",
    examples: ["ipab daemon", "ipab daemon ui --open"],
    notes: [
      "Manages all registered Swarms independently and does not accept --swarm; ignores the saved default.",
      "Maintains membership and network topology: probes pivot candidates, refreshes approved profiles and retries with cooldown. Diagnostics go to stderr.",
      "Synchronizes the latest HEAD/State and automatically syncs Skills (to universal), Templates and Registry App Bundles for each activated Swarm on startup and every swarm.syncInterval seconds (default 60; IPAB_SWARM_SYNC_INTERVAL). Preserves local edits and other sources.",
      "Serves a read-only loopback status WebUI on 127.0.0.1 (automatic port by default; configurable via daemon.uiPort / IPAB_DAEMON_UI_PORT). Inspect or open it with `ipab daemon ui [--open]`.",
      "Normal operations reuse one background daemon on demand per state-dir, including local source binding. Help/version, doctor and stateless local authoring remain direct. No OS startup service is installed.",
      "Ctrl-C / TERM drains foreground operations and releases the device/state-dir lock; Kubo stays running. An existing background daemon already owns this lock.",
      "Role and relay candidate changes restart only the verified managed Kubo node.",
    ],
  },
  "daemon ui": {
    summary:
      "Show or open the running daemon's read-only loopback status WebUI",
    options: [
      "--open  Open the 127.0.0.1 status WebUI URL in the default browser.",
    ],
    examples: [
      "ipab daemon ui",
      "ipab daemon ui --open",
      "ipab --json daemon ui",
    ],
    notes: [
      "Ensures the local daemon is running for the selected state-dir, then shows or opens its protected loopback status WebUI.",
      "The WebUI binds strictly to 127.0.0.1, validates Host/Origin headers against DNS rebinding, and never exposes private keys, swarm.key or Kubo Bearer tokens.",
    ],
  },
  "templates list": {
    summary: "List templates under the selected Swarm Meta templatePath",
    options: [
      "--refresh / --no-refresh  Refresh HEAD now / allow a valid cached snapshot.",
    ],
    examples: [
      "ipab --swarm work templates list",
      "ipab --json templates list",
    ],
    notes: [
      "Uses only global --swarm (once, before the command), otherwise the saved default. No builtin or other Swarm fallback.",
    ],
  },
  "templates show": {
    summary: "Show one template, its exact targets and declared parameters",
    arguments: [
      "NAME  Safe relative template Name; nested names are supported.",
    ],
    options: [
      "--refresh / --no-refresh  Refresh HEAD now / allow a valid cached snapshot.",
    ],
    examples: ["ipab --swarm work templates show node"],
  },
  "templates set": {
    summary:
      "Publish one validated Template Bundle with exact Name conflict checks",
    arguments: [
      "NAME  Safe relative template Name.",
      "SOURCE  Exact Template CID, self-contained CAR or explicit manifest directory; no URI, build or hooks.",
    ],
    options: [
      "--expect OLD_TARGET_CID  Required to replace an occupied Name; use its exact target CID, including an Artifact wrapper.",
    ],
    examples: [
      "ipab --swarm work templates set team/node ./template.car",
      "ipab templates set node TEMPLATE_CID --expect OLD_TARGET_CID",
    ],
    notes: [
      "Publishes an ordinary Artifact and preserves publication history and content retention.",
    ],
  },
  "templates remove": {
    summary: "Remove only one template Name, without deleting content",
    arguments: ["NAME  Safe relative template Name."],
    options: [
      "--expect OLD_TARGET_CID  Required exact current Name target CID.",
    ],
    examples: [
      "ipab --swarm work templates remove team/node --expect OLD_TARGET_CID",
    ],
    notes: [
      "Missing Names are errors. Does not unpin, GC or delete content or history.",
    ],
  },
  "skills list": {
    summary:
      "List Global Skills (with local status) and Type Skills from one Swarm",
    options: [
      "--refresh / --no-refresh  Refresh HEAD now / reuse a valid verified snapshot.",
      "Global --json  Emit machine-readable global items, typeSkills, CIDs and status.",
    ],
    examples: ["ipab --swarm work skills list", "ipab --json skills list"],
    notes: [
      "Select one Swarm with global --swarm or swarm use; there is no --all.",
      "Reads <skillPath>/global/* and <skillPath>/types/*; missing subdirectories are treated as empty.",
      "Requires skillPath in the exact root State Bundle or legacy Meta type. No silent upgrades.",
    ],
  },
  "skills show": {
    summary: "Show the Skill associated with a Bundle type or content Bundle",
    arguments: [
      "SCHEMA_OR_CONTENT  Canonical schema CID, builtin: alias, content Bundle CID, Swarm URI, or local .car/Bundle directory.",
    ],
    options: [
      "--refresh / --no-refresh  Refresh HEAD now / reuse a valid verified snapshot.",
      "Global --json  Emit machine-readable Skill association details.",
    ],
    examples: [
      "ipab skills show SCHEMA_CID",
      "ipab skills show ipab://work/docs/spec",
      "ipab --json skills show ./document.car",
    ],
    notes: [
      "Swarm URIs use the URI's Swarm ahead of --swarm and the default Swarm.",
      "Content Bundle references automatically unwrap Artifacts and resolve their schema CID.",
      "Exits with code 1 (SKILL_NOT_FOUND) when no Skill is associated with the schema.",
    ],
  },
  "skills set": {
    summary: "Associate a Skill Bundle globally and/or with Bundle types",
    arguments: [
      "SKILL  Skill Bundle CID, Swarm URI, local .car file, or assembled Skill Bundle directory containing .bundle.yaml.",
    ],
    options: [
      "--global  Publish to <skillPath>/global/<skill-name> for global synchronization.",
      "--type SCHEMA  Repeatable target Bundle schema CID (writes <skillPath>/types/<schemaCid>).",
      "--replace  Overwrite existing targets that point to a different Skill CID.",
    ],
    examples: [
      "ipab skills set SKILL_CID --global",
      "ipab skills set ./skill.car --type SCHEMA_CID",
      "ipab skills set SKILL_CID --global --type SCHEMA_CID --replace",
    ],
    notes: [
      "Requires --global and/or at least one --type SCHEMA. All targets commit atomically in one HEAD CAS.",
      "Writes direct Skill Bundle CIDs. Occupied targets with a different CID fail with exit code 3 unless --replace is set.",
    ],
  },
  "skills remove": {
    summary: "Remove global and/or type Skill associations atomically",
    options: [
      "--global NAME  Remove <skillPath>/global/NAME (at most once).",
      "--type SCHEMA  Repeatable target Bundle schema CID to remove from <skillPath>/types/.",
    ],
    examples: [
      "ipab skills remove --global my-skill",
      "ipab skills remove --type SCHEMA_CID",
      "ipab skills remove --global my-skill --type SCHEMA_CID",
    ],
    notes: [
      "Requires --global NAME and/or at least one --type SCHEMA. All removals commit atomically in one HEAD CAS.",
      "If any target is missing, the entire batch fails with exit code 1 and nothing is modified.",
      "Does not delete underlying content blocks or locally installed Agent Skill files.",
    ],
  },
  "skills sync": {
    summary:
      "Install reviewed Global Swarm Skills using the pinned official npx installer",
    arguments: [
      "NAMES  Install identities, e.g. ipab code-review, or full shared Names such as ipab/skills/global/ipab. Resolved from one verified snapshot; omit for all Global Skills.",
    ],
    options: [
      "--agent AGENT  Repeatable globally supported agent ID; default is universal (~/.agents/skills).",
      "--override-existing  Replace non-IPAB-managed Skills and local edits at selected targets.",
      "--dry-run  Preview without invoking npx or changing installed Skills.",
      "--yes  Skip IPAB consent only; does not imply --override-existing.",
      "--refresh / --no-refresh  Refresh HEAD now / reuse a valid verified snapshot.",
    ],
    examples: [
      "ipab --swarm work skills sync --dry-run",
      "ipab skills sync ipab code-review --agent github-copilot --yes",
    ],
    notes: [
      "Scans <skillPath>/global/* only; Type Skills under <skillPath>/types/* are never installed globally.",
      "Global installs only, through official skills@1.9.1 with --copy. Requires Node >=22.20.0.",
      "Non-interactive execution requires --yes. Installer version, source, paths and agents are shown first.",
      "No Skill hooks/scripts run. The trusted installer is not sandboxed. Telemetry and remote audits are disabled.",
      "Non-IPAB installs and local edits require --override-existing. Cross-Swarm collisions and symlink/junction aliases remain protected. Removed sources are reported, not deleted.",
      "Partial failures report individual results, preserve pending attribution and exit nonzero; retry the same sync.",
    ],
  },
  profile: {
    summary: "Read or update your account-wide public name and description",
    examples: [
      "ipab profile",
      'ipab profile --name Wei --description "Developer"',
      'ipab profile --description ""',
    ],
    options: [
      "--name NAME  Replace only your personal name.",
      "--description TEXT  Replace only your description; empty text clears it.",
    ],
    notes: [
      "Independent of Swarm selection. Reading never creates an identity, persists a profile or activates a node.",
      "An explicit update prepares a missing account identity without starting Kubo.",
      "Updates persist locally first, then synchronize all registered memberships without changing network addresses. Partial failure exits nonzero and reports every result.",
      "Retry the same profile update, or normally activate a failed membership to synchronize the saved profile.",
      "First use preserves unanimous legacy values; conflicting fields require an explicit choice. New memberships adopt this same profile.",
    ],
  },
  doctor: {
    summary:
      "Inspect device readiness without writes; explicitly authorize safe repairs",
    examples: [
      "ipab doctor",
      "ipab doctor --fix",
      "ipab --json doctor --fix --yes",
    ],
    options: [
      "--fix  Repair missing components, cache official archives to verify existing Kubo without reinstall, and authorize healthy compatible upgrades within ^0.43.2.",
      "--yes  Authorize planned repairs without prompting; requires --fix.",
    ],
    notes: [
      "Always checks local state/configuration, managed Kubo, HOME identity, local Swarm registry, compatible updates and the CLI-bundled IPAB Skill for detected Agents.",
      "--fix also installs/updates the bundled IPAB Skill globally using the pinned official installer, without joining a Swarm. Custom content and Swarm-managed Skills are never overwritten.",
      "Inspection never creates state, locks, credentials or caches. Official release metadata may be queried; unavailable updates are not claimed current.",
      "Healthy current components are reused without download or confirmation. Fixed protected archive cache is automatic.",
      "Unverified existing Kubo: --fix may download/cache its exact-version official archive for byte comparison only; never execute it to authenticate itself or overwrite a mismatch.",
      "Does not create Swarm repos, start or contact any daemon, deploy services or install login startup.",
    ],
  },
  "swarm create": {
    summary: "Create a swarm using the account HOME identity",
    options: [
      "--service URL  Must match the protected pointers.service origin.",
      "--resume OPERATION  Recover the same saved create/idempotency result.",
      "--name TEXT  Initial mutable swarm name.",
      "--description TEXT  Initial mutable description.",
      "--alias ALIAS  Optional local registry alias (not the shared name).",
    ],
    examples: [
      "ipab config set pointers.service https://service.example",
      "ipab config set pointers.apiKey -",
      "ipab swarm create",
    ],
    notes: [
      "Creation uses the protected, origin-bound API key and owner possession proof.",
      "Installs checksum-verified Kubo on demand; each Swarm has its own protected repo and ports.",
      "Returns the public organization configuration URL; owner needs no certificate.",
    ],
  },
  "swarm request": {
    summary: "Save and export a signed self-contained membership Request",
    examples: [
      "ipab swarm request work",
      "ipab swarm request CONFIG_URL --output request.json",
    ],
    options: [
      "--pivot        Request Pivot Member role (HEAD write + ScopeWriteReceipt issuer); defaults to ordinary.",
      "--output FILE  Export to a new file instead of stdout; never overwrites.",
    ],
    notes: [
      "Verify the printed Owner fingerprint through an independent trusted channel before manually sending the Request file to the Owner.",
      "Without --output, stdout is the signed Request JSON, including in --json mode.",
      "With --output, reports the file on stderr; --json returns file, member and ownerFingerprint.",
      "Retries export the exact saved Request without expiry.",
      "No Invite, Response file, password or Join. Next normal use fetches and decrypts the approved package.",
      "Accepts a local alias or a configuration URL. Never changes local registrations, aliases or the saved default; use ipab swarm set ALIAS CONFIG_URL separately.",
    ],
  },
  "swarm approve": {
    summary: "Owner signs a certificate for an exact request",
    options: [
      "--yes  Explicit approval; required outside a TTY.",
      "--pivot  Also authorize this member to sign HEAD write receipts as a Pivot.",
      "--again  Explicit fresh approval of an old Request; history is advisory.",
    ],
    examples: [
      "ipab --swarm work swarm approve request.json --yes",
      "ipab --swarm work swarm approve request.json --pivot --yes",
      "ipab --swarm work swarm approve - --yes < request.json",
    ],
    notes: [
      "Use '-' to read Request JSON from stdin (maximum 16 KiB); --yes is required and no confirmation prompt reads stdin.",
      "Ordinary approval grants only the member's profile write access; --pivot also grants current HEAD write authority. Exact-ID certificates have no expiry; revoking Pivot HEAD authority requires swarm exclude.",
    ],
  },
  "swarm pivot grant": {
    summary: "Owner grants an approved member Pivot HEAD receipt authority",
    options: ["--yes  Explicit confirmation; required."],
    examples: ["ipab --swarm work swarm pivot grant MEMBER_PUBLIC_KEY --yes"],
    notes: [
      "Re-issues the approved member's ScopeCertificate with current HEAD and profile write access and updates their approval envelope without rotating the epoch.",
      "Exact-ID certificates are stateless with no expiry; revoking Pivot HEAD authority requires swarm exclude (epoch/HEAD rotation).",
    ],
  },
  "swarm export": {
    summary: "Re-export the same persisted Request",
    examples: ["ipab --swarm work swarm export --output request.json"],
  },
  "swarm exclude": {
    summary: "Owner removes a member with irreversible HEAD/key rotation",
    examples: ["ipab --swarm work swarm exclude MEMBER_PUBLIC_KEY --yes"],
    notes: [
      "Freezes the old HEAD atomically, preserves its final committed publication, rotates the key and remaining packages, deletes the leaving profile and retires the old HEAD.",
    ],
  },
  "swarm resume": {
    summary: "Owner resumes an interrupted organization switch",
    examples: ["ipab --swarm work swarm resume"],
  },
  "swarm profile": {
    summary: "Configure your selected Swarm's address and Pivot role",
    options: [
      "--pivot true|false  Declare or withdraw this member's Pivot backbone role.",
    ],
    examples: [
      "ipab --swarm work swarm profile --address /ip4/192.168.1.12/tcp/4001/p2p/PEER_ID",
      "ipab --swarm work swarm profile --pivot true",
    ],
    notes: [
      "Personal name/description are managed only by ipab profile, not this network configuration command.",
      "Pivot provides backbone connectivity and durable published-content Pin service through daemon. Keep it online with sufficient storage.",
    ],
  },
  "swarm replicate": {
    summary: "Replicate the complete local current HEAD to a remote Pivot",
    options: [
      "--pivot MEMBER  Target one declared Pivot by exact member name, public key or PeerID.",
    ],
    examples: [
      "ipab --swarm work swarm replicate --pivot scott-office-ubuntu",
      "ipab --json --swarm work swarm replicate",
    ],
    notes: [
      "Requires approved membership and the complete current HEAD locally. Works behind NAT; no source address publication is required.",
      "Checks Pivot readiness and idempotently copies to an unready Pivot. Stops after the first ready replica; --pivot restricts all work to that member. Never changes HEAD or bypasses a write receipt.",
      "Progress goes to stderr; --json returns the HEAD and per-Pivot results. At least one Pivot must confirm readiness for success.",
    ],
  },
  "swarm members": {
    summary: "List every public member, including the Owner",
    options: [
      "--refresh / --no-refresh  Fetch public Variables now / reuse the saved inspection, fetching if missing.",
      "--local  Deprecated no-op; local daemon observations are always included.",
    ],
    examples: [
      "ipab --swarm work swarm members",
      "ipab --json swarm members --refresh",
    ],
    notes: [
      "Default: reuse the inspection cache, fetching public Variables if missing. Includes Pivot declarations and existing daemon observations; no HOME identity access, node activation or probes.",
      "PIVOT: - for ordinary members; selected, cooldown, unknown, self or candidate for declared Pivots. Selected means applied configuration, not connectivity.",
    ],
  },
  "swarm status": {
    summary: "Inspect cached Swarm directory, HEAD and local networking",
    options: [
      "--refresh / --no-refresh  Fetch public Variables now / reuse the saved inspection, fetching if missing.",
      "--local  Deprecated no-op; never activates a node.",
    ],
    examples: [
      "ipab swarm status",
      "ipab --swarm work swarm status",
      "ipab --swarm work swarm status --refresh",
    ],
    notes: [
      "Default: reuse the inspection cache, fetching public Variables if missing. Refresh verifies Config, Scope, members, Profiles and HEAD, not connectivity or State content.",
      "Always shows daemon freshness, Pivot selection, probes/cooldown and separately timestamped daemon connection snapshots. Never contacts Kubo, initializes HOME identity, changes remote profiles or activates a node.",
      "State content is explicitly unavailable in inspection; use get ipab:/// to obtain the State Bundle.",
      "Local connectivity is not global availability; a relay connection does not guarantee content transfer.",
    ],
  },
  "swarm list": {
    summary: "List local swarm registrations and the effective selection",
    examples: ["ipab swarm list", "ipab --json swarm list"],
    notes: ["Local only; does not verify remote membership or refresh HEAD."],
  },
  "swarm set": {
    summary: "Set a local alias for a swarm configuration URL",
    options: [
      "--yes  Authorize retargeting an existing alias without prompting.",
    ],
    examples: [
      "ipab swarm set work CONFIG_URL",
      "ipab swarm set work OTHER_CONFIG_URL --yes",
    ],
    notes: [
      "Local only; no network, account identity or approved membership required.",
      "Setting the same mapping is idempotent. One alias per URL; a new alias for that URL replaces its old alias.",
      "Retargeting an alias requires confirmation or --yes. Keeps the old URL registered without that alias; credentials, caches and the saved default URL are unchanged.",
      "Not a membership grant. The first registration becomes the saved default only if none exists.",
    ],
  },
  "swarm use": {
    summary: "Save a registered swarm as the current default",
    examples: ["ipab swarm use work"],
    notes: ["Local only. --swarm still overrides the saved default."],
  },
  "swarm remove": {
    summary: "Forget a local registration without revoking membership",
    examples: ["ipab swarm remove work"],
    notes: [
      "Preserves credentials, content and remote membership. Clears a matching saved default without selecting a replacement.",
    ],
  },
  "swarm update": {
    summary: "Owner updates public organization information",
    options: [
      "--name TEXT  Replace the shared display name; empty text clears it.",
      "--description TEXT  Replace the shared description; empty text clears it.",
    ],
    examples: [
      'ipab --swarm work swarm update --name "Team" --description "Shared workspace"',
      'ipab swarm update --description ""',
    ],
    notes: [
      "Requires at least one field. Members can change only their own profile.",
      "Content-CID CAS prevents overwriting concurrent organization changes.",
      "Shared name changes do not rename local registry aliases.",
    ],
  },
  "swarm join": {
    summary: "Submit a signed join request to a self-hosted Hub Swarm",
    arguments: ["HUB_URL  HTTPS Hub origin (HTTP allowed for loopback)."],
    options: [
      "--owner OWNER_PUBLIC_KEY  Pinned Owner Ed25519 trust anchor (required).",
      "--name NAME               Applicant display name.",
      "--note TEXT               Optional device or applicant note.",
      "--code JOIN_CODE          Optional Hub invitation code.",
      "--alias ALIAS             Local Hub Swarm alias.",
    ],
    examples: [
      "ipab swarm join https://hub.example.com --owner OWNER_PUBKEY --name Alice --alias work",
    ],
    notes: [
      "Zero-Kubo HTTP client operation; does not download or start Kubo or a local daemon.",
    ],
  },
  "swarm connect": {
    summary: "Verify and register an existing self-hosted Hub Swarm connection",
    arguments: ["HUB_URL  HTTPS Hub origin (HTTP allowed for loopback)."],
    options: [
      "--owner OWNER_PUBLIC_KEY  Pinned Owner Ed25519 trust anchor (required).",
      "--alias ALIAS             Local Hub Swarm alias.",
    ],
    examples: [
      "ipab swarm connect https://hub.example.com --owner OWNER_PUBKEY --alias work",
    ],
    notes: [
      "Verifies the 2-hop trust chain (Owner -> HubAuthority -> Hub headSignature) before saving.",
    ],
  },
  "hub init": {
    summary: "Initialize a self-hosted Swarm Hub state directory",
    options: [
      "--name NAME        Swarm display name (default: ipab-hub).",
      "--dir DIR          Hub data directory (default: <state-dir>/hub).",
      "--max-history N    Bounded snapshot history window (default: 30).",
    ],
    examples: ['ipab hub init --name "Team Hub" --dir ./hub-data'],
  },
  "hub serve": {
    summary: "Start the self-hosted Swarm Hub HTTP server",
    options: [
      "--dir DIR             Hub data directory (default: <state-dir>/hub).",
      "--listen HOST:PORT    Bind address (default: 127.0.0.1:8787).",
      "--trust-proxy         Trust CF-Connecting-IP / X-Forwarded-For for join rate limiting.",
      "--join-code CODE      Require an invitation code for join requests.",
      "--no-join-requests    Disable public join requests.",
    ],
    examples: ["ipab hub serve --dir ./hub-data --listen 127.0.0.1:8787"],
  },
  "hub ui": {
    summary:
      "Start the Owner's local loopback Hub management Web UI (127.0.0.1 only)",
    arguments: [
      "HUB_URL  Optional target Hub URL (HTTPS, or HTTP for loopback).",
    ],
    options: [
      "--hub-url URL             Target Hub URL (alternative to positional HUB_URL).",
      "--owner OWNER_PUBLIC_KEY  Expected Swarm Owner Ed25519 trust anchor.",
      "--swarm ALIAS             Resolve target Hub URL and Owner from local Swarm registry.",
      "--hub-dir DIR             Enable read-only same-host local storage telemetry for DIR.",
      "--port PORT               Local loopback port on 127.0.0.1 (default: 0, OS-assigned).",
      "--open                    Open the 127.0.0.1 Web UI URL in the default browser.",
      "--read-only               Block all Hub write operations even with Owner identity.",
    ],
    examples: [
      "ipab hub ui https://hub.example.com --owner OWNER_PUBKEY --open",
      "ipab hub ui --swarm work --open",
      "ipab hub ui --hub-dir ./hub-data --hub-url http://127.0.0.1:8787",
    ],
    notes: [
      "Binds strictly to 127.0.0.1 with Host/Origin/Sec-Fetch-Site validation, per-process CSRF token, and per-response nonce CSP.",
      "Owner private keys stay strictly inside this local process and are never exposed to the browser or remote Hub.",
      "ipab hub serve never mounts any Web UI routes.",
    ],
  },
  "hub request list": {
    summary: "List pending join requests on the selected Hub Swarm (Owner)",
    options: [
      "--url HUB_URL             Optional explicit Hub URL.",
      "--owner OWNER_PUBLIC_KEY  Optional explicit Owner anchor.",
    ],
    examples: ["ipab --swarm work hub request list"],
  },
  "hub request review": {
    summary: "Approve or reject a pending Hub join request (Owner)",
    arguments: ["REQUEST_ID  Pending request ID from hub request list."],
    options: [
      "--approve              Approve the request and add the member.",
      "--reject               Reject and remove the pending request.",
      "--permissions PERMS    Comma-separated permissions (default: read,write).",
    ],
    examples: [
      "ipab --swarm work hub request review REQ_ID --approve",
      "ipab --swarm work hub request review REQ_ID --reject",
    ],
  },
  "hub member list": {
    summary: "List approved members on the selected Hub Swarm",
    examples: ["ipab --swarm work hub member list"],
  },
  "hub member add": {
    summary: "Add or update an approved Hub Swarm member (Owner)",
    arguments: ["PUBLIC_KEY  Member Ed25519 public key."],
    options: [
      "--permissions PERMS  Comma-separated permissions (default: read,write).",
    ],
    examples: [
      "ipab --swarm work hub member add MEMBER_PUBKEY --permissions read,write",
    ],
  },
  "hub member remove": {
    summary: "Remove an approved Hub Swarm member immediately (Owner)",
    arguments: ["PUBLIC_KEY  Member Ed25519 public key."],
    examples: ["ipab --swarm work hub member remove MEMBER_PUBKEY"],
  },
  "hub authority update": {
    summary: "Rotate or revoke authorized Hub host keys (Owner)",
    arguments: ["HUB_PUBLIC_KEY  Authorized Hub Ed25519 public key(s)."],
    options: ["--hub-key KEY  Repeatable authorized Hub Ed25519 public key."],
    examples: ["ipab --swarm work hub authority update NEW_HUB_PUBKEY"],
  },
  search: {
    summary: "Search formal Names in the current swarm",
    arguments: [
      "QUERY  Case-insensitive literal name substring, 1..256 characters.",
    ],
    options: [
      "--all  Search all registered swarms; conflicts with --current and --swarm.",
      "--current  Explicitly select the default search scope; conflicts with --swarm.",
      "--prefix PATH  Restrict v7 search results to paths under PATH.",
      "--kind KIND  Filter v7 search results by kind: all, bundle, dir, or file.",
      "--schema CID  Filter v7 search results to Bundles with exact schema CID.",
      "--limit N  Maximum number of results per v7 swarm (1..100, default 20).",
      "--offset N  Zero-based result offset for v7 pagination (default 0).",
      "--refresh  Refresh HEAD for every swarm in the search scope.",
      "--no-refresh  Override swarm.forceRefresh and use valid cached headers.",
    ],
    examples: [
      "ipab search hello",
      "ipab search hello --all",
      "ipab --swarm work search hello --refresh",
    ],
    notes: [
      "Searches only --swarm or the saved current swarm by default. Use --all to search every registration.",
      "Valid caches use local Names; absent/expired caches refresh. Active Name pins may synchronize content.",
      "Refresh reads public configuration and HEAD; private networking is activated only for missing content.",
      "No matches is success, not a reason to refresh valid caches. Any failed swarm fails the whole search.",
      "Text uses local alias URIs when available; JSON references use full configuration URLs for cross-device sharing.",
    ],
  },
  publish: {
    summary: "Protect content locally and publish an Artifact version",
    options: [
      "--expect CID  Exact old Name target CID, required for iteration.",
    ],
    examples: [
      "ipab --swarm work publish apps/hello app.car",
      "ipab publish apps/hello APP_CID --expect OLD_APP_CID",
      "ipab publish notes/readme ./README.md",
    ],
    notes: [
      "SOURCE is an exact Bundle CID, CAR, regular file or directory. No compiler, hooks, install or App execution.",
      "Directories require .bundle.yaml/type, or a package.json source snapshot. Standalone .json/.yaml/.yml/.md/.txt entries get a standard Bundle; other file types require explicit metadata.",
      "Every valid Content Bundle, including App and Meta, creates an Artifact. Occupied Names require --expect EXACT_OLD_CID, never the unwrapped payload. The exact old Bundle is previous; no synthetic baseline is created.",
      "For direct binding use ipab fs set NAME --source SOURCE [--expect OLD_CID]. --snapshot is rejected (exit 2). Unlike old initial-only snapshots, FS allows same-target no-op. Current payloads have ordinary CID pins; previous history has independent protection.",
      "Different-name CAS contention is rebased; same-name edits conflict (exit 3).",
      "Kubo pin confirmation precedes HEAD; it does not prove a remote device is online.",
    ],
  },
  get: {
    summary: "Verify and unpack Bundle content without executing it",
    options: [
      "--raw  Select the Artifact node instead of its value.",
      "--refresh  Refresh the shared Name's swarm HEAD.",
      "--no-refresh  Override swarm.forceRefresh and use valid cached headers.",
      "-o, --output DIRECTORY  New or empty directory; defaults to a unique temporary directory.",
    ],
    examples: [
      "ipab --json get ipab:///apps/hello -o hello-app",
      "ipab get ipab://work/apps/hello -o hello-app",
      "ipab get CONTENT_CID",
      "ipab get --raw RELEASE_CID",
    ],
    notes: [
      "Stdout contains only the absolute directory path; --json also returns content and original target CIDs.",
      "Temporary exports remain after exit; copy before cleanup, not symlink. Use --output for a persistent destination.",
      "ipab://ALIAS_OR_ENCODED_CONFIG_URL/PATH selects its own swarm; ipab:///PATH uses --swarm or swarm.default.",
      "Copy the reference from ipab search, or percent-encode the entire configuration URL and each Name path segment separately.",
      "Does not install, build, edit, or automatically retrieve associated source.",
    ],
  },
  "store usage": {
    summary: "Query cached and recursively pinned block bytes",
    examples: ["ipab store usage", "ipab --json store usage"],
    notes: [
      "Local Store only; excludes metadata, temporary files and disk allocation overhead.",
      "Pinned DAGs include all descendants, with shared blocks counted once.",
    ],
  },
  "store gc": {
    summary: "Delete unprotected blocks from the entire selected local Store",
    examples: ["ipab store gc", "ipab --json store gc"],
    notes: [
      "Preserves pins, all participating owners, pending operations and staged imports.",
      "Does not unpin, clear history, delete unknown files or request Kubo daemon GC.",
    ],
  },
  "templates render": {
    summary: "Render a template's project files into a new or empty folder",
    arguments: [
      "TEMPLATE  Explicit Swarm selector, directory, CAR, exact CID or IPAB URI.",
      "NAME  Project name parameter; DIR defaults to NAME (new/empty only).",
    ],
    options: [
      "--description TEXT   Set the declared description parameter.",
      "--refresh / --no-refresh  Refresh Swarm HEAD now / allow its valid cached snapshot.",
      "--param KEY=VALUE    Template parameter; repeatable. Strings are literal;",
      "                     other parameter types use JSON.",
    ],
    examples: [
      "ipab templates render node hello",
      "ipab templates render web-app dashboard --param webAppDependency=0.1.0-rc.2",
      "ipab templates render ./template.car hello --description Demo",
    ],
    notes: [
      "Short selectors resolve through the selected Swarm's typed root configuration (legacy v2/v3/v4 use Meta Name ipab); no builtin fallback.",
      "Explicit directory, CAR and available exact CID work offline without a Swarm.",
      "Does not install dependencies or execute template code.",
    ],
  },
  build: {
    summary: "Assemble any Bundle using ipab.build.yaml (no compilation)",
    arguments: [
      "SOURCE  Recipe file or Bundle directory (default: current directory).",
    ],
    options: [
      "-o, --output FILE  Destination (default: dist/bundle.car).",
      "--replace         Allow replacing existing regular artifacts.",
      "--no-import       Write the CAR without importing the Bundle into Store.",
    ],
    examples: [
      "ipab build prepared-app",
      "ipab build ipab.build.yaml --replace",
    ],
    notes: [
      "Recipe explicitly maps source files and exact CID imports to target paths.",
      "Instance paths come from .bundle.yaml; the referenced file defines the type. Imported DAG identities are preserved.",
      "Legacy App ipab.yaml is rejected; use project preparation tools separately.",
      "Select explicit files; review private files before providing Bundles.",
      "Store failures preserve the CAR; retry with ipab bundle import FILE.car.",
    ],
  },
  "bundle build": {
    summary: "Build a content or type CAR without compiling code",
    arguments: ["SOURCE  Bundle directory or definition file."],
    options: [
      "--schema-only     Emit only the type CAR (default: dist/schema.car).",
      "-o, --output FILE  Destination (full build default: dist/bundle.car).",
      "--replace         Allow replacing an existing regular artifact.",
      "--no-import       Write the CAR without importing it into Store.",
    ],
    examples: [
      "ipab bundle build note",
      "ipab bundle build types\\.bundle-type.yaml --schema-only",
    ],
    notes: [
      "Imports into the configured Store without pinning or executing Apps.",
      "Store failures preserve the CAR; retry with ipab bundle import FILE.car.",
    ],
  },
  "bundle inspect": {
    summary: "Inspect a Bundle or type definition",
    arguments: [
      "SOURCE  Directory, definition file, CAR, CID or packaged builtin reference.",
    ],
    examples: ["ipab bundle inspect note\\dist\\bundle.car"],
    notes: ["Does not execute Apps, import content or create pins."],
  },
  "bundle import": {
    summary:
      "Validate and import a CAR or Bundle directory into the configured Store",
    arguments: [
      "SOURCE  Self-contained single-root CAR or local Content Bundle directory.",
    ],
    examples: [
      "ipab bundle import hello\\dist\\app.car",
      "ipab bundle import .",
    ],
    notes: [
      "Directories must contain valid Bundle metadata; .bundle-ignore is honored without writing CAR files.",
      "Repeated imports are safe; no App execution or daemon startup.",
      "Does not pin or retain content. Use pin CID for persistent retention.",
    ],
  },
  exec: {
    summary: "Run an App by CID, Swarm IPAB URI, local CAR or Bundle directory",
    arguments: [
      "APP       App CID, Swarm IPAB URI, local App .car file or assembled App Bundle directory.",
      "APP_ARGS  Everything after APP is passed verbatim, including --help.",
    ],
    options: [
      "--log  Record stdout/stderr; must precede APP. Requires history enabled.",
      "--refresh  Refresh the shared Name's swarm HEAD; must precede APP.",
      "--no-refresh  Override swarm.forceRefresh; must precede APP.",
    ],
    examples: [
      "ipab exec APP_CID",
      "ipab exec .\\dist\\app.car --help",
      "ipab exec ipab://work/apps/hello --help",
    ],
    notes: [
      "Apps are NOT sandboxed; run only Apps you trust.",
      "Local App directories must already contain valid assembled Bundle metadata; exec does not compile source, pin or modify the directory.",
      "ipab://ALIAS_OR_ENCODED_CONFIG_URL/PATH selects its own swarm; ipab:///PATH uses --swarm or swarm.default.",
      "History stores argv by default; do not put secrets in arguments.",
      "Logs may contain secrets; stdin is never logged. Logging makes output non-TTY.",
      "--json is not supported; App stdio is passed through.",
    ],
  },
  open: {
    summary: "Open content with its registered App",
    arguments: [
      "CONTENT  Local Bundle directory or .car file, Bundle CID, packaged builtin reference or Swarm IPAB URI.",
    ],
    options: [
      "--log  Record stdout/stderr; requires history enabled.",
      "--raw  Open the Artifact node rather than its value.",
      "--refresh  Refresh the shared Name's swarm HEAD.",
      "--no-refresh  Override swarm.forceRefresh and use valid cached headers.",
    ],
    examples: [
      "ipab open .",
      "ipab open .\\dist\\bundle.car",
      "ipab open --log --refresh ipab:///documents/readme",
    ],
    notes: [
      "Requires a saved registration and App support for the exact content type.",
      "Local directories and .car files must contain a valid Content Bundle; quote paths with spaces. Directory snapshots honor .bundle-ignore without compiling, publishing, pinning, writing CAR files or updating the source.",
      "An empty URI Name (ipab:/// or ipab://ALIAS/) resolves to that Swarm's verified root State CID, not its publication CID. The root binding cannot be overwritten.",
      "Uses only the content URI's Swarm, otherwise --swarm, otherwise swarm.default. A selected Swarm is required.",
      "A registered App's retrieval, compatibility or execution failure never triggers fallback.",
      "Legacy User registrations are inactive and preserved in the state database's legacy_user_registrations table; review them before explicit Swarm registration.",
      "ipab://ALIAS_OR_ENCODED_CONFIG_URL/PATH selects its own swarm; ipab:///PATH uses --swarm or swarm.default.",
      "Apps are NOT sandboxed; run only Apps you trust.",
      "Logs may contain secrets; stdin is never logged. Logging makes output non-TTY.",
      "--json is not supported; App stdio is passed through.",
    ],
  },
  mcp: {
    summary: "Run the stdio MCP proxy to the persistent IPAB Daemon MCP server",
    examples: ["ipab mcp", "ipab --swarm work mcp"],
    notes: [
      "Speaks MCP JSON-RPC 2.0 exclusively on stdout; all diagnostics go to stderr.",
      "Auto-starts or connects to the local IPAB Daemon's Streamable HTTP MCP endpoint (/mcp) and exposes the static 7-domain tool set (swarm_*, fs_*, session_*, profile_*/config_get/daemon_status, app_*, template_*, skill_*) plus the ui://ipab/session-host shell.",
      "Does not accept --json or positional arguments.",
    ],
  },
  pin: {
    summary: "Retain an immutable CID or follow a shared Swarm Name",
    arguments: [
      "REF  Exact Bundle CID or ipab://SWARM/NAME; no local content aliases.",
    ],
    options: [
      "--refresh / --no-refresh  Refresh shared HEAD now / allow its valid cached snapshot.",
    ],
    examples: [
      "ipab pin APP_CID",
      "ipab pin ipab://work/apps/reader",
      "ipab pin list",
    ],
    notes: [
      "Validates a complete Bundle and retains its full DAG in the configured Store.",
      "A CID stays fixed. A shared Name saves its canonical configuration URL and exact Name, refreshing on related Swarm HEAD reads/sync, not continuously.",
      "New content is verified and retained before the previous subscription version is released. Failures keep the last good version marked stale; deleted Names keep it marked missing.",
      "Does not execute Apps or install dependencies. Shared Names connect to their Swarm content source only as needed.",
      "The builtin namespace is read-only.",
    ],
  },
  unpin: {
    summary: "Release a CID pin or stop following a shared Name",
    examples: ["ipab unpin APP_CID", "ipab unpin ipab://work/apps/reader"],
    notes: [
      "Releases only this pin's ownership on its original backend; no block deletion or GC.",
      "Never re-resolves a shared Name to release content. Uses only saved actual roots. Missing pins are success.",
      "Exact CID also releases archived legacy named-pin holders for that CID. Does not change shared Names, registrations or history. Built-ins are read-only.",
      "Publication/history owners are independent; previous version payloads remain protected after ordinary unpin. Current unreferenced payloads can be collected after their ordinary pins are released.",
    ],
  },
  "pin list": {
    summary: "List local retention, following Names and packaged built-ins",
    examples: ["ipab pin list"],
    notes: [
      "Includes pending/stale/missing records and inactive archived local pin names.",
      "Legacy retention is preserved; use unpin EXACT_CID to explicitly release its archived holders.",
      "Reads local registrations and packaged built-ins, not live node status.",
    ],
  },
  "pin show": {
    summary: "Show saved retention and following status",
    examples: ["ipab pin show APP_CID"],
    notes: [
      "Reads local metadata; built-in pins do not claim user Store retention.",
    ],
  },
  "register list": {
    summary: "List content-type associations in the current or selected Swarm",
    options: [
      "--swarm URL_OR_ALIAS  Read only this Swarm registry; specify at most once.",
    ],
    examples: ["ipab register list", "ipab register list --swarm work"],
    notes: [
      "Without explicit --swarm, reads the saved default Swarm. Select one with --swarm or ipab swarm use.",
      "Legacy User registrations are inactive and preserved in legacy_user_registrations; no automatic upload or deletion.",
    ],
  },
  "register set": {
    summary: "Associate a content type with an App",
    arguments: [
      "SCHEMA    Exact type CID or builtin:node-app.v1.",
      "APP       App CID, Swarm IPAB URI, local App .car file or assembled App Bundle directory.",
    ],
    options: [
      "--replace  Allow changing an existing association.",
      "--swarm URL_OR_ALIAS  Write this Swarm registry; repeat for multiple Swarms.",
    ],
    examples: [
      "ipab register set SCHEMA_CID APP_CID",
      "ipab register set SCHEMA_CID .\\dist\\app.car --swarm work",
      "ipab register set SCHEMA_CID ipab:///apps/reader --swarm work --swarm team",
    ],
    notes: [
      "Writes the Name META.registryPath/TYPE_CID directly to the App CID. Open passes only the content CID.",
      "Local App .car files or assembled App Bundle directories are snapshotted into the local Store once and published into each selected Swarm registry without compiling or pinning.",
      "Custom per-association argv is unsupported; adapt the App or use ipab exec APP_CID ARGS.",
      "Does not verify App type support; open checks it before execution.",
      "Without explicit --swarm, writes the saved default Swarm. Swarm writes require HEAD write access.",
      "Multiple Swarms commit sequentially, not atomically; failures report completed targets.",
    ],
  },
  "register remove": {
    summary: "Remove a saved content-type association",
    arguments: ["SCHEMA  Exact type CID or builtin:node-app.v1."],
    options: [
      "--swarm URL_OR_ALIAS  Remove from this Swarm registry; repeat for multiple Swarms.",
    ],
    examples: [
      "ipab register remove SCHEMA_CID",
      "ipab register remove SCHEMA_CID --swarm work",
    ],
    notes: [
      "Without explicit --swarm, removes from the saved default Swarm. Multiple Swarm edits are not atomic.",
      "Does not remove Apps, pins or content.",
    ],
  },
  "fs ls": {
    summary: "List entries under a path in the selected Swarm UnixFS tree",
    arguments: [
      "PATH  Optional directory path inside the Swarm root (defaults to /).",
    ],
    options: [
      "--all         Include protected v7 root metadata files when listing /.",
      "--recursive   Traverse subdirectories recursively (bounded depth/nodes).",
      "--refresh     Fetch the latest Swarm HEAD before listing.",
      "--no-refresh  Use only the cached Swarm HEAD without contacting network.",
    ],
    examples: [
      "ipab fs ls",
      "ipab fs ls ipab/skills --recursive",
      "ipab --json fs ls --all",
    ],
    notes: [
      "On legacy (v2-v6) Swarms, lists a read-only virtual view projected from snapshot names.",
    ],
  },
  "fs stat": {
    summary: "Inspect metadata for a path in the selected Swarm UnixFS tree",
    arguments: ["PATH  Path inside the Swarm root (use / or . for root)."],
    options: [
      "--refresh     Fetch the latest Swarm HEAD before inspecting.",
      "--no-refresh  Use only the cached Swarm HEAD without contacting network.",
    ],
    examples: [
      "ipab fs stat /",
      "ipab fs stat ipab/skills",
      "ipab fs stat ipab://local/runs/<runId>/output",
      "ipab --json fs stat ipfs://<CID>",
    ],
    notes: [
      "Supports Swarm paths, ipab://<swarm>/<path> URIs, and ipfs://<CID>[/<subpath>] direct CID addressing.",
      "On legacy (v2-v6) Swarms, reports a read-only virtual view projected from snapshot names.",
    ],
  },
  "fs cat": {
    summary:
      "Stream file or raw IPLD block bytes to stdout from a Swarm path, ipab:// URI, or ipfs://<CID>[/<subpath>]",
    arguments: [
      "TARGET  Swarm path, ipab://<swarm>/<path> URI, or ipfs://<CID>[/<subpath>] URI.",
    ],
    options: [
      "--offset N    Start reading at byte offset N (non-negative integer, default: 0).",
      "--limit N     Read at most N bytes (positive integer).",
      "--raw         Allow binary output on a TTY and raw bytes of dag-cbor / other IPLD blocks.",
      "--refresh     Fetch the latest Swarm HEAD before reading.",
      "--no-refresh  Use only the cached Swarm HEAD without contacting network.",
    ],
    examples: [
      "ipab fs cat runs/<runId>/output/result.txt",
      "ipab fs cat ipab://local/demo/hello.txt --offset 4 --limit 6",
      "ipab fs cat ipfs://<CID> > output.bin",
    ],
    notes: [
      "--json is not supported; stdout is reserved for raw file content.",
      "Refuses to write binary content to a TTY unless --raw is passed.",
    ],
  },
  "fs set": {
    summary:
      "Mount an existing CID at a path in the selected Swarm UnixFS tree",
    arguments: [
      "PATH  Relative path inside the Swarm root (root / and protected metadata are rejected).",
      "CID   Canonical CID already present in the local IPFS store.",
    ],
    options: [
      "--expect OLD_CID  Require the current path CID to match OLD_CID before replacing.",
      "--replace         Allow replacing an existing different CID at PATH.",
      "--source SOURCE   Prepare a valid Bundle from CID/CAR/directory/project or .json/.yaml/.yml/.md/.txt; mutually exclusive with CID.",
    ],
    examples: [
      "ipab fs set docs/guide bafy...",
      "ipab fs set docs/guide bafyNEW --expect bafyOLD",
      "ipab --json fs set docs/guide bafyNEW --replace",
    ],
    notes: [
      "Requires a State v7 UnixFS Swarm root; legacy (v2-v6) Swarms are not implicitly migrated.",
      "Protected v7 root metadata files (.bundle.yaml, typeFile, entryFile) cannot be overwritten.",
      "Raw CID inputs are not Bundle-only and never unwrapped or Artifact-wrapped. Source preparation and binding are one protected Daemon operation; result.cid is the direct content CID.",
    ],
  },
  "fs rm": {
    summary: "Remove a path from the selected Swarm UnixFS tree",
    arguments: [
      "PATH  Relative path to remove (automatically prunes empty parent directories up to /).",
    ],
    options: [
      "--expect OLD_CID  Require the current path CID to match OLD_CID before removing.",
    ],
    examples: [
      "ipab fs rm docs/guide",
      "ipab fs rm docs/guide --expect bafyOLD",
      "ipab --json fs rm docs/guide",
    ],
    notes: [
      "Requires a State v7 UnixFS Swarm root; protected root metadata files cannot be removed.",
    ],
  },
  "config get": {
    summary: "Show effective configuration",
    arguments: ["KEY  Optional configuration key; omit to show all values."],
    examples: ["ipab config get", "ipab config get store.gateway"],
  },
  "config set": {
    summary: "Save a local configuration value",
    examples: [
      "ipab config set pointers.apiKey -",
      "ipab config set store.gateway http://127.0.0.1:8080",
      "ipab config set history.enabled false",
    ],
    notes: [
      "store.gateway is a read-only HTTP gateway; blocks, pins and GC remain local.",
      "pointers.service is a canonical HTTPS origin (HTTP loopback allowed).",
      "pointers.apiKey is accepted only through stdin using VALUE '-'; queries and confirmations redact it.",
      "SQLite state is account-only even without a key. Reading or saving a nonempty key rechecks Unix modes or Windows ACLs.",
    ],
  },
  "config reset": {
    summary: "Remove a saved configuration override",
    examples: ["ipab config reset store.gateway"],
  },
  "history list": {
    summary: "List execution history",
    options: [
      "--app APP       Filter by exact App CID.",
      "--status STATUS succeeded, failed or cancelled.",
      "--since TIME    Include runs ended at or after TIME.",
      "--until TIME    Include runs ended before TIME.",
      "--limit N       Maximum number of records.",
      "--before RUN_ID Continue before a previous record.",
    ],
    examples: [
      "ipab history list",
      "ipab history list --status failed --limit 10",
    ],
    notes: [
      "Filters combine with AND; times use RFC3339 with an explicit timezone.",
    ],
  },
  "history show": {
    summary: "Show an execution record and available log paths",
    examples: ["ipab history show RUN_ID"],
    notes: ["Only runs started with --log have recorded stdout/stderr."],
  },
  "history remove": {
    summary: "Remove execution records and their logs",
    options: [
      "--app APP       Filter by exact App CID.",
      "--status STATUS succeeded, failed or cancelled.",
      "--since TIME    Include runs ended at or after TIME.",
      "--until TIME    Include runs ended before TIME.",
      "--yes           Skip confirmation; required outside an interactive terminal.",
    ],
    examples: [
      "ipab history remove RUN_ID --yes",
      "ipab history remove --status failed --until 2026-11-01T00:00:00Z --yes",
    ],
    notes: [
      "Use explicit IDs OR at least one filter, not both.",
      "Filters combine with AND; times use RFC3339 with an explicit timezone.",
      "Deletes associated logs and releases history retention; does not request Store GC.",
    ],
  },
};

export function help(path = ""): string {
  const globalOptions = `Global options (before COMMAND):
  --swarm URL|ALIAS Select one Swarm: URI authority > flag > saved swarm.default > unsaved built-in local; saved null never falls back
  --state-dir PATH  Set a dedicated, account-private local state directory
  --store-gateway URL  Use a read-only upstream HTTP gateway
  --json            Output management/development metadata, not App stdio`;
  const footer =
    "Full reference: https://github.com/silvermoon-work/ipab/blob/main/docs/reference.md";
  if (!path)
    return `IPAB — run Apps and open content by CID.

Usage: ipab [GLOBAL_OPTIONS] COMMAND

Swarm management:
  swarm     ${groups.swarm}
  hub       ${groups.hub}

Shared file tree and Artifacts:
  fs        ${groups.fs}
  publish   Create an Artifact version for every valid Content Bundle
  search    Search formal Names in the current swarm

Shared associations and resources:
  register  ${groups.register}
  templates ${groups.templates}
  skills    ${groups.skills}

Content preparation and use:
  build     ${commandHelp.build!.summary}
  bundle    ${groups.bundle}
  get       ${commandHelp.get!.summary}
  exec      ${commandHelp.exec!.summary}
  open      ${commandHelp.open!.summary}
  mcp       ${commandHelp.mcp!.summary}

Local retention and execution records:
  pin       ${groups.pin}
  unpin     ${commandHelp.unpin!.summary}
  history   ${groups.history}

Account, configuration and runtime:
  profile   ${commandHelp.profile!.summary}
  config    ${groups.config}
  store     ${groups.store}
  doctor    ${commandHelp.doctor!.summary}
  daemon    Manage this state-dir runtime; daemon ui [--open]

${globalOptions}
  -h, --help        Show help for the current command
  --version         Show version

Run 'ipab COMMAND --help' for command details.
Apps are NOT sandboxed; run only Apps you trust.
${footer}`;
  const usage = commands[path];
  if (usage) {
    const topic = commandHelp[path]!;
    const section = (title: string, lines: string[]) =>
      `\n\n${title}:\n${lines.map((line) => `  ${line}`).join("\n")}`;
    return [
      `${topic.summary}.\n\nUsage: ipab [GLOBAL_OPTIONS] ${usage}`,
      ...(topic.arguments ? [section("Arguments", topic.arguments)] : []),
      ...(topic.options
        ? [
            section(
              "Options",
              topic.options.map((line) =>
                line.startsWith("--refresh")
                  ? `${line} Legacy aliases: --force/--no-force.`
                  : line,
              ),
            ),
          ]
        : []),
      section("Examples", topic.examples),
      ...([
        "swarm status",
        "swarm members",
        "swarm replicate",
        "swarm update",
        "swarm resume",
        "swarm profile",
        "swarm export",
        "swarm approve",
        "swarm pivot grant",
        "swarm exclude",
      ].includes(path)
        ? [
            section("Notes", [
              ...(topic.notes ?? []),
              "Select only with global --swarm URL_OR_ALIAS (before the command), or the saved swarm.default. Neither means an error.",
            ]),
          ]
        : topic.notes
          ? [section("Notes", topic.notes)]
          : []),
      `\n\n-h, --help shows this help. Global options: see 'ipab --help'.\n${footer}`,
    ].join("");
  }
  const leaves = Object.keys(commands).filter((key) =>
    key.startsWith(`${path} `),
  );
  if (!leaves.length) syntax(`Unknown command "${path}".`);
  return `${groups[path]}.

Usage: ipab [GLOBAL_OPTIONS] ${path} COMMAND

Commands:
${leaves.map((key) => `  ${key.slice(path.length + 1).padEnd(8)}${commandHelp[key]!.summary}`).join("\n")}

Run 'ipab ${path} COMMAND --help' for command details.
Global options: see 'ipab --help'.
${footer}`;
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
          return `${row}\n  ipab get ${formatNameReference(match.alias ?? match.swarm, match.name)}`;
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

interface Parsed {
  flags: GlobalOptions;
  path: string;
  positional: string[];
  options: Record<string, string | boolean>;
  template?: string[];
  parameters?: string[];
  registrySwarms?: string[];
  agents?: string[];
  types?: string[];
  hubKeys?: string[];
  help: boolean;
  version: boolean;
}
function validateRefreshOptions(options: Parsed["options"]): void {
  const positive = ["refresh", "force"].find((key) => options[key]);
  const negative = ["no-refresh", "no-force"].find((key) => options[key]);
  if (positive && negative)
    syntax(`--${positive} and --${negative} are mutually exclusive.`);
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

export function parse(argv: readonly string[]): Parsed {
  const tokens = [...argv];
  const flags: GlobalOptions = { json: false };
  const swarms: string[] = [];
  while (tokens[0]?.startsWith("-")) {
    const flag = tokens.shift()!;
    if (flag === "-h" || flag === "--help")
      return {
        flags,
        path: "",
        positional: [],
        options: {},
        help: true,
        version: false,
      };
    if (flag === "--version") {
      if (tokens.length) syntax("--version does not accept a command.");
      return {
        flags,
        path: "",
        positional: [],
        options: {},
        help: false,
        version: true,
      };
    }
    if (flag === "--json") flags.json = true;
    else if (flag === "--store-rpc")
      syntax(
        "Store RPC is no longer supported. Use --store-gateway with an HTTP gateway URL; existing Kubo pins are not migrated.",
      );
    else if (
      flag === "--state-dir" ||
      flag === "--store-gateway" ||
      flag === "--swarm"
    ) {
      const value = tokens.shift();
      if (!value || value.startsWith("-")) syntax(`${flag} needs a value.`);
      if (flag === "--state-dir") flags.stateDir = value;
      else if (flag === "--swarm") {
        flags.swarm = value;
        swarms.push(value);
      } else {
        flags.storeGateway = publicUrl(value);
      }
    } else syntax(`Unknown global option "${flag}".`);
  }
  const group = tokens.shift() ?? "";
  if (group === "init")
    syntax(
      "Root init was removed. Use ipab templates render TEMPLATE NAME [DIR]; TEMPLATE is the first positional argument, not --template.",
    );
  if (group !== "register" && swarms.length > 1)
    syntax("Single-domain operations accept at most one --swarm.");
  if (group === "publish" && tokens.includes("--snapshot"))
    syntax(
      "--snapshot was removed. For a direct binding use ipab fs set NAME --source SOURCE [--expect OLD_CID].",
    );
  if (group === "daemon" && swarms.length)
    syntax("daemon manages all registered Swarms and does not accept --swarm.");
  const result: Parsed = {
    flags,
    path: group,
    positional: [],
    options: {},
    help: !group,
    version: false,
    ...(group === "register" ? { registrySwarms: swarms } : {}),
  };
  if (!group) return result;
  if (group === "exec") {
    if (flags.json) syntax("--json is not supported for exec/open.");
    while (
      [
        "--log",
        "--force",
        "--no-force",
        "--refresh",
        "--no-refresh",
        "--no-open",
      ].includes(tokens[0] ?? "")
    ) {
      const option = tokens.shift()!.slice(2);
      if (Object.hasOwn(result.options, option))
        syntax(`Duplicate option --${option}.`);
      result.options[option] = true;
    }
    validateRefreshOptions(result.options);
    if (tokens[0] === "-h" || tokens[0] === "--help") {
      result.help = true;
      return result;
    }
    if (!tokens.length || tokens[0]!.startsWith("-"))
      syntax(`Expected APP.\n${help("exec")}`);
    result.positional = tokens;
    return result;
  }
  if (
    ![
      "open",
      "mcp",
      "build",
      "publish",
      "get",
      "search",
      "doctor",
      "daemon",
      "profile",
      "unpin",
    ].includes(group)
  ) {
    if (
      ![
        "bundle",
        "pin",
        "register",
        "templates",
        "config",
        "history",
        "store",
        "swarm",
        "hub",
        "skills",
        "fs",
      ].includes(group)
    )
      syntax(
        `Unknown command "${group}".${group === "setup" ? " Run ipab doctor to inspect, or ipab doctor --fix to prepare this device." : " Run ipab --help."}`,
      );
    if (group === "pin" && !["list", "show"].includes(tokens[0] ?? "")) {
      if (!tokens.length || tokens[0] === "-h" || tokens[0] === "--help") {
        result.help = true;
        return result;
      }
    } else if (!tokens.length || tokens[0] === "-h" || tokens[0] === "--help") {
      result.help = true;
      return result;
    } else result.path = `${group} ${tokens.shift()!}`;
    if (
      result.path === "swarm pivot" ||
      result.path === "hub request" ||
      result.path === "hub member" ||
      result.path === "hub authority"
    ) {
      if (!tokens.length || tokens[0] === "-h" || tokens[0] === "--help") {
        result.help = true;
        return result;
      }
      result.path = `${result.path} ${tokens.shift()!}`;
    }
  } else if (group === "open" && flags.json)
    syntax("--json is not supported for exec/open.");
  else if (group === "mcp" && flags.json)
    syntax(
      "--json is not supported for mcp; stdout is reserved for MCP JSON-RPC.",
    );
  else if (group === "daemon" && tokens[0] === "ui") {
    tokens.shift();
    result.path = "daemon ui";
  }
  if (result.path === "swarm add")
    syntax(
      "swarm add was removed. Use ipab swarm set ALIAS CONFIG_URL for local naming, then ipab swarm request ALIAS to request membership.",
    );
  if (!commands[result.path]) syntax(`Unknown command "${result.path}".`);
  if (group === "skills" && swarms.length > 1)
    syntax(
      "Skills operations select exactly one Swarm; repeated --swarm is not supported.",
    );
  if (result.path === "fs cat" && flags.json)
    syntax(
      "--json is not supported for fs cat; stdout is reserved for raw file content.",
    );
  if (group === "fs" && swarms.length > 1)
    syntax(
      "fs operations select at most one Swarm; repeated --swarm is not supported.",
    );
  const separator = result.path === "register set" ? tokens.indexOf("--") : -1;
  if (separator >= 0) result.template = tokens.splice(separator + 1);
  if (separator >= 0) tokens.splice(separator);
  if (tokens.includes("-h") || tokens.includes("--help")) {
    result.help = true;
    return result;
  }
  if (
    result.path === "config set" &&
    tokens.includes("pointers.apiKey") &&
    !(tokens.length === 2 && tokens[1] === "-")
  )
    syntax(
      "API key must be provided through '-' and piped stdin; never pass it in command arguments.",
    );
  const booleans = result.path.startsWith("skills ")
    ? result.path === "skills sync"
      ? ["dry-run", "yes", "override-existing", "force", "no-force"]
      : result.path === "skills set"
        ? ["global", "replace"]
        : result.path === "skills remove"
          ? []
          : ["force", "no-force"]
    : result.path === "hub serve"
      ? ["trust-proxy", "no-join-requests"]
      : result.path === "hub ui"
        ? ["open", "read-only"]
        : result.path === "hub request review"
          ? ["approve", "reject"]
          : result.path === "fs ls"
            ? ["all", "recursive", "force", "no-force"]
            : result.path === "fs stat"
              ? ["force", "no-force"]
              : result.path === "fs cat"
                ? ["raw", "force", "no-force"]
                : result.path === "fs set"
                  ? ["replace"]
                  : result.path === "doctor"
                    ? ["fix", "yes"]
                    : result.path === "bundle build"
                      ? ["replace", "schema-only", "no-import"]
                      : result.path === "build"
                        ? ["replace", "no-import"]
                        : result.path === "publish"
                          ? ["snapshot"]
                          : [
                                "get",
                                "templates render",
                                "templates list",
                                "templates show",
                              ].includes(result.path)
                            ? result.path === "templates render"
                              ? ["force", "no-force"]
                              : result.path === "get"
                                ? ["raw", "force", "no-force"]
                                : ["force", "no-force"]
                            : result.path === "search"
                              ? ["all", "current", "force", "no-force"]
                              : result.path === "swarm request"
                                ? ["pivot"]
                                : result.path === "swarm approve"
                                  ? ["yes", "again", "pivot"]
                                  : ["swarm status", "swarm members"].includes(
                                        result.path,
                                      )
                                    ? ["local", "force", "no-force"]
                                    : [
                                          "swarm exclude",
                                          "swarm set",
                                          "swarm pivot grant",
                                        ].includes(result.path)
                                      ? ["yes"]
                                      : result.path === "register set"
                                        ? ["replace"]
                                        : result.path === "history remove"
                                          ? ["yes", "delete-output"]
                                          : result.path === "open"
                                            ? [
                                                "log",
                                                "raw",
                                                "force",
                                                "no-force",
                                                "no-open",
                                              ]
                                            : result.path === "pin"
                                              ? ["force", "no-force"]
                                              : result.path === "daemon ui"
                                                ? ["open"]
                                                : [];
  if (booleans.includes("force")) booleans.push("refresh", "no-refresh");
  const values =
    result.path === "swarm create"
      ? ["service", "resume", "name", "description", "alias"]
      : result.path === "swarm join"
        ? ["owner", "swarm-id", "name", "note", "code", "alias"]
        : result.path === "swarm connect"
          ? ["owner", "swarm-id", "alias"]
          : result.path === "hub init"
            ? ["name", "dir", "max-history"]
            : result.path === "hub serve"
              ? ["dir", "listen", "join-code"]
              : result.path === "hub ui"
                ? ["hub-url", "owner", "swarm", "hub-dir", "port"]
                : result.path === "hub request list" ||
                    result.path === "hub member list" ||
                    result.path === "hub member remove" ||
                    result.path === "hub authority update"
                  ? ["url", "owner"]
                  : result.path === "hub request review" ||
                      result.path === "hub member add"
                    ? ["permissions", "url", "owner"]
                    : result.path === "swarm request"
                      ? ["output"]
                      : result.path === "swarm export"
                        ? ["output"]
                        : result.path === "swarm profile"
                          ? flags.swarm !== undefined
                            ? ["address", "pivot", "name", "description"]
                            : ["address", "pivot"]
                          : result.path === "swarm replicate"
                            ? ["pivot"]
                            : result.path === "swarm update" ||
                                result.path === "profile"
                              ? ["name", "description"]
                              : result.path === "swarm approve"
                                ? []
                                : [
                                      "publish",
                                      "templates set",
                                      "templates remove",
                                      "fs set",
                                      "fs rm",
                                      "fs cat",
                                    ].includes(result.path)
                                  ? result.path === "fs set"
                                    ? ["expect", "source"]
                                    : result.path === "fs cat"
                                      ? ["offset", "limit"]
                                      : ["expect"]
                                  : result.path === "get"
                                    ? ["output"]
                                    : result.path === "search"
                                      ? [
                                          "prefix",
                                          "kind",
                                          "schema",
                                          "limit",
                                          "offset",
                                        ]
                                      : result.path === "templates render"
                                        ? ["description"]
                                        : result.path === "bundle build" ||
                                            result.path === "build"
                                          ? ["output"]
                                          : result.path === "history list"
                                            ? [
                                                "app",
                                                "status",
                                                "since",
                                                "until",
                                                "limit",
                                                "before",
                                              ]
                                            : result.path === "history remove"
                                              ? [
                                                  "app",
                                                  "status",
                                                  "since",
                                                  "until",
                                                ]
                                              : result.path === "skills remove"
                                                ? ["global"]
                                                : [];
  while (tokens.length) {
    const value = tokens.shift()!;
    if (
      [
        "swarm exclude",
        "hub member add",
        "hub member remove",
        "hub authority update",
      ].includes(result.path) &&
      /^--[A-Za-z0-9_-]{41}$/.test(value)
    ) {
      result.positional.push(value);
    } else if (value.startsWith("--") || value === "-o") {
      const option = value === "-o" ? "output" : value.slice(2);
      if (result.path.startsWith("daemon") && option === "swarm")
        syntax(
          "daemon manages all registered Swarms and does not accept --swarm.",
        );
      if (result.path === "hub authority update" && option === "hub-key") {
        const input = tokens.shift();
        if (
          input === undefined ||
          (input.startsWith("--") && !/^[A-Za-z0-9_-]{43}$/.test(input))
        )
          syntax("--hub-key needs a value.");
        (result.hubKeys ??= []).push(input);
        continue;
      }
      if (result.path === "skills sync" && option === "agent") {
        const input = tokens.shift();
        if (!input || input.startsWith("-")) syntax("--agent needs a value.");
        (result.agents ??= []).push(input);
        continue;
      }
      if (
        (result.path === "skills set" || result.path === "skills remove") &&
        option === "type"
      ) {
        const input = tokens.shift();
        if (!input || input.startsWith("-")) syntax("--type needs a value.");
        (result.types ??= []).push(input);
        continue;
      }
      if (
        result.path === "skills remove" &&
        option === "global" &&
        Object.hasOwn(result.options, "global")
      )
        syntax("--global may be specified at most once.");
      if (result.path.startsWith("register ") && option === "swarm") {
        const input = tokens.shift();
        if (!input || input.startsWith("-")) syntax("--swarm needs a value.");
        result.registrySwarms!.push(input);
        flags.swarm = input;
        continue;
      }
      if (result.path === "templates render" && option === "template")
        syntax(
          "--template was removed. Use ipab templates render TEMPLATE NAME [DIR], with TEMPLATE first.",
        );
      if (result.path === "templates render" && option === "param") {
        const input = tokens.shift();
        if (!input || input.startsWith("--") || input.indexOf("=") < 1)
          syntax("--param requires KEY=VALUE.");
        (result.parameters ??= []).push(input);
        continue;
      }
      if (result.path === "swarm request" && option === "alias")
        syntax(
          "swarm request --alias was removed. First run ipab swarm set ALIAS CONFIG_URL, then ipab swarm request ALIAS.",
        );
      if (Object.hasOwn(result.options, option))
        syntax(`Duplicate option ${value}.`);
      if (booleans.includes(option)) result.options[option] = true;
      else if (values.includes(option)) {
        const input = tokens.shift();
        if (
          input === undefined ||
          (input.startsWith("--") &&
            !(
              (option === "resume" || option === "owner") &&
              /^[A-Za-z0-9_-]{43}$/.test(input)
            )) ||
          (input === "" &&
            !["swarm update", "profile", "templates render"].includes(
              result.path,
            ))
        )
          syntax(`${value} needs a value.`);
        result.options[option] = input;
      } else if (
        option === "name" &&
        ["swarm profile", "swarm request"].includes(result.path)
      )
        syntax(
          `Personal names are account-wide. Use ipab profile --name NAME instead.${result.path === "swarm profile" ? " For network configuration, use ipab --swarm URL_OR_ALIAS swarm profile --address MULTIADDR." : ""}`,
        );
      else syntax(`Unknown option "${value}".`);
    } else result.positional.push(value);
  }
  validateRefreshOptions(result.options);
  if (
    result.path === "search" &&
    result.options.current &&
    flags.swarm !== undefined
  )
    syntax("--current and --swarm are mutually exclusive.");
  if (
    result.path === "search" &&
    result.options.all &&
    (result.options.current || flags.swarm !== undefined)
  )
    syntax("--all is mutually exclusive with --current and --swarm.");
  if (
    result.path === "register list" &&
    (result.registrySwarms?.length ?? 0) > 1
  )
    syntax(
      "register list accepts --swarm at most once. Select one Swarm or omit it to use the current Swarm.",
    );
  if (result.path === "skills set") {
    if (!result.options.global && !(result.types?.length ?? 0))
      syntax("skills set requires --global and/or at least one --type SCHEMA.");
    for (const schema of result.types ?? [])
      if (!schema.startsWith("builtin:")) exactCid(schema, true);
  }
  if (result.path === "skills remove") {
    if (
      typeof result.options.global !== "string" &&
      !(result.types?.length ?? 0)
    )
      syntax(
        "skills remove requires --global NAME and/or at least one --type SCHEMA.",
      );
    if (
      typeof result.options.global === "string" &&
      (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(result.options.global) ||
        result.options.global.length > 64)
    )
      syntax(
        `Invalid global Skill name "${result.options.global}". Expected lowercase kebab-case (1..64 characters).`,
      );
    for (const schema of result.types ?? [])
      if (!schema.startsWith("builtin:")) exactCid(schema, true);
  }
  const counts: Record<string, [number, number]> = {
    daemon: [0, 0],
    "daemon ui": [0, 0],
    doctor: [0, 0],
    "skills list": [0, 0],
    "skills show": [1, 1],
    "skills set": [1, 1],
    "skills remove": [0, 0],
    "skills sync": [0, Number.MAX_SAFE_INTEGER],
    profile: [0, 0],
    "swarm create": [0, 0],
    "swarm request": [1, 1],
    "swarm approve": [1, 1],
    "swarm pivot grant": [1, 1],
    "swarm export": [0, 0],
    "swarm exclude": [1, 1],
    "swarm resume": [0, 0],
    "swarm profile": [0, 0],
    "swarm status": [0, 0],
    "swarm replicate": [0, 0],
    "swarm members": [0, 0],
    "swarm list": [0, 0],
    "swarm set": [2, 2],
    "swarm use": [1, 1],
    "swarm remove": [1, 1],
    "swarm update": [0, 0],
    "swarm join": [1, 1],
    "swarm connect": [1, 1],
    "hub init": [0, 0],
    "hub serve": [0, 0],
    "hub ui": [0, 1],
    "hub request list": [0, 0],
    "hub request review": [1, 1],
    "hub member list": [0, 0],
    "hub member add": [1, 1],
    "hub member remove": [1, 1],
    "hub authority update": [0, Number.MAX_SAFE_INTEGER],
    publish: [2, 2],
    get: [1, 1],
    search: [1, 1],
    "templates render": [2, 3],
    build: [0, 1],
    "bundle build": [1, 1],
    "bundle inspect": [1, 1],
    "bundle import": [1, 1],
    open: [1, 1],
    mcp: [0, 0],
    pin: [1, 1],
    unpin: [1, 1],
    "pin list": [0, 0],
    "pin show": [1, 1],
    "register list": [0, 0],
    "register set": [2, 2],
    "register remove": [1, 1],
    "templates list": [0, 0],
    "templates show": [1, 1],
    "templates set": [2, 2],
    "templates remove": [1, 1],
    "fs ls": [0, 1],
    "fs stat": [1, 1],
    "fs cat": [1, 1],
    "fs set": [1, 2],
    "fs rm": [1, 1],
    "config get": [0, 1],
    "config set": [2, 2],
    "config reset": [1, 1],
    "store usage": [0, 0],
    "store gc": [0, 0],
    "history list": [0, 0],
    "history show": [1, 1],
    "history remove": [0, Number.MAX_SAFE_INTEGER],
  };
  if (result.options["with-source"] && result.options["without-source"])
    syntax("--with-source and --without-source are mutually exclusive.");
  const [minimum, maximum] = counts[result.path]!;
  if (result.path === "profile" && flags.swarm !== undefined)
    syntax("Personal profile is account-wide; do not pass --swarm.");
  if (
    result.positional.length &&
    [
      "swarm status",
      "swarm update",
      "swarm resume",
      "swarm profile",
      "swarm export",
      "swarm members",
    ].includes(result.path)
  )
    syntax(
      `Swarm target positionals are no longer supported. Use ipab --swarm URL_OR_ALIAS ${result.path} instead.`,
    );
  if (result.positional.length < minimum || result.positional.length > maximum)
    syntax(`Invalid arguments.\n${help(result.path)}`);
  if (result.template)
    syntax(
      'Custom per-association argv is unsupported. Remove "-- TEMPLATE..."; open passes only the content CID. Adapt the App or use ipab exec APP_CID ARGS.',
    );
  if (result.path === "history remove") {
    const selected = values.some((value) =>
      Object.hasOwn(result.options, value),
    );
    if (
      (!selected && !result.positional.length) ||
      (selected && result.positional.length)
    )
      syntax("history remove requires explicit IDs OR filters, not both.");
  }
  // Validate syntactic values before state access, let alone a backend connection.
  if (["pin", "unpin", "pin show"].includes(result.path)) {
    const reference = result.positional[0]!;
    if (reference.startsWith("builtin:") && result.path !== "pin show")
      syntax(
        "Packaged builtin references are read-only; they cannot be pinned or unpinned.",
      );
    if (
      !(result.path === "pin show" && reference.startsWith("builtin:")) &&
      !parseNameReference(reference)
    )
      exactCid(reference);
  }
  if (result.path === "publish") {
    formalName(result.positional[0]!);
    if (typeof result.options.expect === "string")
      exactCid(result.options.expect);
  }
  if (
    result.path.startsWith("templates ") &&
    result.path !== "templates render"
  ) {
    if (result.positional[0] !== undefined) templateName(result.positional[0]);
    if (typeof result.options.expect === "string")
      exactCid(result.options.expect);
    if (result.path === "templates remove" && !result.options.expect)
      syntax("templates remove requires --expect OLD_TARGET_CID.");
  }
  if (result.path === "fs ls" && result.positional[0] !== undefined) {
    parseFsReadTarget(result.positional[0], {
      allowRoot: true,
      allowTrailingSlash: true,
    });
  }
  if (result.path === "fs stat") {
    parseFsReadTarget(result.positional[0], {
      allowRoot: true,
      allowTrailingSlash: true,
    });
  }
  if (result.path === "fs cat") {
    parseFsReadTarget(result.positional[0], {
      allowRoot: true,
      allowTrailingSlash: false,
    });
    if (typeof result.options.offset === "string") {
      if (!/^\d+$/.test(result.options.offset)) {
        syntax("Invalid --offset; expected a non-negative integer.");
      }
      const offset = Number(result.options.offset);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        syntax("Invalid --offset; expected a non-negative integer.");
      }
    }
    if (typeof result.options.limit === "string") {
      if (!/^\d+$/.test(result.options.limit)) {
        syntax("Invalid --limit; expected a positive integer.");
      }
      const limit = Number(result.options.limit);
      if (!Number.isSafeInteger(limit) || limit < 1) {
        syntax("Invalid --limit; expected a positive integer.");
      }
    }
  }
  if (result.path === "fs set") {
    normalizeSwarmFsPath(result.positional[0], {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    if (
      (result.positional[1] !== undefined) ===
      (result.options.source !== undefined)
    )
      syntax("fs set requires exactly one CID or --source SOURCE.");
    if (result.positional[1] !== undefined) exactCid(result.positional[1]);
    if (typeof result.options.expect === "string")
      exactCid(result.options.expect);
    if (result.options.expect !== undefined && result.options.replace)
      syntax("--expect and --replace are mutually exclusive.");
  }
  if (result.path === "fs rm") {
    normalizeSwarmFsPath(result.positional[0], {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    if (typeof result.options.expect === "string")
      exactCid(result.options.expect);
  }
  if (result.path.startsWith("config ") && result.positional[0]) {
    if (
      !(result.path === "config get" && result.positional[0] === "state-dir") &&
      !(result.path === "config reset" && result.positional[0] === "store.rpc")
    )
      configKey(result.positional[0]);
    if (result.path === "config set") {
      if (result.positional[0] === "pointers.apiKey") {
        if (result.positional[1] !== "-")
          syntax(
            "Set pointers.apiKey using '-' and piped stdin; never put the key in command-line arguments.",
          );
      } else
        parseValue(configKey(result.positional[0]), result.positional[1], true);
    }
  }
  if (typeof result.options.limit === "string")
    parseValue("history.limit", result.options.limit, true);
  if (result.options.output === "-")
    syntax("CAR output requires a file path; binary stdout is not supported.");
  if (
    (result.path === "swarm join" || result.path === "swarm connect") &&
    typeof result.options.owner !== "string"
  )
    syntax(`${result.path} requires --owner OWNER_PUBLIC_KEY.`);
  if (result.path === "hub request review") {
    const approve = Boolean(result.options.approve);
    const reject = Boolean(result.options.reject);
    if (approve === reject)
      syntax(
        "hub request review requires exactly one of --approve or --reject.",
      );
  }
  if (
    result.path === "hub authority update" &&
    result.positional.length === 0 &&
    (result.hubKeys?.length ?? 0) === 0
  )
    syntax("hub authority update requires at least one Hub public key.");
  if (result.path === "doctor" && result.options.yes && !result.options.fix)
    syntax("doctor --yes requires --fix.");
  return result;
}

async function performCli(
  argv: readonly string[],
  io: IO,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let cliHandle: CliClientHandle | undefined;
  let daemonStore: IpfsStore | undefined;
  try {
    const parsed = parse(argv);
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
      if (typeof pkg.version !== "string" || !pkg.version.trim())
        throw new HostError("CLI package is missing its version.");
      io.out(pkg.version);
      return 0;
    }
    if (parsed.path === "history remove" && !parsed.options.yes && !io.tty)
      syntax("Non-interactive history remove requires --yes.");

    const stateDir = stateLocation(parsed.flags, env).path;

    // Exempt command #3: doctor (never auto-starts Daemon)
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
        io.out(parsed.flags.json ? JSON.stringify(result) : doctorText(result));
        return result.ready ? 0 : 1;
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
      }
    }

    // Exempt command #4: daemon (foreground daemon host itself)
    if (parsed.path === "daemon") {
      if (parsed.flags.json)
        syntax(
          "--json is not supported for daemon; diagnostics are written to stderr.",
        );
      const [
        { IpfsStore },
        { builtinContent },
        { serveDaemon },
        { swarmDaemon },
        { syncDaemonSwarm },
      ] = await Promise.all([
        import("@ipab/ipfs-store"),
        import("./builtins.js"),
        import("./daemon.js"),
        import("./swarm.js"),
        import("./skills.js"),
      ]);
      const builtins = await builtinContent();
      const bootState = new State(stateDir, builtins.pins, env);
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
      daemonStore = new IpfsStore(
        await storeConfiguration(val("store.gateway"), env),
      );
      const context: SwarmContext = {
        get store() {
          return daemonStore!;
        },
        set store(next) {
          daemonStore = next;
        },
        env,
        stateDir,
        cacheTtl: Number(val("swarm.cacheTtl")),
        syncInterval: Number(val("swarm.syncInterval")),
        listen: val("swarm.listen") === "loopback" ? "loopback" : "lan",
        ...(items.find((item) => item.key === "swarm.pivot")!.source ===
        "default"
          ? {}
          : { pivot: Boolean(val("swarm.pivot")) }),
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
        ...(typeof val("pointers.service") === "string"
          ? { pointerService: String(val("pointers.service")) }
          : {}),
        ...(typeof val("pointers.apiKey") === "string"
          ? { pointerApiKey: String(val("pointers.apiKey")) }
          : {}),
      };
      const controller = new AbortController();
      const interrupt = () => {
        controller.abort();
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      try {
        await swarmDaemon(context, controller.signal, (ctx, url, report) =>
          syncDaemonSwarm(ctx, url, undefined, report),
        );
      } catch (cause) {
        if (!controller.signal.aborted) throw cause;
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
      }
      return 0;
    }

    // Exempt recovery: config reset store.rpc runs directly on local State so
    // legacy store.rpc recovery is never blocked by Daemon startup calling state.config().
    if (
      parsed.path === "config reset" &&
      parsed.positional[0] === "store.rpc"
    ) {
      const localState = new State(stateDir, [], env);
      try {
        localState.resetConfig("store.rpc");
      } finally {
        localState.close();
      }
      io.out(
        parsed.flags.json
          ? JSON.stringify({ reset: ["store.rpc"] })
          : "Removed legacy store.rpc configuration. Existing Kubo pins and content are unchanged.",
      );
      return 0;
    }

    // Stateless local build when --no-import is set (never touches IpfsStore or spawns a Daemon).
    if (
      (parsed.path === "build" || parsed.path === "bundle build") &&
      Boolean(parsed.options["no-import"])
    ) {
      const [{ assembleBundle }, { buildBundle }, { message }] =
        await Promise.all([
          import("./assembly.js"),
          import("./authoring.js"),
          import("./errors.js"),
        ]);
      let savedConfig: Partial<
        Record<ConfigKey, string | number | boolean | null>
      > = {};
      if (existsSync(join(stateDir, "state.sqlite"))) {
        const localState = new State(stateDir, [], env);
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
        if (parsed.path === "build") {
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
        io.out(parsed.flags.json ? JSON.stringify(result) : human);
        return 0;
      } catch (cause) {
        if (cancelled) {
          io.err(message(cause));
          return cancelled;
        }
        throw cause;
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
      }
    }

    // Stateless local CAR inspection (never touches state.sqlite, IpfsStore, or spawns a Daemon).
    if (parsed.path === "bundle inspect") {
      const target = parsed.positional[0]!;
      const looksLikeCarPath =
        !target.startsWith("ipab://") &&
        !target.startsWith("builtin:") &&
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
          const [{ inspectBundle }, { message }] = await Promise.all([
            import("./authoring.js"),
            import("./errors.js"),
          ]);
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
            io.out(parsed.flags.json ? JSON.stringify(result) : human);
            return 0;
          } catch (cause) {
            if (cancelled) {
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

    // Hub commands and zero-Kubo Hub Swarm operations never start a local Daemon or Kubo.
    if (
      parsed.path.startsWith("hub ") ||
      parsed.path === "swarm join" ||
      parsed.path === "swarm connect"
    ) {
      const { runHubCommand } = await import("./hub-cli.js");
      return await runHubCommand(parsed, stateDir, io, env);
    }

    if (parsed.path === "swarm remove" || parsed.path === "swarm use") {
      const hubEntry = await resolveHubSwarm(stateDir, parsed.positional[0]!);
      if (hubEntry) {
        const { runHubSwarmOperation } = await import("./hub-cli.js");
        return await runHubSwarmOperation(parsed, hubEntry, stateDir, io, env);
      }
    }

    if (
      [
        "swarm status",
        "swarm members",
        "swarm profile",
        "fs ls",
        "fs stat",
        "fs set",
        "fs rm",
        "publish",
        "get",
      ].includes(parsed.path)
    ) {
      const uriSwarm =
        (parsed.path === "publish" || parsed.path === "get") &&
        parsed.positional[0]
          ? (() => {
              try {
                return parseNameReference(parsed.positional[0])?.swarm;
              } catch {
                return undefined;
              }
            })()
          : undefined;
      const candidateRef = uriSwarm ?? parsed.flags.swarm;
      let hubEntry = candidateRef
        ? await resolveHubSwarm(stateDir, candidateRef)
        : undefined;
      if (!hubEntry && candidateRef === undefined) {
        const defaultHubAlias = await getDefaultHubSwarmAlias(stateDir);
        if (defaultHubAlias) {
          hubEntry = await getHubSwarm(stateDir, defaultHubAlias);
        }
      }
      if (hubEntry) {
        const { runHubSwarmOperation } = await import("./hub-cli.js");
        return await runHubSwarmOperation(parsed, hubEntry, stateDir, io, env);
      }
      if (
        parsed.path === "swarm profile" &&
        (parsed.options.name !== undefined ||
          parsed.options.description !== undefined)
      ) {
        syntax(
          "Personal names are account-wide. Use ipab profile --name NAME instead. For network configuration, use ipab --swarm URL_OR_ALIAS swarm profile --address MULTIADDR.",
        );
      }
    }

    if (parsed.path === "swarm list") {
      const hubSwarms = await listHubSwarms(stateDir);
      if (hubSwarms.length > 0 && !existsSync(join(stateDir, "state.sqlite"))) {
        const defaultHubAlias = await getDefaultHubSwarmAlias(stateDir);
        const savedHub = defaultHubAlias
          ? hubSwarms.find((entry) => entry.alias === defaultHubAlias)
          : undefined;
        const flagHub = parsed.flags.swarm
          ? await resolveHubSwarm(stateDir, parsed.flags.swarm)
          : undefined;
        const savedCurrent = savedHub ? savedHub.url : null;
        const effectiveCurrent = flagHub
          ? flagHub.url
          : parsed.flags.swarm === LOCAL_SWARM_ALIAS
            ? LOCAL_SWARM_URL
            : (savedCurrent ?? LOCAL_SWARM_URL);
        const source = parsed.flags.swarm
          ? "flag"
          : savedCurrent
            ? "user"
            : "default";
        const allSwarms = [
          { configUrl: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS, local: true },
          ...hubSwarms.map((entry) => ({
            configUrl: entry.url,
            alias: entry.alias,
            local: false,
            hub: true,
            owner: entry.owner,
            ...(entry.swarmId ? { swarmId: entry.swarmId } : {}),
          })),
        ];
        io.out(
          parsed.flags.json
            ? JSON.stringify({
                swarms: allSwarms,
                savedCurrent,
                effectiveCurrent,
                source,
              })
            : alignedRows(
                allSwarms.map((entry) => [
                  `${entry.configUrl === effectiveCurrent ? "*" : " "} ${entry.alias}${entry.local ? " [local]" : " [hub]"}`,
                  entry.configUrl,
                ]),
              ).join("\n"),
        );
        return 0;
      }
    }

    if (parsed.path === "mcp") {
      const [{ daemonClientEndpoint }, { runMcpStdioProxy }] =
        await Promise.all([import("./daemon.js"), import("./mcp-bridge.js")]);
      const existing = await daemonClientEndpoint(stateDir);
      const useEphemeral =
        !existing &&
        process.env.VITEST === "true" &&
        env.IPAB_DAEMON_AUTOSTART !== "1" &&
        process.env.IPAB_DAEMON_AUTOSTART !== "1";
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

    // All remaining commands go through the local Daemon HTTP loopback API.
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

    if (parsed.path === "daemon ui") {
      const { openLoopbackUrl } = await import("./daemon.js");
      const live = await client.resolveEndpoint();
      const endpoint = {
        pid: live.pid,
        port: live.port,
        url: live.url,
        stateDir: live.stateDir,
      };
      const opened = Boolean(parsed.options.open);
      if (opened) openLoopbackUrl(endpoint.url);
      emit(
        { ...endpoint, opened },
        opened ? `Opened daemon status UI: ${endpoint.url}` : endpoint.url,
      );
      return 0;
    }

    const includeConfigSecrets = ![
      "swarm members",
      "profile",
      "swarm status",
      "swarm set",
    ].includes(parsed.path);
    const [configSnapshot, swarmsSnapshot] = await Promise.all([
      client.host.getConfig(undefined, {
        includeSecrets: includeConfigSecrets,
      }),
      client.swarms.list(),
    ]);
    const registeredSwarms: RegisteredSwarm[] = swarmsSnapshot.swarms;
    const resolveSwarm = (reference: string) =>
      resolveSwarmFromList(registeredSwarms, reference);

    const flagHubForList =
      parsed.path === "swarm list" && parsed.flags.swarm !== undefined
        ? await resolveHubSwarm(stateDir, parsed.flags.swarm)
        : undefined;
    const effectiveFlagsForDaemon: GlobalOptions = flagHubForList
      ? {
          json: parsed.flags.json,
          ...(parsed.flags.stateDir !== undefined
            ? { stateDir: parsed.flags.stateDir }
            : {}),
          ...(parsed.flags.storeGateway !== undefined
            ? { storeGateway: parsed.flags.storeGateway }
            : {}),
        }
      : parsed.flags;

    const savedConfig = configSnapshot.saved ?? {};
    const computedItems = effectiveConfig(
      savedConfig,
      effectiveFlagsForDaemon,
      env,
      resolveSwarm,
    );
    const items = computedItems.map((item) => {
      if (item.key === "pointers.apiKey") {
        const fromDaemon = configSnapshot.items.find(
          (entry) => entry.key === "pointers.apiKey",
        );
        if (fromDaemon && item.source === "default") return fromDaemon;
      }
      return visibleConfig(item);
    });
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
        effectiveFlagsForDaemon,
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
      if (!selectedSwarm)
        syntax(
          "Select a Swarm with ipab --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS.",
        );
      return selectedSwarm;
    };

    const explicitRefresh: boolean | undefined =
      parsed.options.refresh || parsed.options.force
        ? true
        : parsed.options["no-refresh"] || parsed.options["no-force"]
          ? false
          : undefined;

    const stateDirectory = configSnapshot.stateDir ?? stateDir;
    if (parsed.path === "open" || parsed.path.startsWith("register ")) {
      if (configSnapshot.legacyRegistrationCount)
        io.err(
          `Legacy User registrations are inactive. ${configSnapshot.legacyRegistrationCount} entries are preserved in legacy_user_registrations in the state database under ${stateDirectory}; nothing was uploaded or deleted. Custom per-association argv is unsupported. Review the archived values and explicitly run ipab register set TYPE_CID APP_CID --swarm URL_OR_ALIAS to publish only intended associations.`,
        );
    }
    if (configSnapshot.legacyPinCount)
      io.err(
        `Legacy local pin names are inactive: ${configSnapshot.legacyPinCount} records are preserved in legacy_named_pins under ${stateDirectory}. Retention and original Store owners are unchanged; inspect ipab pin list and release intended archived holders with ipab unpin EXACT_CID.`,
      );

    const [first, second] = parsed.positional;

    if (parsed.path === "swarm list") {
      const hubSwarms = await listHubSwarms(stateDir);
      const defaultHubAlias = hubSwarms.length
        ? await getDefaultHubSwarmAlias(stateDir)
        : null;
      const result = { swarms: registeredSwarms, ...selection() };
      const savedHub = defaultHubAlias
        ? hubSwarms.find((entry) => entry.alias === defaultHubAlias)
        : undefined;
      const effectiveCurrent = flagHubForList
        ? flagHubForList.url
        : parsed.flags.swarm !== undefined
          ? result.effectiveCurrent
          : (savedHub?.url ?? result.effectiveCurrent);
      const savedCurrent = savedHub?.url ?? result.savedCurrent;
      const source = flagHubForList
        ? "flag"
        : savedHub && result.source === "default"
          ? "user"
          : result.source;
      const jsonSwarms = [
        ...result.swarms.map((entry) => ({
          configUrl: entry.cid,
          alias: entry.alias,
          local: Boolean(entry.local),
        })),
        ...hubSwarms.map((entry) => ({
          configUrl: entry.url,
          alias: entry.alias,
          local: false,
          hub: true,
          owner: entry.owner,
          ...(entry.swarmId ? { swarmId: entry.swarmId } : {}),
        })),
      ];
      emit(
        {
          ...result,
          source,
          savedCurrent,
          effectiveCurrent,
          swarms: jsonSwarms,
        },
        [
          ...alignedRows([
            ...result.swarms.map((entry) => [
              `${entry.cid === effectiveCurrent ? "*" : " "} ${entry.alias ?? entry.cid}${entry.local ? " [local]" : ""}`,
              entry.cid,
            ]),
            ...hubSwarms.map((entry) => [
              `${entry.url === effectiveCurrent ? "*" : " "} ${entry.alias} [hub]`,
              entry.url,
            ]),
          ]),
          ...(source === "flag" && effectiveCurrent !== savedCurrent
            ? [
                `Selected via --swarm: ${printable(String(jsonSwarms.find((entry) => entry.configUrl === effectiveCurrent)?.alias ?? effectiveCurrent ?? "(none)"))}; saved default: ${printable(String(jsonSwarms.find((entry) => entry.configUrl === savedCurrent)?.alias ?? savedCurrent ?? "(none)"))}.`,
              ]
            : []),
        ].join("\n"),
      );
      return 0;
    }

    if (
      parsed.path.startsWith("templates ") &&
      parsed.path !== "templates render"
    ) {
      const configUrl = requireSwarm();
      const expected =
        typeof parsed.options.expect === "string"
          ? parsed.options.expect
          : undefined;
      if (parsed.path === "templates list") {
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
            "No templates registered in this Swarm.\nAdd a template: ipab templates set NAME SOURCE",
          )}`,
        );
      } else if (parsed.path === "templates show") {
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
      } else if (parsed.path === "templates set") {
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

    if (parsed.path.startsWith("register ")) {
      const { message } = await import("./errors.js");
      const references = parsed.registrySwarms?.length
        ? parsed.registrySwarms
        : selectedSwarm
          ? [selectedSwarm]
          : [];
      if (!references.length)
        throw new HostError(
          "Register requires a selected Swarm. Pass --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS.",
        );
      const targets = [
        ...new Set(references.map((reference) => resolveSwarm(reference))),
      ];
      const results: (
        | { items: Association[] }
        | { association: Association }
        | { removed: string[] }
      )[] = [];
      const completed: string[] = [];
      const human: string[] = [];
      const resolvedApp =
        parsed.path === "register set"
          ? await resolveLocalPathIfPresent(second!)
          : undefined;
      if (parsed.path === "register set" && targets.length > 1) {
        const batch = await client.swarms.fsSet(
          {
            swarm: targets[0]!,
            swarms: [targets[0]!, ...targets.slice(1)],
            kind: "register",
            schema: first!,
            app: resolvedApp!,
            argv: parsed.template ?? ["%"],
            replace: Boolean(parsed.options.replace),
          },
          { ndjson: true },
        );
        for (let i = 0; i < targets.length; i++) {
          const association = batch.associations[i]!;
          results.push({ association });
          human.push(
            `${targets[i]}: ${association.schemaCid} → ${association.appCid} ${JSON.stringify(association.argv)}`,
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
          if (parsed.path === "register list") {
            const response = (await client.swarms.fsLs(
              { swarm: configUrl, kind: "register" },
              { ndjson: true },
            )) as unknown as { items: Association[]; alias: string | null };
            results.push({ items: response.items });
            human.push(
              `Swarm: ${response.alias ? printable(response.alias) : "(no local alias)"}\nConfig URL: ${configUrl}\nAssociations: ${response.items.length}\n\n${table(
                ["TYPE CID", "APP CID"],
                response.items.map((item) => [item.schemaCid, item.appCid]),
                "No associations registered in this Swarm.\nRegister an App: ipab register set TYPE_CID APP_CID --swarm URL_OR_ALIAS",
              )}`,
            );
          } else if (parsed.path === "register set") {
            const association = await client.swarms.fsSet(
              {
                swarm: configUrl,
                kind: "register",
                schema: first!,
                app: resolvedApp!,
                argv: parsed.template ?? ["%"],
                replace: Boolean(parsed.options.replace),
              },
              { ndjson: true },
            );
            results.push({ association });
            human.push(
              `${configUrl}: ${association.schemaCid} → ${association.appCid} ${JSON.stringify(association.argv)}`,
            );
          } else {
            const response = (await client.swarms.fsRm(
              { swarm: configUrl, kind: "register", schema: first! },
              { ndjson: true },
            )) as unknown as { removed: string };
            results.push({ removed: [response.removed] });
            human.push(
              `${configUrl}: removed association for ${response.removed}.`,
            );
          }
          completed.push(configUrl);
        } catch (cause) {
          throw new HostError(
            parsed.path === "register list"
              ? `Cannot list associations for Swarm ${configUrl}: ${message(cause)}`
              : `Registry operation failed for ${configUrl}: ${message(cause)}. Completed Swarms: ${completed.length ? completed.join(", ") : "(none)"}. Multiple Swarm edits are not atomic.`,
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
      case "profile": {
        const changes = {
          ...(typeof parsed.options.name === "string"
            ? { name: parsed.options.name }
            : {}),
          ...(typeof parsed.options.description === "string"
            ? { description: parsed.options.description }
            : {}),
        };
        if (!Object.keys(changes).length) {
          const profile = (await client.swarms.identity({
            ndjson: true,
          })) as {
            name: string;
            description: string;
            publicKey: string;
            updatedAt: string | null;
          };
          emit(
            { profile, localPersisted: profile.updatedAt !== null },
            `Name: ${printable(profile.name)}\nDescription: ${printable(profile.description)}\nPublic key: ${profile.publicKey}`,
          );
        } else {
          const result = (await client.swarms.governance("profile", changes, {
            ndjson: true,
          })) as Awaited<ReturnType<typeof updateAccountProfile>>;
          emit(
            result,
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
              "Profile saved locally, but some Swarms failed. Retry the profile update or normally activate each failed membership to synchronize it.",
            );
            return 1;
          }
        }
        break;
      }
      case "swarm use": {
        const resolvedUrl = resolveSwarm(first!);
        const registered = registeredSwarms.some(
          (entry) => entry.cid === resolvedUrl,
        );
        if (!registered) {
          throw new HostError(
            `Unknown Swarm "${first!}". Run ipab swarm list or register it with ipab swarm set ALIAS CONFIG_URL.`,
          );
        }
        await client.host.setConfig("swarm.default", resolvedUrl, {
          fromString: true,
        });
        if ((await getDefaultHubSwarmAlias(stateDir)) !== null) {
          await setDefaultHubSwarmAlias(stateDir, null);
        }
        const result = selection(resolvedUrl);
        emit(result, `Saved current swarm: ${result.savedCurrent}`);
        if (result.source === "flag" || result.source === "env")
          io.err(
            `The saved default is overridden by ${result.source}: ${result.effectiveCurrent}.`,
          );
        break;
      }
      case "swarm remove": {
        const result = await client.swarms.remove({ swarm: first! });
        emit(
          result,
          `Removed registration ${result.removed}. Credentials, content and remote membership are unchanged.`,
        );
        break;
      }
      case "swarm set": {
        swarmAlias(first!);
        const cid = swarmUrl(second!);
        const previous = registeredSwarms.find(
          (entry) => entry.alias === first,
        );
        if (previous && previous.cid !== cid) {
          io.err(`Swarm alias ${first}: ${previous.cid} -> ${cid}`);
          if (
            !parsed.options.yes &&
            (!io.tty ||
              !(await io.confirm(
                `Retarget local Swarm alias "${first}" from ${previous.cid} to ${cid}?`,
              )))
          )
            throw new HostError(
              "Alias unchanged. Retargeting requires --yes or interactive confirmation.",
            );
        }
        const entry = await client.swarms.set({
          alias: first!,
          url: cid,
          expectedTarget: previous?.cid ?? null,
        });
        emit(entry, `Set local swarm alias ${entry.alias} (${cid}).`);
        break;
      }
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
          if (
            parsedTarget.swarm !== undefined &&
            parsed.flags.swarm !== undefined
          ) {
            const uriSwarmUrl = resolveSwarm(parsedTarget.swarm);
            const flagSwarmUrl = resolveSwarm(parsed.flags.swarm);
            if (uriSwarmUrl !== flagSwarmUrl) {
              syntax(
                `Target URI selects Swarm "${parsedTarget.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
              );
            }
          }
          const swarmUrl =
            parsedTarget.swarm !== undefined
              ? resolveSwarm(parsedTarget.swarm)
              : requireSwarm();
          requestParams = {
            swarm: swarmUrl,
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
          if (
            parsedTarget.swarm !== undefined &&
            parsed.flags.swarm !== undefined
          ) {
            const uriSwarmUrl = resolveSwarm(parsedTarget.swarm);
            const flagSwarmUrl = resolveSwarm(parsed.flags.swarm);
            if (uriSwarmUrl !== flagSwarmUrl) {
              syntax(
                `Target URI selects Swarm "${parsedTarget.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
              );
            }
          }
          const swarmUrl =
            parsedTarget.swarm !== undefined
              ? resolveSwarm(parsedTarget.swarm)
              : requireSwarm();
          requestParams = {
            swarm: swarmUrl,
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
        const lines = [
          `Path: ${result.path || "/"}`,
          `CID: ${result.cid ?? "(virtual)"}`,
          `Kind: ${result.kind}`,
          `Size: ${result.size !== null ? String(result.size) : "unavailable"}`,
          ...(result.kind === "directory" && result.isBundle !== undefined
            ? [`Bundle: ${result.isBundle ? "yes" : "no"}`]
            : []),
          ...(result.kind === "directory" && result.entryCount !== undefined
            ? [`Entries: ${result.entryCount}`]
            : []),
          result.snapshotVersion === "cid"
            ? `Source: ipfs://${result.rootCid}`
            : `Swarm: ${result.swarm}`,
          `Snapshot: ${
            result.snapshotVersion === "cid"
              ? "direct CID (read-only)"
              : result.snapshotVersion === "legacy"
                ? "legacy (read-only virtual)"
                : "v7"
          }`,
        ];
        emit(result, lines.join("\n"));
        break;
      }
      case "fs cat": {
        const parsedTarget = parseFsReadTarget(first, {
          allowRoot: true,
          allowTrailingSlash: false,
        });
        const raw = Boolean(parsed.options.raw);
        const offset =
          typeof parsed.options.offset === "string"
            ? Number(parsed.options.offset)
            : undefined;
        const limit =
          typeof parsed.options.limit === "string"
            ? Number(parsed.options.limit)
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
          if (
            parsedTarget.swarm !== undefined &&
            parsed.flags.swarm !== undefined
          ) {
            const uriSwarmUrl = resolveSwarm(parsedTarget.swarm);
            const flagSwarmUrl = resolveSwarm(parsed.flags.swarm);
            if (uriSwarmUrl !== flagSwarmUrl) {
              syntax(
                `Target URI selects Swarm "${parsedTarget.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
              );
            }
          }
          const swarmUrl =
            parsedTarget.swarm !== undefined
              ? resolveSwarm(parsedTarget.swarm)
              : requireSwarm();
          requestParams = {
            ...(first !== undefined ? { target: first } : {}),
            swarm: swarmUrl,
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
          ...(limit !== undefined ? { limit } : {}),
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
      case "swarm replicate": {
        const result = (await client.swarms.replicate(
          {
            swarm: requireSwarm(),
            ...(typeof parsed.options.pivot === "string"
              ? { pivot: parsed.options.pivot }
              : {}),
          },
          { ndjson: true },
        )) as Awaited<ReturnType<typeof replicateSwarm>>;
        emit(
          result,
          [
            `HEAD: ${result.headCid}`,
            ...result.results.map(
              (entry) =>
                `${entry.peerId}: ${entry.status}${entry.error ? ` (${entry.error})` : ""}`,
            ),
          ].join("\n"),
        );
        break;
      }
      case "skills show": {
        const named = parseNameReference(first!);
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
      case "skills set": {
        const targetSwarm = requireSwarm();
        const skill = await resolveLocalPathIfPresent(first!);
        const result = await client.swarms.fsSet(
          {
            swarm: targetSwarm,
            kind: "skill",
            skill,
            global: Boolean(parsed.options.global),
            types: parsed.types ?? [],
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
      case "skills remove": {
        const targetSwarm = requireSwarm();
        const globalName =
          typeof parsed.options.global === "string"
            ? parsed.options.global
            : undefined;
        const result = (await client.swarms.fsRm(
          {
            swarm: targetSwarm,
            kind: "skill",
            ...(globalName !== undefined ? { globalName } : {}),
            types: parsed.types ?? [],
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
      case "skills list": {
        const targetSwarm = requireSwarm();
        const result = (await client.swarms.fsLs(
          {
            swarm: targetSwarm,
            kind: "skills",
            names: parsed.positional,
            agents: parsed.agents ?? [],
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
            ["TYPE CID", "SKILL NAME", "SKILL CID"],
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
      case "skills sync": {
        const targetSwarm = requireSwarm();
        const syncParams = {
          swarm: targetSwarm,
          names: parsed.positional,
          agents: parsed.agents ?? [],
          overrideExisting: Boolean(parsed.options["override-existing"]),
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
                  "Skill sync requires --yes or interactive consent. Use --override-existing to authorize replacing existing Skills; source and link conflicts remain protected.",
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
      case "pin": {
        io.err("Fetching, verifying and retaining content...");
        const result = await client.store.addPin(
          {
            ref: first!,
            swarm: selectedSwarm,
            refresh: explicitRefresh,
          },
          { ndjson: true },
        );
        emit(
          result,
          `${result.reference} → ${result.cid}\nStatus: ${result.freshness}`,
        );
        break;
      }
      case "swarm members": {
        const result = (await client.swarms.members(
          {
            swarm: requireSwarm(),
            refresh: Boolean(parsed.options.refresh || parsed.options.force),
          },
          { ndjson: true },
        )) as Awaited<ReturnType<typeof swarmMembers>>;
        if (result.mode === "local") {
          emit(
            result,
            [
              "Swarm: local (Built-in single-machine Swarm)",
              "Mode: local",
              "Members: local user only (single-machine; no remote collaborators or HOME identity required)",
            ].join("\n"),
          );
          break;
        }
        emit(
          result,
          [
            `Directory: ${result.cache.source} (${result.cache.freshness}), observed ${result.cache.updatedAt}`,
            `Daemon: ${result.local.status}, observed ${result.local.updatedAt ?? "unknown"}; control-plane verified ${result.local.verifiedAt ?? "unknown"}`,
            table(
              ["NAME", "DESCRIPTION", "ROLE", "PIVOT", "PUBLIC KEY"],
              result.members.map((member) => [
                member.name,
                member.description,
                member.role,
                member.pivot ? (member.localStatus ?? "candidate") : "-",
                member.publicKey,
              ]),
              "No members.",
            ),
          ].join("\n"),
        );
        if (result.local.error)
          io.err(
            `Local Pivot observations (${result.local.status}): ${printable(result.local.error)}`,
          );
        break;
      }
      case "swarm export": {
        const output =
          typeof parsed.options.output === "string"
            ? resolve(parsed.options.output)
            : "";
        const result = (await client.swarms.governance(
          "export",
          { swarm: requireSwarm(), output },
          { ndjson: true },
        )) as { member: string };
        emit({ member: result.member }, result.member);
        break;
      }
      case "swarm pivot grant": {
        const url = requireSwarm();
        if (!parsed.options.yes)
          syntax(
            "Granting Pivot HEAD receipt authority requires --yes; revoking it requires swarm exclude.",
          );
        const result = (await client.swarms.governance(
          "pivot-grant",
          { swarm: url, member: first! },
          { ndjson: true },
        )) as Awaited<ReturnType<typeof grantPivotAuthority>>;
        emit(
          result,
          `Granted Pivot HEAD authority to ${result.member} on ${result.configUrl} (HEAD ${result.headId}). Revoking Pivot HEAD authority requires swarm exclude.`,
        );
        break;
      }
      case "swarm exclude": {
        const url = requireSwarm();
        if (!parsed.options.yes)
          syntax("Member removal is irreversible; --yes required.");
        await client.swarms.governance(
          "exclude",
          { swarm: url, member: first! },
          { ndjson: true },
        );
        emit({ url, completed: true }, `Organization switch complete: ${url}`);
        break;
      }
      case "swarm resume": {
        const url = requireSwarm();
        await client.swarms.governance(
          "resume",
          { swarm: url },
          { ndjson: true },
        );
        emit({ url, completed: true }, `Organization switch complete: ${url}`);
        break;
      }
      case "swarm profile": {
        const url = requireSwarm();
        const profile = await client.swarms.governance(
          "profile",
          {
            swarm: url,
            ...(typeof parsed.options.address === "string"
              ? { addresses: [parsed.options.address] }
              : {}),
            ...(typeof parsed.options.pivot === "string"
              ? {
                  pivot: Boolean(
                    parseValue("swarm.pivot", parsed.options.pivot, true),
                  ),
                }
              : {}),
          },
          { ndjson: true },
        );
        emit(profile, JSON.stringify(profile));
        break;
      }
      case "swarm update": {
        const cid = requireSwarm();
        const result = (await client.swarms.update(
          {
            swarm: cid,
            ...(typeof parsed.options.name === "string"
              ? { name: parsed.options.name }
              : {}),
            ...(typeof parsed.options.description === "string"
              ? { description: parsed.options.description }
              : {}),
          },
          { ndjson: true },
        )) as Awaited<ReturnType<typeof updateSwarm>>;
        emit(
          result,
          `Swarm: ${result.configUrl}\nName: ${printable(result.properties.name)}\nDescription: ${printable(result.properties.description)}\nHEAD ID: ${result.headId}\nConfig content CID: ${result.valueCid}`,
        );
        break;
      }
      case "search": {
        const result = (await client.swarms.search(
          {
            ...(parsed.options.all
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
      case "swarm status": {
        const { keyId } = await import("@ipab/bundle/pointer/crypto");
        const cid = requireSwarm();
        const status = (await client.swarms.status(
          {
            swarm: cid,
            refresh: Boolean(parsed.options.refresh || parsed.options.force),
          },
          { ndjson: true },
        )) as Awaited<ReturnType<typeof inspectSwarmStatus>>;
        if (status.mode === "local") {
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
              `  Names: ${status.local.names} (Templates: ${status.local.templates}, Skills: ${status.local.skills} [global: ${status.local.globalSkills}, types: ${status.local.typeSkills}], Registrations: ${status.local.registrations})`,
            ].join("\n"),
          );
          break;
        }
        const {
          head,
          config,
          networking,
          cache,
          lastWriter,
          state: contentState,
        } = status;
        const fingerprint = await keyId(config.owner);
        emit(
          {
            configUrl: cid,
            owner: config.owner,
            ownerFingerprint: fingerprint,
            epoch: config.epoch,
            scopeId: config.scopeId,
            headId: config.headId,
            cache,
            state: contentState,
            networking,
            root: head.root,
            valueCid: head.cid,
            lastWriter,
            properties: {
              name: config.name,
              description: config.description,
            },
          },
          [
            "Swarm",
            `  Directory: ${cache.source} (${cache.freshness}), observed ${cache.updatedAt}`,
            `  Name: ${printable(config.name)}`,
            `  Description: ${config.description ? printable(config.description) : "(none)"}`,
            "  Config URL:",
            `    ${cid}`,
            "",
            "Identity",
            "  Owner fingerprint:",
            `    ${fingerprint}`,
            "",
            "Content",
            "  HEAD (publication root):",
            `    ${head.root}`,
            "  Content CID (HEAD value):",
            `    ${head.cid}`,
            ...(lastWriter
              ? [
                  `  Last HEAD writer: ${lastWriter.name ? printable(lastWriter.name) : "(profile name unavailable)"}`,
                  `    Public key: ${lastWriter.subject}`,
                  `    PeerID: ${lastWriter.peerId ?? "unknown"}`,
                  `    Updated: ${lastWriter.updatedAt} (service time)`,
                  "    Last writer is not a confirmed content holder or the only copy.",
                ]
              : [
                  "  Last HEAD writer/time: unknown (legacy record or service without update metadata).",
                ]),
            `  State: ${contentState.status}. ${contentState.error}`,
            "",
            "Local networking",
            `  Daemon observations: ${networking.daemon.status}`,
            `  Updated: ${networking.daemon.updatedAt ?? "unknown"}`,
            `  Control-plane verified: ${networking.daemon.verifiedAt ?? "unknown"}`,
            ...(networking.daemon.error
              ? [`  Observation error: ${printable(networking.daemon.error)}`]
              : []),
            `  Connections observed: ${networking.connections.observedAt ?? "unknown"} (${networking.connections.freshness})`,
            ...(networking.connections.error
              ? [
                  `  Connection error: ${printable(networking.connections.error)}`,
                ]
              : []),
            table(
              [
                "PIVOT PEER ID",
                "LOCAL",
                "PROBE",
                "PROBED AT",
                "FAILURES",
                "RETRY AT",
                "CONNECTION",
                "READINESS",
              ],
              networking.pivots.map((pivot) => [
                pivot.peerId,
                pivot.localStatus ?? "unknown",
                `${pivot.probe.result} (${pivot.probe.freshness})`,
                pivot.probe.at ?? "-",
                pivot.failures === null ? "-" : String(pivot.failures),
                pivot.retryAt ?? "-",
                pivot.connection.status,
                pivot.readiness.status,
              ]),
              "No declared Pivots.",
            ),
            ...networking.pivots.flatMap((pivot) =>
              pivot.probe.error
                ? [
                    `  ${pivot.peerId} probe error: ${printable(pivot.probe.error)}`,
                  ]
                : [],
            ),
            ...(networking.connections.error
              ? []
              : [
                  table(
                    ["CONNECTED PEER ID", "TRANSPORT", "ADDRESS"],
                    networking.connections.peers.map((peer) => [
                      peer.peerId,
                      peer.transport,
                      peer.address,
                    ]),
                    "No observed peer connections.",
                  ),
                ]),
            "  Selected is configuration, not connection success. Relay connectivity does not guarantee content availability.",
          ].join("\n"),
        );
        break;
      }
      case "get": {
        const destination =
          typeof parsed.options.output === "string"
            ? resolve(parsed.options.output)
            : undefined;
        const result = (await client.store.export(
          {
            mode: "get",
            ref: first!,
            ...(destination !== undefined ? { destination } : {}),
            ...(selectedSwarm ? { swarm: selectedSwarm } : {}),
            raw: Boolean(parsed.options.raw),
            ...(explicitRefresh !== undefined
              ? { refresh: explicitRefresh }
              : {}),
          },
          { ndjson: true },
        )) as unknown as Record<string, unknown> & { directory: string };
        const payload = { ...result };
        delete payload.destination;
        const closing = cliHandle;
        cliHandle = undefined;
        await closing.close();
        emit(payload, result.directory);
        break;
      }
      case "swarm create": {
        const created = (await client.swarms.governance(
          "create",
          {
            ...(typeof parsed.options.service === "string"
              ? { service: parsed.options.service }
              : {}),
            ...(typeof parsed.options.resume === "string"
              ? { resume: parsed.options.resume }
              : {}),
            name: String(parsed.options.name ?? ""),
            description: String(parsed.options.description ?? ""),
            ...(typeof parsed.options.alias === "string"
              ? { alias: parsed.options.alias }
              : {}),
          },
          { ndjson: true },
        )) as {
          configUrl: string;
          alias: string | null;
          savedCurrent: string | null;
        };
        io.err(
          `Registered swarm ${created.alias ?? created.configUrl}. Saved current: ${created.savedCurrent ?? "(none)"}.`,
        );
        io.err(
          "Pivot replication is not yet confirmed. Keep this member online until a Pivot is ready; daemon will replicate automatically. Manual retry: ipab swarm replicate. Inspect readiness with ipab swarm status.",
        );
        emit({ configUrl: created.configUrl }, created.configUrl);
        break;
      }
      case "swarm request": {
        const output =
          typeof parsed.options.output === "string"
            ? parsed.options.output
            : undefined;
        const result = (await client.swarms.governance(
          "request",
          {
            swarm: first!,
            ...(output !== undefined ? { output, cwd: process.cwd() } : {}),
            ...(parsed.options.pivot ? { role: "pivot" } : {}),
          },
          { ndjson: true },
        )) as Awaited<ReturnType<typeof requestMembership>>;
        io.err(
          `Owner fingerprint: ${result.ownerFingerprint}\nVerify this fingerprint through an independent trusted channel before manually sending the Request file to the Owner.`,
        );
        if (result.file === undefined)
          io.out(JSON.stringify(result.request, null, 2));
        else {
          io.err(`Request saved to: ${result.file}`);
          if (parsed.flags.json)
            emit(
              {
                file: result.file,
                member: result.request.member,
                ownerFingerprint: result.ownerFingerprint,
              },
              "",
            );
        }
        break;
      }
      case "swarm approve": {
        const {
          verifiedRequest,
          verifiedRequestStream,
          membershipRequestSummary,
        } = await import("./swarm.js");
        const selected = requireSwarm();
        if (isLocalSwarm(selected))
          throw new HostError(
            `The built-in "${LOCAL_SWARM_ALIAS}" Swarm is a single-machine Swarm and does not support swarm approve.`,
          );
        if (first === "-" && !parsed.options.yes)
          syntax(
            "Reading a Request from stdin requires explicit --yes; no interactive confirmation is available.",
          );
        const request =
          first === "-"
            ? await verifiedRequestStream(
                (io.requestInput ?? processIO.requestInput!)(),
              )
            : await verifiedRequest(resolve(first!));
        if (request.configUrl !== selected)
          syntax(
            `Request belongs to ${request.configUrl}, not the selected Swarm. Use ipab --swarm ${request.configUrl} swarm approve REQUEST_FILE --yes.`,
          );
        io.err(await membershipRequestSummary(request));
        if (
          !parsed.options.yes &&
          (!io.tty ||
            !(await io.confirm(
              `Approve the verified ${parsed.options.pivot || request.role === "pivot" ? "pivot" : "ordinary"} Request from ${request.member} above? This grants ${parsed.options.pivot || request.role === "pivot" ? "current HEAD and " : ""}the member's profile write access; all reads are public.`,
            )))
        )
          throw new HostError(
            "Approval requires explicit --yes or interactive confirmation.",
          );
        const result = (await client.swarms.governance(
          "approve",
          {
            request,
            again: Boolean(parsed.options.again),
            pivot: Boolean(parsed.options.pivot),
          },
          { ndjson: true },
        )) as { approved: string };
        emit({ configUrl: result.approved }, result.approved);
        break;
      }
      case "publish": {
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
        io.err(
          `Locally protected payload: ${result.contentCid}. Use ipab unpin ${result.contentCid} to release this CID pin only; Name subscriptions and publication/history owners remain.`,
        );
        emit(result, result.cid);
        break;
      }
      case "store usage": {
        const result = await client.store.usage();
        emit(
          result,
          `Cached blocks: ${storageBytes(result.cachedBytes)}\nPinned blocks (deduplicated): ${storageBytes(result.pinnedBytes)}`,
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
      case "templates render":
      case "build":
      case "bundle build":
      case "bundle inspect":
      case "bundle import": {
        const { message } = await import("./errors.js");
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
          if (parsed.path === "templates render") {
            const template = await resolveLocalPathIfPresent(first!);
            const destination = resolve(parsed.positional[2] ?? second!);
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
          } else if (parsed.path === "build") {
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
              `CID: ${String(result.cid)}\nSchema CID: ${String(result.schemaCid)}\nCAR: ${String(result.output)}${validation !== undefined ? `\nEntry validation: ${validation?.status ?? "not-applicable"}` : ""}\nStore: ${importing ? "imported (not pinned)" : "not imported (--no-import)"}`,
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
            )
              io.err(
                `Next: install declared dependencies in ${JSON.stringify(directory)}; if your template does not declare @ipab/cli, add or link it as a development dependency. Run pnpm build to prepare and package the App. Root ipab build does not compile.`,
              );
            else if (files.includes(".bundle.yaml"))
              io.err(`Next: ipab bundle build ${JSON.stringify(directory)}`);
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
          if (cancelled)
            throw new HostError(
              message(cause),
              cancelled,
              "ABORTED",
              "authoring",
            );
          throw cause;
        } finally {
          process.removeListener("SIGINT", interrupt);
          process.removeListener("SIGTERM", terminate);
        }
        break;
      }
      case "pin list": {
        const listed = await client.store.listPins();
        emit(
          {
            items: listed.pins,
            builtins: listed.builtins,
            archived: listed.archived,
          },
          table(
            ["REFERENCE", "CID", "STATUS", "SOURCE"],
            [
              ...listed.pins.map((pin) => [
                pin.reference,
                pin.cid ?? "(none)",
                `${pin.status}/${pin.freshness}${pin.error ? `: ${pin.error}` : ""}`,
                pin.swarm ? "following shared Name" : "fixed CID",
              ]),
              ...listed.builtins.map((pin) => [
                String(pin.name),
                String(pin.cid),
                "read-only",
                "built-in",
              ]),
              ...listed.archived.map((pin) => [
                pin.cid,
                pin.cid,
                pin.status,
                `inactive archive (${pin.name}); unpin exact CID`,
              ]),
            ],
            "No pins.",
          ),
        );
        break;
      }
      case "unpin": {
        const result = await client.store.removePin(first!, {
          ...(selectedSwarm ? { swarm: selectedSwarm } : {}),
        });
        emit(
          result,
          `Unpinned ${result.reference}; released only its saved retention responsibility. No blocks deleted or GC requested.`,
        );
        break;
      }
      case "pin show": {
        const result = await client.store.getPin(first!, {
          details: true,
          ...(selectedSwarm ? { swarm: selectedSwarm } : {}),
        });
        emit(result, JSON.stringify(result, null, 2));
        break;
      }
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
        const rawInput =
          key === "pointers.apiKey"
            ? await (io.readSecret ?? processIO.readSecret!)()
            : second!;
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
        if (maskSource)
          io.err(`Warning: saved user value is masked by ${maskSource}.`);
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
      case "history list": {
        const page = await client.runs.list({
          ...(typeof parsed.options.app === "string"
            ? { app: parsed.options.app }
            : {}),
          ...(typeof parsed.options.status === "string"
            ? { status: parsed.options.status as RunRecord["status"] }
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
        const jsonPage = { items: page.items, nextBefore: page.nextBefore };
        if (parsed.flags.json) {
          emit(jsonPage, "");
          break;
        }
        const pinNames = page.pinNames ?? {};
        const reference = (cid: string | null): string =>
          cid === null
            ? "none"
            : cid + (pinNames[cid] ? ` (${pinNames[cid]})` : "");
        const rows = page.items.length
          ? page.items
              .map((record) =>
                [
                  `run ${record.id}`,
                  `  Status:   ${record.status}`,
                  `  Started:  ${runTime(record.startedAt, "start")}`,
                  `  Ended:    ${runTime(record.endedAt, "end")}`,
                  `  Duration: ${runDuration(record)}`,
                  `  App:      ${reference(record.appCid)}`,
                  `  Output:   ${reference(record.outputCid)}`,
                  ...(record.outputPath
                    ? [`  Mount:    ipab://local/${record.outputPath}`]
                    : []),
                  `  Argv:     ${record.argv.join(" ")}`,
                ]
                  .map(printable)
                  .join("\n"),
              )
              .join("\n\n")
          : "No ended executions.";
        emit(
          jsonPage,
          rows +
            (page.nextBefore
              ? `\nMore matches; use --before ${page.shortNextBefore ?? page.nextBefore} with the same filters.`
              : ""),
        );
        break;
      }
      case "history show": {
        const record = await client.runs.show(first!);
        const logs = record.logs;
        emit(
          record,
          runDetails(record) +
            (logs
              ? `\nLog recording: ${record.log!}\nStdout log: ${printable(logs.stdout ?? "unavailable")}\nStderr log: ${printable(logs.stderr ?? "unavailable")}`
              : "\nLog recording: disabled"),
        );
        break;
      }
      case "history remove": {
        const deleteOutput = Boolean(parsed.options["delete-output"]);
        const removeParams = parsed.positional.length
          ? { ids: parsed.positional }
          : {
              ...(typeof parsed.options.app === "string"
                ? { app: parsed.options.app }
                : {}),
              ...(typeof parsed.options.status === "string"
                ? { status: parsed.options.status as RunRecord["status"] }
                : {}),
              ...(typeof parsed.options.since === "string"
                ? { since: parsed.options.since }
                : {}),
              ...(typeof parsed.options.until === "string"
                ? { until: parsed.options.until }
                : {}),
            };
        let idsToRemove: string[] | undefined;
        if (!parsed.options.yes) {
          const preview = await client.runs.remove({
            ...removeParams,
            dryRun: true,
            deleteOutput,
          });
          const ids = preview.ids ?? [];
          const mountableCount = (preview.mountablePaths ?? []).length;
          const selector = JSON.stringify(
            parsed.positional.length ? { ids } : parsed.options,
          );
          const promptText = deleteOutput
            ? `Remove ${ids.length} ended records selected by ${selector} and unmount ${mountableCount} local Swarm outputs (runs/<runId>/output)? Unreferenced outputs may be reclaimed on next Store GC.`
            : `Remove ${ids.length} ended records selected by ${selector}? Mounted outputs in local Swarm are kept; legacy history retention (if any) will be released.`;
          if (ids.length && !(await io.confirm(promptText)))
            throw new HostError("History removal cancelled.");
          idsToRemove = ids;
        }
        const result = await client.runs.remove(
          {
            ...(idsToRemove !== undefined
              ? { ids: idsToRemove }
              : removeParams),
            deleteOutput,
          },
          { ndjson: true },
        );
        const removedCount = (result.removed ?? []).length;
        const summary = deleteOutput
          ? `Removed ${removedCount} records; unmounted ${(result.unmountedPaths ?? []).length} local outputs (skipped ${(result.skippedMountPaths ?? []).length} missing/modified). Garbage collection is not guaranteed.`
          : `Removed ${removedCount} records; local mounted outputs are unchanged.`;
        emit(result, summary);
        break;
      }
      case "exec":
      case "open": {
        const named =
          parsed.path === "open" ? parseNameReference(first!) : undefined;
        const registrySwarm = named?.swarm
          ? resolveSwarm(named.swarm)
          : selectedSwarm;
        if (parsed.path === "open" && !registrySwarm)
          throw new HostError(
            "Open requires a selected Swarm. Use ipab://URL_OR_ALIAS/PATH, pass --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS. To select an App directly, use ipab exec.",
          );
        if (parsed.options.log && !value("history.enabled"))
          throw new HostError(
            "Execution logging requires history.enabled=true.",
          );
        const resolvedFirst = await resolveLocalPathIfPresent(first!);
        const prepared = await client.runs.prepare(
          {
            origin: parsed.path,
            ...(parsed.path === "open"
              ? { target: resolvedFirst }
              : { appCid: resolvedFirst, argv: parsed.positional.slice(1) }),
            swarm: selectedSwarm,
            history: Boolean(value("history.enabled")),
            retain: value("output.retention") === "history",
            log: Boolean(parsed.options.log),
            raw: Boolean(parsed.options.raw),
            refresh: explicitRefresh,
            enableChannels: true,
          },
          { ndjson: true },
        );
        const execNoOpen =
          Boolean(parsed.options["no-open"]) ||
          parsed.positional.slice(1).includes("--no-open");
        return await runPreparedApp(
          client,
          prepared,
          (text, prog) => {
            io.err(text, prog);
          },
          parsed.path === "open" && first
            ? {
                target: first,
                openBrowser: !parsed.options["no-open"],
              }
            : execNoOpen
              ? { openBrowser: false }
              : {},
        );
      }
      default:
        syntax("Unknown command.");
    }
    return 0;
  } catch (error) {
    const { message } = await import("./errors.js");
    io.err(`Error: ${message(error)}`);
    return error instanceof HostError ? error.exitCode : 1;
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
    const { message } = await import("./errors.js");
    io.err(`Error: ${message(error)}`);
    return error instanceof HostError ? error.exitCode : 1;
  }
}
