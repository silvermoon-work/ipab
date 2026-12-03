import { createInterface } from "node:readline/promises";
import { lstat, readFile } from "node:fs/promises";
import type { IpfsStore } from "@ipab/ipfs-store";
import { randomUUID } from "node:crypto";
import { CID } from "multiformats/cid";
import stringWidth from "string-width";
import {
  LOCAL_SWARM_ALIAS,
  configKey,
  effectiveConfig,
  isLocalSwarm,
  parseValue,
  publicUrl,
  stateLocation,
  storeConfiguration,
  swarmUrl,
  visibleConfig,
  type GlobalOptions,
} from "./config.js";
import { HostError, object, syntax } from "./host-error.js";
import type { Ownership as HistoryOwnership } from "./history.js";
import {
  createAssociation,
  exactCid,
  swarmAlias,
  State,
  type Association,
  type RunRecord,
} from "./state.js";
import type { searchNames, SwarmContext } from "./swarm.js";
import {
  formatNameReference,
  parseNameReference,
  formalName,
  templateName,
} from "./name-reference.js";
import { normalizeSwarmFsPath } from "./swarm-fs-path.js";
import { readSecretStream } from "./config-secret.js";

export interface IO {
  out(text: string): void;
  err(text: string, progress?: boolean): void;
  tty: boolean;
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
  publish: "publish NAME SOURCE [--expect OLD_CID | --snapshot]",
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
  "fs ls": "fs ls [PATH] [--all] [--recursive] [--refresh | --no-refresh]",
  "fs stat": "fs stat PATH [--refresh | --no-refresh]",
  "fs set": "fs set PATH CID [--expect OLD_CID | --replace]",
  "fs rm": "fs rm PATH [--expect OLD_CID]",
  "history list": "history list [OPTIONS]",
  "history show": "history show RUN_ID",
  "history remove":
    "history remove RUN_ID... [--yes]\n       ipab history remove FILTERS [--yes]",
};
const groups: Record<string, string> = {
  skills: "Discover, associate, and synchronize Swarm Skills",
  swarm: "Create, authorize, select and manage personal swarms",
  bundle: "Create, inspect and import content bundles",
  pin: "Retain an exact CID or follow a shared Swarm Name",
  register: "Associate content types with Apps",
  templates: "Inspect, render and manage Template Bundles",
  fs: "Inspect and modify paths in a Swarm UnixFS tree",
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
      "Swarm network operations start one background daemon on demand per state-dir; local commands, doctor and status/members inspections do not. No OS startup service is installed.",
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
      "Inspects the protected loopback endpoint for the selected state-dir without starting a daemon.",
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
    summary: "Protect content locally and publish a shared Swarm Name",
    options: [
      "--expect CID  Exact old Name target CID, required for iteration.",
      "--snapshot  Name ordinary content without an Artifact; initial only.",
    ],
    examples: [
      "ipab --swarm work publish apps/hello app.car",
      "ipab publish apps/hello APP_CID --expect OLD_APP_CID",
      "ipab publish notes/readme ./README.md",
    ],
    notes: [
      "SOURCE is an exact Bundle CID, CAR, regular file or directory. No compiler, hooks, install or App execution.",
      "Directories require .bundle.yaml/type, or a package.json source snapshot. Standalone .json/.yaml/.yml/.md/.txt entries get a standard Bundle; other file types require explicit metadata.",
      "App and Meta Bundles publish direct CID links; other content uses Artifact records. Occupied Names require --expect EXACT_OLD_CID (the old Artifact CID when applicable). Published payloads are local CID pins; unpin CID releases that protection, not history holders.",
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
      "Publication/history owners are independent; --snapshot payloads remain recursively retained by publication history after ordinary unpin.",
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
      "ipab --json fs stat docs/guide",
    ],
    notes: [
      "On legacy (v2-v6) Swarms, reports a read-only virtual view projected from snapshot names.",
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
    ],
    examples: [
      "ipab fs set docs/guide bafy...",
      "ipab fs set docs/guide bafyNEW --expect bafyOLD",
      "ipab --json fs set docs/guide bafyNEW --replace",
    ],
    notes: [
      "Requires a State v7 UnixFS Swarm root; legacy (v2-v6) Swarms are not implicitly migrated.",
      "Protected v7 root metadata files (.bundle.yaml, typeFile, entryFile) cannot be overwritten.",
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
  --swarm URL|ALIAS Select Swarm (defaults to built-in local Swarm or saved swarm.default; URI swarm takes precedence)
  --state-dir PATH  Set a dedicated, account-private local state directory
  --store-gateway URL  Use a read-only upstream HTTP gateway
  --json            Output management/development metadata, not App stdio`;
  const footer =
    "Full reference: https://github.com/silvermoon-work/ipab/blob/main/docs/reference.md";
  if (!path)
    return `IPAB — run Apps and open content by CID.

Usage: ipab [GLOBAL_OPTIONS] COMMAND

Run Apps:
  exec      ${commandHelp.exec!.summary}
  open      ${commandHelp.open!.summary}

Create:
  templates ${groups.templates}
  build     ${commandHelp.build!.summary}
  bundle    ${groups.bundle}

Manage:
  doctor    ${commandHelp.doctor!.summary}
  profile   ${commandHelp.profile!.summary}
  swarm     ${groups.swarm}
  fs        ${groups.fs}
  skills    ${groups.skills}
  search    Search formal Names in the current swarm
  publish   ${commandHelp.publish!.summary}
  get       ${commandHelp.get!.summary}
  pin       ${groups.pin}
  unpin     ${commandHelp.unpin!.summary}
  register  ${groups.register}
  config    ${groups.config}
  store     ${groups.store}
  history   ${groups.history}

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
  if (group === "templates" && swarms.length > 1)
    syntax("Templates accepts only one global --swarm, before the command.");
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
      ["--log", "--force", "--no-force", "--refresh", "--no-refresh"].includes(
        tokens[0] ?? "",
      )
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
    if (result.path === "swarm pivot") {
      if (!tokens.length || tokens[0] === "-h" || tokens[0] === "--help") {
        result.help = true;
        return result;
      }
      result.path = `swarm pivot ${tokens.shift()!}`;
    }
  } else if (group === "open" && flags.json)
    syntax("--json is not supported for exec/open.");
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
    : result.path === "fs ls"
      ? ["all", "recursive", "force", "no-force"]
      : result.path === "fs stat"
        ? ["force", "no-force"]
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
                                  ? ["yes"]
                                  : result.path === "open"
                                    ? ["log", "raw", "force", "no-force"]
                                    : result.path === "pin"
                                      ? ["force", "no-force"]
                                      : result.path === "daemon ui"
                                        ? ["open"]
                                        : [];
  if (booleans.includes("force")) booleans.push("refresh", "no-refresh");
  const values =
    result.path === "swarm create"
      ? ["service", "resume", "name", "description", "alias"]
      : result.path === "swarm request"
        ? ["output"]
        : result.path === "swarm export"
          ? ["output"]
          : result.path === "swarm profile"
            ? ["address", "pivot"]
            : result.path === "swarm replicate"
              ? ["pivot"]
              : result.path === "swarm update" || result.path === "profile"
                ? ["name", "description"]
                : result.path === "swarm approve"
                  ? []
                  : [
                        "publish",
                        "templates set",
                        "templates remove",
                        "fs set",
                        "fs rm",
                      ].includes(result.path)
                    ? ["expect"]
                    : result.path === "get"
                      ? ["output"]
                      : result.path === "search"
                        ? ["prefix", "kind", "schema", "limit", "offset"]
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
                                ? ["app", "status", "since", "until"]
                                : result.path === "skills remove"
                                  ? ["global"]
                                  : [];
  while (tokens.length) {
    const value = tokens.shift()!;
    if (
      result.path === "swarm exclude" &&
      /^--[A-Za-z0-9_-]{41}$/.test(value)
    ) {
      result.positional.push(value);
    } else if (value.startsWith("--") || value === "-o") {
      const option = value === "-o" ? "output" : value.slice(2);
      if (result.path.startsWith("daemon") && option === "swarm")
        syntax(
          "daemon manages all registered Swarms and does not accept --swarm.",
        );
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
            !(option === "resume" && /^[A-Za-z0-9_-]{43}$/.test(input))) ||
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
    publish: [2, 2],
    get: [1, 1],
    search: [1, 1],
    "templates render": [2, 3],
    build: [0, 1],
    "bundle build": [1, 1],
    "bundle inspect": [1, 1],
    "bundle import": [1, 1],
    open: [1, 1],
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
    "fs set": [2, 2],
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
    if (result.options.expect && result.options.snapshot)
      syntax(
        "--snapshot is initial-only and cannot be combined with --expect.",
      );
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
    normalizeSwarmFsPath(result.positional[0], {
      allowRoot: true,
      allowTrailingSlash: true,
    });
  }
  if (result.path === "fs stat") {
    normalizeSwarmFsPath(result.positional[0], {
      allowRoot: true,
      allowTrailingSlash: true,
    });
  }
  if (result.path === "fs set") {
    normalizeSwarmFsPath(result.positional[0], {
      allowRoot: false,
      allowTrailingSlash: false,
    });
    exactCid(result.positional[1]!);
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
  if (result.path === "doctor" && result.options.yes && !result.options.fix)
    syntax("doctor --yes requires --fix.");
  return result;
}

async function performCli(
  argv: readonly string[],
  io: IO,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  let state: State | undefined;
  let store: IpfsStore | undefined;
  let appExitCode: number | undefined;
  let readContext: SwarmContext | undefined;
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
        const result = await doctorDevice(
          stateLocation(parsed.flags, env).path,
          env,
          {
            diagnostic: (text, progress) => {
              io.err(text, progress);
            },
            signal: controller.signal,
            fix: Boolean(parsed.options.fix),
            yes: Boolean(parsed.options.yes),
            tty: io.tty,
            confirm: (text, signal) => io.confirm(text, signal),
          },
        );
        io.out(parsed.flags.json ? JSON.stringify(result) : doctorText(result));
        return result.ready ? 0 : 1;
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
      }
    }
    if (parsed.path === "daemon ui") {
      const { daemonEndpoint, openLoopbackUrl } = await import("./daemon.js");
      const stateDir = stateLocation(parsed.flags, env).path;
      const endpoint = await daemonEndpoint(stateDir);
      if (!endpoint)
        throw new HostError(
          "IPAB daemon is not running for this state directory. Start it with `ipab daemon` or run a Swarm network command.",
        );
      const opened = Boolean(parsed.options.open);
      if (opened) openLoopbackUrl(endpoint.url);
      io.out(
        parsed.flags.json
          ? JSON.stringify({ ...endpoint, opened })
          : opened
            ? `Opened daemon status UI: ${endpoint.url}`
            : endpoint.url,
      );
      return 0;
    }
    const builtins =
      parsed.path === "swarm list"
        ? { pins: [], blocks: new Map<string, Uint8Array>() }
        : await (await import("./builtins.js")).builtinContent();
    state = new State(
      stateLocation(parsed.flags, env).path,
      builtins.pins,
      env,
    );
    if (
      parsed.path === "config reset" &&
      parsed.positional[0] === "store.rpc"
    ) {
      state.resetConfig("store.rpc");
      io.out(
        parsed.flags.json
          ? JSON.stringify({ reset: ["store.rpc"] })
          : "Removed legacy store.rpc configuration. Existing Kubo pins and content are unchanged.",
      );
      return 0;
    }
    const items = effectiveConfig(
      state.config({
        includeSecrets: ![
          "swarm members",
          "profile",
          "swarm status",
          "swarm set",
        ].includes(parsed.path),
      }),
      parsed.flags,
      env,
      (reference) => state!.resolveSwarm(reference),
    );
    const value = (key: string) =>
      items.find((item) => item.key === key)!.value;
    const emit = (result: unknown, human: string) => {
      io.out(parsed.flags.json ? JSON.stringify(result) : human);
    };
    const [first, second] = parsed.positional;
    const selectedSwarm =
      value("swarm.default") === null
        ? undefined
        : String(value("swarm.default"));
    const requireSwarm = () => {
      if (!selectedSwarm)
        syntax(
          "Select a Swarm with ipab --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS.",
        );
      return selectedSwarm;
    };
    const swarmContext = (): SwarmContext => ({
      get store() {
        return store!;
      },
      set store(next) {
        store = next;
      },
      state: state!,
      env,
      stateDir: stateLocation(parsed.flags, env).path,
      cacheTtl: Number(value("swarm.cacheTtl")),
      syncInterval: Number(value("swarm.syncInterval")),
      listen: value("swarm.listen") === "loopback" ? "loopback" : "lan",
      ...(items.find((item) => item.key === "swarm.pivot")!.source === "default"
        ? {}
        : { pivot: Boolean(value("swarm.pivot")) }),
      ...(parsed.path === "daemon"
        ? {
            daemonReady: (status, onListen) =>
              serveDaemon(stateLocation(parsed.flags, env).path, {
                port: Number(value("daemon.uiPort")),
                ...(status ? { status } : {}),
                ...(onListen ? { onListen } : {}),
              }),
          }
        : {
            ensureDaemon: () =>
              ensureDaemon(
                stateLocation(parsed.flags, env).path,
                env,
                (text) => {
                  io.err(text);
                },
              ),
          }),
      forceRefresh:
        parsed.options.refresh || parsed.options.force
          ? true
          : parsed.options["no-refresh"] || parsed.options["no-force"]
            ? false
            : Boolean(value("swarm.forceRefresh")),
      diagnostic: (text) => {
        io.err(text);
      },
      ...(typeof value("pointers.service") === "string"
        ? { pointerService: String(value("pointers.service")) }
        : {}),
      ...(typeof value("pointers.apiKey") === "string"
        ? { pointerApiKey: String(value("pointers.apiKey")) }
        : {}),
    });
    const selection = () => {
      const saved = state!.config({ includeSecrets: false });
      const current = effectiveConfig(saved, parsed.flags, env, (reference) =>
        state!.resolveSwarm(reference),
      ).find((item) => item.key === "swarm.default")!;
      return {
        savedCurrent: saved["swarm.default"] ?? null,
        effectiveCurrent: current.value,
        source: current.source,
      };
    };
    if (parsed.path === "open" || parsed.path.startsWith("register ")) {
      if (state.legacyRegistrationCount)
        io.err(
          `Legacy User registrations are inactive. ${state.legacyRegistrationCount} entries are preserved in legacy_user_registrations in the state database under ${state.directory}; nothing was uploaded or deleted. Custom per-association argv is unsupported. Review the archived values and explicitly run ipab register set TYPE_CID APP_CID --swarm URL_OR_ALIAS to publish only intended associations.`,
        );
    }
    if (state.legacyPinCount)
      io.err(
        `Legacy local pin names are inactive: ${state.legacyPinCount} records are preserved in legacy_named_pins under ${state.directory}. Retention and original Store owners are unchanged; inspect ipab pin list and release intended archived holders with ipab unpin EXACT_CID.`,
      );
    if (parsed.path === "swarm list") {
      const result = { swarms: state.allSwarms(), ...selection() };
      emit(
        {
          ...result,
          swarms: result.swarms.map((entry) => ({
            configUrl: entry.cid,
            alias: entry.alias,
            local: Boolean(entry.local),
          })),
        },
        [
          ...alignedRows(
            result.swarms.map((entry) => [
              `${entry.cid === result.effectiveCurrent ? "*" : " "} ${entry.alias ?? entry.cid}${entry.local ? " [local]" : ""}`,
              entry.cid,
            ]),
          ),
          ...(result.source === "flag" &&
          result.effectiveCurrent !== result.savedCurrent
            ? [
                `Selected via --swarm: ${printable(String(result.swarms.find((entry) => entry.cid === result.effectiveCurrent)?.alias ?? result.effectiveCurrent ?? "(none)"))}; saved default: ${printable(String(result.swarms.find((entry) => entry.cid === result.savedCurrent)?.alias ?? result.savedCurrent ?? "(none)"))}.`,
              ]
            : []),
        ].join("\n"),
      );
      return 0;
    }
    const [
      { ContentError, IpfsStore },
      { ContentBundleError, openBundle },
      { message },
      {
        filters,
        listHistory,
        selectedIds,
        Ownership,
        recoverInactive,
        removeHistory,
      },
      { execute },
      { validatedBundle },
      {
        buildBundle,
        inspectBundle,
        importBundle,
        nodeError,
        resolveLocalBundleInput,
        snapshotLocalBundle,
      },
      { initApp },
      { assembleBundle },
      { getBundle },
      { ensureDaemon, serveDaemon },
      { keyId },
      {
        createSwarm,
        swarmDaemon,
        requestMembership,
        approveMembership,
        grantPivotAuthority,
        exportRequest,
        removeMember,
        resumeRemoval,
        updateProfile,
        accountProfile,
        updateAccountProfile,
        swarmMembers,
        inspectSwarmStatus,
        verifiedRequest,
        verifiedRequestStream,
        membershipRequestSummary,
        updateSwarm,
        searchNames,
        resolveReference,
        publish,
        pinNameSubscription,
        pinReference,
        swarmRegistrations,
        swarmAssociation,
        setSwarmAssociation,
        removeSwarmAssociation,
        resolveTemplateSelector,
        swarmTemplates,
        setSwarmTemplate,
        removeSwarmTemplate,
        artifactValue,
        swarmTypeSkills,
        swarmTypeSkill,
        setSwarmSkill,
        removeSwarmSkill,
      },
      { schemaAlias },
      { unpin, pinDetails },
      { publicationSource },
      { templateRenderExample, templateOutputTree, templateParameterRows },
      { logFiles },
      { manageSkills, syncDaemonSwarm },
    ] = await Promise.all([
      import("@ipab/ipfs-store"),
      import("@ipab/bundle"),
      import("./errors.js"),
      import("./history.js"),
      import("./runtime.js"),
      import("./space.js"),
      import("./authoring.js"),
      import("./app-authoring.js"),
      import("./assembly.js"),
      import("./get.js"),
      import("./daemon.js"),
      import("@ipab/bundle/pointer/crypto"),
      import("./swarm.js"),
      import("./app-definition.js"),
      import("./pins.js"),
      import("./publish-source.js"),
      import("./template-presentation.js"),
      import("./logs.js"),
      import("./skills.js"),
    ]);
    const filter = parsed.path.startsWith("history ")
      ? filters(state, parsed.options)
      : {};
    if (
      parsed.path.startsWith("templates ") &&
      parsed.path !== "templates render"
    ) {
      const configUrl = requireSwarm();
      store = new IpfsStore(await storeConfiguration(value("store.gateway")));
      const context = swarmContext();
      const expected =
        typeof parsed.options.expect === "string"
          ? parsed.options.expect
          : undefined;
      try {
        if (parsed.path === "templates list") {
          const items = await swarmTemplates(context, configUrl);
          const alias = state
            .allSwarms()
            .find((swarm) => swarm.cid === configUrl)?.alias;
          emit(
            { items },
            `Swarm: ${alias ? printable(alias) : "(no local alias)"}\nConfig URL: ${configUrl}\nTemplates: ${items.length}\n\n${table(
              ["NAME", "TITLE", "TARGET CID", "TEMPLATE CID"],
              items.map((item) => [
                item.selector,
                item.title,
                item.targetCid,
                item.templateCid,
              ]),
              "No templates registered in this Swarm.\nAdd a template: ipab templates set NAME SOURCE",
            )}`,
          );
        } else if (parsed.path === "templates show") {
          const item = (await swarmTemplates(context, configUrl, first))[0]!;
          if (parsed.flags.json) io.out(JSON.stringify(item));
          else {
            const alias = state
              .allSwarms()
              .find((swarm) => swarm.cid === configUrl)?.alias;
            const swarm = alias ?? configUrl;
            const reference = formatNameReference(swarm, item.name);
            const tree = await templateOutputTree(
              context.store,
              item.templateCid,
            );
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
                ...tree.entries.map(
                  (entry) =>
                    `${"  ".repeat(entry.path.split("/").length + 1)}${printable(entry.path.split("/").at(-1)!)}${entry.kind === "directory" ? "/" : ""}`,
                ),
                ...(tree.truncated
                  ? [
                      `  ... truncated: ${tree.truncated}; more files may exist.`,
                    ]
                  : tree.entries.length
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
          const item = await setSwarmTemplate(
            context,
            configUrl,
            first!,
            second!,
            expected,
          );
          emit(
            item,
            `${item.reference} → ${item.targetCid} (Template ${item.templateCid})`,
          );
        } else {
          const item = await removeSwarmTemplate(
            context,
            configUrl,
            first!,
            expected!,
          );
          emit(
            { removed: item },
            `Removed ${item.reference}; content and history are retained.`,
          );
        }
      } finally {
        await context.finishRead?.();
      }
      return 0;
    }
    if (parsed.path.startsWith("register ")) {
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
        ...new Set(
          references.map((reference) => state!.resolveSwarm(reference)),
        ),
      ];
      const schema = first
        ? state.resolve(schemaAlias(first), true)
        : undefined;
      const results: (
        | {
            items: Association[];
          }
        | {
            association: Association;
          }
        | {
            removed: string[];
          }
      )[] = [];
      const completed: string[] = [];
      const human: string[] = [];
      store = new IpfsStore(await storeConfiguration(value("store.gateway")));
      const localApp =
        parsed.path === "register set" && !parseNameReference(second!)
          ? await resolveLocalBundleInput(second!)
          : undefined;
      let registerOwner: HistoryOwnership | undefined;
      let localAppCid: string | undefined;
      try {
        if (localApp) {
          const session = `register:${randomUUID()}`;
          registerOwner = await Ownership.create(
            state,
            store,
            `register:${randomUUID()}`,
            session,
          );
          localAppCid = await snapshotLocalBundle(
            localApp,
            registerOwner,
            session,
            {
              diagnostic: (text) => {
                io.err(text);
              },
            },
          );
        }
        for (const configUrl of targets) {
          const context = swarmContext();
          try {
            if (parsed.path === "register list") {
              const items = await swarmRegistrations(context, configUrl);
              const alias = state
                .allSwarms()
                .find((swarm) => swarm.cid === configUrl)?.alias;
              results.push({ items });
              human.push(
                `Swarm: ${alias ? printable(alias) : "(no local alias)"}\nConfig URL: ${configUrl}\nAssociations: ${items.length}\n\n${table(
                  ["TYPE CID", "APP CID"],
                  items.map((item) => [item.schemaCid, item.appCid]),
                  "No associations registered in this Swarm.\nRegister an App: ipab register set TYPE_CID APP_CID --swarm URL_OR_ALIAS",
                )}`,
              );
            } else if (parsed.path === "register set") {
              const appCid =
                localAppCid ??
                (parseNameReference(second!)
                  ? (
                      await resolveReference(
                        context,
                        second!,
                        configUrl,
                        (reference) => state!.resolve(reference),
                      )
                    ).cid
                  : state.resolve(second!));
              const association = await setSwarmAssociation(
                context,
                configUrl,
                createAssociation(schema!, appCid, parsed.template ?? ["%"]),
                Boolean(parsed.options.replace),
              );
              results.push({ association });
              human.push(
                `${configUrl}: ${association.schemaCid} → ${association.appCid} ${JSON.stringify(association.argv)}`,
              );
            } else {
              const removed = await removeSwarmAssociation(
                context,
                configUrl,
                schema!,
              );
              results.push({ removed: [removed] });
              human.push(`${configUrl}: removed association for ${removed}.`);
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
          } finally {
            await context.finishRead?.();
          }
        }
      } finally {
        await registerOwner?.release();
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
        const context = swarmContext();
        readContext = context;
        const changes = {
          ...(typeof parsed.options.name === "string"
            ? { name: parsed.options.name }
            : {}),
          ...(typeof parsed.options.description === "string"
            ? { description: parsed.options.description }
            : {}),
        };
        if (!Object.keys(changes).length) {
          const profile = await accountProfile(context);
          emit(
            { profile, localPersisted: profile.updatedAt !== null },
            `Name: ${printable(profile.name)}\nDescription: ${printable(profile.description)}\nPublic key: ${profile.publicKey}`,
          );
        } else {
          const result = await updateAccountProfile(context, changes);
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
        state.useSwarm(first!);
        const result = selection();
        emit(result, `Saved current swarm: ${result.savedCurrent}`);
        if (result.source === "flag" || result.source === "env")
          io.err(
            `The saved default is overridden by ${result.source}: ${result.effectiveCurrent}.`,
          );
        break;
      }
      case "swarm remove": {
        const removed = state.removeSwarm(first!);
        emit(
          {
            removed,
            savedCurrent:
              state.config({ includeSecrets: false })["swarm.default"] ?? null,
          },
          `Removed registration ${removed}. Credentials, content and remote membership are unchanged.`,
        );
        break;
      }
      case "swarm set": {
        swarmAlias(first!);
        const cid = swarmUrl(second!);
        const previous = state.swarms().find((entry) => entry.alias === first);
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
        const entry = state.setSwarm(first!, cid, previous?.cid ?? null);
        emit(
          {
            configUrl: entry.cid,
            alias: entry.alias,
            savedCurrent:
              state.config({ includeSecrets: false })["swarm.default"] ?? null,
          },
          `Set local swarm alias ${entry.alias} (${cid}).`,
        );
        break;
      }
      case "daemon": {
        if (parsed.flags.json)
          syntax(
            "--json is not supported for daemon; diagnostics are written to stderr.",
          );
        store = new IpfsStore(await storeConfiguration(value("store.gateway")));
        const controller = new AbortController();
        const interrupt = () => {
          controller.abort();
        };
        process.once("SIGINT", interrupt);
        process.once("SIGTERM", interrupt);
        try {
          await swarmDaemon(
            swarmContext(),
            controller.signal,
            (ctx, url, report) => syncDaemonSwarm(ctx, url, undefined, report),
          );
        } catch (cause) {
          if (!controller.signal.aborted) throw cause;
        } finally {
          process.removeListener("SIGINT", interrupt);
          process.removeListener("SIGTERM", interrupt);
        }
        break;
      }
      case "swarm update":
      case "search":
      case "skills list":
      case "skills show":
      case "skills set":
      case "skills remove":
      case "skills sync":
      case "swarm create":
      case "swarm request":
      case "swarm approve":
      case "swarm pivot grant":
      case "swarm export":
      case "swarm exclude":
      case "swarm resume":
      case "swarm profile":
      case "swarm members":
      case "swarm status":
      case "swarm replicate":
      case "fs ls":
      case "fs stat":
      case "fs set":
      case "fs rm":
      case "publish":
      case "pin":
      case "get": {
        store = new IpfsStore(await storeConfiguration(value("store.gateway")));
        const context = swarmContext();
        readContext = context;
        if (parsed.path.startsWith("fs ")) {
          const {
            listSwarmFsPath,
            removeSwarmFsPath,
            setSwarmFsPath,
            statSwarmFsPath,
          } = await import("./swarm-fs.js");
          const swarmUrlSelected = requireSwarm();
          const explicitRefresh: boolean | undefined =
            parsed.options.refresh || parsed.options.force
              ? true
              : parsed.options["no-refresh"] || parsed.options["no-force"]
                ? false
                : value("swarm.forceRefresh")
                  ? true
                  : undefined;

          if (parsed.path === "fs ls") {
            const result = await listSwarmFsPath(
              context,
              swarmUrlSelected,
              first,
              {
                all: Boolean(parsed.options.all),
                recursive: Boolean(parsed.options.recursive),
                mode: "local-first",
                ...(explicitRefresh !== undefined
                  ? { forceRefresh: explicitRefresh }
                  : {}),
              },
            );
            store = context.store;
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

          if (parsed.path === "fs stat") {
            const result = await statSwarmFsPath(
              context,
              swarmUrlSelected,
              first!,
              {
                mode: "local-first",
                ...(explicitRefresh !== undefined
                  ? { forceRefresh: explicitRefresh }
                  : {}),
              },
            );
            store = context.store;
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
              `Swarm: ${result.swarm}`,
              `Snapshot: ${result.snapshotVersion === "legacy" ? "legacy (read-only virtual)" : "v7"}`,
            ];
            emit(result, lines.join("\n"));
            break;
          }

          if (parsed.path === "fs set") {
            const result = await setSwarmFsPath(
              context,
              swarmUrlSelected,
              first!,
              second!,
              {
                ...(typeof parsed.options.expect === "string"
                  ? { expect: parsed.options.expect }
                  : {}),
                ...(parsed.options.replace ? { replace: true } : {}),
              },
            );
            store = context.store;
            emit(
              result,
              result.changed
                ? `Set ${result.path} -> ${result.cid} (HEAD ${result.headCid})`
                : `Unchanged ${result.path} -> ${result.cid} (HEAD ${result.headCid})`,
            );
            break;
          }

          const result = await removeSwarmFsPath(
            context,
            swarmUrlSelected,
            first!,
            {
              ...(typeof parsed.options.expect === "string"
                ? { expect: parsed.options.expect }
                : {}),
            },
          );
          store = context.store;
          emit(
            result,
            `Removed ${result.path} (was ${result.removedCid}, HEAD ${result.headCid})`,
          );
          break;
        }
        if (parsed.path === "swarm replicate") {
          const { replicateSwarm } = await import("./swarm.js");
          context.diagnostic = (text) => {
            io.err(text);
          };
          const result = await replicateSwarm(
            context,
            requireSwarm(),
            undefined,
            {
              ...(typeof parsed.options.pivot === "string"
                ? { pivot: parsed.options.pivot }
                : {}),
            },
          );
          store = context.store;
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
        if (parsed.path.startsWith("skills ")) {
          const explicitRefresh: boolean | undefined =
            parsed.options.refresh || parsed.options.force
              ? true
              : parsed.options["no-refresh"] || parsed.options["no-force"]
                ? false
                : value("swarm.forceRefresh")
                  ? true
                  : undefined;
          const refreshOption =
            explicitRefresh !== undefined
              ? { forceRefresh: explicitRefresh }
              : {};

          if (parsed.path === "skills show") {
            const named = parseNameReference(first!);
            let targetSwarm: string;
            let schemaCid: string;
            let resolvedFrom: "uri" | "local" | "schema" | "content";
            let contentCid: string | undefined;
            let reference: string | undefined;
            let association:
              Awaited<ReturnType<typeof swarmTypeSkill>> | undefined;

            if (named) {
              targetSwarm = named.swarm
                ? state.resolveSwarm(named.swarm)
                : requireSwarm();
              const resolved = await resolveReference(
                context,
                first!,
                targetSwarm,
                (ref) => state!.resolve(ref),
                false,
                "local-first",
              );
              store = context.store;
              contentCid = resolved.cid;
              reference = first!;
              const bundle = await openBundle(CID.parse(contentCid), {
                resolveCid: (key) => context.store.block.get(key.toString()),
              });
              schemaCid = bundle.schemaKey;
              resolvedFrom = "uri";
              association = await swarmTypeSkill(
                context,
                targetSwarm,
                schemaCid,
                {
                  mode: "local-first",
                  ...refreshOption,
                },
              );
            } else {
              targetSwarm = requireSwarm();
              const localInput = await resolveLocalBundleInput(first!);
              if (localInput) {
                const session = `skills-show:${randomUUID()}`;
                const owner = await Ownership.create(
                  state,
                  store,
                  `skills-show:${randomUUID()}`,
                  session,
                );
                try {
                  const root = await snapshotLocalBundle(
                    localInput,
                    owner,
                    session,
                    {
                      diagnostic: (text) => {
                        io.err(text);
                      },
                    },
                  );
                  contentCid = await artifactValue(store, root);
                  const bundle = await openBundle(CID.parse(contentCid), {
                    resolveCid: (key) => store!.block.get(key.toString()),
                  });
                  schemaCid = bundle.schemaKey;
                  resolvedFrom = "local";
                  association = await swarmTypeSkill(
                    context,
                    targetSwarm,
                    schemaCid,
                    {
                      mode: "local-first",
                      ...refreshOption,
                    },
                  );
                } finally {
                  await owner.release();
                }
              } else {
                const resolved = state.resolve(schemaAlias(first!));
                const parsedCid = CID.parse(resolved);
                const isSchemaCid =
                  parsedCid.code === 0x71 && parsedCid.multihash.code === 0x12;
                schemaCid = resolved;
                resolvedFrom = "schema";
                if (isSchemaCid) {
                  association = await swarmTypeSkill(
                    context,
                    targetSwarm,
                    resolved,
                    {
                      mode: "local-first",
                      ...refreshOption,
                    },
                  );
                } else {
                  const refResolved = await resolveReference(
                    context,
                    resolved,
                    targetSwarm,
                    (ref) => state!.resolve(ref),
                    false,
                    "local-first",
                  );
                  store = context.store;
                  const bundle = await openBundle(CID.parse(refResolved.cid), {
                    resolveCid: (key) =>
                      context.store.block.get(key.toString()),
                  });
                  schemaCid = bundle.schemaKey;
                  contentCid = refResolved.cid;
                  resolvedFrom = "content";
                  association = await swarmTypeSkill(
                    context,
                    targetSwarm,
                    schemaCid,
                    {
                      mode: "local-first",
                      ...refreshOption,
                    },
                  );
                }
              }
            }
            store = context.store;
            if (!association)
              throw new HostError(
                `No Skill associated with Schema ${schemaCid} in Swarm ${targetSwarm}. Associate one with: ipab skills set SKILL --type ${schemaCid}`,
                1,
                "SKILL_NOT_FOUND",
                "state",
              );
            const payload = {
              swarm: targetSwarm,
              schemaCid,
              resolvedFrom,
              ...(contentCid ? { contentCid } : {}),
              ...(reference ? { reference } : {}),
              name: association.name,
              cid: association.cid,
              identity: association.identity,
              description: association.description,
            };
            const lines = [
              `Swarm: ${targetSwarm}`,
              `Schema: ${schemaCid}`,
              ...(contentCid ? [`Content CID: ${contentCid}`] : []),
              `Skill: ${association.identity}`,
              `Skill CID: ${association.cid}`,
              `Path: ${association.name}`,
              `Description: ${association.description}`,
            ];
            emit(payload, lines.join("\n"));
            break;
          }

          if (parsed.path === "skills set") {
            const targetSwarm = requireSwarm();
            const types = (parsed.types ?? []).map((schema) =>
              state!.resolve(schemaAlias(schema), true),
            );
            const localSkill = !parseNameReference(first!)
              ? await resolveLocalBundleInput(first!)
              : undefined;
            let skillOwner: HistoryOwnership | undefined;
            try {
              let skillCid: string;
              if (localSkill) {
                const session = `skills-set:${randomUUID()}`;
                skillOwner = await Ownership.create(
                  state,
                  store,
                  `skills-set:${randomUUID()}`,
                  session,
                );
                skillCid = await snapshotLocalBundle(
                  localSkill,
                  skillOwner,
                  session,
                  {
                    diagnostic: (text) => {
                      io.err(text);
                    },
                  },
                );
              } else if (parseNameReference(first!)) {
                skillCid = (
                  await resolveReference(
                    context,
                    first!,
                    targetSwarm,
                    (ref) => state!.resolve(ref),
                    false,
                  )
                ).cid;
                store = context.store;
              } else {
                skillCid = state.resolve(first!);
              }
              const result = await setSwarmSkill(context, targetSwarm, {
                skillCid,
                global: Boolean(parsed.options.global),
                types,
                replace: Boolean(parsed.options.replace),
              });
              store = context.store;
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
            } finally {
              await skillOwner?.release();
            }
            break;
          }

          if (parsed.path === "skills remove") {
            const targetSwarm = requireSwarm();
            const types = (parsed.types ?? []).map((schema) =>
              state!.resolve(schemaAlias(schema), true),
            );
            const globalName =
              typeof parsed.options.global === "string"
                ? parsed.options.global
                : undefined;
            const result = await removeSwarmSkill(context, targetSwarm, {
              ...(globalName !== undefined ? { globalName } : {}),
              types,
            });
            store = context.store;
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

          if (parsed.path === "skills list") {
            const targetSwarm = requireSwarm();
            const managed = await manageSkills(context, targetSwarm, {
              sync: false,
              names: parsed.positional,
              agents: parsed.agents ?? [],
              overrideExisting: false,
              dryRun: false,
              yes: false,
              tty: io.tty,
              confirm: (text) => io.confirm(text),
              preview: (text) => {
                io.err(text);
              },
            });
            const typeSkills = await swarmTypeSkills(context, targetSwarm, {
              mode: "local-first",
              ...refreshOption,
            });
            const result = {
              swarm: managed.swarm,
              installer: managed.installer,
              agents: managed.agents,
              dryRun: managed.dryRun,
              items: managed.items,
              typeSkills,
              orphaned: managed.orphaned,
              results: managed.results,
              ok: managed.ok,
            };
            store = context.store;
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

          const result = await manageSkills(context, requireSwarm(), {
            sync: true,
            names: parsed.positional,
            agents: parsed.agents ?? [],
            overrideExisting: Boolean(parsed.options["override-existing"]),
            dryRun: Boolean(parsed.options["dry-run"]),
            yes: Boolean(parsed.options.yes),
            tty: io.tty,
            confirm: (text) => io.confirm(text),
            preview: (text) => {
              io.err(text);
            },
          });
          store = context.store;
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
        if (parsed.path === "pin") {
          io.err("Fetching, verifying and retaining content...");
          const result = await pinNameSubscription(
            context,
            first!,
            selectedSwarm,
          );
          store = context.store;
          emit(
            result,
            `${result.reference} → ${result.cid}\nStatus: ${result.freshness}`,
          );
          break;
        }
        if (parsed.path === "swarm members") {
          const result = await swarmMembers(
            context,
            requireSwarm(),
            Boolean(parsed.options.refresh || parsed.options.force),
          );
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
        if (parsed.path === "swarm export") {
          const member = await exportRequest(
            context,
            requireSwarm(),
            String(parsed.options.output ?? ""),
          );
          emit({ member }, member);
          break;
        }
        if (parsed.path === "swarm pivot grant") {
          const url = requireSwarm();
          if (!parsed.options.yes)
            syntax(
              "Granting Pivot HEAD receipt authority requires --yes; revoking it requires swarm exclude.",
            );
          const result = await grantPivotAuthority(context, url, first!);
          store = context.store;
          emit(
            result,
            `Granted Pivot HEAD authority to ${result.member} on ${result.configUrl} (HEAD ${result.headId}). Revoking Pivot HEAD authority requires swarm exclude.`,
          );
          break;
        }
        if (
          ["swarm exclude", "swarm resume", "swarm profile"].includes(
            parsed.path,
          )
        ) {
          const url = requireSwarm();
          if (parsed.path === "swarm exclude") {
            if (!parsed.options.yes)
              syntax("Member removal is irreversible; --yes required.");
            await removeMember(context, url, first!);
          } else if (parsed.path === "swarm resume")
            await resumeRemoval(context, url);
          else {
            const profile = await updateProfile(context, url, {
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
            });
            emit(profile, JSON.stringify(profile));
            store = context.store;
            break;
          }
          store = context.store;
          emit(
            { url, completed: true },
            `Organization switch complete: ${url}`,
          );
          break;
        }
        if (parsed.path === "swarm update") {
          const cid = requireSwarm();
          const result = await updateSwarm(context, cid, {
            ...(typeof parsed.options.name === "string"
              ? { name: parsed.options.name }
              : {}),
            ...(typeof parsed.options.description === "string"
              ? { description: parsed.options.description }
              : {}),
          });
          emit(
            result,
            `Swarm: ${result.configUrl}\nName: ${printable(result.properties.name)}\nDescription: ${printable(result.properties.description)}\nHEAD ID: ${result.headId}\nConfig content CID: ${result.valueCid}`,
          );
          break;
        }
        if (parsed.path === "search") {
          const registrations = state.allSwarms();
          const scope = parsed.options.all
            ? registrations
            : [
                {
                  cid: requireSwarm(),
                  alias:
                    registrations.find((entry) => entry.cid === selectedSwarm)
                      ?.alias ?? null,
                },
              ];
          const searchOptions: Parameters<typeof searchNames>[3] = {};
          if (typeof parsed.options.prefix === "string")
            searchOptions.prefix = parsed.options.prefix;
          if (typeof parsed.options.kind === "string")
            searchOptions.kind = parsed.options.kind as Exclude<
              NonNullable<Parameters<typeof searchNames>[3]>["kind"],
              undefined
            >;
          if (typeof parsed.options.schema === "string")
            searchOptions.schemaCid = parsed.options.schema;
          if (typeof parsed.options.limit === "string")
            searchOptions.limit = /^\d+$/.test(parsed.options.limit)
              ? Number(parsed.options.limit)
              : Number.NaN;
          if (typeof parsed.options.offset === "string")
            searchOptions.offset = /^\d+$/.test(parsed.options.offset)
              ? Number(parsed.options.offset)
              : Number.NaN;
          const result = Object.keys(searchOptions).length
            ? await searchNames(context, first!, scope, searchOptions)
            : await searchNames(context, first!, scope);
          emit(result, formatSearchResults(result.matches));
          break;
        }
        if (parsed.path === "swarm status") {
          const cid = requireSwarm();
          const status = await inspectSwarmStatus(
            context,
            cid,
            Boolean(parsed.options.refresh || parsed.options.force),
          );
          store = context.store;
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
        if (parsed.path === "get") {
          const localCid = /^(ipab|name):/i.test(first!)
            ? undefined
            : state.resolve(first!);
          const builtin = builtins.pins.find((pin) => pin.cid === localCid);
          const selected = builtin
            ? { cid: builtin.cid, targetCid: builtin.cid }
            : await resolveReference(
                context,
                first!,
                selectedSwarm,
                (reference) => state!.resolve(reference),
                Boolean(parsed.options.raw),
                "local-first",
              );
          const contentStore = context.store;
          const source = IpfsStore.fromClient(
            {
              block: {
                get: (key, options) => {
                  options?.signal?.throwIfAborted();
                  const builtin = builtins.blocks.get(
                    CID.parse(key).toV1().toString(),
                  );
                  return builtin
                    ? Promise.resolve(builtin.slice())
                    : contentStore.block.get(key, options);
                },
              },
            },
            contentStore.limits,
          );
          let directory: string;
          try {
            directory = await getBundle(
              source,
              selected.cid,
              typeof parsed.options.output === "string"
                ? parsed.options.output
                : undefined,
            );
          } finally {
            await source.close();
          }
          try {
            await context.finishRead?.();
          } finally {
            readContext = undefined;
          }
          const closing = store;
          store = undefined;
          await closeStore(closing, undefined);
          state.close();
          state = undefined;
          emit({ ...selected, directory }, directory);
          break;
        }
        let cid: string;
        let contentCid: string | undefined;
        if (parsed.path === "swarm create") {
          cid = await createSwarm(context, {
            ...(typeof parsed.options.service === "string"
              ? { service: parsed.options.service }
              : {}),
            ...(typeof parsed.options.resume === "string"
              ? { resume: parsed.options.resume }
              : {}),
            properties: {
              name: String(parsed.options.name ?? ""),
              description: String(parsed.options.description ?? ""),
            },
            ...(typeof parsed.options.alias === "string"
              ? { alias: parsed.options.alias }
              : {}),
          });
        } else if (parsed.path === "swarm request") {
          const result = await requestMembership(
            context,
            state.resolveSwarm(first!),
            {
              ...(typeof parsed.options.output === "string"
                ? { output: parsed.options.output }
                : {}),
              ...(parsed.options.pivot ? { role: "pivot" as const } : {}),
            },
          );
          store = context.store;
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
        } else if (parsed.path === "swarm approve") {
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
              : await verifiedRequest(first!);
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
          cid = await approveMembership(context, request, {
            again: Boolean(parsed.options.again),
            pivot: Boolean(parsed.options.pivot),
          });
        } else {
          const content = await publicationSource(second!, store);
          contentCid = content;
          cid = await publish(context, content, {
            ...(selectedSwarm ? { swarm: selectedSwarm } : {}),
            name: first!,
            ...(typeof parsed.options.expect === "string"
              ? { expect: parsed.options.expect }
              : {}),
            snapshot: Boolean(parsed.options.snapshot),
          });
        }
        store = context.store;
        if (parsed.path === "swarm create") {
          io.err(
            `Registered swarm ${state.registeredSwarm(cid).alias ?? cid}. Saved current: ${state.config({ includeSecrets: false })["swarm.default"] ?? "(none)"}.`,
          );
          io.err(
            "Pivot replication is not yet confirmed. Keep this member online until a Pivot is ready; daemon will replicate automatically. Manual retry: ipab swarm replicate. Inspect readiness with ipab swarm status.",
          );
        }
        if (contentCid)
          io.err(
            `Locally protected payload: ${contentCid}. Use ipab unpin ${contentCid} to release this CID pin only; Name subscriptions and publication/history owners remain. --snapshot links payloads directly into retained publication history, so unpin cannot release that protection.`,
          );
        emit(
          parsed.path === "swarm create" || parsed.path === "swarm approve"
            ? { configUrl: cid }
            : { cid, ...(contentCid ? { contentCid } : {}) },
          cid,
        );
        break;
      }
      case "store usage":
      case "store gc": {
        store = new IpfsStore(await storeConfiguration(value("store.gateway")));
        if (parsed.path === "store usage") {
          const result = await store.usage();
          emit(
            result,
            `Cached blocks: ${storageBytes(result.cachedBytes)}\nPinned blocks (deduplicated): ${storageBytes(result.pinnedBytes)}`,
          );
        } else {
          const result = await store.gc();
          emit(
            result,
            `Removed ${result.removedBlocks} blocks; reclaimed ${storageBytes(result.reclaimedBytes)}.`,
          );
        }
        break;
      }
      case "templates render":
      case "build":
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
          let pendingStore: Promise<IpfsStore> | undefined;
          const getStore = () => {
            pendingStore ??= storeConfiguration(value("store.gateway")).then(
              (configuration) => {
                store = new IpfsStore(configuration);
                return store;
              },
            );
            return pendingStore;
          };
          const request = {
            signal: controller.signal,
            diagnostic: (text: string) => {
              io.err(text);
            },
            resolveCid: async (cid: CID, options: { signal?: AbortSignal }) => {
              options.signal?.throwIfAborted();
              const builtin = builtins.blocks.get(cid.toV1().toString());
              if (builtin) return builtin.slice();
              return (store ?? (await getStore())).block.get(
                cid.toString(),
                options,
              );
            },
          };
          const builtinSource = first ? state.pin(first) : undefined;
          const source =
            builtinSource?.builtin && builtinSource.metadata?.kind === "bundle"
              ? builtinSource.cid
              : first;
          let selectedTemplate: string | undefined;
          if (parsed.path === "templates render") {
            const selector = first!;
            selectedTemplate = selector;
            if (parseNameReference(selector)) {
              await getStore();
              const context = swarmContext();
              readContext = context;
              selectedTemplate = (
                await resolveReference(
                  context,
                  selector,
                  selectedSwarm,
                  (reference) => state!.resolve(reference),
                  false,
                  "local-first",
                )
              ).cid;
              store = context.store;
            } else {
              let explicit = false;
              try {
                CID.parse(selector);
                explicit = true;
              } catch {
                /* Not a CID. */
              }
              explicit ||= selector.toLowerCase().endsWith(".car");
              if (!explicit) {
                try {
                  await lstat(selector);
                  explicit = true;
                } catch (cause) {
                  if (
                    !nodeError(cause, "ENOENT") &&
                    !nodeError(cause, "ENOTDIR")
                  )
                    throw cause;
                }
              }
              if (!explicit) {
                templateName(selector);
                if (!selectedSwarm)
                  throw new HostError(
                    "Template selectors require a selected Swarm. Use --swarm or swarm use, or supply an explicit Bundle directory, CAR, exact CID or IPAB URI.",
                  );
                await getStore();
                const context = swarmContext();
                readContext = context;
                selectedTemplate = await resolveTemplateSelector(
                  context,
                  selector,
                  selectedSwarm,
                );
                store = context.store;
              }
            }
          }
          if (parsed.path === "bundle build" || parsed.path === "build")
            io.err(
              parsed.path === "build"
                ? "Assembling and validating Bundle (no compilation)..."
                : "Validating and building bundle...",
            );
          if (parsed.path === "bundle import")
            io.err(
              first!.toLowerCase().endsWith(".car")
                ? "Validating and importing CAR into Store..."
                : "Validating and importing Bundle into Store...",
            );
          const result =
            parsed.path === "templates render"
              ? await initApp(second!, parsed.positional[2], {
                  ...request,
                  ...(selectedTemplate ? { template: selectedTemplate } : {}),
                  parameters: [
                    ...(parsed.parameters ?? []),
                    ...(typeof parsed.options.description === "string"
                      ? [`description=${parsed.options.description}`]
                      : []),
                  ],
                })
              : parsed.path === "build"
                ? await assembleBundle(first, {
                    ...request,
                    replace: Boolean(parsed.options.replace),
                    ...(typeof parsed.options.output === "string"
                      ? { output: parsed.options.output }
                      : {}),
                    outputDir: String(value("bundle.outputDir")),
                  })
                : parsed.path === "bundle build"
                  ? await buildBundle(source!, {
                      ...request,
                      schemaOnly: Boolean(parsed.options["schema-only"]),
                      replace: Boolean(parsed.options.replace),
                      ...(typeof parsed.options.output === "string"
                        ? { output: parsed.options.output }
                        : {}),
                      outputDir: String(value("bundle.outputDir")),
                    })
                  : parsed.path === "bundle import"
                    ? await importBundle(first!, getStore, request)
                    : await inspectBundle(source!, request);
          const importing = "output" in result && !parsed.options["no-import"];
          if (importing) {
            io.err("Importing build result into Store (without pinning)...");
            try {
              await importBundle(result.output, getStore, request);
            } catch (cause) {
              throw new HostError(
                `${message(cause)} CAR remains at ${JSON.stringify(result.output)}; retry with ipab bundle import ${JSON.stringify(result.output)}, or build with --no-import.`,
                1,
                "IMPORT_FAILED",
                "authoring",
              );
            }
          }
          const closing = store;
          store = undefined;
          await closeStore(closing, undefined);
          state.close();
          state = undefined;
          controller.signal.throwIfAborted();
          if ("output" in result)
            emit(
              { ...result, imported: importing },
              `CID: ${result.cid}\nSchema CID: ${result.schemaCid}\nCAR: ${result.output}${result.validation !== undefined ? `\nEntry validation: ${result.validation?.status ?? "not-applicable"}` : ""}\nStore: ${importing ? "imported (not pinned)" : "not imported (--no-import)"}`,
            );
          else if (result.kind === "bundle-import")
            emit(
              result,
              `Imported CID: ${result.cid}\nSchema CID: ${result.schemaCid}\nBlocks: ${result.blocks}\n${result.source.toLowerCase().endsWith(".car") ? "CAR" : "Source"}: ${result.source}\nEntry validation: ${result.validation?.status ?? "not-applicable"}`,
            );
          else if (result.kind === "project-init") {
            emit(
              result,
              `Created project: ${result.directory}${result.templateCid ? `\nTemplate CID: ${result.templateCid}` : ""}`,
            );
            if (
              result.files.includes("package.json") &&
              (result.files.includes("ipab.yaml") ||
                result.files.includes("ipab.json"))
            )
              io.err(
                `Next: install declared dependencies in ${JSON.stringify(result.directory)}; if your template does not declare @ipab/cli, add or link it as a development dependency. Run pnpm build to prepare and package the App. Root ipab build does not compile.`,
              );
            else if (result.files.includes(".bundle.yaml"))
              io.err(
                `Next: ipab bundle build ${JSON.stringify(result.directory)}`,
              );
          } else
            emit(
              result,
              `Kind: ${result.kind}\n${result.manifest ? `Title: ${printable(result.manifest.title)}\nEntry: ${result.manifest.entry}\nType file: ${result.manifest.type}\n` : ""}Type CID: ${result.schemaCid}\nContent type: ${result.type.contentType}\nDefinition validation: passed\nStorage verification: ${result.validation.storage}\nEntry validation: ${result.validation.entry?.status ?? "not-applicable"}`,
            );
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
        const listed = state.contentPins();
        const archived = state.archivedPins();
        const builtins = state.pins().map(pinDetails);
        emit(
          { items: listed, builtins, archived },
          table(
            ["REFERENCE", "CID", "STATUS", "SOURCE"],
            [
              ...listed.map((pin) => [
                pin.reference,
                pin.cid ?? "(none)",
                `${pin.status}/${pin.freshness}${pin.error ? `: ${pin.error}` : ""}`,
                pin.swarm ? "following shared Name" : "fixed CID",
              ]),
              ...builtins.map((pin) => [
                pin.name,
                pin.cid,
                "read-only",
                "built-in",
              ]),
              ...archived.map((pin) => [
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
        const canonical = pinReference(state, first!, selectedSwarm);
        const result = await unpin(state, canonical.reference);
        emit(
          result,
          `Unpinned ${canonical.reference}; released only its saved retention responsibility. No blocks deleted or GC requested.`,
        );
        break;
      }
      case "pin show": {
        const builtin = first!.startsWith("builtin:")
          ? state.pin(first!)
          : undefined;
        const canonical = builtin
          ? undefined
          : pinReference(state, first!, selectedSwarm);
        const pin = canonical
          ? state.contentPin(canonical.reference)
          : undefined;
        const archived = canonical
          ? state
              .archivedPins()
              .filter((pin) => pin.cid === canonical.reference)
          : [];
        if (!pin && !builtin && !archived.length)
          throw new HostError(
            `Pin "${first}" does not exist. Run ipab pin list.`,
          );
        const result = builtin
          ? pinDetails(builtin)
          : {
              pin: pin ?? null,
              roots: pin ? state.hold(pin.owner)?.roots : [],
              archived,
            };
        emit(result, JSON.stringify(result, null, 2));
        break;
      }
      case "config get": {
        const selected = (
          first ? items.filter((item) => item.key === first) : items
        ).map(visibleConfig);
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
        const saved = parseValue(
          key,
          key === "pointers.apiKey"
            ? await (io.readSecret ?? processIO.readSecret!)()
            : second,
          true,
        );
        state.setConfig(key, saved);
        const source = items.find((item) => item.key === key)!.source;
        if (source === "env" || source === "flag")
          io.err(`Warning: saved user value is masked by ${source}.`);
        const display = visibleConfig({ key, value: saved, source: "user" });
        emit(
          display,
          `Saved ${key} = ${printable(String(display.value))} (user).`,
        );
        break;
      }
      case "config reset":
        state.resetConfig(configKey(first!));
        emit({ reset: [first] }, `Reset user override: ${first}.`);
        break;
      case "history list": {
        const page = listHistory(
          state,
          filter,
          Number(parsed.options.limit ?? value("history.limit")),
          typeof parsed.options.before === "string"
            ? state.resolveRunId(parsed.options.before)
            : undefined,
        );
        if (parsed.flags.json) {
          emit(page, "");
          break;
        }
        const names = new Map<string, string>();
        for (const pin of state.pins())
          if (pin.status === "ready" && !names.has(pin.cid))
            names.set(pin.cid, pin.name);
        const reference = (cid: string | null): string =>
          cid === null
            ? "none"
            : cid + (names.has(cid) ? ` (${names.get(cid)!})` : "");
        const shortId = state.shortRunId.bind(state);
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
                  `  Argv:     ${record.argv.join(" ")}`,
                ]
                  .map(printable)
                  .join("\n"),
              )
              .join("\n\n")
          : "No ended executions.";
        emit(
          page,
          rows +
            (page.nextBefore
              ? `\nMore matches; use --before ${shortId(page.nextBefore)} with the same filters.`
              : ""),
        );
        break;
      }
      case "history show": {
        const record = state.run(state.resolveRunId(first!));
        const logs = record.log
          ? await logFiles(state.directory, record.id)
          : undefined;
        emit(
          logs ? { ...record, logs } : record,
          runDetails(record) +
            (logs
              ? `\nLog recording: ${record.log!}\nStdout log: ${printable(logs.stdout ?? "unavailable")}\nStderr log: ${printable(logs.stderr ?? "unavailable")}`
              : "\nLog recording: disabled"),
        );
        break;
      }
      case "history remove": {
        const ids = parsed.positional.length
          ? [...new Set(parsed.positional.map(state.resolveRunId.bind(state)))]
          : selectedIds(state, filter);
        for (const id of ids) state.run(id);
        if (
          ids.length &&
          !parsed.options.yes &&
          !(await io.confirm(
            `Remove ${ids.length} ended records selected by ${JSON.stringify(
              parsed.positional.length ? { ids } : parsed.options,
            )}? Release only their retention; no GC or disk reclamation is guaranteed.`,
          ))
        )
          throw new HostError("History removal cancelled.");
        const result = await removeHistory(state, ids);
        emit(
          result,
          `Removed ${result.removed.length} records; garbage collection is not guaranteed.`,
        );
        break;
      }
      case "exec":
      case "open": {
        const named =
          parsed.path === "open" ? parseNameReference(first!) : undefined;
        const registrySwarm = named?.swarm
          ? state.resolveSwarm(named.swarm)
          : selectedSwarm;
        if (parsed.path === "open" && !registrySwarm)
          throw new HostError(
            "Open requires a selected Swarm. Use ipab://URL_OR_ALIAS/PATH, pass --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS. To select an App directly, use ipab exec.",
          );
        if (parsed.options.log && !value("history.enabled"))
          throw new HostError(
            "Execution logging requires history.enabled=true.",
          );
        await recoverInactive(state);
        store = new IpfsStore(await storeConfiguration(value("store.gateway")));
        const context = swarmContext();
        readContext = context;
        const localInput = await resolveLocalBundleInput(first!);
        const target = localInput
          ? undefined
          : (
              await resolveReference(
                context,
                first!,
                selectedSwarm,
                (reference) => state!.resolve(reference),
                Boolean(parsed.options.raw),
                "local-first",
              )
            ).cid;
        store = context.store;
        const resolveBundleReference = async (
          reference: string,
          signal: AbortSignal,
          preferredSwarm?: string,
        ) => {
          signal.throwIfAborted();
          const lookup: SwarmContext = {
            ...swarmContext(),
            store: new IpfsStore(
              await storeConfiguration(value("store.gateway")),
            ),
          };
          try {
            const named = parseNameReference(reference);
            const swarm = named?.swarm
              ? state!.resolveSwarm(named.swarm)
              : preferredSwarm
                ? state!.resolveSwarm(preferredSwarm)
                : selectedSwarm;
            const resolve = (source: string | undefined) =>
              resolveReference(
                lookup,
                reference,
                source,
                (input) => state!.resolve(input),
                false,
                "local-first",
              );
            let resolved;
            try {
              resolved = await resolve(named ? swarm : undefined);
            } catch (cause) {
              let failure: unknown = cause;
              for (
                let depth = 0;
                depth < 8 && failure instanceof ContentBundleError;
                depth++
              )
                failure = failure.cause;
              if (
                named ||
                !swarm ||
                !(failure instanceof ContentError) ||
                failure.code !== "missing_block"
              )
                throw cause;
              signal.throwIfAborted();
              resolved = await resolve(swarm);
            }
            signal.throwIfAborted();
            return { ...resolved, ...(swarm ? { swarm } : {}) };
          } finally {
            try {
              await lookup.finishRead?.();
            } finally {
              await lookup.store.close();
            }
          }
        };
        let appCid: string;
        let appArgv: string[];
        if (parsed.path === "open") {
          const session = localInput ? `open:${randomUUID()}` : null;
          const owner = await Ownership.create(
            state,
            store,
            `open:${randomUUID()}`,
            session,
          );
          try {
            const root = localInput
              ? await snapshotLocalBundle(localInput, owner, session!, {
                  diagnostic: (text) => {
                    io.err(text);
                  },
                })
              : target!;
            const content = await validatedBundle(root, store, owner);
            const schema = content.schemaKey;
            let association: Association | undefined;
            if (registrySwarm) {
              const lookup: SwarmContext = {
                ...swarmContext(),
                store: new IpfsStore(
                  await storeConfiguration(value("store.gateway")),
                ),
              };
              try {
                association = await swarmAssociation(
                  lookup,
                  registrySwarm,
                  schema,
                  "local-first",
                );
              } finally {
                try {
                  await lookup.finishRead?.();
                } finally {
                  await lookup.store.close();
                }
              }
            }
            if (!association)
              throw new HostError(
                `No App registered for Schema ${schema} in Swarm ${registrySwarm}. Use ipab register set ${schema} APP_CID --swarm ${registrySwarm} or ipab exec.`,
              );
            appCid = association.appCid;
            if (association.argv.length !== 1 || association.argv[0] !== "%")
              throw new HostError(
                "Custom per-association argv is unsupported; adapt the App to accept only the content CID or use ipab exec APP_CID ARGS.",
              );
            appArgv = [root];
            io.err("Starting App...");
            // execute owns the App/input context before this validation owner's eventual release.
            const result = await execute(
              state,
              store,
              { origin: "open", appCid, argv: appArgv },
              {
                inputSchema: schema,
                resolveBundleReference,
                history: Boolean(value("history.enabled")),
                retain: value("output.retention") === "history",
                log: Boolean(parsed.options.log),
                diagnostic: (text) => {
                  io.err(text);
                },
              },
            );
            appExitCode = result.exitCode;
            return appExitCode;
          } finally {
            await owner.release();
          }
        } else if (localInput) {
          const session = `exec:${randomUUID()}`;
          const owner = await Ownership.create(
            state,
            store,
            `exec:${randomUUID()}`,
            session,
          );
          try {
            appCid = await snapshotLocalBundle(localInput, owner, session, {
              diagnostic: (text) => {
                io.err(text);
              },
            });
            appArgv = parsed.positional.slice(1);
            io.err("Starting App...");
            appExitCode = (
              await execute(
                state,
                store,
                { origin: "exec", appCid, argv: appArgv },
                {
                  resolveBundleReference,
                  history: Boolean(value("history.enabled")),
                  retain: value("output.retention") === "history",
                  log: Boolean(parsed.options.log),
                  diagnostic: (text) => {
                    io.err(text);
                  },
                },
              )
            ).exitCode;
            return appExitCode;
          } finally {
            await owner.release();
          }
        } else {
          appCid = target!;
          appArgv = parsed.positional.slice(1);
        }
        appExitCode = (
          await execute(
            state,
            store,
            { origin: "exec", appCid, argv: appArgv },
            {
              resolveBundleReference,
              history: Boolean(value("history.enabled")),
              retain: value("output.retention") === "history",
              log: Boolean(parsed.options.log),
              diagnostic: (text) => {
                io.err(text);
              },
            },
          )
        ).exitCode;
        return appExitCode;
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
      try {
        await readContext?.finishRead?.();
      } finally {
        await closeStore(store, appExitCode);
      }
    } finally {
      state?.close();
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
