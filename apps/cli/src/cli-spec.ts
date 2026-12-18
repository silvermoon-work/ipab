export type SwarmScope = "single" | "multi" | "none";

export interface CommandSpec {
  readonly path: string;
  readonly usage: string;
  readonly summary: string;
  readonly booleans: readonly string[];
  readonly values: readonly string[];
  readonly repeatableValues: readonly string[];
  readonly shortAliases?: Readonly<Record<string, string>>;
  readonly positionalRange: readonly [number, number];
  readonly acceptsSwarm: SwarmScope;
  readonly acceptsJson: boolean;
  readonly allowEmptyValues?: readonly string[];
  readonly allowPubkeyValues?: readonly string[];
  readonly allowPubkeyPositional?: boolean;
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

export const SESSION_STATUSES = [
  "starting",
  "active",
  "detached",
  "disconnected",
  "closing",
  "finished",
  "interrupted",
  "crashed",
] as const;

export const TOP_LEVEL_LEAVES = new Set(["open", "exec", "mcp", "doctor"]);

export const TOP_LEVEL_GROUPS: Readonly<Record<string, GroupSpec>> = {
  fs: {
    path: "fs",
    summary: "Read, search, write, publish, and export Swarm filesystem paths",
  },
  session: {
    path: "session",
    summary: "Inspect, control, and clean up active and ended App sessions",
    subgroups: ["session note"],
  },
  swarm: {
    path: "swarm",
    summary: "Manage Swarms, memberships, join requests, and Hub authority",
    subgroups: ["swarm member", "swarm request", "swarm authority"],
  },
  app: {
    path: "app",
    summary: "Manage and discover Apps in Swarms",
  },
  binding: {
    path: "binding",
    summary: "Manage Schema-to-App default bindings in Swarms",
  },
  template: {
    path: "template",
    summary: "Manage and render Project Templates",
  },
  skill: {
    path: "skill",
    summary: "Manage and sync Swarm Skills to local coding agents",
  },
  bundle: {
    path: "bundle",
    summary: "Build, assemble, inspect, and import Content Bundles",
  },
  store: {
    path: "store",
    summary:
      "Inspect local IPFS block storage usage and run garbage collection",
  },
  profile: {
    path: "profile",
    summary: "View or update your account or Hub Swarm member profile",
  },
  config: {
    path: "config",
    summary: "Read, set, or reset IPAB host configuration values",
  },
  daemon: {
    path: "daemon",
    summary: "Control the local IPAB background daemon",
  },
};

export const SUBGROUPS: Readonly<Record<string, GroupSpec>> = {
  "session note": {
    path: "session note",
    summary:
      "Read, update, clear, or inspect the change history of a session note",
  },
  "swarm member": {
    path: "swarm member",
    summary: "List, grant, update, or remove Swarm members",
  },
  "swarm request": {
    path: "swarm request",
    summary: "List, approve, or reject pending Swarm join requests",
  },
  "swarm authority": {
    path: "swarm authority",
    summary: "Update Hub Authority public keys for a Hub Swarm",
  },
};

export const HELP_LAYERS: readonly HelpLayer[] = [
  {
    title: "L1 Shared Filesystem",
    entries: [
      {
        command: "fs",
        summary:
          "Browse, read, export, search, write, publish, and remove Swarm paths",
      },
    ],
  },
  {
    title: "L2 Processes & Sessions",
    entries: [
      {
        command: "open",
        summary: "Open content with its bound or specified App",
      },
      {
        command: "exec",
        summary: "Run an App directly with pass-through arguments",
      },
      {
        command: "session",
        summary:
          "List, inspect, note, view, call tools, close, kill, or remove sessions",
      },
      {
        command: "mcp",
        summary: "Run the stdio MCP bridge to the local IPAB daemon",
      },
    ],
  },
  {
    title: "L3 Shared Swarms",
    entries: [
      {
        command: "swarm",
        summary:
          "List, switch, join, connect, sync, and administer Swarms & Hubs",
      },
    ],
  },
  {
    title: "L4 Types, Templates, Skills, Bundles & Host",
    entries: [
      {
        command: "app",
        summary: "Manage and discover Apps in Swarms",
      },
      {
        command: "binding",
        summary:
          "List, inspect, resolve, set, and remove Schema-to-App bindings",
      },
      {
        command: "template",
        summary: "List, inspect, publish, remove, and render Project Templates",
      },
      {
        command: "skill",
        summary: "List, resolve, set, rm, and sync Skills",
      },
      {
        command: "bundle",
        summary: "Build, assemble, inspect, and import Content Bundles",
      },
      {
        command: "store",
        summary: "Show local block store usage and run garbage collection",
      },
      {
        command: "profile",
        summary: "View or update your account or Hub Swarm member profile",
      },
      {
        command: "config",
        summary: "View, update, or reset host configuration",
      },
      {
        command: "doctor",
        summary: "Diagnose and repair local IPAB host health",
      },
      {
        command: "daemon",
        summary: "Start, stop, restart, run, or check the IPAB daemon",
      },
    ],
  },
];

const UNLIMITED = Number.MAX_SAFE_INTEGER;

export const COMMAND_SPECS: Readonly<Record<string, CommandSpec>> = {
  // ---- L1: fs ----
  "fs ls": {
    path: "fs ls",
    usage:
      "ipab fs ls [TARGET] [--all] [--recursive] [--refresh | --no-refresh]",
    summary: "List entries at a Swarm path or ipfs:// CID directory",
    booleans: ["all", "recursive", "refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "TARGET  Optional path, ipab://<swarm>/<path>, or ipfs://<cid>[/<subpath>] (default: /)",
    ],
    options: [
      "--all          Include hidden entries starting with '.'",
      "--recursive    Recursively list subdirectories",
      "--refresh      Force refresh from remote Swarm before reading",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab fs ls",
      "ipab fs ls docs/ --recursive",
      "ipab fs ls ipab://local/runs --all",
      "ipab fs ls --swarm team",
    ],
  },
  "fs stat": {
    path: "fs stat",
    usage: "ipab fs stat TARGET [--refresh | --no-refresh]",
    summary: "Show metadata for a Swarm path or ipfs:// CID",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "TARGET  Swarm path, ipab://<swarm>/<path>, or ipfs://<cid>[/<subpath>]",
    ],
    options: [
      "--refresh      Force refresh from remote Swarm before reading",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab fs stat docs/guide.md",
      "ipab fs stat ipab://team/reports/q4 --json",
    ],
  },
  "fs cat": {
    path: "fs cat",
    usage:
      "ipab fs cat TARGET [--entry] [--offset N] [--bytes N] [--raw] [--refresh | --no-refresh]",
    summary:
      "Stream file or Artifact/Content Bundle entry content from a Swarm path or ipfs:// CID to stdout",
    booleans: ["entry", "raw", "refresh", "no-refresh"],
    values: ["offset", "bytes"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: false,
    arguments: [
      "TARGET  Swarm path, Bundle path, ipab://<swarm>/<path>, or ipfs://<cid>[/<subpath>]",
    ],
    options: [
      "--entry        Explicitly unwrap Artifact/Content Bundle and stream manifest.entry (also works with --raw)",
      "--offset N     Start reading at byte offset N (non-negative integer)",
      "--bytes N      Maximum number of bytes to output (1..67108864)",
      "--raw          Preserve raw view (do not unwrap Bundle directories; allow binary/block bytes to TTY)",
      "--refresh      Force refresh from remote Swarm before reading",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab fs cat docs/README.md",
      "ipab fs cat notes/welcome",
      "ipab fs cat ipab://local/runs/2026-12-11/r1/output/log.txt --bytes 4096",
    ],
    notes: [
      "--json is not supported for fs cat because stdout is reserved for raw file content.",
      "On an Artifact or Content Bundle path, fs cat automatically streams manifest.entry unless --raw is specified without --entry.",
    ],
  },
  "fs get": {
    path: "fs get",
    usage:
      "ipab fs get TARGET [-o DIRECTORY] [--raw] [--refresh | --no-refresh]",
    summary: "Export any Swarm path, file, directory, Bundle, or CID locally",
    booleans: ["raw", "refresh", "no-refresh"],
    values: ["output"],
    repeatableValues: [],
    shortAliases: { o: "output" },
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "TARGET  Swarm path, ipab://<swarm>/<path>, ipfs://<cid>[/<subpath>], CID, or builtin://schema/<name>",
    ],
    options: [
      "-o, --output PATH  Destination file or directory (default: temporary directory)",
      "--raw              Export Artifact wrapper without unwrapping payload",
      "--refresh          Force refresh from remote Swarm before exporting",
      "--no-refresh       Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab fs get runs/2026-12-11/r1/output -o ./out",
      "ipab fs get ipab://team/docs/report.md -o ./report.md",
      "ipab fs get ipab://local/ipab/apps/console -o ./console-bundle",
    ],
  },
  "fs search": {
    path: "fs search",
    usage:
      "ipab fs search QUERY [--all-swarms | --current] [--prefix PATH] [--kind all|bundle|dir|file] [--schema CID] [--limit N] [--offset N] [--refresh | --no-refresh]",
    summary: "Search paths and Bundles across one or all Swarms",
    booleans: ["all-swarms", "current", "refresh", "no-refresh"],
    values: ["prefix", "kind", "schema", "limit", "offset"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: ["QUERY  Search query string"],
    options: [
      "--all-swarms   Search across all registered Swarms",
      "--current      Search only the default Swarm (mutually exclusive with --swarm/--all-swarms)",
      "--prefix PATH  Restrict search to paths under PATH",
      "--kind KIND    Filter by kind: all, bundle, dir, or file",
      "--schema CID   Filter Bundles by Schema CID or builtin://schema/<name>",
      "--limit N      Maximum results to return (1..100)",
      "--offset N     Skip the first N matching results",
      "--refresh      Force refresh before searching",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab fs search invoice",
      "ipab fs search report --all-swarms --kind bundle --limit 20",
      "ipab fs search console --schema builtin://schema/node-app.v1",
    ],
  },
  "fs set": {
    path: "fs set",
    usage:
      "ipab fs set PATH (CID | --source SOURCE) [--expect OLD_CID | --replace]",
    summary: "Bind a CID or local source to a Swarm filesystem path",
    booleans: ["replace"],
    values: ["source", "expect"],
    repeatableValues: [],
    positionalRange: [1, 2],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "PATH  Target path in the Swarm",
      "CID   Exact CIDv1 to bind (mutually exclusive with --source)",
    ],
    options: [
      "--source SOURCE    Local file, directory, or CAR to import and bind",
      "--expect OLD_CID   Compare-and-swap precondition on existing CID",
      "--replace          Overwrite an existing path without --expect",
    ],
    examples: [
      "ipab fs set docs/spec.md --source ./spec.md --replace",
      "ipab fs set apps/demo bafy... --swarm team",
    ],
  },
  "fs publish": {
    path: "fs publish",
    usage: "ipab fs publish NAME SOURCE [--expect OLD_TARGET_CID]",
    summary:
      "Publish a Content Bundle as a versioned Artifact at a formal Name",
    booleans: [],
    values: ["expect"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "NAME    Formal Swarm path name (not a URI or builtin://)",
      "SOURCE  Local directory, CAR file, CID, or ipab:// URI",
    ],
    options: [
      "--expect OLD_TARGET_CID  Compare-and-swap precondition on existing target CID",
    ],
    examples: [
      "ipab fs publish reports/q4 ./dist/report.car",
      "ipab fs publish apps/viewer ./viewer.car --swarm team --expect bafy...",
    ],
  },
  "fs rm": {
    path: "fs rm",
    usage: "ipab fs rm PATH [--expect OLD_CID]",
    summary: "Remove a path from a Swarm filesystem",
    booleans: [],
    values: ["expect"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: ["PATH  Swarm path to remove"],
    options: [
      "--expect OLD_CID  Compare-and-swap precondition on existing CID",
    ],
    examples: [
      "ipab fs rm docs/draft.md",
      "ipab fs rm old/path --swarm team --expect bafy...",
    ],
  },

  // ---- L2: open, exec, session, mcp ----
  open: {
    path: "open",
    usage:
      "ipab open CONTENT [--app APP] [--new] [--wait] [--browser | --no-browser] [--log] [--raw] [--refresh | --no-refresh]",
    summary: "Open content with its bound App or an explicit App",
    booleans: [
      "new",
      "wait",
      "browser",
      "no-browser",
      "log",
      "raw",
      "refresh",
      "no-refresh",
    ],
    values: ["app"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "CONTENT  Swarm path, ipab:// URI, ipfs:// URI, CID, or local path",
    ],
    options: [
      "--app APP      Override the bound App (App name in ipab/apps/<name>, CID, ipab:// URI, or local path)",
      "--new          Start a new session instead of reusing an existing one",
      "--wait         Wait for the session to exit (Ctrl-C detaches)",
      "--browser      Open the session UI in the browser (default: --browser; pass --no-browser to suppress browser launch)",
      "--no-browser   Do not launch a browser window",
      "--log          Record stdout/stderr execution logs",
      "--raw          Pass raw Artifact instead of unwrapping payload",
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab open ipab://local/docs/spec.bundle",
      "ipab open ./demo.car --app ./viewer.car --no-browser",
      "ipab open /reports/q4 --swarm team --wait",
    ],
  },
  exec: {
    path: "exec",
    usage:
      "ipab exec [--wait] [--browser | --no-browser] [--log] [--refresh | --no-refresh] APP [APP_ARGS...]",
    summary: "Launch an App directly and forward all arguments after APP",
    booleans: ["wait", "browser", "no-browser", "log", "refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, UNLIMITED],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "APP          App name (ipab/apps/<name>), CID, ipab:// URI, ipfs:// CID URI, or local path",
      "APP_ARGS...  Arguments forwarded verbatim to the App (including --json/--swarm/--help)",
    ],
    options: [
      "--wait         Wait for the session to exit (Ctrl-C detaches)",
      "--browser      Open the session UI in the browser (default: --browser; pass --no-browser to suppress browser launch)",
      "--no-browser   Do not launch a browser window",
      "--log          Record stdout/stderr execution logs",
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab exec console",
      "ipab exec --no-browser --wait console --help",
      "ipab exec --json --no-browser ./my-app.car --flag-for-app value",
    ],
    notes: [
      "Option parsing stops immediately at the first non-option token (APP). Place IPAB options such as --json, --swarm, --wait, or --no-browser before APP.",
    ],
  },
  "session list": {
    path: "session list",
    usage:
      "ipab session list [--all] [--status STATUS] [--app APP] [--since RFC3339] [--until RFC3339] [--limit N] [--before ID]",
    summary: "List active, crashed, or archived App sessions",
    booleans: ["all"],
    values: ["status", "app", "since", "until", "limit", "before"],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    options: [
      "--all            Include finished and archived run history",
      "--status STATUS  Filter by status: starting|active|detached|disconnected|closing|finished|interrupted|crashed",
      "--app APP        Filter by App CID",
      "--since RFC3339  Include sessions updated/ended at or after RFC3339 timestamp",
      "--until RFC3339  Include sessions updated/ended before RFC3339 timestamp",
      "--limit N        Maximum sessions to return",
      "--before ID      Cursor for pagination from previous nextBefore",
    ],
    examples: [
      "ipab session list",
      "ipab session list --all --limit 20",
      "ipab session list --status crashed --json",
    ],
  },
  "session show": {
    path: "session show",
    usage: "ipab session show SESSION_ID",
    summary:
      "Show detailed status, current note, views, tools, and run metadata for a session",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: [
      "SESSION_ID  Canonical Run/Session UUID (legacy sN IDs are also resolved)",
    ],
    examples: [
      "ipab session show 550e8400-e29b-41d4-a716-446655440000",
      "ipab session show 550e8400-e29b-41d4-a716-446655440000 --json",
    ],
  },
  "session note get": {
    path: "session note get",
    usage: "ipab session note get SESSION_ID",
    summary: "Show the current note for a session",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: [
      "SESSION_ID  Canonical Run/Session UUID (legacy sN IDs are also resolved)",
    ],
    examples: [
      "ipab session note get 550e8400-e29b-41d4-a716-446655440000",
      "ipab session note get 550e8400-e29b-41d4-a716-446655440000 --json",
    ],
  },
  "session note set": {
    path: "session note set",
    usage: "ipab session note set SESSION_ID NOTE_TEXT [--expect-version N]",
    summary: "Set or update the note for a session",
    booleans: [],
    values: ["expect-version"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: [
      "SESSION_ID  Canonical Run/Session UUID (legacy sN IDs are also resolved)",
      "NOTE_TEXT   Note text to set",
    ],
    options: [
      "--expect-version N   Expected current noteVersion for optimistic locking (non-negative integer)",
    ],
    examples: [
      'ipab session note set 550e8400-e29b-41d4-a716-446655440000 "Confirmed output ready for handoff"',
      'ipab session note set 550e8400-e29b-41d4-a716-446655440000 "Updated" --expect-version 1',
    ],
  },
  "session note clear": {
    path: "session note clear",
    usage: "ipab session note clear SESSION_ID [--expect-version N]",
    summary: "Clear the current note for a session",
    booleans: [],
    values: ["expect-version"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: [
      "SESSION_ID  Canonical Run/Session UUID (legacy sN IDs are also resolved)",
    ],
    options: [
      "--expect-version N   Expected current noteVersion for optimistic locking (non-negative integer)",
    ],
    examples: [
      "ipab session note clear 550e8400-e29b-41d4-a716-446655440000",
      "ipab session note clear 550e8400-e29b-41d4-a716-446655440000 --expect-version 2",
    ],
  },
  "session note history": {
    path: "session note history",
    usage:
      "ipab session note history SESSION_ID [--limit N] [--order asc|desc] [--before-seq SEQ | --after-seq SEQ]",
    summary: "Show append-only change history for a session note",
    booleans: [],
    values: ["limit", "order", "before-seq", "after-seq"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: [
      "SESSION_ID  Canonical Run/Session UUID (legacy sN IDs are also resolved)",
    ],
    options: [
      "--limit N            Maximum history events to return (1..200, default: 50)",
      "--order asc|desc     Sort order by event seq (default: desc)",
      "--before-seq SEQ     Return events with seq < SEQ (only with --order desc)",
      "--after-seq SEQ      Return events with seq > SEQ (only with --order asc)",
    ],
    examples: [
      "ipab session note history 550e8400-e29b-41d4-a716-446655440000",
      "ipab session note history 550e8400-e29b-41d4-a716-446655440000 --limit 20 --order asc",
    ],
  },
  "session view": {
    path: "session view",
    usage:
      "ipab session view SESSION_ID [--view-uri URI] [--browser | --no-browser]",
    summary: "Resolve or open the browser UI for an active session",
    booleans: ["browser", "no-browser"],
    values: ["view-uri"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["SESSION_ID  Active session ID"],
    options: [
      "--view-uri URI  Select a specific App view URI",
      "--browser       Open the session URL in the browser (default: --browser; pass --no-browser to suppress browser launch)",
      "--no-browser    Print the URL without launching a browser",
    ],
    examples: [
      "ipab session view 550e8400-e29b-41d4-a716-446655440000",
      "ipab session view 550e8400-e29b-41d4-a716-446655440000 --no-browser --json",
    ],
  },
  "session call": {
    path: "session call",
    usage: "ipab session call SESSION_ID TOOL [--args JSON | --args-file PATH]",
    summary: "Invoke an MCP tool exposed by an active session",
    booleans: [],
    values: ["args", "args-file"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: [
      "SESSION_ID  Active session ID",
      "TOOL        Tool name declared by the session App",
    ],
    options: [
      "--args JSON       JSON object string of tool arguments",
      "--args-file PATH  Path to a JSON file containing a tool argument object",
    ],
    examples: [
      "ipab session call 550e8400-e29b-41d4-a716-446655440000 list_items --args '{\"limit\":10}'",
      "ipab session call 550e8400-e29b-41d4-a716-446655440000 save --args-file ./args.json --json",
    ],
  },
  "session close": {
    path: "session close",
    usage: "ipab session close SESSION_ID [--publish TARGET]",
    summary:
      "Gracefully close an active session via OS-style shutdown negotiation",
    booleans: ["save", "discard"],
    values: ["publish"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["SESSION_ID  Active session ID"],
    options: [
      "--publish TARGET  Publish confirmed output CID to TARGET after graceful exit",
    ],
    examples: [
      "ipab session close 550e8400-e29b-41d4-a716-446655440000",
      "ipab session close 550e8400-e29b-41d4-a716-446655440000 --publish ipab://local/docs/updated",
    ],
  },
  "session kill": {
    path: "session kill",
    usage: "ipab session kill SESSION_ID",
    summary: "Forcefully terminate a session process tree",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["SESSION_ID  Session ID to kill"],
    examples: ["ipab session kill 550e8400-e29b-41d4-a716-446655440000"],
  },
  "session retain": {
    path: "session retain",
    usage: "ipab session retain SESSION_ID --reason TEXT [--ttl SECONDS]",
    summary:
      "Declare or renew an operator background retention lease for a Daemon-managed session",
    booleans: [],
    values: ["reason", "ttl"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["SESSION_ID  Active or detached Daemon-managed session ID"],
    options: [
      "--reason TEXT  Required non-empty reason (1..256 chars) for background retention",
      "--ttl SECONDS  Optional retention TTL in seconds (bounded by session.retentionMaxTtlSeconds)",
    ],
    examples: [
      'ipab session retain 550e8400-e29b-41d4-a716-446655440000 --reason "Indexing local workspace"',
      'ipab session retain 550e8400-e29b-41d4-a716-446655440000 --reason "Long export" --ttl 3600 --json',
    ],
  },
  "session unretain": {
    path: "session unretain",
    usage: "ipab session unretain SESSION_ID",
    summary:
      "Release an active background retention lease on a Daemon-managed session",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["SESSION_ID  Active or detached Daemon-managed session ID"],
    examples: [
      "ipab session unretain 550e8400-e29b-41d4-a716-446655440000",
      "ipab session unretain 550e8400-e29b-41d4-a716-446655440000 --json",
    ],
  },
  "session pressure": {
    path: "session pressure",
    usage: "ipab session pressure [--refresh]",
    summary:
      "Show current session slot usage, memory pressure, reclaim candidates, and recent reclaims",
    booleans: ["refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    options: [
      "--refresh  Bypass the short-lived process memory sample cache before evaluating pressure",
    ],
    examples: [
      "ipab session pressure",
      "ipab session pressure --refresh --json",
    ],
  },
  "session rm": {
    path: "session rm",
    usage:
      "ipab session rm (SESSION_ID... | [--app APP] [--status STATUS] [--since RFC3339] [--until RFC3339]) [--delete-output] [--yes]",
    summary: "Remove ended session and run history records",
    booleans: ["delete-output", "yes"],
    values: ["app", "status", "since", "until"],
    repeatableValues: [],
    positionalRange: [0, UNLIMITED],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: [
      "SESSION_ID...  One or more ended session or run IDs (mutually exclusive with filters)",
    ],
    options: [
      "--app APP         Match records for App CID",
      "--status STATUS   Match records by SessionStatus v2",
      "--since RFC3339   Match records at or after RFC3339 timestamp",
      "--until RFC3339   Match records before RFC3339 timestamp",
      "--delete-output   Also unmount recorded output paths in local Swarm",
      "--yes             Skip interactive confirmation",
    ],
    examples: [
      "ipab session rm 550e8400-e29b-41d4-a716-446655440000 6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      "ipab session rm --status finished --yes",
      "ipab session rm --since 2026-01-01T00:00:00Z --delete-output --yes",
    ],
  },
  mcp: {
    path: "mcp",
    usage: "ipab mcp",
    summary: "Start the stdio MCP bridge to the local IPAB daemon",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: false,
    examples: ["ipab mcp"],
    notes: [
      "--json is not supported for mcp; stdout is reserved for MCP JSON-RPC.",
    ],
  },

  // ---- L3: swarm ----
  "swarm list": {
    path: "swarm list",
    usage: "ipab swarm list",
    summary: "List local and connected Hub Swarms",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    examples: ["ipab swarm list", "ipab swarm list --json"],
  },
  "swarm use": {
    path: "swarm use",
    usage: "ipab swarm use URL_OR_ALIAS",
    summary: "Set the default Swarm",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["URL_OR_ALIAS  Swarm alias (e.g. local, team) or URL"],
    examples: ["ipab swarm use local", "ipab swarm use team"],
  },
  "swarm join": {
    path: "swarm join",
    usage:
      "ipab swarm join HUB_URL --owner-key PUBKEY [--swarm-id ID] [--name NAME] [--note TEXT] [--join-code CODE] [--alias ALIAS]",
    summary: "Submit a join request to a Hub Swarm",
    booleans: [],
    values: ["owner-key", "swarm-id", "name", "note", "join-code", "alias"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    allowEmptyValues: ["note"],
    allowPubkeyValues: ["owner-key"],
    arguments: ["HUB_URL  Base URL of the IPAB Hub"],
    options: [
      "--owner-key PUBKEY  Expected Owner Ed25519 public key (required)",
      "--swarm-id ID       Optional 16-hex Swarm ID pin",
      "--name NAME         Display name for the join request",
      "--note TEXT         Optional note for the Swarm Owner",
      "--join-code CODE    Optional invite/join code",
      "--alias ALIAS       Local alias for this Hub Swarm",
    ],
    examples: [
      "ipab swarm join https://hub.example.com --owner-key <PUBKEY> --alias team --name Alice",
    ],
  },
  "swarm connect": {
    path: "swarm connect",
    usage:
      "ipab swarm connect HUB_URL --owner-key PUBKEY [--swarm-id ID] [--alias ALIAS]",
    summary: "Verify and register an existing Hub Swarm locally",
    booleans: [],
    values: ["owner-key", "swarm-id", "alias"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    allowPubkeyValues: ["owner-key"],
    arguments: ["HUB_URL  Base URL of the IPAB Hub"],
    options: [
      "--owner-key PUBKEY  Expected Owner Ed25519 public key (required)",
      "--swarm-id ID       Optional 16-hex Swarm ID pin",
      "--alias ALIAS       Local alias for this Hub Swarm",
    ],
    examples: [
      "ipab swarm connect https://hub.example.com --owner-key <PUBKEY> --alias team",
    ],
  },
  "swarm rm": {
    path: "swarm rm",
    usage: "ipab swarm rm URL_OR_ALIAS",
    summary: "Remove a local Swarm registration",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["URL_OR_ALIAS  Registered Swarm alias or URL"],
    examples: ["ipab swarm rm team"],
  },
  "swarm status": {
    path: "swarm status",
    usage: "ipab swarm status [--refresh | --no-refresh]",
    summary: "Show Swarm HEAD, identity, and Meta summary",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    options: [
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: ["ipab swarm status", "ipab swarm status --swarm team --json"],
  },
  "swarm sync": {
    path: "swarm sync",
    usage: "ipab swarm sync",
    summary: "Synchronize and verify the latest Swarm HEAD",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    examples: ["ipab swarm sync", "ipab swarm sync --swarm team"],
  },
  "swarm member list": {
    path: "swarm member list",
    usage:
      "ipab swarm member list [--hub-url URL --owner-key PUBKEY] [--refresh | --no-refresh]",
    summary: "List members of a Swarm",
    booleans: ["refresh", "no-refresh"],
    values: ["hub-url", "owner-key"],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowPubkeyValues: ["owner-key"],
    options: [
      "--hub-url URL       Direct Hub URL (must be paired with --owner-key)",
      "--owner-key PUBKEY  Direct Hub Owner public key (must be paired with --hub-url)",
      "--refresh           Force refresh before listing",
      "--no-refresh        Use cached state without remote refresh",
    ],
    examples: [
      "ipab swarm member list --swarm team",
      "ipab swarm member list --hub-url https://hub.example.com --owner-key <PUBKEY>",
    ],
  },
  "swarm member set": {
    path: "swarm member set",
    usage:
      "ipab swarm member set PUBLIC_KEY [--permissions PERMS] [--hub-url URL --owner-key PUBKEY]",
    summary: "Add or update a member's permissions in a Hub Swarm",
    booleans: [],
    values: ["permissions", "hub-url", "owner-key"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowPubkeyValues: ["owner-key"],
    allowPubkeyPositional: true,
    arguments: ["PUBLIC_KEY  Member Ed25519 public key"],
    options: [
      "--permissions PERMS  Comma-separated permissions (default: read,write)",
      "--hub-url URL        Direct Hub URL (must be paired with --owner-key)",
      "--owner-key PUBKEY   Direct Hub Owner public key",
    ],
    examples: [
      "ipab swarm member set <PUBKEY> --permissions read,write --swarm team",
    ],
  },
  "swarm member rm": {
    path: "swarm member rm",
    usage: "ipab swarm member rm PUBLIC_KEY [--hub-url URL --owner-key PUBKEY]",
    summary: "Remove a member from a Hub Swarm",
    booleans: [],
    values: ["hub-url", "owner-key"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowPubkeyValues: ["owner-key"],
    allowPubkeyPositional: true,
    arguments: ["PUBLIC_KEY  Member Ed25519 public key"],
    options: [
      "--hub-url URL       Direct Hub URL (must be paired with --owner-key)",
      "--owner-key PUBKEY  Direct Hub Owner public key",
    ],
    examples: ["ipab swarm member rm <PUBKEY> --swarm team"],
  },
  "swarm request list": {
    path: "swarm request list",
    usage: "ipab swarm request list [--hub-url URL --owner-key PUBKEY]",
    summary: "List pending join requests on a Hub Swarm",
    booleans: [],
    values: ["hub-url", "owner-key"],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowPubkeyValues: ["owner-key"],
    options: [
      "--hub-url URL       Direct Hub URL (must be paired with --owner-key)",
      "--owner-key PUBKEY  Direct Hub Owner public key",
    ],
    examples: ["ipab swarm request list --swarm team"],
  },
  "swarm request approve": {
    path: "swarm request approve",
    usage:
      "ipab swarm request approve REQUEST_ID [--permissions PERMS] [--hub-url URL --owner-key PUBKEY]",
    summary: "Approve a pending join request on a Hub Swarm",
    booleans: [],
    values: ["permissions", "hub-url", "owner-key"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowPubkeyValues: ["owner-key"],
    arguments: ["REQUEST_ID  Pending join request ID"],
    options: [
      "--permissions PERMS  Comma-separated permissions (default: read,write)",
      "--hub-url URL        Direct Hub URL (must be paired with --owner-key)",
      "--owner-key PUBKEY   Direct Hub Owner public key",
    ],
    examples: [
      "ipab swarm request approve req-123 --permissions read,write --swarm team",
    ],
  },
  "swarm request reject": {
    path: "swarm request reject",
    usage:
      "ipab swarm request reject REQUEST_ID [--hub-url URL --owner-key PUBKEY]",
    summary: "Reject a pending join request on a Hub Swarm",
    booleans: [],
    values: ["hub-url", "owner-key"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowPubkeyValues: ["owner-key"],
    arguments: ["REQUEST_ID  Pending join request ID"],
    options: [
      "--hub-url URL       Direct Hub URL (must be paired with --owner-key)",
      "--owner-key PUBKEY  Direct Hub Owner public key",
    ],
    examples: ["ipab swarm request reject req-123 --swarm team"],
  },
  "swarm authority update": {
    path: "swarm authority update",
    usage:
      "ipab swarm authority update HUB_PUBLIC_KEY... [--hub-url URL --owner-key PUBKEY]",
    summary: "Update the authorized Hub public keys for a Hub Swarm",
    booleans: [],
    values: ["hub-url", "owner-key"],
    repeatableValues: [],
    positionalRange: [1, UNLIMITED],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowPubkeyValues: ["owner-key"],
    allowPubkeyPositional: true,
    arguments: [
      "HUB_PUBLIC_KEY...  One or more authorized Hub Ed25519 public keys",
    ],
    options: [
      "--hub-url URL       Direct Hub URL (must be paired with --owner-key)",
      "--owner-key PUBKEY  Direct Hub Owner public key",
    ],
    examples: ["ipab swarm authority update <HUB_PUBKEY> --swarm team"],
  },

  // ---- L4: app, binding, template, skill, bundle, store, profile, config, doctor, daemon ----
  "app list": {
    path: "app list",
    usage: "ipab app list [-q|--query TEXT] [--refresh | --no-refresh]",
    summary: "List registered Apps and their supported Bundle Types in a Swarm",
    booleans: ["refresh", "no-refresh"],
    values: ["query"],
    shortAliases: { q: "query" },
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    options: [
      "-q, --query TEXT  Filter Apps by whitespace-separated AND keywords",
      "--refresh         Force refresh from remote Swarm",
      "--no-refresh      Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab app list",
      "ipab app list -q markdown",
      "ipab app list --swarm team --json",
    ],
  },
  "app inspect": {
    path: "app inspect",
    usage: "ipab app inspect APP [--refresh | --no-refresh]",
    summary:
      "Inspect an App's metadata, discovery hints, and supported Bundle Types",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "APP  App name (ipab/apps/<name>), CID, ipab:// URI, or local path",
    ],
    options: [
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: ["ipab app inspect md-editor", "ipab app inspect bafy... --json"],
  },
  "app set": {
    path: "app set",
    usage: "ipab app set NAME SOURCE_OR_CID [--expect OLD_CID | --replace]",
    summary: "Register or update a validated node-app.v1 App in a Swarm",
    booleans: ["replace"],
    values: ["expect"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "NAME           Short App name under ipab/apps/<NAME>",
      "SOURCE_OR_CID  App Bundle CID, ipab:// URI, or local path (.car or Bundle directory)",
    ],
    options: [
      "--replace          Overwrite an existing App with a different CID",
      "--expect OLD_CID   Require current CID to match OLD_CID (CAS)",
    ],
    examples: [
      "ipab app set md-editor bafy...",
      "ipab app set md-editor ./dist/md-editor.car --replace",
    ],
  },
  "app rm": {
    path: "app rm",
    usage: "ipab app rm NAME [--expect OLD_CID]",
    summary: "Remove a registered App from a Swarm",
    booleans: [],
    values: ["expect"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: ["NAME  Short App name under ipab/apps/<NAME>"],
    options: ["--expect OLD_CID  Require current CID to match OLD_CID (CAS)"],
    examples: [
      "ipab app rm md-editor",
      "ipab app rm md-editor --expect bafy...",
    ],
  },
  "binding list": {
    path: "binding list",
    usage:
      "ipab binding list [-q|--query TEXT] [--all] [--refresh | --no-refresh]",
    summary:
      "List Schema-to-App bindings and candidate Bundle Types in a Swarm",
    booleans: ["all", "refresh", "no-refresh"],
    values: ["query"],
    shortAliases: { q: "query" },
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    options: [
      "-q, --query TEXT  Filter types by whitespace-separated AND keywords",
      "--all             Include unbound types declared by registered Apps",
      "--refresh         Force refresh from remote Swarm",
      "--no-refresh      Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab binding list",
      "ipab binding list --all -q markdown",
      "ipab binding list --swarm team --json",
    ],
  },
  "binding inspect": {
    path: "binding inspect",
    usage: "ipab binding inspect TARGET_OR_SCHEMA [--refresh | --no-refresh]",
    summary:
      "Inspect a Bundle Type's JSON Schema, default App, candidates, and Type Skill",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "TARGET_OR_SCHEMA  Schema CID, builtin://schema/<name>, or Bundle target",
    ],
    options: [
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab binding inspect builtin://schema/node-app.v1",
      "ipab binding inspect bafy... --json",
    ],
  },
  "binding resolve": {
    path: "binding resolve",
    usage: "ipab binding resolve TARGET_OR_SCHEMA [--refresh | --no-refresh]",
    summary: "Resolve the App bound to a Schema or Content Bundle",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "TARGET_OR_SCHEMA  Schema CID, builtin://schema/<name>, or Bundle target",
    ],
    options: [
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab binding resolve builtin://schema/node-app.v1",
      "ipab binding resolve ipab://local/docs/demo --json",
    ],
  },
  "binding set": {
    path: "binding set",
    usage: "ipab binding set SCHEMA APP [--swarm URL_OR_ALIAS]... [--replace]",
    summary: "Bind a Schema to an App in one or more Swarms",
    booleans: ["replace"],
    values: [],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsSwarm: "multi",
    acceptsJson: true,
    arguments: [
      "SCHEMA  Schema CID or builtin://schema/<name>",
      "APP     App name (ipab/apps/<name>), App CID, ipab:// URI, or local path",
    ],
    options: [
      "--swarm URL_OR_ALIAS  Target Swarm (repeatable)",
      "--replace             Overwrite an existing binding for SCHEMA",
    ],
    examples: [
      "ipab binding set builtin://schema/node-app.v1 console --replace",
      "ipab binding set bafy... md-editor --swarm local --swarm team",
    ],
  },
  "binding rm": {
    path: "binding rm",
    usage: "ipab binding rm SCHEMA [--swarm URL_OR_ALIAS]...",
    summary: "Remove a Schema-to-App binding from one or more Swarms",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "multi",
    acceptsJson: true,
    arguments: ["SCHEMA  Schema CID or builtin://schema/<name>"],
    options: ["--swarm URL_OR_ALIAS  Target Swarm (repeatable)"],
    examples: [
      "ipab binding rm bafy...",
      "ipab binding rm bafy... --swarm local --swarm team",
    ],
  },
  "template list": {
    path: "template list",
    usage: "ipab template list [--refresh | --no-refresh]",
    summary: "List Project Templates registered in a Swarm",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    options: [
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: ["ipab template list"],
  },
  "template show": {
    path: "template show",
    usage: "ipab template show NAME [--refresh | --no-refresh]",
    summary: "Inspect a Project Template's parameters and output files",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: ["NAME  Template name in the selected Swarm"],
    options: [
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: ["ipab template show node-app"],
  },
  "template publish": {
    path: "template publish",
    usage: "ipab template publish NAME SOURCE [--expect OLD_TARGET_CID]",
    summary: "Publish or update a Project Template in a Swarm",
    booleans: [],
    values: ["expect"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "NAME    Template name",
      "SOURCE  Template directory, CAR file, or CID",
    ],
    options: [
      "--expect OLD_TARGET_CID  Compare-and-swap precondition on existing target CID",
    ],
    examples: ["ipab template publish starter ./templates/starter"],
  },
  "template rm": {
    path: "template rm",
    usage: "ipab template rm NAME --expect OLD_TARGET_CID",
    summary: "Remove a Project Template registration from a Swarm",
    booleans: [],
    values: ["expect"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: ["NAME  Template name to remove"],
    options: [
      "--expect OLD_TARGET_CID  Required compare-and-swap precondition",
    ],
    examples: ["ipab template rm starter --expect bafy..."],
  },
  "template render": {
    path: "template render",
    usage:
      "ipab template render TEMPLATE NAME [-o DIR] [--description TEXT] [--param KEY=VALUE]... [--refresh | --no-refresh]",
    summary: "Render a Project Template into a new local directory",
    booleans: ["refresh", "no-refresh"],
    values: ["description", "output"],
    repeatableValues: ["param"],
    shortAliases: { o: "output" },
    positionalRange: [2, 2],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowEmptyValues: ["description"],
    arguments: [
      "TEMPLATE  Template name, ipab:// URI, CID, or local path",
      "NAME      Project name",
    ],
    options: [
      "-o, --output DIR     Destination directory (default: ./NAME)",
      "--description TEXT   Shorthand for --param description=TEXT",
      "--param KEY=VALUE    Template parameter value (repeatable)",
      "--refresh            Force refresh from remote Swarm",
      "--no-refresh         Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab template render starter my-app --param author=Alice",
      "ipab template render starter my-app -o ./projects/my-app",
    ],
  },
  "skill list": {
    path: "skill list",
    usage: "ipab skill list [--refresh | --no-refresh]",
    summary: "List Global Skills and Type Skills in a Swarm",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    options: [
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: ["ipab skill list"],
  },
  "skill resolve": {
    path: "skill resolve",
    usage: "ipab skill resolve SCHEMA_OR_CONTENT [--refresh | --no-refresh]",
    summary:
      "Resolve and inspect the Skill associated with a Schema or content",
    booleans: ["refresh", "no-refresh"],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "SCHEMA_OR_CONTENT  Schema CID, builtin://schema/<name>, or content reference",
    ],
    options: [
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: [
      "ipab skill resolve builtin://schema/node-app.v1",
      "ipab skill resolve ipab://local/docs/demo",
    ],
  },
  "skill set": {
    path: "skill set",
    usage: "ipab skill set SKILL [--global] [--schema SCHEMA]... [--replace]",
    summary: "Register a Skill globally and/or for specific Schemas in a Swarm",
    booleans: ["global", "replace"],
    values: [],
    repeatableValues: ["schema"],
    positionalRange: [1, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: ["SKILL  Skill directory, CAR file, or CID"],
    options: [
      "--global           Register as a Global Skill in the Swarm",
      "--schema SCHEMA    Associate with Schema CID or builtin://schema/<name> (repeatable)",
      "--replace          Overwrite an existing Skill association",
    ],
    examples: [
      "ipab skill set ./skills/my-skill --global --replace",
      "ipab skill set ./skills/app-skill --schema builtin://schema/node-app.v1",
    ],
  },
  "skill rm": {
    path: "skill rm",
    usage: "ipab skill rm [NAME] [--schema SCHEMA]...",
    summary: "Remove a Global Skill and/or Type Skill associations",
    booleans: [],
    values: [],
    repeatableValues: ["schema"],
    positionalRange: [0, 1],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: [
      "NAME  Optional Global Skill name (lowercase kebab-case, 1..64 chars)",
    ],
    options: [
      "--schema SCHEMA  Remove association for Schema CID or builtin://schema/<name> (repeatable)",
    ],
    examples: [
      "ipab skill rm my-skill",
      "ipab skill rm --schema builtin://schema/node-app.v1",
      "ipab skill rm my-skill --schema bafy...",
    ],
  },
  "skill sync": {
    path: "skill sync",
    usage:
      "ipab skill sync [NAMES...] [--agent AGENT]... [--replace] [--dry-run] [--yes] [--refresh | --no-refresh]",
    summary: "Sync Swarm Global Skills to local coding agents",
    booleans: ["replace", "dry-run", "yes", "refresh", "no-refresh"],
    values: [],
    repeatableValues: ["agent"],
    positionalRange: [0, UNLIMITED],
    acceptsSwarm: "single",
    acceptsJson: true,
    arguments: ["NAMES...  Optional subset of Global Skill names to sync"],
    options: [
      "--agent AGENT  Target agent name (repeatable)",
      "--replace      Allow replacing existing installed Skills",
      "--dry-run      Preview sync actions without modifying files",
      "--yes          Approve sync without interactive prompt (does not imply --replace)",
      "--refresh      Force refresh from remote Swarm",
      "--no-refresh   Use cached Swarm state without remote refresh",
    ],
    examples: ["ipab skill sync --dry-run", "ipab skill sync --yes --replace"],
  },
  "bundle build": {
    path: "bundle build",
    usage:
      "ipab bundle build SOURCE [-o FILE] [--schema-only] [--replace] [--no-import]",
    summary: "Validate and build a Content Bundle CAR from a source directory",
    booleans: ["schema-only", "replace", "no-import"],
    values: ["output"],
    repeatableValues: [],
    shortAliases: { o: "output" },
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["SOURCE  Source bundle directory"],
    options: [
      "-o, --output FILE  Output CAR file path",
      "--schema-only      Build only the Schema CAR",
      "--replace          Overwrite an existing output CAR file",
      "--no-import        Skip importing the built CAR into the local Store",
    ],
    examples: [
      "ipab bundle build ./my-bundle",
      "ipab bundle build ./my-bundle -o ./out.car --replace --no-import",
    ],
  },
  "bundle assemble": {
    path: "bundle assemble",
    usage: "ipab bundle assemble [SOURCE] [-o FILE] [--replace] [--no-import]",
    summary:
      "Assemble a Bundle CAR from a prepared ipab.build.yaml recipe without compiling",
    booleans: ["replace", "no-import"],
    values: ["output"],
    repeatableValues: [],
    shortAliases: { o: "output" },
    positionalRange: [0, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: [
      "SOURCE  Optional prepared ipab.build.yaml file or directory containing it (default: cwd)",
    ],
    options: [
      "-o, --output FILE  Output CAR file path",
      "--replace          Overwrite an existing output CAR file",
      "--no-import        Skip importing the assembled CAR into the local Store",
    ],
    examples: [
      "ipab bundle assemble",
      "ipab bundle assemble ./dist/prepared-app -o ./dist/app.car --replace",
    ],
    notes: [
      "Expects a prepared ipab.build.yaml recipe (not an unprepared legacy App ipab.yaml). For rendered App projects, run pnpm build to prepare and assemble.",
    ],
  },
  "bundle inspect": {
    path: "bundle inspect",
    usage: "ipab bundle inspect SOURCE",
    summary: "Inspect and validate a Content Bundle CAR, directory, or CID",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["SOURCE  Local CAR file, directory, CID, or ipab:// URI"],
    examples: [
      "ipab bundle inspect ./my-app.car",
      "ipab bundle inspect bafy... --json",
    ],
  },
  "bundle import": {
    path: "bundle import",
    usage: "ipab bundle import SOURCE",
    summary: "Import a Content Bundle CAR file into the local IPFS Store",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["SOURCE  Local CAR file path"],
    examples: ["ipab bundle import ./my-app.car"],
  },
  "store usage": {
    path: "store usage",
    usage: "ipab store usage",
    summary: "Report local IPFS block store cached and retained bytes",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    examples: ["ipab store usage", "ipab store usage --json"],
  },
  "store gc": {
    path: "store gc",
    usage: "ipab store gc",
    summary: "Garbage-collect unreferenced blocks in the local IPFS Store",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    examples: ["ipab store gc"],
  },
  "profile show": {
    path: "profile show",
    usage: "ipab profile show [--swarm URL_OR_ALIAS]",
    summary: "Show your account profile (or member profile for a Hub Swarm)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    examples: [
      "ipab profile show",
      "ipab profile show --swarm team",
      "ipab profile show --json",
    ],
    notes: [
      "Omit --swarm to view your account-wide profile. Pass --swarm <hub-alias> to view your member profile on that Hub Swarm.",
    ],
  },
  "profile set": {
    path: "profile set",
    usage:
      "ipab profile set [--name NAME] [--description TEXT] [--swarm URL_OR_ALIAS]",
    summary: "Update your account profile (or member profile for a Hub Swarm)",
    booleans: [],
    values: ["name", "description"],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "single",
    acceptsJson: true,
    allowEmptyValues: ["description"],
    options: [
      "--name NAME          Set display name",
      "--description TEXT   Set profile description",
    ],
    examples: [
      'ipab profile set --name "Alice" --description "Maintainer"',
      'ipab profile set --name "Alice (Team)" --swarm team',
    ],
    notes: [
      "Specify at least one of --name or --description. Omit --swarm to update your account-wide profile, or pass --swarm <hub-alias> to update your member profile on that Hub Swarm.",
    ],
  },
  "config get": {
    path: "config get",
    usage: "ipab config get [KEY]",
    summary: "Show effective configuration values and their sources",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["KEY  Optional configuration key"],
    examples: ["ipab config get", "ipab config get swarm.default"],
  },
  "config set": {
    path: "config set",
    usage: "ipab config set KEY VALUE",
    summary: "Persist a user-level configuration value",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["KEY    Configuration key", "VALUE  New value"],
    examples: ["ipab config set history.limit 50"],
  },
  "config reset": {
    path: "config reset",
    usage: "ipab config reset KEY",
    summary: "Remove a saved user configuration override",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsSwarm: "none",
    acceptsJson: true,
    arguments: ["KEY  Configuration key to reset"],
    examples: ["ipab config reset history.limit"],
  },
  doctor: {
    path: "doctor",
    usage: "ipab doctor [--fix [--yes]]",
    summary: "Check local IPAB state, store, and daemon health",
    booleans: ["fix", "yes"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    options: [
      "--fix  Attempt automatic repairs for detected issues",
      "--yes  Confirm repairs without interactive prompt (requires --fix)",
    ],
    examples: ["ipab doctor", "ipab doctor --fix --yes"],
  },
  "daemon start": {
    path: "daemon start",
    usage: "ipab daemon start",
    summary: "Start the local IPAB background daemon (idempotent)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    examples: ["ipab daemon start"],
  },
  "daemon stop": {
    path: "daemon stop",
    usage: "ipab daemon stop [--force]",
    summary: "Gracefully stop the running IPAB daemon",
    booleans: ["force"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    options: [
      "--force  Force daemon shutdown even if active sessions reject or time out graceful shutdown",
    ],
    examples: ["ipab daemon stop", "ipab daemon stop --force"],
  },
  "daemon restart": {
    path: "daemon restart",
    usage: "ipab daemon restart",
    summary: "Stop (if running) and start a fresh IPAB daemon",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    examples: ["ipab daemon restart"],
  },
  "daemon run": {
    path: "daemon run",
    usage: "ipab daemon run",
    summary: "Run the IPAB daemon in the foreground",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: false,
    examples: ["ipab daemon run"],
    notes: [
      "--json is not supported for daemon run; diagnostics are written to stderr.",
    ],
  },
  "daemon status": {
    path: "daemon status",
    usage: "ipab daemon status",
    summary: "Show whether the IPAB daemon is running (never auto-starts)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsSwarm: "none",
    acceptsJson: true,
    examples: ["ipab daemon status", "ipab daemon status --json"],
  },
};

export function renderHelp(path = ""): string {
  const footer =
    "Exit codes: 0 ok, 1 runtime error, 2 syntax/usage error, 3 conflict, 130/143 signal.";
  if (!path) {
    const layers = HELP_LAYERS.map((layer) => {
      const lines = layer.entries.map(
        (entry) => `  ${entry.command.padEnd(11)}${entry.summary}`,
      );
      return `${layer.title}:\n${lines.join("\n")}`;
    }).join("\n\n");
    return [
      "IPAB — InterPlanetary Artifact Bench CLI",
      "",
      "Usage: ipab [--state-dir PATH] COMMAND [ARGS...]",
      "",
      layers,
      "",
      "Options:",
      "  --state-dir PATH       Override local IPAB state directory",
      "  --store-data-dir PATH  Override local Content Store data directory (or set IPAB_STORE_DIR)",
      "  -h, --help             Show help for ipab or a command",
      "  --version              Show CLI version",
      "",
      "Built-in Schema URIs: builtin://schema/node-app.v1, builtin://schema/project-template.v1",
      "Run 'ipab COMMAND --help' for command details and command-specific options.",
      footer,
    ].join("\n");
  }

  const leaf = COMMAND_SPECS[path];
  if (leaf) {
    const section = (title: string, lines: readonly string[]) =>
      `\n\n${title}:\n${lines.map((line) => `  ${line}`).join("\n")}`;
    const optionLines = [...(leaf.options ?? [])];
    const hasOption = (flag: string) =>
      optionLines.some((line) => line.startsWith(`${flag} `) || line === flag);
    if (leaf.acceptsSwarm !== "none" && !hasOption("--swarm")) {
      optionLines.push(
        leaf.acceptsSwarm === "multi"
          ? "--swarm URL_OR_ALIAS  Target Swarm (repeatable)"
          : "--swarm URL_OR_ALIAS  Target Swarm (alias or URL)",
      );
    }
    if (leaf.acceptsJson && !hasOption("--json")) {
      optionLines.push(
        "--json                Emit machine-readable JSON on stdout",
      );
    }
    if (!hasOption("--state-dir")) {
      optionLines.push(
        "--state-dir PATH      Override local IPAB state directory",
      );
    }
    if (!hasOption("--store-data-dir")) {
      optionLines.push(
        "--store-data-dir PATH Override local Content Store data directory",
      );
    }
    return [
      leaf.summary,
      `\n\nUsage: ${leaf.usage}`,
      ...(leaf.arguments?.length ? [section("Arguments", leaf.arguments)] : []),
      ...(optionLines.length ? [section("Options", optionLines)] : []),
      section("Examples", leaf.examples),
      ...(leaf.notes?.length ? [section("Notes", leaf.notes)] : []),
      `\n\n-h, --help shows this help.\n${footer}`,
    ].join("");
  }

  const subgroup = SUBGROUPS[path];
  if (subgroup) {
    const leaves = Object.values(COMMAND_SPECS).filter((spec) =>
      spec.path.startsWith(`${path} `),
    );
    return [
      subgroup.summary,
      "",
      `Usage: ipab [--state-dir PATH] ${path} ACTION [ARGS...]`,
      "",
      "Actions:",
      ...leaves.map(
        (spec) =>
          `  ${spec.path.slice(path.length + 1).padEnd(10)}${spec.summary}`,
      ),
      "",
      `Run 'ipab ${path} ACTION --help' for details.`,
      footer,
    ].join("\n");
  }

  const group = TOP_LEVEL_GROUPS[path];
  if (group) {
    const directLeaves = Object.values(COMMAND_SPECS).filter((spec) => {
      if (!spec.path.startsWith(`${path} `)) return false;
      const rest = spec.path.slice(path.length + 1);
      return !rest.includes(" ");
    });
    const childSubgroups = (group.subgroups ?? []).map((subPath) => ({
      name: subPath.slice(path.length + 1),
      summary: SUBGROUPS[subPath]!.summary,
    }));
    const entries = [
      ...directLeaves.map((spec) => ({
        name: spec.path.slice(path.length + 1),
        summary: spec.summary,
      })),
      ...childSubgroups,
    ];
    return [
      group.summary,
      "",
      `Usage: ipab [--state-dir PATH] ${path} COMMAND [ARGS...]`,
      "",
      "Commands:",
      ...entries.map((entry) => `  ${entry.name.padEnd(12)}${entry.summary}`),
      "",
      `Run 'ipab ${path} COMMAND --help' for details.`,
      footer,
    ].join("\n");
  }

  return "";
}
