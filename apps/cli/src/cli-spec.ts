export interface CommandSpec {
  readonly path: string;
  readonly usage: string;
  readonly summary: string;
  readonly booleans: readonly string[];
  readonly values: readonly string[];
  readonly repeatableValues: readonly string[];
  readonly shortAliases?: Readonly<Record<string, string>>;
  readonly positionalRange: readonly [number, number];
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
    summary: "Read, write, export, and remove paths in the local IPAB tree",
  },
  bundle: {
    path: "bundle",
    summary: "Build, assemble, inspect, and import Content Bundles",
  },
  app: {
    path: "app",
    summary: "Manage Apps under /ipab/apps",
  },
  binding: {
    path: "binding",
    summary: "Manage Schema-to-App bindings under /ipab/bindings",
  },
  config: {
    path: "config",
    summary: "Read, set, or reset IPAB host configuration values",
  },
  session: {
    path: "session",
    summary: "Inspect and control App sessions (migrating to L1 in Steps 4-5)",
  },
  daemon: {
    path: "daemon",
    summary:
      "Control the local IPAB host daemon (migrating to L1 in Steps 4-5)",
  },
};

export const SUBGROUPS: Readonly<Record<string, GroupSpec>> = {};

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
    title: "L1 Host & Diagnostics",
    entries: [
      {
        command: "config",
        summary: "View, update, or reset host configuration",
      },
      {
        command: "doctor",
        summary: "Diagnose local IPAB kernel and state directory health",
      },
      {
        command: "daemon",
        summary: "Control the local IPAB host daemon",
      },
      {
        command: "session",
        summary: "Inspect and control App sessions",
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
        command: "mcp",
        summary: "Run the stdio MCP bridge",
      },
    ],
  },
];

export const COMMAND_SPECS: Readonly<Record<string, CommandSpec>> = {
  // ---- fs ----
  "fs ls": {
    path: "fs ls",
    usage: "ipab fs ls [TARGET] [--all] [--recursive]",
    summary: "List entries at a tree path or ipfs:// CID directory",
    booleans: ["all", "recursive"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 1],
    acceptsJson: true,
    arguments: [
      "TARGET  Optional tree path (/path) or ipfs://<cid>[/<subpath>] (default: /)",
    ],
    options: [
      "--all        Include hidden entries starting with '.'",
      "--recursive  Recursively list subdirectories",
    ],
    examples: ["ipab fs ls", "ipab fs ls /docs --recursive --json"],
  },
  "fs stat": {
    path: "fs stat",
    usage: "ipab fs stat [TARGET]",
    summary: "Inspect metadata of a tree path or CID",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 1],
    acceptsJson: true,
    arguments: [
      "TARGET  Optional tree path (/path) or ipfs://<cid>[/<subpath>] (default: /)",
    ],
    examples: ["ipab fs stat /notes/readme.md", "ipab fs stat / --json"],
  },
  "fs cat": {
    path: "fs cat",
    usage:
      "ipab fs cat TARGET [--entry] [--raw] [--offset BYTES] [--bytes COUNT]",
    summary: "Print file contents (or a Bundle's entry file) to stdout",
    booleans: ["entry", "raw"],
    values: ["offset", "bytes"],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: false,
    arguments: ["TARGET  Tree path (/path) or ipfs://<cid>[/<subpath>]"],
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
    usage: "ipab fs get TARGET [-o|--output PATH]",
    summary: "Download a file, directory, or Bundle to the local filesystem",
    booleans: [],
    values: ["output"],
    shortAliases: { o: "output" },
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    arguments: ["TARGET  Tree path (/path) or ipfs://<cid>[/<subpath>]"],
    options: ["-o, --output PATH  Destination local file or directory path"],
    examples: [
      "ipab fs get /notes/readme.md -o ./readme.md",
      "ipab fs get /docs/guide -o ./guide",
    ],
  },
  "fs set": {
    path: "fs set",
    usage:
      "ipab fs set PATH SOURCE_OR_CID [--expect OLD_CID | --replace] [--expected-head HEAD_CID]",
    summary:
      "Upload a local file, directory, or CAR (or bind an existing CID) at PATH",
    booleans: ["replace"],
    values: ["expect", "expected-head"],
    repeatableValues: [],
    positionalRange: [2, 2],
    acceptsJson: true,
    arguments: [
      "PATH           Target path in the content tree (must not be /)",
      "SOURCE_OR_CID  Local file, directory, .car file, or existing CID",
    ],
    options: [
      "--expect CID         CAS: require PATH currently points to CID",
      "--replace            Allow overwriting an existing entry at PATH",
      "--expected-head CID  CAS: require tree HEAD equals CID before commit",
    ],
    examples: [
      "ipab fs set /notes/readme.md ./readme.md",
      "ipab fs set /docs/guide ./my-bundle --replace",
    ],
  },
  "fs rm": {
    path: "fs rm",
    usage: "ipab fs rm PATH [--expect OLD_CID] [--expected-head HEAD_CID]",
    summary: "Remove an entry from the content tree",
    booleans: [],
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
    usage: "ipab bundle inspect TARGET",
    summary:
      "Inspect a local Bundle directory, .car, type file, or kernel tree path/CID",
    booleans: [],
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
  "bundle import": {
    path: "bundle import",
    usage: "ipab bundle import SOURCE",
    summary:
      "Validate and incrementally upload a local .car or Bundle directory to ipab-kernel",
    booleans: [],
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
    values: ["expect", "expected-head"],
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
    values: ["expect", "expected-head"],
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
    summary: "Diagnose local IPAB kernel and state directory health",
    booleans: ["fix"],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    options: ["--fix  Create missing state directory if needed"],
    examples: ["ipab doctor", "ipab doctor --fix --json"],
  },

  // ---- L1 migration placeholders (Steps 4-5) ----
  "daemon status": {
    path: "daemon status",
    usage: "ipab daemon status",
    summary: "Inspect L1 host daemon status (migrating in Steps 4-5)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab daemon status"],
  },
  "session list": {
    path: "session list",
    usage: "ipab session list",
    summary: "List App sessions (migrating in Steps 4-5)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: true,
    examples: ["ipab session list"],
  },
  open: {
    path: "open",
    usage: "ipab open TARGET",
    summary: "Open content with its bound App (migrating in Steps 4-5)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab open /docs/guide"],
  },
  exec: {
    path: "exec",
    usage: "ipab exec APP",
    summary: "Execute an App (migrating in Steps 4-5)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [1, 1],
    acceptsJson: true,
    examples: ["ipab exec md-editor"],
  },
  mcp: {
    path: "mcp",
    usage: "ipab mcp",
    summary: "Run stdio MCP bridge (migrating in Steps 4-5)",
    booleans: [],
    values: [],
    repeatableValues: [],
    positionalRange: [0, 0],
    acceptsJson: false,
    examples: ["ipab mcp"],
  },
};

export function renderHelp(path = ""): string | undefined {
  if (!path) {
    const lines = [
      "Usage: ipab [--state-dir PATH] [--json] COMMAND [ARGS...]",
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
      "  --state-dir PATH  Override IPAB state directory",
      "  --json            Emit machine-readable JSON output",
      "  -h, --help        Show help for a command",
      "  -V, --version     Show CLI version",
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
