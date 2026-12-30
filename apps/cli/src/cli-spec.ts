export interface CommandSpec {
  readonly path: string;
  readonly usage: string;
  readonly summary: string;
  readonly booleans: readonly string[];
  readonly values: readonly string[];
  readonly repeatableValues: readonly string[];
  readonly shortAliases?: Readonly<Record<string, string>>;
  readonly positionalRange: readonly [number, number];
  readonly acceptsPassthroughArgs?: boolean;
  readonly acceptsJson: boolean;
  readonly arguments?: readonly string[];
  readonly options?: readonly string[];
  readonly examples: readonly string[];
  readonly notes?: readonly string[];
}

export interface GroupSpec {
  readonly path: string;
  readonly summary: string;
  readonly subgroups?: readonly string[];
}

export interface HelpLayer {
  readonly title: string;
  readonly entries: readonly {
    readonly command: string;
    readonly summary: string;
  }[];
}

export const TOP_LEVEL_LEAVES = new Set(["open", "exec", "mcp", "doctor"]);

export const TOP_LEVEL_GROUPS: Readonly<Record<string, GroupSpec>> = {
  fs: {
    path: "fs",
    summary: "Read, write, and transfer paths in IPAB content spaces",
  },
  bundle: {
    path: "bundle",
    summary: "Build, assemble, inspect, compare, and import Content Bundles",
  },
  app: {
    path: "app",
    summary: "Manage Apps under /ipab/apps",
  },
  binding: {
    path: "binding",
    summary:
      "Manage Schema-to-App bindings under /ipab/bindings and fallback under /ipab/open/fallback",
    subgroups: ["fallback"],
  },
  config: {
    path: "config",
    summary: "Read, set, or reset IPAB host configuration values",
  },
  host: {
    path: "host",
    summary: "Run, inspect, or stop the local L1 host shell",
  },
  service: {
    path: "service",
    summary: "Manage resident L1 services (systemd-style orchestration)",
  },
  session: {
    path: "session",
    summary: "Inspect and control interactive L1 activities and handoff notes",
    subgroups: ["note"],
  },
  trust: {
    path: "trust",
    summary:
      "Initialize local dev trust, enroll device, approve/revoke apps, or inspect L0 authority",
  },
  gateway: {
    path: "gateway",
    summary: "Inspect local Gateway status and manage mTLS Gateway identities",
    subgroups: ["identity"],
  },
  remote: {
    path: "remote",
    summary: "Manage and test remote Gateway workbench aliases",
  },
};

export const SUBGROUPS: Readonly<Record<string, GroupSpec>> = {
  "binding fallback": {
    path: "binding fallback",
    summary:
      "Inspect, set, or remove the open fallback App at /ipab/open/fallback",
  },
  "session note": {
    path: "session note",
    summary:
      "Read, update, clear, or inspect append-only activity handoff notes",
  },
  "gateway identity": {
    path: "gateway identity",
    summary: "Initialize, import, rotate, or inspect mTLS Gateway identities",
  },
};

export const HELP_LAYERS: readonly HelpLayer[] = [
  {
    title: "L0 Content Tree & Bundles (ipab-kernel)",
    entries: [
      {
        command: "fs",
        summary: "Browse, read, export, write, and remove tree paths",
      },
      {
        command: "bundle",
        summary: "Build, assemble, inspect, and import Content Bundles",
      },
      {
        command: "app",
        summary: "Manage Apps under /ipab/apps",
      },
      {
        command: "binding",
        summary: "Manage Schema-to-App bindings under /ipab/bindings",
      },
    ],
  },
  {
    title: "L1 Host, Services, Sessions & Trust",
    entries: [
      {
        command: "host",
        summary: "Run, inspect, or stop the local L1 host shell",
      },
      {
        command: "service",
        summary: "Manage resident L1 services",
      },
      {
        command: "session",
        summary: "Inspect and control interactive activities and handoff notes",
      },
      {
        command: "open",
        summary: "Open content with its bound or specified App",
      },
      {
        command: "exec",
        summary: "Run an App directly",
      },
      {
        command: "trust",
        summary: "Inspect and evaluate L0 trust verdicts",
      },
      {
        command: "mcp",
        summary: "Run the stdio MCP bridge over L1 IPC",
      },
      {
        command: "config",
        summary: "View, update, or reset host configuration",
      },
      {
        command: "doctor",
        summary: "Diagnose local IPAB kernel and state directory health",
      },
      {
        command: "gateway",
        summary: "Manage local mTLS Gateway identities",
      },
      {
        command: "remote",
        summary: "Manage and test remote Gateway workbench aliases",
      },
    ],
  },
];

export const COMMAND_SPECS: Readonly<Record<string, CommandSpec>> = {
  // ---- fs ----
  "fs scope": {
    path: "fs scope",
    usage: "ipab fs scope PATH [--private]",
    summary: "Show the selected local content space and its inherited boundary",
    booleans: ["private"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab fs scope /project/state --private --json"],
  },
  "fs snapshot": {
    path: "fs snapshot",
    usage: "ipab fs snapshot [--private]",
    summary: "Show the current tree head and cursor",
    booleans: ["private"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab fs snapshot --private --json"],
  },
  "fs cp": {
    path: "fs cp",
    usage:
      "ipab fs cp SRC DST --from-space SPACE --to-space SPACE [--expose] [--expect CID] [--expected-head CID]",
    summary:
      "Copy a content path or snapshot locally; use --expose to publish private content",
    booleans: ["expose"],
    values: ["from-space", "to-space", "expect", "expected-head"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    options: [
      "--from-space, --to-space  shared or private",
      "--expose  Allow publishing the selected private path to shared; a known CID may already be readable",
    ],
    examples: [
      "ipab fs cp /report /published/report --from-space private --to-space shared --expose",
    ],
  },
  "fs mv": {
    path: "fs mv",
    usage:
      "ipab fs mv SRC DST --from-space SPACE --to-space SPACE [--expect CID] [--expected-head CID]",
    summary: "Atomically move a current path within one content space",
    booleans: [],
    values: ["from-space", "to-space", "expect", "expected-head"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    examples: ["ipab fs mv /old /new --from-space private --to-space private"],
  },
  "fs ls": {
    path: "fs ls",
    usage: "ipab fs ls [TARGET] [--all] [--recursive] [--private]",
    summary: "List entries at a tree path or ipfs:// CID directory",
    booleans: ["all", "recursive", "private"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 1],
    acceptsJson: true,
    arguments: [
      "TARGET  Literal tree path or ipfs://<cid>[/<percent-encoded subpath>] (default: /)",
    ],
    options: [
      "--all        Include hidden entries starting with '.'",
      "--recursive  Recursively list subdirectories",
    ],
    examples: ["ipab fs ls /", "ipab fs ls /docs --recursive --json"],
  },
  "fs stat": {
    path: "fs stat",
    usage: "ipab fs stat [TARGET] [--private]",
    summary: "Inspect metadata of a tree path or CID",
    booleans: ["private"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 1],
    acceptsJson: true,
    arguments: [
      "TARGET  Literal tree path or ipfs://<cid>[/<percent-encoded subpath>] (default: /)",
    ],
    examples: [
      "ipab fs stat '/demo/C#/%20literal.txt'",
      "ipab fs stat / --json",
      "ipab --remote lab fs stat /",
    ],
  },
  "fs cat": {
    path: "fs cat",
    usage:
      "ipab fs cat TARGET [--entry] [--raw] [--offset BYTES] [--bytes COUNT] [--private]",
    summary:
      "Print file contents to stdout (pass --entry to read a Bundle's entry file)",
    booleans: ["entry", "raw", "private"],
    values: ["offset", "bytes"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: false,
    arguments: [
      "TARGET  Literal tree path or ipfs://<cid>[/<percent-encoded subpath>]",
    ],
    options: [
      "--entry        When TARGET is a Bundle, read its manifest entry file",
      "--raw          Output binary content without TTY guard",
      "--offset N     Start byte offset (default: 0)",
      "--bytes N      Maximum number of bytes to read",
    ],
    examples: [
      "ipab fs cat /notes/readme.md",
      "ipab fs cat /docs/guide --entry",
    ],
  },
  "fs get": {
    path: "fs get",
    usage: "ipab fs get TARGET [-o|--output PATH] [--private] [--car]",
    summary: "Download a file, directory, or Bundle to the local filesystem",
    booleans: ["private", "car"],
    values: ["output"],
    shortAliases: { o: "output" },
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: [
      "TARGET  Literal tree path or ipfs://<cid>[/<percent-encoded subpath>]",
    ],
    options: [
      "-o, --output PATH  Destination; required for private and CAR exports",
      "--private          Export local-only data; the resulting file is no longer protected",
      "--car              Save the raw CAR instead of materializing its files",
    ],
    examples: [
      "ipab fs get /notes/readme.md -o ./readme.md",
      "ipab fs get /docs/guide -o ./guide",
    ],
  },
  "fs set": {
    path: "fs set",
    usage:
      "ipab fs set PATH SOURCE_OR_CID [--private] [--from-space SPACE] [--expect OLD_CID | --replace] [--expected-head HEAD_CID]",
    summary:
      "Upload a local file, directory, or CAR (or bind an existing CID) at PATH",
    booleans: ["replace", "private"],
    values: ["expect", "expected-head", "from-space"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    arguments: [
      "PATH           Literal target path in the content tree (must not be /)",
      "SOURCE_OR_CID  Literal local file, directory, .car file, or existing CID",
    ],
    options: [
      "--expect CID         CAS: require PATH currently points to CID",
      "--replace            Allow overwriting an existing entry at PATH",
      "--from-space SPACE   Treat SOURCE as a tree path within the selected space",
      "--expected-head CID  CAS: require tree HEAD equals CID before commit",
    ],
    examples: [
      "ipab fs set /notes/readme.md ./readme.md",
      "ipab fs set /docs/guide ./my-bundle --replace",
    ],
  },
  "fs rm": {
    path: "fs rm",
    usage:
      "ipab fs rm PATH [--private] [--expect OLD_CID] [--expected-head HEAD_CID]",
    summary: "Remove an entry from the content tree",
    booleans: ["private"],
    values: ["expect", "expected-head"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["PATH  Target path in the content tree (must not be /)"],
    options: [
      "--expect CID         CAS: require PATH currently points to CID",
      "--expected-head CID  CAS: require tree HEAD equals CID before commit",
    ],
    examples: ["ipab fs rm /notes/readme.md"],
  },

  // ---- bundle ----
  "bundle build": {
    path: "bundle build",
    usage:
      "ipab bundle build [SOURCE] [-o|--output PATH] [--output-dir DIR] [--replace]",
    summary: "Build a deterministic ABI §4.1 Content Bundle or Schema CAR",
    booleans: ["replace"],
    values: ["output", "output-dir"],
    shortAliases: { o: "output" },
    repeatableValues: [],
    positionalRange: [0, 1],
    acceptsJson: true,
    arguments: [
      "SOURCE  Bundle directory or type definition file (default: .)",
    ],
    options: [
      "-o, --output PATH  Explicit output .car path",
      "--output-dir DIR   Output directory for generated .car file",
      "--replace          Overwrite an existing output file",
    ],
    examples: ["ipab bundle build ./my-bundle -o ./my-bundle.car"],
  },
  "bundle assemble": {
    path: "bundle assemble",
    usage:
      "ipab bundle assemble [SOURCE] [-o|--output PATH] [--output-dir DIR] [--replace] [--no-import]",
    summary: "Assemble a Content Bundle CAR from an ipab.build.yaml recipe",
    booleans: ["replace", "no-import"],
    values: ["output", "output-dir"],
    shortAliases: { o: "output" },
    repeatableValues: [],
    positionalRange: [0, 1],
    acceptsJson: true,
    arguments: ["SOURCE  Recipe directory or ipab.build.yaml (default: .)"],
    options: [
      "-o, --output PATH  Explicit output .car path",
      "--output-dir DIR   Output directory for generated .car file",
      "--replace          Overwrite an existing output file",
      "--no-import        Skip importing the built CAR into ipab-kernel",
    ],
    examples: ["ipab bundle assemble . --no-import"],
  },
  "bundle inspect": {
    path: "bundle inspect",
    usage: "ipab bundle inspect TARGET [--private]",
    summary:
      "Inspect a local Bundle directory, .car, type file, or kernel tree path/CID",
    booleans: ["private"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: [
      "TARGET  Local path (.car, directory, type file), tree path (/...), or CID",
    ],
    examples: [
      "ipab bundle inspect ./my-bundle.car --json",
      "ipab bundle inspect /docs/guide --json",
    ],
  },
  "bundle diff": {
    path: "bundle diff",
    usage: "ipab bundle diff BASE TARGET",
    summary: "Compare local Content Bundles offline without a running L1 Host",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    arguments: [
      "BASE TARGET  Compare old to new: local Bundle root CID, Bundle directory, or .car (mix freely)",
      "Exit codes: 0 comparison complete, 1 input or runtime failure, 2 syntax error",
    ],
    options: [
      "--state-dir PATH  Select the local store for CID reads; directory and CAR reads need no store",
      "--json            Emit versioned JSON with patches and binary summaries",
    ],
    examples: [
      "ipab --state-dir ./state bundle diff <baseCid> <targetCid>",
      "ipab bundle diff ./before ./after.car --json",
    ],
  },
  "bundle import": {
    path: "bundle import",
    usage: "ipab bundle import SOURCE [--private]",
    summary:
      "Validate and incrementally upload a local .car or Bundle directory to ipab-kernel",
    booleans: ["private"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["SOURCE  Local .car file or Bundle directory"],
    examples: ["ipab bundle import ./my-bundle.car --json"],
  },

  // ---- app ----
  "app list": {
    path: "app list",
    usage: "ipab app list",
    summary: "List Apps registered under /ipab/apps",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab app list", "ipab app list --json"],
  },
  "app inspect": {
    path: "app inspect",
    usage: "ipab app inspect APP",
    summary: "Inspect an App under /ipab/apps/<name> or by CID",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["APP  App name under /ipab/apps or App CID"],
    examples: ["ipab app inspect md-editor"],
  },
  "app set": {
    path: "app set",
    usage:
      "ipab app set NAME SOURCE_OR_CID [--expect OLD_CID | --replace] [--expected-head HEAD_CID]",
    summary: "Register or update an App at /ipab/apps/<NAME>",
    booleans: ["replace"],
    values: ["expect", "expected-head", "from-space"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    arguments: [
      "NAME           App short name",
      "SOURCE_OR_CID  Local App directory, .car file, or CID",
    ],
    options: [
      "--expect CID         CAS: require current App CID equals CID",
      "--replace            Overwrite an existing App with the same name",
      "--expected-head CID  CAS: require tree HEAD equals CID before commit",
    ],
    examples: ["ipab app set md-editor ./md-editor.car --replace"],
  },
  "app rm": {
    path: "app rm",
    usage: "ipab app rm NAME [--expect OLD_CID] [--expected-head HEAD_CID]",
    summary: "Remove an App from /ipab/apps/<NAME>",
    booleans: [],
    values: ["expect", "expected-head"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["NAME  App short name"],
    examples: ["ipab app rm md-editor"],
  },
  "app install": {
    path: "app install",
    usage:
      "ipab app install [NAME... | --all] [--version SPEC] [--manifest-url URL | --manifest-file PATH] [--apply-bindings | --no-bindings] [--force-bindings] [--yes] [--dry-run]",
    summary:
      "Install official System App(s) from release-manifest.json with compatibility and CAR verification",
    booleans: [
      "all",
      "apply-bindings",
      "no-bindings",
      "force-bindings",
      "yes",
      "dry-run",
    ],
    values: ["version", "manifest-url", "manifest-file"],
    repeatableValues: [],
    positionalRange: [0, 32],
    acceptsJson: true,
    arguments: [
      "NAME...  System App short name(s) (mutually exclusive with --all)",
    ],
    options: [
      "--all                 Install all System Apps in release-manifest.json",
      "--version SPEC        Exact SemVer or SemVer range to install",
      "--manifest-url URL    Custom HTTPS release-manifest.json URL",
      "--manifest-file PATH  Local release-manifest.json file path",
      "--apply-bindings      Apply declared route bindings without prompting",
      "--no-bindings         Skip route binding updates",
      "--force-bindings      Overwrite route bindings currently owned by another App",
      "--yes                 Confirm non-conflicting route binding updates non-interactively",
      "--dry-run             Preview compatibility selection and binding diff without writing",
    ],
    examples: [
      "ipab app install console --yes",
      "ipab app install --all --apply-bindings",
      "ipab app install console --version 1.0.0 --dry-run",
    ],
  },
  "app upgrade": {
    path: "app upgrade",
    usage:
      "ipab app upgrade [NAME... | --all] [--version SPEC] [--check] [--manifest-url URL | --manifest-file PATH] [--apply-bindings | --no-bindings] [--force-bindings] [--yes] [--dry-run]",
    summary:
      "Upgrade installed System App(s) to the highest compatible release with CAS and rollback receipt retention",
    booleans: [
      "all",
      "check",
      "apply-bindings",
      "no-bindings",
      "force-bindings",
      "yes",
      "dry-run",
    ],
    values: ["version", "manifest-url", "manifest-file"],
    repeatableValues: [],
    positionalRange: [0, 32],
    acceptsJson: true,
    arguments: [
      "NAME...  Installed System App short name(s) (mutually exclusive with --all)",
    ],
    options: [
      "--all                 Upgrade all installed System Apps present in release-manifest.json",
      "--version SPEC        Exact SemVer or SemVer range to upgrade to",
      "--check               Check available upgrades and planned routes without downloading CARs or writing",
      "--manifest-url URL    Custom HTTPS release-manifest.json URL",
      "--manifest-file PATH  Local release-manifest.json file path",
      "--apply-bindings      Apply declared route binding updates without prompting",
      "--no-bindings         Skip route binding updates",
      "--force-bindings      Overwrite route bindings currently owned by another App",
      "--yes                 Confirm non-conflicting route binding updates non-interactively",
      "--dry-run             Preview target version and binding diff without writing",
    ],
    examples: [
      "ipab app upgrade system-console --check",
      "ipab app upgrade system-console --yes",
      "ipab app upgrade --all --apply-bindings",
    ],
  },
  "app rollback": {
    path: "app rollback",
    usage:
      "ipab app rollback NAME --receipt RECEIPT_ID [--apply-bindings | --no-bindings] [--cleanup-added-bindings | --keep-added-bindings] [--yes] [--dry-run]",
    summary:
      "Roll back a System App offline using an explicit scoped receipt ID and retained CAR",
    booleans: [
      "apply-bindings",
      "no-bindings",
      "cleanup-added-bindings",
      "keep-added-bindings",
      "yes",
      "dry-run",
    ],
    values: ["receipt"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["NAME  System App short name"],
    options: [
      "--receipt ID              Required receipt ID scoped to this device, workbench state, and App",
      "--apply-bindings          Restore route bindings without prompting",
      "--no-bindings             Skip route binding updates",
      "--cleanup-added-bindings  Delete routes proven by the receipt to have been created (null -> B)",
      "--keep-added-bindings     Keep routes proven by the receipt to have been created (null -> B)",
      "--yes                     Confirm non-conflicting route binding updates non-interactively",
      "--dry-run                 Preview rollback target and binding diff without writing",
    ],
    examples: [
      "ipab app rollback system-console --receipt rcpt_0123456789abcdef --yes",
      "ipab app rollback system-console --receipt rcpt_0123456789abcdef --apply-bindings --cleanup-added-bindings",
    ],
  },

  // ---- binding ----
  "binding list": {
    path: "binding list",
    usage: "ipab binding list",
    summary: "List Schema-to-App DAG bindings under /ipab/bindings",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab binding list --json"],
  },
  "binding inspect": {
    path: "binding inspect",
    usage: "ipab binding inspect SCHEMA_CID",
    summary: "Inspect the App binding for SCHEMA_CID",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["SCHEMA_CID  Canonical DAG-CBOR Schema TID"],
    examples: ["ipab binding inspect bafyreih..."],
  },
  "binding set": {
    path: "binding set",
    usage:
      "ipab binding set SCHEMA_CID APP [--expect OLD_CID | --replace] [--expected-head HEAD_CID]",
    summary:
      "Bind SCHEMA_CID to an App via a real DAG link at /ipab/bindings/<SCHEMA_CID>",
    booleans: ["replace"],
    values: ["expect", "expected-head", "from-space"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    arguments: [
      "SCHEMA_CID  Canonical DAG-CBOR Schema TID",
      "APP         Registered App name, App CID, or local App source",
    ],
    options: [
      "--expect CID         CAS: require existing binding points to CID",
      "--replace            Overwrite an existing binding",
      "--expected-head CID  CAS: require tree HEAD equals CID before commit",
    ],
    examples: ["ipab binding set bafyreih... md-editor --replace"],
  },
  "binding rm": {
    path: "binding rm",
    usage:
      "ipab binding rm SCHEMA_CID [--expect OLD_CID] [--expected-head HEAD_CID]",
    summary: "Remove the binding at /ipab/bindings/<SCHEMA_CID>",
    booleans: [],
    values: ["expect", "expected-head"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["SCHEMA_CID  Canonical DAG-CBOR Schema TID"],
    examples: ["ipab binding rm bafyreih..."],
  },
  "binding resolve": {
    path: "binding resolve",
    usage: "ipab binding resolve TARGET_OR_SCHEMA_CID",
    summary: "Resolve the bound App CID for a Bundle target or Schema TID",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["TARGET_OR_SCHEMA_CID  Bundle tree path, CID, or Schema TID"],
    examples: ["ipab binding resolve /docs/guide --json"],
  },
  "binding fallback inspect": {
    path: "binding fallback inspect",
    usage: "ipab binding fallback inspect",
    summary: "Inspect the fallback App bound at /ipab/open/fallback",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: [
      "ipab binding fallback inspect",
      "ipab binding fallback inspect --json",
    ],
  },
  "binding fallback set": {
    path: "binding fallback set",
    usage:
      "ipab binding fallback set APP [--expect OLD_CID | --replace] [--expected-head HEAD_CID]",
    summary:
      "Bind the open fallback App via a real DAG link at /ipab/open/fallback",
    booleans: ["replace"],
    values: ["expect", "expected-head"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: [
      "APP  Registered App name under /ipab/apps, App CID, or local App source",
    ],
    options: [
      "--expect CID         CAS: require existing fallback points to CID",
      "--replace            Overwrite an existing fallback binding",
      "--expected-head CID  CAS: require tree HEAD equals CID before commit",
    ],
    examples: [
      "ipab binding fallback set bundle-inspector",
      "ipab binding fallback set bundle-inspector --replace",
    ],
  },
  "binding fallback rm": {
    path: "binding fallback rm",
    usage:
      "ipab binding fallback rm [--expect OLD_CID] [--expected-head HEAD_CID]",
    summary: "Remove the fallback App binding at /ipab/open/fallback",
    booleans: [],
    values: ["expect", "expected-head"],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    options: [
      "--expect CID         CAS: require existing fallback points to CID",
      "--expected-head CID  CAS: require tree HEAD equals CID before commit",
    ],
    examples: ["ipab binding fallback rm"],
  },

  // ---- config & doctor ----
  "config list": {
    path: "config list",
    usage: "ipab config list",
    summary: "List effective host configuration values",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab config list"],
  },
  "config get": {
    path: "config get",
    usage: "ipab config get KEY",
    summary: "Read a single host configuration key",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["KEY  Configuration key"],
    examples: ["ipab config get bundle.outputDir"],
  },
  "config set": {
    path: "config set",
    usage: "ipab config set KEY VALUE",
    summary: "Set a host configuration key",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    arguments: ["KEY    Configuration key", "VALUE  New value"],
    examples: ["ipab config set bundle.outputDir dist"],
  },
  "config unset": {
    path: "config unset",
    usage: "ipab config unset KEY",
    summary: "Reset a host configuration key to its default",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["KEY  Configuration key"],
    examples: ["ipab config unset bundle.outputDir"],
  },
  doctor: {
    path: "doctor",
    usage: "ipab doctor [--fix]",
    summary:
      "Diagnose local IPAB kernel, state directory, and trust/enroll readiness",
    booleans: ["fix"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    options: [
      "--fix  Create missing state directory if needed (never initializes trust or starts the host)",
    ],
    examples: ["ipab doctor", "ipab doctor --fix --json"],
  },

  // ---- host ----
  "host run": {
    path: "host run",
    usage:
      "ipab host run [--init-trust] [--trust-root PATH] [--node-bin PATH] [--lease-ttl-ms N] [--max-bg-activities N] [--bg-idle-ttl-ms N] [--maintenance-interval-ms N]",
    summary: "Run the L1 host shell in the foreground (local UDS/Named Pipe)",
    booleans: ["init-trust"],
    values: [
      "managed-generation",
      "trust-root",
      "node-bin",
      "lease-ttl-ms",
      "max-bg-activities",
      "bg-idle-ttl-ms",
      "maintenance-interval-ms",
    ],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    options: [
      "--init-trust               Initialize L0 local trust authority if absent (requires --trust-root PATH)",
      "--trust-root PATH          Read-only Ed25519 cold-root public JWK file for L0 trust",
      "--node-bin PATH            Explicit Node.js binary path passed to L0 kernel",
      "--lease-ttl-ms N           Default activity attachment lease TTL in milliseconds",
      "--max-bg-activities N      Maximum detached background activities before LRU eviction",
      "--bg-idle-ttl-ms N         Detached background idle TTL in milliseconds",
      "--maintenance-interval-ms N Periodic maintenance timer interval in milliseconds",
    ],
    examples: ["ipab host run --trust-root ./root.jwk.json --init-trust"],
  },
  "host status": {
    path: "host status",
    usage: "ipab host status",
    summary: "Inspect the running L1 host shell and L0 kernel watchdog status",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab host status --json"],
  },
  "host stop": {
    path: "host stop",
    usage: "ipab host stop",
    summary: "Orderly shutdown of the running L1 host shell",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab host stop"],
  },
  "host service-spec": {
    path: "host service-spec",
    usage:
      "ipab host service-spec [--platform darwin|linux|win32] [--exec-path PATH] [--trust-root PATH] [--node-bin PATH]",
    summary:
      "Preview user login hosting (LaunchAgent, systemd --user, or Windows Startup); never registers or starts a host",
    booleans: ["init-trust"],
    values: ["platform", "exec-path", "account", "trust-root", "node-bin"],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    options: [
      "--platform PLATFORM  Target OS platform: darwin | linux | win32 (defaults to current host)",
      "--exec-path PATH     Custom executable for preview only",
      "--trust-root PATH    Include --trust-root PATH in host run arguments",
      "--node-bin PATH      Include --node-bin PATH in host run arguments",
    ],
    examples: [
      "ipab host service-spec",
      "ipab host service-spec --platform darwin --trust-root ./root.jwk.json --json",
      "ipab host service-spec --platform linux",
      "ipab host service-spec --platform win32 --json",
    ],
  },
  "host service-install": {
    path: "host service-install",
    usage: "ipab host service-install [--trust-root PATH] [--node-bin PATH]",
    summary:
      "Register the current user's login host and start it in the background",
    booleans: [],
    values: ["trust-root", "node-bin"],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab host service-install --json"],
  },
  "host service-start": {
    path: "host service-start",
    usage: "ipab host service-start",
    summary: "Resume an installed login host",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab host service-start"],
  },
  "host service-status": {
    path: "host service-status",
    usage: "ipab host service-status",
    summary: "Inspect login registration and managed host readiness",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab host service-status --json"],
  },
  "host service-uninstall": {
    path: "host service-uninstall",
    usage: "ipab host service-uninstall",
    summary: "Remove login hosting without deleting workbench data or Trust",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab host service-uninstall"],
  },

  // ---- service ----
  "service register": {
    path: "service register",
    usage:
      "ipab service register SERVICE_ID APP_CID [--restart-policy POLICY] [-- ARGS...]",
    summary: "Register a resident service (disabled and stopped by default)",
    booleans: [],
    values: ["restart-policy", "contract-version"],
    repeatableValues: [],
    positionalRange: [2, 256],
    acceptsJson: true,
    arguments: [
      "SERVICE_ID  Logical service identifier",
      "APP_CID     App bundle CID",
    ],
    options: [
      "--restart-policy POLICY  always | on-failure | never (default: on-failure)",
      "--contract-version VER   Contract version string (default: 1)",
    ],
    examples: ["ipab service register indexer bafy... --restart-policy always"],
  },
  "service list": {
    path: "service list",
    usage: "ipab service list",
    summary: "List registered resident services and runtime status",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab service list --json"],
  },
  "service inspect": {
    path: "service inspect",
    usage: "ipab service inspect SERVICE_ID",
    summary: "Inspect a resident service, its runtime state, and active grant",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["SERVICE_ID  Logical service identifier"],
    examples: ["ipab service inspect indexer"],
  },
  "service enable": {
    path: "service enable",
    usage: "ipab service enable SERVICE_ID",
    summary:
      "Enable an authorized service for full workbench boot auto-start (requires prior service authorize)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab service enable indexer"],
  },
  "service authorize": {
    path: "service authorize",
    usage: "ipab service authorize SERVICE_ID",
    summary:
      "Explicitly issue a fresh launch grant locked to current L0 trust epoch/barrier",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab service authorize indexer"],
  },
  "service disable": {
    path: "service disable",
    usage: "ipab service disable SERVICE_ID",
    summary: "Disable a service and stop any running instance",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab service disable indexer"],
  },
  "service start": {
    path: "service start",
    usage: "ipab service start SERVICE_ID",
    summary: "Start a registered resident service",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab service start indexer"],
  },
  "service stop": {
    path: "service stop",
    usage: "ipab service stop SERVICE_ID",
    summary: "Stop a running resident service via L0 session.stop",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab service stop indexer"],
  },
  "service restart": {
    path: "service restart",
    usage: "ipab service restart SERVICE_ID",
    summary: "Restart a resident service cleanly",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab service restart indexer"],
  },
  "service update": {
    path: "service update",
    usage:
      "ipab service update SERVICE_ID [--app-cid CID] [--restart-policy POLICY] [-- ARGS...]",
    summary: "Update a resident service definition",
    booleans: [],
    values: ["app-cid", "restart-policy", "contract-version"],
    repeatableValues: [],
    positionalRange: [1, 256],
    acceptsJson: true,
    examples: ["ipab service update indexer --restart-policy always"],
  },
  "service remove": {
    path: "service remove",
    usage: "ipab service remove SERVICE_ID",
    summary: "Stop and remove a registered resident service",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab service remove indexer"],
  },
  "service reset-failed": {
    path: "service reset-failed",
    usage: "ipab service reset-failed SERVICE_ID",
    summary: "Clear circuit-breaker failure state for a service",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab service reset-failed indexer"],
  },

  // ---- session & session note ----
  "session list": {
    path: "session list",
    usage: "ipab session list [-a|--all]",
    summary:
      "List active and attention-needing interactive activities (use -a/--all for stopped history)",
    booleans: ["all"],
    values: [],
    shortAliases: { a: "all" },
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    options: [
      "-a, --all  Include cleanly terminated stopped/exited historical activities",
    ],
    examples: [
      "ipab session list",
      "ipab session list --json",
      "ipab session list -a",
      "ipab session list --all --json",
    ],
    notes: [
      "By default, cleanly terminated stopped sessions are hidden in both table and --json output; active, idle, stopping, blocked_trust, lost, and failed sessions remain visible.",
    ],
  },
  "session inspect": {
    path: "session inspect",
    usage: "ipab session inspect ACTIVITY_ID",
    summary: "Inspect an interactive activity and its orthogonal states",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session inspect act-1"],
  },
  "session attach": {
    path: "session attach",
    usage:
      "ipab session attach ACTIVITY_ID [--participant ID] [--lease-ttl-ms N]",
    summary:
      "Deprecated: attachment is managed exclusively by the Web Host browser connection (returns BROWSER_ONLY_ATTACH)",
    booleans: [],
    values: ["participant", "lease-ttl-ms"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session attach act-1 --participant cli"],
  },
  "session heartbeat": {
    path: "session heartbeat",
    usage: "ipab session heartbeat ATTACHMENT_ID [--lease-ttl-ms N]",
    summary:
      "Deprecated: attachment heartbeat is managed exclusively by the Web Host browser connection (returns BROWSER_ONLY_ATTACH)",
    booleans: [],
    values: ["lease-ttl-ms"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session heartbeat att-1 --lease-ttl-ms 45000"],
  },
  "session detach": {
    path: "session detach",
    usage: "ipab session detach ATTACHMENT_ID",
    summary:
      "Deprecated: detachment is managed exclusively by the Web Host browser connection (returns BROWSER_ONLY_ATTACH)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session detach att-1"],
  },
  "session suspend": {
    path: "session suspend",
    usage: "ipab session suspend ACTIVITY_ID",
    summary: "Suspend an activity via single 5s L0 session.stop",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session suspend act-1"],
  },
  "session kill": {
    path: "session kill",
    usage: "ipab session kill ACTIVITY_ID",
    summary: "Force-kill an activity via L0 session.kill",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session kill act-1"],
  },
  "session request": {
    path: "session request",
    usage:
      "ipab session request ACTIVITY_ID PAYLOAD [--base64url] [--timeout N]",
    summary: "Send a request frame to a running activity and print its reply",
    booleans: ["base64url"],
    values: ["timeout"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    options: [
      "--base64url  Treat PAYLOAD as raw base64url instead of UTF-8 text",
      "--timeout N  Request timeout in milliseconds (default: 30000)",
    ],
    examples: ['ipab session request act-1 "ping" --json'],
  },
  "session notify": {
    path: "session notify",
    usage: "ipab session notify ACTIVITY_ID PAYLOAD [--base64url]",
    summary: "Send a one-way notify frame to a running activity",
    booleans: ["base64url"],
    values: [],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    options: [
      "--base64url  Treat PAYLOAD as raw base64url instead of UTF-8 text",
    ],
    examples: ['ipab session notify act-1 "hello"'],
  },
  "session logs": {
    path: "session logs",
    usage: "ipab session logs ACTIVITY_ID [--offset N] [--limit N]",
    summary: "Read logs for an activity's latest L0 session",
    booleans: [],
    values: ["offset", "limit"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session logs act-1 --json"],
  },
  "session wait": {
    path: "session wait",
    usage: "ipab session wait ACTIVITY_ID [--after-seq N] [--timeout N]",
    summary:
      "Long-poll durable activity events (message, context, terminal) after a cursor",
    booleans: [],
    values: ["after-seq", "timeout"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    options: [
      "--after-seq N  Return events with seq > N (non-negative safe integer, default: 0)",
      "--timeout N    Max wait time in milliseconds (0..2147483647, default: 30000; 0 = immediate)",
    ],
    examples: [
      "ipab session wait act-1 --json",
      "ipab session wait act-1 --after-seq 3 --timeout 60000 --json",
    ],
  },
  "session note get": {
    path: "session note get",
    usage: "ipab session note get ACTIVITY_ID",
    summary: "Read the current versioned handoff note for an activity",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session note get act-1 --json"],
  },
  "session note set": {
    path: "session note set",
    usage:
      "ipab session note set ACTIVITY_ID [TEXT] --expected-version N [--clear] [--operation-id ID] [--author NAME]",
    summary: "Update or clear an activity handoff note with version CAS",
    booleans: ["clear"],
    values: ["expected-version", "operation-id", "author"],
    repeatableValues: [],
    positionalRange: [1, 2],
    acceptsJson: true,
    examples: [
      'ipab session note set act-1 "Ready for review" --expected-version 0',
      "ipab session note set act-1 --clear --expected-version 1",
    ],
  },
  "session note history": {
    path: "session note history",
    usage: "ipab session note history ACTIVITY_ID",
    summary: "List the append-only handoff note history for an activity",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab session note history act-1 --json"],
  },

  // ---- open / exec ----
  open: {
    path: "open",
    usage:
      "ipab open TARGET [--app APP] [--force-new] [--singleton] [--no-browser] [--participant ID] [--lease-ttl-ms N] [-- ARGS...]",
    summary:
      "Open content with its bound or specified App via L1 ActivityManager",
    booleans: ["force-new", "singleton", "no-browser"],
    values: ["app", "participant", "lease-ttl-ms"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsPassthroughArgs: true,
    acceptsJson: true,
    options: [
      "--app APP          Explicit App name or CID to open TARGET with",
      "--force-new        Force launching a new activity instead of reusing",
      "--singleton        Reuse an existing singleton activity if present",
      "--no-browser       Do not auto-launch the system browser for webUrl",
    ],
    examples: [
      "ipab open /docs/guide --app md-editor",
      "ipab open /docs/guide --no-browser --json",
    ],
  },
  exec: {
    path: "exec",
    usage:
      "ipab exec APP [--force-new] [--singleton] [--no-browser] [--participant ID] [--lease-ttl-ms N] [-- ARGS...]",
    summary: "Execute an App directly via L1 ActivityManager",
    booleans: ["force-new", "singleton", "no-browser"],
    values: ["participant", "lease-ttl-ms"],
    repeatableValues: [],
    positionalRange: [1, 256],
    acceptsJson: true,
    options: [
      "--force-new        Force launching a new activity instead of reusing",
      "--singleton        Reuse an existing singleton activity if present",
      "--no-browser       Do not auto-launch the system browser for webUrl",
    ],
    examples: [
      "ipab exec md-editor -- --mode=read",
      "ipab exec md-editor --no-browser --json",
    ],
  },

  // ---- trust ----
  "trust init": {
    path: "trust init",
    usage: "ipab trust init",
    summary:
      "Generate local-development Ed25519 cold-root and hot signing keys under <stateDir>/local-trust",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab trust init", "ipab trust init --json"],
    notes: [
      "Local-development single-device workbench helper only. Do not use for production or multi-device authority.",
      "Cold-root and hot private keys are stored in <stateDir>/local-trust with owner-only permissions.",
    ],
  },
  "trust enroll": {
    path: "trust enroll",
    usage: "ipab trust enroll",
    summary:
      "Sign and install a single-device local-development trust roster for the running local Host",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab trust enroll", "ipab trust enroll --json"],
    notes: [
      "Local-development helper only; requires a running local Host initialized with --trust-root and --init-trust.",
      "Idempotent when the same single-device roster is already installed; refuses to overwrite conflicting rosters.",
    ],
  },
  "trust approve": {
    path: "trust approve",
    usage: "ipab trust approve APP_CID_OR_NAME",
    summary:
      "Sign and apply a local-development approve decision for an App CID or name",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: [
      "APP_CID_OR_NAME  App Bundle CID or registered App name under /ipab/apps",
    ],
    examples: [
      "ipab trust approve md-editor",
      "ipab trust approve bafy... --json",
    ],
    notes: [
      "Local-development helper only; signs with the local hot key and verifies the post-apply verdict.",
    ],
  },
  "trust revoke": {
    path: "trust revoke",
    usage: "ipab trust revoke APP_CID_OR_NAME",
    summary:
      "Sign and apply a local-development revoke decision for an App CID or name",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: [
      "APP_CID_OR_NAME  App Bundle CID or registered App name under /ipab/apps",
    ],
    examples: [
      "ipab trust revoke md-editor",
      "ipab trust revoke bafy... --json",
    ],
    notes: [
      "Local-development helper only; signs with the local hot key and verifies the post-apply verdict.",
    ],
  },
  "trust inspect": {
    path: "trust inspect",
    usage: "ipab trust inspect",
    summary: "Inspect L0 trust authority state",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab trust inspect --json"],
  },
  "trust evaluate": {
    path: "trust evaluate",
    usage: "ipab trust evaluate APP_CID [--device-id ID]",
    summary: "Evaluate L0 trust verdict for APP_CID",
    booleans: [],
    values: ["device-id"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab trust evaluate bafy... --json"],
  },
  "trust list": {
    path: "trust list",
    usage:
      "ipab trust list APP_CID [--device-id ID] [--after CURSOR] [--limit N]",
    summary: "List L0 trust evidence records for APP_CID",
    booleans: [],
    values: ["device-id", "after", "limit"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab trust list bafy... --json"],
  },
  "trust install": {
    path: "trust install",
    usage: "ipab trust install JWS_OR_FILE",
    summary: "Install a cold-root-signed trust roster JWS into L0",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["JWS_OR_FILE  Compact JWS string or path to a JWS file"],
    examples: ["ipab trust install ./roster-g1-e1.jws --json"],
  },
  "trust apply": {
    path: "trust apply",
    usage: "ipab trust apply JWS_OR_FILE",
    summary: "Apply a hot-key-signed trust decision JWS (approve/revoke) to L0",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["JWS_OR_FILE  Compact JWS string or path to a JWS file"],
    examples: ["ipab trust apply ./approve-app.jws --json"],
  },

  // ---- mcp ----
  mcp: {
    path: "mcp",
    usage: "ipab mcp",
    summary: "Run the stdio MCP bridge over local L1 IPC",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: false,
    examples: ["ipab mcp", "ipab --remote lab mcp"],
  },

  // ---- gateway ----
  "gateway status": {
    path: "gateway status",
    usage: "ipab gateway status",
    summary: "Show local Gateway runtime status without starting the Host",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab gateway status", "ipab gateway status --json"],
  },

  // ---- gateway identity ----
  "gateway identity init": {
    path: "gateway identity init",
    usage:
      "ipab gateway identity init ALIAS --device-id ID [--credentials-dir PATH] [--openssl PATH]",
    summary:
      "Generate a new P-256 mTLS Gateway identity (requires OpenSSL 3.x)",
    booleans: [],
    values: ["device-id", "credentials-dir", "openssl"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab gateway identity init lab --device-id dev-lab"],
  },
  "gateway identity import": {
    path: "gateway identity import",
    usage:
      "ipab gateway identity import ALIAS --device-id ID --cert PATH --key PATH [--directory PATH] [--directory-key PATH] [--root ID] [--root-key PATH] [--local-projection PATH] [--directory-key-fingerprint HEX] [--credentials-dir PATH]",
    summary:
      "Import an existing P-256 leaf certificate and key as a Gateway identity",
    booleans: [],
    values: [
      "device-id",
      "cert",
      "key",
      "directory",
      "directory-key",
      "root",
      "root-key",
      "local-projection",
      "directory-key-fingerprint",
      "credentials-dir",
    ],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: [
      "ipab gateway identity import lab --device-id dev-lab --cert ./leaf.pem --key ./key.pem",
    ],
  },
  "gateway identity rotate": {
    path: "gateway identity rotate",
    usage:
      "ipab gateway identity rotate ALIAS --device-id ID [--credentials-dir PATH] [--openssl PATH]",
    summary: "Rotate an existing Gateway identity to a new immutable version",
    booleans: [],
    values: ["device-id", "credentials-dir", "openssl"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab gateway identity rotate lab --device-id dev-lab"],
  },
  "gateway identity show": {
    path: "gateway identity show",
    usage: "ipab gateway identity show ALIAS [--credentials-dir PATH]",
    summary: "Display metadata and SHA-256 fingerprint for a Gateway identity",
    booleans: [],
    values: ["credentials-dir"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab gateway identity show lab --json"],
  },

  // ---- remote ----
  "remote add": {
    path: "remote add",
    usage: "ipab remote add NAME ORIGIN --device-id ID --identity-ref REF",
    summary:
      "Register a new named remote Gateway workbench alias (does not overwrite existing aliases)",
    booleans: [],
    values: ["device-id", "identity-ref"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    examples: [
      "ipab remote add lab https://127.0.0.1:8443 --device-id dev-lab --identity-ref client-1",
    ],
  },
  "remote list": {
    path: "remote list",
    usage: "ipab remote list",
    summary: "List configured remote Gateway workbench aliases",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab remote list --json"],
  },
  "remote remove": {
    path: "remote remove",
    usage: "ipab remote remove NAME --confirm NAME",
    summary:
      "Remove a configured remote Gateway workbench alias (does not delete identity keys)",
    booleans: [],
    values: ["confirm"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab remote remove lab --confirm lab"],
  },
  "remote test": {
    path: "remote test",
    usage: "ipab remote test NAME",
    summary: "Verify mTLS connectivity and inspect status of a remote Gateway",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab remote test lab --json"],
  },
};

export function renderHelp(path = ""): string | undefined {
  if (!path) {
    const lines = [
      "Usage: ipab [--state-dir PATH | --remote NAME] [--json] COMMAND [ARGS...]",
      "",
      "IPAB (InterPlanetary Artifact Bench) CLI backed by ipab-kernel.",
    ];
    for (const layer of HELP_LAYERS) {
      lines.push("", `${layer.title}:`);
      for (const entry of layer.entries) {
        lines.push(`  ${entry.command.padEnd(10)} ${entry.summary}`);
      }
    }
    lines.push(
      "",
      "Global options:",
      "  --state-dir PATH  Override local IPAB state directory (mutually exclusive with --remote)",
      "  --remote NAME     Target a named remote workbench (mutually exclusive with --state-dir)",
      "  --json            Emit machine-readable JSON output",
      "  -h, --help        Show help for a command",
      "  -V, --version     Show CLI version",
      "",
      "Examples:",
      "  ipab fs ls /",
      "  ipab --remote lab fs stat /",
      "  ipab --remote lab mcp",
    );
    return lines.join("\n");
  }

  const group = TOP_LEVEL_GROUPS[path] ?? SUBGROUPS[path];
  if (group) {
    const prefix = `${path} `;
    const children = Object.values(COMMAND_SPECS).filter((spec) =>
      spec.path.startsWith(prefix),
    );
    const lines = [
      `Usage: ipab ${path} <SUBCOMMAND> [ARGS...]`,
      "",
      group.summary,
      "",
      "Subcommands:",
      ...children.map(
        (spec) =>
          `  ${spec.path.slice(prefix.length).padEnd(12)} ${spec.summary}`,
      ),
    ];
    return lines.join("\n");
  }

  const spec = COMMAND_SPECS[path];
  if (!spec) return undefined;
  const lines = [`Usage: ${spec.usage}`, "", spec.summary];
  if (spec.arguments?.length) {
    lines.push("", "Arguments:", ...spec.arguments.map((a) => `  ${a}`));
  }
  if (spec.options?.length) {
    lines.push("", "Options:", ...spec.options.map((o) => `  ${o}`));
  }
  if (spec.examples.length) {
    lines.push("", "Examples:", ...spec.examples.map((e) => `  ${e}`));
  }
  return lines.join("\n");
}
