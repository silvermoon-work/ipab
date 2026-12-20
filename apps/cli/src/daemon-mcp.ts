import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolResult,
  type ReadResourceResult,
  type Resource,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  MCP_APPS_MIME_TYPE,
  SESSION_HOST_CSP,
  SESSION_HOST_URI,
  renderSessionHostShellHtml,
} from "./daemon-mcp-shell.js";
import {
  DEFAULT_SESSION_NOTE_HISTORY_LIMIT,
  MAX_SESSION_NOTE_HISTORY_LIMIT,
  type SessionNoteHistoryOrder,
  type SessionNoteHistoryResponse,
  type SetSessionNoteResult,
} from "./session-note.js";
import {
  SessionRegistryError,
  isSessionStatus,
  type SessionRegistry,
  type SessionStatus,
} from "./daemon-session-registry.js";
import {
  extractRequestId,
  REQUEST_ID_HEADER,
  type DaemonTelemetry,
} from "./daemon-telemetry.js";
import { HostError } from "./host-error.js";
import { describeShutdownTimeoutPhase } from "./shutdown-negotiation.js";
import { visibleOutputCid } from "./space-path.js";

export const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024;

export const DAEMON_MCP_INSTRUCTIONS = [
  "IPAB MCP Server manages Swarms, content-addressed Bundles, Templates, Skills, and active App Sessions with embedded MCP Apps UI.",
  "UI rendering rule: calling session_open or session_exec already renders the embedded MCP Apps UI panel in the host. Do NOT call session_view immediately after session_open or session_exec, or the host will render duplicate UI cards for the same session.",
  "Use session_view only later to re-attach an existing session's UI (for example after the user closed the panel or returned in a later turn) or to switch to a specific ui:// viewUri.",
  "Prefer the default embedded MCP Apps UI (openBrowser: false) unless the user explicitly asks to open an external browser.",
  "Interact with an active session's domain tools via session_call (inspect schemas with session_inspect if needed), and close gracefully via session_close.",
  "File system & CAS rule: use fs_stat.cid (the bound path target CID) as expectCid in fs_set/fs_rm. fs_search searches Swarm paths and Bundle manifest metadata (title/description), not full-text file bodies.",
].join("\n");

export interface DaemonMcpBackend {
  readonly stateDir: string;
  readonly startedAt: string;
  readonly sessionRegistry: SessionRegistry;

  // Swarms
  swarmList(): Promise<Record<string, unknown>>;
  swarmStatus(params: {
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  swarmMembers(params: {
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  swarmMeta(params: {
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  swarmSync(params: {
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  swarmJoin(params: {
    readonly url: string;
    readonly owner: string;
    readonly name?: string;
    readonly note?: string;
    readonly joinCode?: string;
    readonly alias?: string;
    readonly swarmId?: string;
  }): Promise<Record<string, unknown>>;
  swarmConnect(params: {
    readonly url: string;
    readonly owner: string;
    readonly alias?: string;
    readonly swarmId?: string;
  }): Promise<Record<string, unknown>>;
  swarmRm(params: { readonly swarm: string }): Promise<Record<string, unknown>>;
  swarmProfileUpdate(params: {
    readonly swarm: string;
    readonly name?: string;
    readonly description?: string;
  }): Promise<Record<string, unknown>>;

  // File System & Bundles
  fsLs(params: {
    readonly target?: string;
    readonly swarm?: string;
    readonly path?: string;
    readonly recursive?: boolean;
    readonly all?: boolean;
  }): Promise<Record<string, unknown>>;
  fsStat(params: {
    readonly target?: string;
    readonly swarm?: string;
    readonly path?: string;
  }): Promise<Record<string, unknown>>;
  fsCat(params: {
    readonly target?: string;
    readonly swarm?: string;
    readonly path?: string;
    readonly offset?: number;
    readonly maxBytes?: number;
    readonly raw?: boolean;
  }): Promise<Record<string, unknown>>;
  bundleInspect(params: {
    readonly target: string;
    readonly filePath?: string;
    readonly maxBytes?: number;
  }): Promise<Record<string, unknown>>;
  fsSet(params: {
    readonly target: string;
    readonly cid: string;
    readonly expectedCid?: string;
  }): Promise<Record<string, unknown>>;
  fsRm(params: {
    readonly target: string;
    readonly expectedCid?: string;
  }): Promise<Record<string, unknown>>;
  fsSearch(params: {
    readonly query: string;
    readonly swarm?: string;
    readonly limit?: number;
  }): Promise<Record<string, unknown>>;
  historyList(params: {
    readonly limit?: number;
    readonly target?: string;
    readonly status?: string;
  }): Promise<Record<string, unknown>>;
  sessionListUnified?(params: {
    readonly includeArchived?: boolean;
    readonly includeCrashed?: boolean;
    readonly status?: SessionStatus;
  }): {
    readonly sessionStatusVersion: 2;
    readonly sessions: readonly Record<string, unknown>[];
    readonly nextBefore: string | null;
  };
  sessionInspectUnified?(sessionId: string): Promise<{
    readonly session: Record<string, unknown>;
    readonly tools: readonly unknown[];
    readonly views: readonly unknown[];
    readonly run?: unknown;
  }>;
  sessionNoteSet?(params: {
    readonly sessionId: string;
    readonly note: string | null;
    readonly expectedNoteVersion: number;
  }): Promise<SetSessionNoteResult>;
  sessionNoteHistory?(params: {
    readonly sessionId: string;
    readonly limit?: number;
    readonly order?: SessionNoteHistoryOrder;
    readonly beforeSeq?: number;
    readonly afterSeq?: number;
  }): SessionNoteHistoryResponse | Promise<SessionNoteHistoryResponse>;

  // Profile & Host
  profileGet(): Promise<Record<string, unknown>>;
  profileUpdate(params: {
    readonly name?: string;
    readonly description?: string;
  }): Promise<Record<string, unknown>>;
  configGet(params: {
    readonly key?: string;
  }): Promise<Record<string, unknown>>;

  // Apps & Bindings
  appList(params: {
    readonly swarm?: string;
    readonly query?: string;
  }): Promise<Record<string, unknown>>;
  appInspect(params: {
    readonly app: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  appSet(params: {
    readonly name: string;
    readonly appRef: string;
    readonly swarm?: string;
    readonly replace?: boolean;
    readonly expectedCid?: string;
  }): Promise<Record<string, unknown>>;
  appRm(params: {
    readonly name: string;
    readonly swarm?: string;
    readonly expectedCid?: string;
  }): Promise<Record<string, unknown>>;
  bindingList(params: {
    readonly swarm?: string;
    readonly query?: string;
    readonly onlyBound?: boolean;
  }): Promise<Record<string, unknown>>;
  bindingInspect(params: {
    readonly schemaCid?: string;
    readonly target?: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  bindingResolve(params: {
    readonly target?: string;
    readonly schemaCid?: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  bindingSet(params: {
    readonly schemaCid: string;
    readonly appRef: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  bindingRm(params: {
    readonly schemaCid: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;

  // Templates
  templateList(params: {
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  templateInspect(params: {
    readonly template: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  templateSet(params: {
    readonly name: string;
    readonly cid: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  templateRm(params: {
    readonly name: string;
    readonly swarm?: string;
    readonly expectedCid?: string;
  }): Promise<Record<string, unknown>>;

  // Skills
  skillList(params: {
    readonly swarm?: string;
    readonly schemaCid?: string;
  }): Promise<Record<string, unknown>>;
  skillGet(params: {
    readonly skill: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  skillSet(params: {
    readonly name: string;
    readonly cid: string;
    readonly schemaCid?: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  skillRm(params: {
    readonly name: string;
    readonly schemaCid?: string;
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
  skillSync(params: {
    readonly swarm?: string;
  }): Promise<Record<string, unknown>>;
}

export interface DaemonMcpServerOptions {
  readonly backend: DaemonMcpBackend;
  readonly telemetry?: DaemonTelemetry;
  readonly serverInfo?: { readonly name: string; readonly version: string };
  readonly maxBodyBytes?: number;
  readonly enableJsonResponse?: boolean;
  readonly viewportIdleTimeoutMs?: number;
  readonly viewportSweepIntervalMs?: number;
  readonly maxViewports?: number;
}

const SESSION_UI_META: Record<string, unknown> = {
  ui: { resourceUri: SESSION_HOST_URI },
  "ui/resourceUri": SESSION_HOST_URI,
};

export const DAEMON_STATIC_TOOLS: readonly Tool[] = [
  // ---- 1. Swarms ----
  {
    name: "swarm_list",
    description: "List all registered Swarms on this host (including local).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        swarms: { type: "array" },
        defaultSwarm: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "swarm_status",
    description: "Inspect sync and connectivity status for a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        swarm: { type: "string" },
        reachable: { type: "boolean" },
        headCid: { type: ["string", "null"] },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "swarm_members",
    description: "List members and roles of a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        swarm: { type: "string" },
        members: { type: "array" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "swarm_meta",
    description:
      "Read Swarm metadata (title, description, schemaCid, headCid).",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        swarm: { type: "string" },
        headCid: { type: ["string", "null"] },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "swarm_sync",
    description: "Trigger a remote state sync / pull latest HEAD for a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        swarm: { type: "string" },
        updated: { type: "boolean" },
        headCid: { type: ["string", "null"] },
      },
    },
  },
  {
    name: "swarm_join",
    description:
      "Submit a signed join request to a Remote Hub Swarm and register it locally. Does not change any default Swarm or grant remote permissions.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Remote Hub base URL (HTTPS or loopback HTTP).",
        },
        owner: {
          type: "string",
          description: "Pinned Owner Ed25519 public key for the Remote Hub.",
        },
        name: {
          type: "string",
          description: "Optional display name for the join request.",
        },
        note: {
          type: "string",
          description: "Optional note sent to the Hub Owner.",
        },
        joinCode: {
          type: "string",
          description: "Optional join code if required by the Remote Hub.",
        },
        alias: {
          type: "string",
          description: "Optional local alias for this Remote Hub Swarm.",
        },
        swarmId: {
          type: "string",
          description: "Optional 16-char lowercase hex swarmId to pin against.",
        },
      },
      required: ["url", "owner"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string" },
        url: { type: "string" },
        alias: { type: "string" },
      },
    },
  },
  {
    name: "swarm_connect",
    description:
      "Read-only verify a Remote Hub Swarm authority chain (HubAuthority + HubHead) and register it locally without performing any remote write.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Remote Hub base URL (HTTPS or loopback HTTP).",
        },
        owner: {
          type: "string",
          description: "Pinned Owner Ed25519 public key for the Remote Hub.",
        },
        alias: {
          type: "string",
          description: "Optional local alias for this Remote Hub Swarm.",
        },
        swarmId: {
          type: "string",
          description: "Optional 16-char lowercase hex swarmId to pin against.",
        },
      },
      required: ["url", "owner"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        alias: { type: "string" },
        url: { type: "string" },
        seq: { type: "number" },
        headCid: { type: "string" },
      },
    },
  },
  {
    name: "swarm_rm",
    description:
      'Remove a locally registered Remote Hub Swarm entry. Only removes local registration; never deletes remote Hub data. Refuses to remove the built-in "local" Swarm.',
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            'Alias, URL, or swarmId of the Remote Hub Swarm to unregister locally (cannot be "local").',
        },
      },
      required: ["swarm"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        removed: { type: "string" },
        url: { type: "string" },
        localRegistrationOnly: { type: "boolean" },
      },
    },
  },
  {
    name: "swarm_profile_update",
    description:
      "Update the current account's member profile (name and/or description) on a specific Remote Hub Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description: "Remote Hub Swarm alias, URL, or swarmId.",
        },
        name: {
          type: "string",
          description: "Member display name on this Remote Hub Swarm.",
        },
        description: {
          type: "string",
          description: "Optional member description on this Remote Hub Swarm.",
        },
      },
      required: ["swarm"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        updated: { type: "boolean" },
      },
    },
  },

  // ---- 2. File System & Bundles ----
  {
    name: "fs_ls",
    description:
      "List entries under a Swarm namespace directory or direct ipfs://<CID>[/<subpath>] directory.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description:
            "Optional target URI (ipab://<swarm>/<path> or ipfs://<CID>[/<subpath>]) or path.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        path: {
          type: "string",
          description: "Directory path inside the Swarm (default: /).",
        },
        recursive: {
          type: "boolean",
          description: "Recursively list subdirectories.",
        },
        all: {
          type: "boolean",
          description: "Include protected Swarm root metadata entries.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        entries: { type: "array" },
        path: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fs_stat",
    description:
      "Read metadata and current bound target CID for a Swarm path, ipab:// URI, or ipfs://<CID>[/<subpath>] URI (supports ordinary files, directories, raw/cbor blocks, and Bundles). Use fs_stat.cid as expectedCid for fs_set and fs_rm optimistic locking.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description:
            "Target URI (ipab://<swarm>/<path>, ipfs://<CID>[/<subpath>]), CID, or path.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        path: { type: "string", description: "Path inside the Swarm." },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        exists: { type: "boolean" },
        cid: { type: ["string", "null"] },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fs_cat",
    description:
      "Read file or raw IPLD block content from a Swarm path, ipab:// URI, or ipfs://<CID>[/<subpath>] URI.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description:
            "Target URI (ipab://<swarm>/<path> or ipfs://<CID>[/<subpath>]) or path.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        path: { type: "string", description: "Path inside the Swarm." },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Byte offset to start reading from (default: 0).",
        },
        maxBytes: {
          type: "integer",
          minimum: 1,
          description: "Maximum bytes to read (default: 262144).",
        },
        raw: {
          type: "boolean",
          description:
            "Allow reading raw bytes of dag-cbor or other IPLD blocks.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        cid: { type: "string" },
        bytesRead: { type: "number" },
        encoding: { type: "string" },
        truncated: { type: "boolean" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "bundle_inspect",
    description:
      "Inspect a Bundle's structure and manifest or read a file inside a Bundle by target URI or CID. For ordinary non-Bundle UnixFS files or raw blocks, use fs_cat instead.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Bundle CID, ipab://<swarm>/<path>, or ipfs://<CID>.",
        },
        filePath: {
          type: "string",
          description: "Optional relative file path inside the Bundle to read.",
        },
        maxBytes: {
          type: "integer",
          minimum: 1,
          description: "Optional max bytes to read.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        cid: { type: "string" },
        schemaCid: { type: ["string", "null"] },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fs_set",
    description:
      "Bind a CID to a Swarm path (supports optimistic locking via expectedCid; pass fs_stat.cid as expectedCid).",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Target URI (ipab://<swarm>/<path>).",
        },
        cid: { type: "string", description: "Content CID to bind." },
        expectedCid: {
          type: "string",
          description:
            "Optional expected current bound target CID from fs_stat.cid for CAS check.",
        },
      },
      required: ["target", "cid"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        cid: { type: "string" },
        previousCid: { type: ["string", "null"] },
        headCid: { type: ["string", "null"] },
      },
    },
  },
  {
    name: "fs_rm",
    description:
      "Remove a path binding from a Swarm namespace (supports optimistic locking via expectedCid; pass fs_stat.cid as expectedCid).",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Target URI (ipab://<swarm>/<path>).",
        },
        expectedCid: {
          type: "string",
          description:
            "Optional expected current bound target CID from fs_stat.cid for CAS check.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        removedCid: { type: ["string", "null"] },
        headCid: { type: ["string", "null"] },
      },
    },
  },
  {
    name: "fs_search",
    description:
      "Search Swarm paths and Bundle manifest metadata (title and description) within a Swarm. Does not perform full-text search over file body contents.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query string." },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max results to return.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        items: { type: "array" },
        swarm: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "history_list",
    description: "Query execution run history and output CIDs.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Max runs to return.",
        },
        target: {
          type: "string",
          description: "Optional filter by target/CID.",
        },
        status: {
          type: "string",
          description: "Optional filter by run status.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        runs: { type: "array" },
      },
    },
    annotations: { readOnlyHint: true },
  },

  // ---- 3. Sessions ----
  {
    name: "session_open",
    description:
      "Open a target Bundle or local directory in a managed active App Session and directly render its embedded MCP Apps UI in the host (openBrowser defaults to false). Do NOT call session_view immediately afterward; this tool already renders the UI panel.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description:
            "Open document target: ipab:// URI, ipfs://<CID> Bundle URI, bare CID, Swarm path (when swarm is explicitly provided), or local Bundle directory / .car path.",
        },
        swarm: {
          type: "string",
          description:
            "Optional explicit Swarm alias or URL. When provided, ordinary relative paths (e.g. notes/a) resolve directly in that Swarm instead of probing the local working directory.",
        },
        app: {
          type: "string",
          description:
            "Optional explicit App reference: App name in ipab/apps/<name>, App CID, ipab:// URI, ipfs:// CID URI, or explicit local path.",
        },
        refresh: {
          type: "boolean",
          description: "Refresh Swarm state before resolving.",
        },
        openBrowser: {
          type: "boolean",
          description:
            "Also open Web UI in an external browser (default: false; embedded MCP Apps UI is rendered automatically).",
        },
        newSession: {
          type: "boolean",
          description:
            "Force creating a new independent session instead of reusing an active session for the same target (default: false).",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
    _meta: SESSION_UI_META,
  },
  {
    name: "session_exec",
    description:
      'Run a standalone App Bundle as an active Session and directly render its embedded MCP Apps UI in the host (openBrowser defaults to false). Do NOT call session_view immediately afterward; this tool already renders the UI panel. Use "console" for the interactive System Console once installed from silvermoon-work/ipab-apps into ipab/apps/console and configured via console.cid. Apps declaring session.singleton reuse their active/detached Daemon session; ordinary Apps start independently. The result includes reused.',
    inputSchema: {
      type: "object",
      properties: {
        app: {
          type: "string",
          description:
            'App name in ipab/apps/<name> (e.g. "console"), App CID, ipab:// URI, ipfs:// CID URI, or explicit local path.',
        },
        swarm: { type: "string", description: "Optional Swarm alias or URL." },
        argv: {
          type: "array",
          items: { type: "string" },
          description: "Optional arguments passed to the App.",
        },
        refresh: {
          type: "boolean",
          description: "Refresh Swarm state before resolving.",
        },
        openBrowser: {
          type: "boolean",
          description:
            "Also open Web UI in an external browser (default: false; embedded MCP Apps UI is rendered automatically).",
        },
      },
      required: ["app"],
      additionalProperties: false,
    },
    _meta: SESSION_UI_META,
  },
  {
    name: "session_list",
    description:
      "List active, detached, disconnected, interrupted and optionally crashed or archived Sessions (including current note, noteUpdatedAt, and noteVersion). Disconnected does not imply process exit; interrupted does not confirm App failure.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [
            "starting",
            "active",
            "detached",
            "disconnected",
            "closing",
            "finished",
            "interrupted",
            "crashed",
          ],
          description: "Filter by lifecycle status.",
        },
        includeCrashed: {
          type: "boolean",
          description:
            "Include crashed sessions awaiting explicit cleanup (default: true).",
        },
        includeArchived: {
          type: "boolean",
          description:
            "Include archived finished/historical runs merged with SessionStatus v2 (default: false).",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "session_inspect",
    description:
      "Inspect a Session's (or archived run's) detailed state, current note, checkpoints, views, and full App tool inputSchemas.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description:
            "Canonical Run/Session UUID (e.g. 550e8400-e29b-41d4-a716-446655440000).",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        session: { type: "object" },
        tools: { type: "array" },
        views: { type: "array" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "session_note_set",
    description:
      "Set, update, or clear (note: null) the free-text handoff note for any retained Session or archived Run record using optimistic locking (expectedNoteVersion).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Canonical Run/Session UUID.",
        },
        note: {
          type: ["string", "null"],
          description:
            "Note text (up to 4096 Unicode characters / 16384 UTF-8 bytes), or null to clear.",
        },
        expectedNoteVersion: {
          type: "integer",
          minimum: 0,
          description:
            "Expected current noteVersion for optimistic locking (0 if no note has ever been written).",
        },
      },
      required: ["sessionId", "note", "expectedNoteVersion"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        note: { type: ["string", "null"] },
        noteVersion: { type: "number" },
        changed: { type: "boolean" },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: "session_note_history",
    description:
      "Query the append-only change history of a Session or archived Run note, ordered deterministically by event sequence number.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Canonical Run/Session UUID.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SESSION_NOTE_HISTORY_LIMIT,
          description: `Maximum number of events to return (default: ${DEFAULT_SESSION_NOTE_HISTORY_LIMIT}, range: 1..${MAX_SESSION_NOTE_HISTORY_LIMIT}).`,
        },
        order: {
          type: "string",
          enum: ["desc", "asc"],
          description: 'Sort order by event seq (default: "desc").',
        },
        beforeSeq: {
          type: "integer",
          minimum: 1,
          description:
            'Cursor for order="desc": return events with seq < beforeSeq.',
        },
        afterSeq: {
          type: "integer",
          minimum: 0,
          description:
            'Cursor for order="asc": return events with seq > afterSeq.',
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "session_call",
    description: "Invoke a domain tool on an active or detached App Session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target Session ID." },
        tool: { type: "string", description: "App domain tool name." },
        arguments: {
          type: "object",
          description: "Arguments object matching the App tool's inputSchema.",
        },
      },
      required: ["sessionId", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "session_view",
    description:
      "Re-attach the embedded MCP Apps UI for an existing Session or switch it to a specific ui:// viewUri. Do NOT call immediately after session_open or session_exec (those tools already render the UI; calling session_view right after renders a duplicate card).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target Session ID." },
        viewUri: {
          type: "string",
          description: "Optional specific ui:// view URI.",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    _meta: SESSION_UI_META,
  },
  {
    name: "session_close",
    description:
      "Gracefully close a Session and submit the last confirmed Checkpoint CID (or inputCid if never saved). To save pending edits, call the session's save tool before closing.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Session ID to close." },
        publishTarget: {
          type: "string",
          description: "Optional Swarm target URI to publish saved output CID.",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "session_kill",
    description:
      "Forcefully terminate a running, detached, or disconnected Session process tree without saving.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Session ID to kill." },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
  },
  {
    name: "session_retention_set",
    description:
      "Declare, renew, or release an operator background retention lease for a Daemon-managed Session. Pass a non-empty reason (1..256 chars) to protect the session from automatic background reclamation for ttlSeconds, or reason: null to release retention.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target Daemon-managed Session ID.",
        },
        reason: {
          type: ["string", "null"],
          description:
            "Non-empty reason (1..256 chars) to declare or renew operator retention, or null to release retention.",
        },
        ttlSeconds: {
          type: "integer",
          minimum: 1,
          description:
            "Optional retention TTL in seconds (bounded by session.retentionMaxTtlSeconds; defaults to session.retentionDefaultTtlSeconds).",
        },
      },
      required: ["sessionId", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "session_ui_fetch",
    description:
      "Internal MCP App shell tool: fetch HTML for a Session's ui:// view.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target Session ID." },
        viewUri: { type: "string", description: "Optional ui:// view URI." },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "session_ui_call",
    description:
      "Internal MCP App shell tool: invoke a downstream App tool on a Session on behalf of its UI view.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target Session ID." },
        tool: { type: "string", description: "Downstream App tool name." },
        arguments: {
          type: "object",
          description: "Arguments object matching the App tool's inputSchema.",
        },
      },
      required: ["sessionId", "tool"],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "session_ui_read_resource",
    description:
      "Internal MCP App shell tool: read a declared resource from a Session on behalf of its UI view.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target Session ID." },
        uri: { type: "string", description: "Declared resource URI." },
      },
      required: ["sessionId", "uri"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "session_ui_wait",
    description:
      "Internal MCP App shell tool: long-poll for the next session state event on a mounted Session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Target Session ID." },
        afterSeq: {
          type: "integer",
          minimum: 0,
          description:
            "Return immediately when the session eventSeq is greater than afterSeq.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 0,
          maximum: 25000,
          description:
            "Maximum wait duration in milliseconds (default: 15000, max: 25000).",
        },
      },
      required: ["sessionId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },

  // ---- 4. Profile ----
  {
    name: "profile_get",
    description: "Read the current user identity and profile.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        identityId: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        swarmsCount: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "profile_update",
    description: "Update user profile fields (name and/or description).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Display name." },
        description: {
          type: "string",
          description: "Short profile description.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        identityId: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        updated: { type: "boolean" },
      },
    },
  },
  {
    name: "config_get",
    description:
      "Read effective host configuration (redacted, no secrets exposed).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Optional specific config key." },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        items: { type: "array" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "daemon_status",
    description:
      'Read-only Daemon runtime status data (PID, stateDir, active/detached session counts). When System Console is installed from silvermoon-work/ipab-apps into ipab/apps/console and configured via console.cid, call session_exec with app "console" (openBrowser: false) for the interactive System Console.',
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        pid: { type: "number" },
        stateDir: { type: "string" },
        startedAt: { type: "string" },
        activeSessions: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true },
  },

  // ---- 5. Apps & Bindings ----
  {
    name: "app_list",
    description:
      "List registered Apps, their supported types, discovery metadata, and default bindings in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        query: {
          type: "string",
          description:
            "Optional whitespace-separated AND keywords to filter Apps across names, descriptions, discovery tags/capabilities, supported types, and Type Skills.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        apps: { type: "array" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "app_inspect",
    description:
      "Inspect full static metadata, discovery hints, and supported Bundle Types of an App in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        app: {
          type: "string",
          description:
            "App name in ipab/apps/<name>, ipab:// URI, exact App Bundle CID, or explicit local path (use the full App CID directly for registry-only Apps).",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      required: ["app"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        app: { type: "object" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "app_set",
    description:
      "Register or update a validated node-app.v1 App Bundle under ipab/apps/<name> in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Short App name (lowercase alphanumeric, ., _, -).",
        },
        appRef: {
          type: "string",
          description:
            "App Bundle CID, ipab:// URI, local .car file path, or local Bundle directory path.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        replace: {
          type: "boolean",
          description:
            "Overwrite an existing App entry with a different CID (mutually exclusive with expectedCid).",
        },
        expectedCid: {
          type: "string",
          description:
            "Expected current CID for CAS protection (mutually exclusive with replace).",
        },
      },
      required: ["name", "appRef"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        path: { type: "string" },
        cid: { type: "string" },
        updated: { type: "boolean" },
      },
    },
  },
  {
    name: "app_rm",
    description:
      "Remove an App entry from ipab/apps/<name> in a Swarm (never silently deletes default bindings).",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Short App name to remove.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        expectedCid: {
          type: "string",
          description: "Optional expected current CID for CAS protection.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        removedCid: { type: "string" },
      },
    },
  },
  {
    name: "binding_list",
    description:
      "List Bundle Types (Schemas), their default App bindings, candidate Apps, and Type Skill summaries in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        query: {
          type: "string",
          description:
            "Optional whitespace-separated AND keywords to filter types across Schema titles/descriptions, Type Skills, and default/candidate Apps.",
        },
        onlyBound: {
          type: "boolean",
          description:
            "If true, return only types with an explicit default binding (default: false).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        items: { type: "array" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "binding_inspect",
    description:
      "Inspect a Bundle Type's full decoded JSON Schema, default App, candidate Apps, and Type Skill summary.",
    inputSchema: {
      type: "object",
      properties: {
        schemaCid: {
          type: "string",
          description:
            "Schema CID or builtin://schema/<name> URI (mutually exclusive with target).",
        },
        target: {
          type: "string",
          description:
            "Target Bundle CID or ipab:// URI whose Schema should be inspected (mutually exclusive with schemaCid).",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        schemaCid: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "binding_resolve",
    description:
      "Resolve the default Open App (and candidate Apps / Schema / Type Skill metadata) for a target Bundle or Schema CID.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Target Bundle CID or ipab:// URI.",
        },
        schemaCid: {
          type: "string",
          description:
            'Explicit Schema CID or builtin://schema/<name> URI (e.g. "builtin://schema/node-app.v1").',
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        schemaCid: { type: "string" },
        appCid: { type: ["string", "null"] },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "binding_set",
    description: "Set a Schema-to-App default binding in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        schemaCid: {
          type: "string",
          description:
            'Schema CID or builtin://schema/<name> URI (e.g. "builtin://schema/node-app.v1").',
        },
        appRef: {
          type: "string",
          description:
            "App name in ipab/apps/<name>, App CID, ipab:// URI, or explicit local path.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      required: ["schemaCid", "appRef"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        schemaCid: { type: "string" },
        appCid: { type: "string" },
        updated: { type: "boolean" },
      },
    },
  },
  {
    name: "binding_rm",
    description: "Remove a Schema-to-App default binding in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        schemaCid: {
          type: "string",
          description:
            'Schema CID or builtin://schema/<name> URI (e.g. "builtin://schema/node-app.v1").',
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      required: ["schemaCid"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        schemaCid: { type: "string" },
        updated: { type: "boolean" },
      },
    },
  },

  // ---- 6. Templates ----
  {
    name: "template_list",
    description: "List available project templates in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        templates: { type: "array" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "template_inspect",
    description: "Inspect a template definition and its output directory tree.",
    inputSchema: {
      type: "object",
      properties: {
        template: {
          type: "string",
          description:
            "Template name (short name or full Swarm path from template_list), CID, or ipab:// URI.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      required: ["template"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        cid: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "template_set",
    description: "Register or update a template binding in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Template name." },
        cid: {
          type: "string",
          description: "Template Bundle CID or local source.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      required: ["name", "cid"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        cid: { type: "string" },
        updated: { type: "boolean" },
      },
    },
  },
  {
    name: "template_rm",
    description: "Remove a template binding from a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Template name to remove." },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        expectedCid: {
          type: "string",
          description: "Optional expected current CID for CAS protection.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        updated: { type: "boolean" },
      },
    },
  },

  // ---- 7. Skills ----
  {
    name: "skill_list",
    description: "List skills and type-bound skills in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
        schemaCid: {
          type: "string",
          description: "Optional Schema CID to filter type-bound skills.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        skills: { type: "array" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "skill_get",
    description: "Read the definition and content of a skill.",
    inputSchema: {
      type: "object",
      properties: {
        skill: {
          type: "string",
          description:
            "Skill name (short name or full Swarm path from skill_list), CID, or ipab:// URI.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      required: ["skill"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        cid: { type: "string" },
        content: { type: "string" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "skill_set",
    description: "Register or update a skill binding in a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name." },
        cid: {
          type: "string",
          description: "Skill Bundle CID or source.",
        },
        schemaCid: {
          type: "string",
          description: "Optional Schema CID for type-bound skill.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      required: ["name", "cid"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        cid: { type: "string" },
        updated: { type: "boolean" },
      },
    },
  },
  {
    name: "skill_rm",
    description: "Remove a skill binding from a Swarm.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name to remove." },
        schemaCid: {
          type: "string",
          description: "Optional Schema CID for type-bound skill.",
        },
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        updated: { type: "boolean" },
      },
    },
  },
  {
    name: "skill_sync",
    description: "Sync Swarm skills into local Agent skill directories.",
    inputSchema: {
      type: "object",
      properties: {
        swarm: {
          type: "string",
          description:
            "Optional Swarm alias or URL (defaults to current default Swarm).",
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        synced: { type: "array" },
      },
    },
  },
];

const STATIC_RESOURCES: readonly Resource[] = [
  {
    uri: SESSION_HOST_URI,
    name: "IPAB Session Host",
    description:
      "Unified MCP Apps session host shell for IPAB open and exec sessions.",
    mimeType: MCP_APPS_MIME_TYPE,
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedArgs(
  args: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Unknown parameter "${key}".`,
        { field: key },
        2,
      );
    }
  }
}

function strArg(
  args: Record<string, unknown>,
  key: string,
  required: true,
): string;
function strArg(
  args: Record<string, unknown>,
  key: string,
  required?: false,
): string | undefined;
function strArg(
  args: Record<string, unknown>,
  key: string,
  required = false,
): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    if (required) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Missing required string parameter "${key}".`,
        { field: key },
        2,
      );
    }
    return undefined;
  }
  if (typeof val !== "string" || (required && val.trim().length === 0)) {
    throw new SessionRegistryError(
      "VALIDATION_ERROR",
      `Parameter "${key}" must be a${required ? " non-empty" : ""} string.`,
      { field: key },
      2,
    );
  }
  return val;
}

function boolArg(
  args: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") {
    throw new SessionRegistryError(
      "VALIDATION_ERROR",
      `Parameter "${key}" must be a boolean.`,
      { field: key },
      2,
    );
  }
  return val;
}

function numArg(
  args: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new SessionRegistryError(
      "VALIDATION_ERROR",
      `Parameter "${key}" must be a finite number.`,
      { field: key },
      2,
    );
  }
  return val;
}

function recordArg(
  args: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const val = args[key];
  if (val === undefined) return {};
  if (!isRecord(val)) {
    throw new SessionRegistryError(
      "VALIDATION_ERROR",
      `Parameter "${key}" must be an object.`,
      { field: key },
      2,
    );
  }
  return val;
}

function strArrayArg(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || val.some((v) => typeof v !== "string")) {
    throw new SessionRegistryError(
      "VALIDATION_ERROR",
      `Parameter "${key}" must be an array of strings.`,
      { field: key },
      2,
    );
  }
  return val as string[];
}

function displayVal(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function okResult(
  summary: string,
  structuredContent: Record<string, unknown>,
  sessionView = false,
): CallToolResult {
  return {
    content: [{ type: "text", text: summary }],
    structuredContent,
    ...(sessionView
      ? { _meta: { "io.ipab/session-view": { version: 1 } } }
      : {}),
  };
}

function normalizeErrorCode(cause: unknown): {
  readonly code: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
} {
  if (cause instanceof SessionRegistryError) {
    return {
      code: cause.code,
      message: cause.message,
      ...(cause.details ? { details: cause.details } : {}),
    };
  }
  if (cause instanceof HostError) {
    let code = cause.code;
    if (
      code === "CAS_CONFLICT" ||
      code === "CONFLICT" ||
      code === "EDIT_CONFLICT"
    ) {
      // Path-binding optimistic-lock failures share one stable MCP code.
      code = "PATH_CONFLICT";
    } else if (code === "SYNTAX") {
      code = "VALIDATION_ERROR";
    }
    return {
      code,
      message: cause.message.replace(/\s*Run ipab --help\.$/u, ""),
      ...(cause.details !== undefined ? { details: cause.details } : {}),
    };
  }
  return {
    code: "INTERNAL_ERROR",
    message: cause instanceof Error ? cause.message : String(cause),
  };
}

function errResult(cause: unknown): CallToolResult {
  const normalized = normalizeErrorCode(cause);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `[${normalized.code}] ${normalized.message}`,
      },
    ],
    structuredContent: {
      code: normalized.code,
      message: normalized.message,
      ...(normalized.details !== undefined
        ? { details: normalized.details }
        : {}),
    },
  };
}

function isInitializeMessage(body: unknown): boolean {
  const items = Array.isArray(body) ? body : [body];
  return items.some((item) => isRecord(item) && item.method === "initialize");
}

async function readMcpJsonBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HostError(
        `MCP request body exceeded maximum size of ${maxBytes} bytes.`,
        2,
        "PAYLOAD_TOO_LARGE",
        "daemon",
      );
    }
    chunks.push(buf);
  }
  if (total === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HostError(
      "MCP request body must be valid JSON.",
      2,
      "PARSE_ERROR",
      "daemon",
    );
  }
}

const DEFAULT_VIEWPORT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_VIEWPORTS = 64;

interface ActiveViewport {
  readonly mcpSessionId: string;
  readonly server: Server;
  readonly transport: StreamableHTTPServerTransport;
  readonly createdAt: string;
  lastActivityAt: number;
  activeStreams: number;
  readonly cleanup: () => void;
}

export class DaemonMcpServer {
  private readonly backend: DaemonMcpBackend;
  private readonly telemetry: DaemonTelemetry | undefined;
  private readonly serverInfo: {
    readonly name: string;
    readonly version: string;
  };
  private readonly maxBodyBytes: number;
  private readonly enableJsonResponse: boolean;
  private readonly viewportIdleTimeoutMs: number;
  private readonly viewportSweepIntervalMs: number;
  private readonly maxViewports: number;
  private readonly viewports = new Map<string, ActiveViewport>();
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(options: DaemonMcpServerOptions) {
    this.backend = options.backend;
    this.telemetry = options.telemetry;
    this.serverInfo = options.serverInfo ?? {
      name: "ipab-daemon",
      version: "0.1.0",
    };
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_MCP_BODY_BYTES;
    this.enableJsonResponse = options.enableJsonResponse ?? true;
    const rawIdle =
      options.viewportIdleTimeoutMs ?? DEFAULT_VIEWPORT_IDLE_TIMEOUT_MS;
    this.viewportIdleTimeoutMs =
      Number.isFinite(rawIdle) && rawIdle >= 0
        ? Math.floor(rawIdle)
        : DEFAULT_VIEWPORT_IDLE_TIMEOUT_MS;
    const defaultSweep =
      this.viewportIdleTimeoutMs > 0
        ? Math.min(
            30_000,
            Math.max(50, Math.floor(this.viewportIdleTimeoutMs / 4)),
          )
        : 0;
    const rawSweep = options.viewportSweepIntervalMs ?? defaultSweep;
    this.viewportSweepIntervalMs =
      Number.isFinite(rawSweep) && rawSweep > 0 ? Math.floor(rawSweep) : 0;
    const rawMax = options.maxViewports ?? DEFAULT_MAX_VIEWPORTS;
    this.maxViewports =
      Number.isFinite(rawMax) && rawMax >= 1
        ? Math.floor(rawMax)
        : DEFAULT_MAX_VIEWPORTS;
  }

  private ensureSweepTimer(): void {
    if (
      this.sweepTimer ||
      this.viewportIdleTimeoutMs <= 0 ||
      this.viewportSweepIntervalMs <= 0 ||
      this.viewports.size === 0
    ) {
      return;
    }
    this.sweepTimer = setInterval(() => {
      void this.sweepIdleViewports();
    }, this.viewportSweepIntervalMs);
    this.sweepTimer.unref();
  }

  private stopSweepTimer(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private evictExpiredViewports(now = Date.now()): ActiveViewport[] {
    if (this.viewportIdleTimeoutMs <= 0 || this.viewports.size === 0) {
      return [];
    }
    const expired: ActiveViewport[] = [];
    for (const vp of this.viewports.values()) {
      if (
        vp.activeStreams === 0 &&
        now - vp.lastActivityAt >= this.viewportIdleTimeoutMs
      ) {
        expired.push(vp);
      }
    }
    for (const vp of expired) {
      vp.cleanup();
    }
    if (this.viewports.size === 0) {
      this.stopSweepTimer();
    }
    return expired;
  }

  async sweepIdleViewports(now = Date.now()): Promise<number> {
    const expired = this.evictExpiredViewports(now);
    if (expired.length === 0) return 0;
    await Promise.allSettled(
      expired.map(async (vp) => {
        await vp.transport.close().catch(() => {});
        await vp.server.close().catch(() => {});
      }),
    );
    return expired.length;
  }

  hasActiveViewports(): boolean {
    const expired = this.evictExpiredViewports();
    for (const vp of expired) {
      void vp.transport.close().catch(() => {});
      void vp.server.close().catch(() => {});
    }
    return this.viewports.size > 0;
  }

  activeViewportCount(): number {
    const expired = this.evictExpiredViewports();
    for (const vp of expired) {
      void vp.transport.close().catch(() => {});
      void vp.server.close().catch(() => {});
    }
    return this.viewports.size;
  }

  private createProtocolServer(
    getViewportId: () => string | undefined,
  ): Server {
    // Fixed static tool & resource set: intentionally omit listChanged so
    // notifications/tools/list_changed is never advertised or sent.
    const server = new Server(this.serverInfo, {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions: DAEMON_MCP_INSTRUCTIONS,
    });

    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [...DAEMON_STATIC_TOOLS],
    }));

    server.setRequestHandler(ListResourcesRequestSchema, () => ({
      resources: [...STATIC_RESOURCES],
    }));

    server.setRequestHandler(
      ReadResourceRequestSchema,
      (request): ReadResourceResult => {
        if (request.params.uri !== SESSION_HOST_URI) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Unknown resource URI: ${request.params.uri}`,
          );
        }
        return {
          contents: [
            {
              uri: SESSION_HOST_URI,
              mimeType: MCP_APPS_MIME_TYPE,
              text: renderSessionHostShellHtml(),
              _meta: {
                ui: {
                  csp: SESSION_HOST_CSP,
                  prefersBorder: true,
                },
              },
            },
          ],
        };
      },
    );

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const name = request.params.name;
      const args = isRecord(request.params.arguments)
        ? request.params.arguments
        : {};
      const viewportId = getViewportId();

      try {
        return await this.dispatchTool(name, args, viewportId, extra.signal);
      } catch (cause) {
        return errResult(cause);
      }
    });

    return server;
  }

  async dispatchTool(
    name: string,
    args: Record<string, unknown>,
    viewportId?: string,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    if (!this.telemetry) {
      return this.executeTool(name, args, viewportId, signal);
    }
    const swarm =
      typeof args.swarm === "string" && args.swarm.trim().length > 0
        ? args.swarm.trim()
        : null;
    const inheritedRequestId = this.telemetry.currentContext()?.requestId;
    return this.telemetry.runWithContext(
      {
        source: "mcp",
        operation: `mcp.tool:${name}`,
        swarm,
        ...(inheritedRequestId ? { requestId: inheritedRequestId } : {}),
      },
      () => this.executeTool(name, args, viewportId, signal),
    );
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    viewportId?: string,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const backend = this.backend;
    const registry = backend.sessionRegistry;

    switch (name) {
      // ---- 1. Swarms ----
      case "swarm_list": {
        const data = await backend.swarmList();
        const swarms = Array.isArray(data.swarms) ? data.swarms : [];
        return okResult(
          `Found ${swarms.length} registered Swarm(s). Default: ${displayVal(data.defaultSwarm, "local")}.`,
          data,
        );
      }
      case "swarm_status": {
        const swarm = strArg(args, "swarm");
        const data = await backend.swarmStatus(
          swarm !== undefined ? { swarm } : {},
        );
        return okResult(
          `Swarm ${displayVal(data.swarm)}: reachable=${displayVal(data.reachable, "false")}, headCid=${displayVal(data.headCid, "none")}.`,
          data,
        );
      }
      case "swarm_members": {
        const swarm = strArg(args, "swarm");
        const data = await backend.swarmMembers(
          swarm !== undefined ? { swarm } : {},
        );
        const members = Array.isArray(data.members) ? data.members : [];
        return okResult(
          `Swarm ${displayVal(data.swarm)} has ${members.length} member(s).`,
          data,
        );
      }
      case "swarm_meta": {
        const swarm = strArg(args, "swarm");
        const data = await backend.swarmMeta(
          swarm !== undefined ? { swarm } : {},
        );
        return okResult(
          `Swarm ${displayVal(data.swarm)}: "${displayVal(data.title)}" (headCid=${displayVal(data.headCid, "none")}).`,
          data,
        );
      }
      case "swarm_sync": {
        const swarm = strArg(args, "swarm");
        const data = await backend.swarmSync(
          swarm !== undefined ? { swarm } : {},
        );
        return okResult(
          `Swarm ${displayVal(data.swarm)} synced (updated=${displayVal(data.updated, "false")}, headCid=${displayVal(data.headCid, "none")}).`,
          data,
        );
      }
      case "swarm_join": {
        const url = strArg(args, "url", true);
        const owner = strArg(args, "owner", true);
        const name = strArg(args, "name");
        const note = strArg(args, "note");
        const joinCode = strArg(args, "joinCode");
        const alias = strArg(args, "alias");
        const swarmId = strArg(args, "swarmId");
        const data = await backend.swarmJoin({
          url,
          owner,
          ...(name !== undefined ? { name } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(joinCode !== undefined ? { joinCode } : {}),
          ...(alias !== undefined ? { alias } : {}),
          ...(swarmId !== undefined ? { swarmId } : {}),
        });
        return okResult(
          `Submitted join request ${displayVal(data.requestId)} to ${displayVal(data.url)} (alias=${displayVal(data.alias)}).`,
          data,
        );
      }
      case "swarm_connect": {
        const url = strArg(args, "url", true);
        const owner = strArg(args, "owner", true);
        const alias = strArg(args, "alias");
        const swarmId = strArg(args, "swarmId");
        const data = await backend.swarmConnect({
          url,
          owner,
          ...(alias !== undefined ? { alias } : {}),
          ...(swarmId !== undefined ? { swarmId } : {}),
        });
        return okResult(
          `Connected to Remote Hub Swarm ${displayVal(data.alias)} (${displayVal(data.url)}, seq=${displayVal(data.seq)}, headCid=${displayVal(data.headCid)}).`,
          data,
        );
      }
      case "swarm_rm": {
        const swarm = strArg(args, "swarm", true);
        const data = await backend.swarmRm({ swarm });
        return okResult(
          `Removed local registration for Remote Hub Swarm ${displayVal(data.removed)} (remote data untouched).`,
          data,
        );
      }
      case "swarm_profile_update": {
        const swarm = strArg(args, "swarm", true);
        const profileName = strArg(args, "name");
        const description = strArg(args, "description");
        const data = await backend.swarmProfileUpdate({
          swarm,
          ...(profileName !== undefined ? { name: profileName } : {}),
          ...(description !== undefined ? { description } : {}),
        });
        return okResult(
          `Updated member profile on Hub Swarm ${displayVal(data.alias, swarm)} (seq=${displayVal(data.seq)}, headCid=${displayVal(data.headCid)}).`,
          data,
        );
      }

      // ---- 2. File System ----
      case "fs_ls": {
        const target = strArg(args, "target");
        const swarm = strArg(args, "swarm");
        const path = strArg(args, "path");
        const recursive = boolArg(args, "recursive");
        const all = boolArg(args, "all");
        const data = await backend.fsLs({
          ...(target !== undefined ? { target } : {}),
          ...(swarm !== undefined ? { swarm } : {}),
          ...(path !== undefined ? { path } : {}),
          ...(recursive !== undefined ? { recursive } : {}),
          ...(all !== undefined ? { all } : {}),
        });
        const entries = Array.isArray(data.entries) ? data.entries : [];
        const scopeLabel =
          data.swarm !== null && data.swarm !== undefined
            ? `in ${displayVal(data.swarm)}`
            : `under ipfs://${displayVal(data.rootCid)}`;
        const displayPath =
          typeof data.path === "string" && data.path.length > 0
            ? data.path
            : "/";
        return okResult(
          `Listed ${entries.length} entry(ies) at ${displayPath} ${scopeLabel}.`,
          data,
        );
      }
      case "fs_stat": {
        const target = strArg(args, "target");
        const swarm = strArg(args, "swarm");
        const path = strArg(args, "path");
        const data = await backend.fsStat({
          ...(target !== undefined ? { target } : {}),
          ...(swarm !== undefined ? { swarm } : {}),
          ...(path !== undefined ? { path } : {}),
        });
        return okResult(
          `Stat ${displayVal(data.target)}: exists=${displayVal(data.exists, "false")}, cid=${displayVal(data.cid, "none")}.`,
          data,
        );
      }
      case "fs_cat": {
        const target = strArg(args, "target");
        const swarm = strArg(args, "swarm");
        const path = strArg(args, "path");
        const offset = numArg(args, "offset");
        const maxBytes = numArg(args, "maxBytes");
        const raw = boolArg(args, "raw");
        const data = await backend.fsCat({
          ...(target !== undefined ? { target } : {}),
          ...(swarm !== undefined ? { swarm } : {}),
          ...(path !== undefined ? { path } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(raw !== undefined ? { raw } : {}),
        });
        return okResult(
          `Read ${displayVal(data.bytesRead, "0")} byte(s) from ${displayVal(data.cid)} (${displayVal(data.encoding, "utf8")}${data.truncated ? ", truncated" : ""}).`,
          data,
        );
      }
      case "bundle_inspect": {
        const target = strArg(args, "target", true);
        const filePath = strArg(args, "filePath");
        const maxBytes = numArg(args, "maxBytes");
        const data = await backend.bundleInspect({
          target,
          ...(filePath !== undefined ? { filePath } : {}),
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        });
        return okResult(
          filePath
            ? `Read ${filePath} from ${displayVal(data.cid, target)}.`
            : `Inspected Bundle ${displayVal(data.cid, target)}.`,
          data,
        );
      }
      case "fs_set": {
        const target = strArg(args, "target", true);
        const cid = strArg(args, "cid", true);
        const expectedCid = strArg(args, "expectedCid");
        const data = await backend.fsSet({
          target,
          cid,
          ...(expectedCid !== undefined ? { expectedCid } : {}),
        });
        return okResult(
          `Bound ${displayVal(data.target, target)} to ${displayVal(data.cid, cid)}.`,
          data,
        );
      }
      case "fs_rm": {
        const target = strArg(args, "target", true);
        const expectedCid = strArg(args, "expectedCid");
        const data = await backend.fsRm({
          target,
          ...(expectedCid !== undefined ? { expectedCid } : {}),
        });
        return okResult(
          `Removed ${displayVal(data.target, target)} (removedCid=${displayVal(data.removedCid, "none")}).`,
          data,
        );
      }
      case "fs_search": {
        const query = strArg(args, "query", true);
        const swarm = strArg(args, "swarm");
        const limit = numArg(args, "limit");
        const data = await backend.fsSearch({
          query,
          ...(swarm !== undefined ? { swarm } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        const items = Array.isArray(data.items) ? data.items : [];
        return okResult(
          `Found ${items.length} search match(es) for "${query}".`,
          data,
        );
      }
      case "history_list": {
        const limit = numArg(args, "limit");
        const target = strArg(args, "target");
        const status = strArg(args, "status");
        const data = await backend.historyList({
          ...(limit !== undefined ? { limit } : {}),
          ...(target !== undefined ? { target } : {}),
          ...(status !== undefined ? { status } : {}),
        });
        const runs = Array.isArray(data.runs) ? data.runs : [];
        return okResult(`Returned ${runs.length} run history record(s).`, data);
      }

      // ---- 3. Sessions ----
      case "session_open": {
        const target = strArg(args, "target", true);
        const swarm = strArg(args, "swarm");
        const app = strArg(args, "app");
        const refresh = boolArg(args, "refresh");
        const openBrowser = boolArg(args, "openBrowser");
        const newSession = boolArg(args, "newSession");
        const opened = await registry.openSession(
          {
            target,
            ...(swarm !== undefined ? { swarm } : {}),
            swarmExplicit: swarm !== undefined,
            ...(app !== undefined ? { app } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
            ...(openBrowser !== undefined ? { openBrowser } : {}),
            ...(newSession !== undefined ? { newSession } : {}),
          },
          viewportId,
        );
        const s = opened.session;
        const frameUrl = registry.resolveViewFrameUrl(
          s.sessionId,
          s.viewUri ?? undefined,
        );
        const toolNames =
          opened.tools.map((t) => t.name).join(", ") || "(none)";
        const payload: Record<string, unknown> = {
          sessionId: s.sessionId,
          mode: "open",
          reused: opened.reused,
          status: s.status,
          target: s.target,
          bundleCid: s.bundleCid,
          appCid: s.appCid,
          readOnly: s.readOnly,
          webUrl: s.webUrl,
          viewUri: s.viewUri,
          ...(frameUrl ? { frameUrl } : {}),
          tools: opened.tools,
        };
        const uiNotice =
          s.viewUri || frameUrl
            ? " Embedded MCP Apps UI is already rendered in the host (do not call session_view)."
            : "";
        return okResult(
          `Opened session ${s.sessionId}${opened.reused ? " (reused)" : ""} for ${target} (${s.readOnly ? "read-only" : "editable"}). Tools: ${toolNames}.${uiNotice}${s.webUrl ? ` Web UI: ${s.webUrl}` : ""}`,
          payload,
          true,
        );
      }
      case "session_exec": {
        const app = strArg(args, "app", true);
        const swarm = strArg(args, "swarm");
        const argv = strArrayArg(args, "argv");
        const refresh = boolArg(args, "refresh");
        const openBrowser = boolArg(args, "openBrowser");
        const launched = await registry.execSession(
          {
            app,
            ...(swarm !== undefined ? { swarm } : {}),
            swarmExplicit: swarm !== undefined,
            ...(argv !== undefined ? { argv } : {}),
            ...(refresh !== undefined ? { refresh } : {}),
            ...(openBrowser !== undefined ? { openBrowser } : {}),
          },
          viewportId,
        );
        const s = launched.session;
        const frameUrl = registry.resolveViewFrameUrl(
          s.sessionId,
          s.viewUri ?? undefined,
        );
        const toolNames =
          launched.tools.map((t) => t.name).join(", ") || "(none)";
        const payload: Record<string, unknown> = {
          sessionId: s.sessionId,
          mode: "exec",
          reused: launched.reused,
          status: s.status,
          appCid: s.appCid,
          readOnly: s.readOnly,
          webUrl: s.webUrl,
          viewUri: s.viewUri,
          ...(frameUrl ? { frameUrl } : {}),
          tools: launched.tools,
        };
        const uiNotice =
          s.viewUri || frameUrl
            ? " Embedded MCP Apps UI is already rendered in the host (do not call session_view)."
            : "";
        return okResult(
          `${launched.reused ? "Reused" : "Started"} exec session ${s.sessionId} (${s.appCid ?? app}). Tools: ${toolNames}.${uiNotice}${s.webUrl ? ` Web UI: ${s.webUrl}` : ""}`,
          payload,
          true,
        );
      }
      case "session_list": {
        const includeCrashed = boolArg(args, "includeCrashed");
        const includeArchived = boolArg(args, "includeArchived");
        const status = strArg(args, "status");
        if (status !== undefined && !isSessionStatus(status)) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            `Invalid session status "${status}".`,
          );
        }
        if (backend.sessionListUnified) {
          const unified = backend.sessionListUnified({
            ...(includeArchived !== undefined ? { includeArchived } : {}),
            ...(includeCrashed !== undefined ? { includeCrashed } : {}),
            ...(isSessionStatus(status) ? { status } : {}),
          });
          return okResult(
            unified.sessions.length === 0
              ? "No matching sessions."
              : `Found ${unified.sessions.length} session(s): ${unified.sessions.map((s) => `${String(s.sessionId)}(${String(s.mode)},${String(s.status)})`).join(", ")}.`,
            {
              sessions: unified.sessions,
              sessionStatusVersion: 2,
              nextBefore: unified.nextBefore,
            },
          );
        }
        const sessions = registry.listSessions({
          ...(includeCrashed !== undefined ? { includeCrashed } : {}),
          ...(isSessionStatus(status) ? { status } : {}),
        });
        return okResult(
          sessions.length === 0
            ? "No matching sessions."
            : `Found ${sessions.length} session(s): ${sessions.map((s) => `${s.sessionId}(${s.mode},${s.status},${s.origin})`).join(", ")}.`,
          { sessions, sessionStatusVersion: 2 },
        );
      }
      case "session_inspect": {
        const sessionId = strArg(args, "sessionId", true);
        if (backend.sessionInspectUnified) {
          const detail = await backend.sessionInspectUnified(sessionId);
          return okResult(
            `Session ${String(detail.session.sessionId)} (${String(detail.session.mode)}, ${String(detail.session.status)}): ${detail.tools.length} tool(s), ${detail.views.length} view(s).`,
            {
              session: detail.session,
              tools: detail.tools,
              views: detail.views,
              ...(detail.run !== undefined ? { run: detail.run } : {}),
            },
          );
        }
        const detail = await registry.inspectSession(sessionId);
        return okResult(
          `Session ${detail.session.sessionId} (${detail.session.mode}, ${detail.session.status}, origin=${detail.session.origin}): ${detail.tools.length} tool(s), ${detail.views.length} view(s).`,
          {
            session: detail.session,
            tools: detail.tools,
            views: detail.views,
          },
        );
      }
      case "session_note_set": {
        if (!backend.sessionNoteSet) {
          throw new HostError(
            "Session note editing is not available on this MCP backend.",
            1,
            "UNSUPPORTED_OPERATION",
            "session",
          );
        }
        const sessionId = strArg(args, "sessionId", true);
        if (!Object.hasOwn(args, "note")) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "note" is required (string or null).',
            { field: "note" },
            2,
          );
        }
        if (!Object.hasOwn(args, "expectedNoteVersion")) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "expectedNoteVersion" is required.',
            { field: "expectedNoteVersion" },
            2,
          );
        }
        const result = await backend.sessionNoteSet({
          sessionId,
          note: args.note as string | null,
          expectedNoteVersion: args.expectedNoteVersion as number,
        });
        const actionSummary = !result.changed
          ? `Session ${result.sessionId} note unchanged (version ${String(result.noteVersion)}).`
          : result.note === null
            ? `Cleared note for session ${result.sessionId} (version ${String(result.noteVersion)}).`
            : `Updated note for session ${result.sessionId} (version ${String(result.noteVersion)}).`;
        return okResult(actionSummary, { ...result });
      }
      case "session_note_history": {
        if (!backend.sessionNoteHistory) {
          throw new HostError(
            "Session note history is not available on this MCP backend.",
            1,
            "UNSUPPORTED_OPERATION",
            "session",
          );
        }
        const sessionId = strArg(args, "sessionId", true);
        const result = await backend.sessionNoteHistory({
          sessionId,
          ...(args.limit !== undefined ? { limit: args.limit as number } : {}),
          ...(args.order !== undefined
            ? { order: args.order as SessionNoteHistoryOrder }
            : {}),
          ...(args.beforeSeq !== undefined
            ? { beforeSeq: args.beforeSeq as number }
            : {}),
          ...(args.afterSeq !== undefined
            ? { afterSeq: args.afterSeq as number }
            : {}),
        });
        return okResult(
          `Session ${result.sessionId} note history: ${String(result.events.length)} of ${String(result.totalEvents)} event(s) (version ${String(result.noteVersion)}).`,
          { ...result },
        );
      }
      case "session_call": {
        const sessionId = strArg(args, "sessionId", true);
        const tool = strArg(args, "tool", true);
        const toolArgs = recordArg(args, "arguments");
        const called = await registry.callTool(sessionId, tool, toolArgs, {
          ...(viewportId !== undefined ? { viewportId } : {}),
          caller: "model",
        });
        const downstream = called.result;
        if (
          downstream._meta &&
          ["io.ipab/session-call", "io.ipab/session-view"].some((key) =>
            Object.hasOwn(downstream._meta!, key),
          )
        ) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            "Reserved result session routing metadata is already present.",
          );
        }
        return {
          ...downstream,
          _meta: {
            ...downstream._meta,
            "io.ipab/session-call": { version: 1, sessionId, tool },
          },
        };
      }
      case "session_view": {
        const sessionId = strArg(args, "sessionId", true);
        const viewUri = strArg(args, "viewUri");
        const viewed = await registry.viewSession(
          sessionId,
          viewUri,
          viewportId,
        );
        const frameUrl =
          viewed.frameUrl ??
          registry.resolveViewFrameUrl(
            viewed.sessionId,
            viewed.viewUri ?? undefined,
          );
        return okResult(
          viewed.summary,
          {
            sessionId: viewed.sessionId,
            mode: viewed.mode,
            status: viewed.status,
            webUrl: viewed.webUrl,
            viewUri: viewed.viewUri,
            ...(frameUrl ? { frameUrl } : {}),
            summary: viewed.summary,
          },
          true,
        );
      }
      case "session_close": {
        const sessionId = strArg(args, "sessionId", true);
        const save = boolArg(args, "save");
        if (save === true) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'The "save: true" option on session_close is no longer supported; call the application\'s own save tool before closing, or omit "save" for graceful shutdown negotiation.',
            { sessionId },
            2,
          );
        }
        const publishTarget = strArg(args, "publishTarget");
        const closed = await registry.requestGracefulShutdown(sessionId, {
          reason: "user_close",
          ...(publishTarget !== undefined ? { publishTarget } : {}),
        });
        const neg = closed.negotiation;
        if (neg.outcome === "rejected") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Session ${closed.sessionId} rejected graceful shutdown: ${neg.appReason ?? "Application declined to close."} (session remains running; use session_kill to force terminate).`,
              },
            ],
            structuredContent: {
              sessionId: closed.sessionId,
              status: closed.status,
              outcome: "rejected",
              appReason: neg.appReason,
              appCode: neg.appCode,
              canForceKill: true,
              negotiation: neg,
            },
          };
        }
        if (neg.outcome === "timed_out") {
          const projection = describeShutdownTimeoutPhase(neg.timeoutPhase);
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: projection.mcpText(closed.sessionId),
              },
            ],
            structuredContent: {
              sessionId: closed.sessionId,
              status: closed.status,
              outcome: "timed_out",
              timeoutPhase: neg.timeoutPhase,
              appReason: neg.appReason,
              appCode: neg.appCode,
              canForceKill: projection.canForceKill,
              negotiation: neg,
            },
          };
        }
        if (neg.outcome === "exited_abnormally") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Session ${closed.sessionId} exited abnormally during shutdown (code=${String(neg.exitCode)}, signal=${String(neg.signal)}).`,
              },
            ],
            structuredContent: {
              sessionId: closed.sessionId,
              status: closed.status,
              outcome: "exited_abnormally",
              exitCode: neg.exitCode,
              signal: neg.signal,
              negotiation: neg,
            },
          };
        }
        const displayOutputCid = visibleOutputCid(closed.outputCid);
        const reasonSuffix = neg.appReason ? ` — ${neg.appReason}` : "";
        return okResult(
          displayOutputCid
            ? `Closed session ${closed.sessionId} (outputCid=${displayOutputCid})${reasonSuffix}.`
            : `Closed session ${closed.sessionId}${reasonSuffix}.`,
          {
            sessionId: closed.sessionId,
            status: closed.status,
            saved: closed.saved,
            outputCid: closed.outputCid,
            outcome: "exited_gracefully",
            negotiation: neg,
            ...(closed.published !== undefined
              ? { published: closed.published }
              : {}),
          },
        );
      }
      case "session_kill": {
        const sessionId = strArg(args, "sessionId", true);
        const killed = await registry.killSession(sessionId);
        return okResult(
          killed.status === "uncertain"
            ? `Sent force kill to session ${killed.sessionId}, but process exit could not be confirmed (status=uncertain).`
            : killed.killed
              ? `Killed session ${killed.sessionId} (status=${killed.status}).`
              : `Session ${killed.sessionId} was already terminated (status=${killed.status}).`,
          {
            sessionId: killed.sessionId,
            status: killed.status,
            pid: killed.pid,
            killed: killed.killed,
            processExited: killed.processExited,
            reason: killed.reason,
          },
        );
      }
      case "session_retention_set": {
        assertAllowedArgs(args, ["sessionId", "reason", "ttlSeconds"]);
        const sessionId = strArg(args, "sessionId", true);
        if (!Object.hasOwn(args, "reason")) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "reason" is required (non-empty string or null).',
            { field: "reason" },
            2,
          );
        }
        const rawReason = args.reason;
        if (rawReason === null) {
          const released = registry.releaseSessionRetention(sessionId, {
            owner: "operator",
          });
          return okResult(
            released.released
              ? `Released background retention for session ${released.sessionId} (tier=${String(released.lifecycleTier ?? "none")}).`
              : `Session ${released.sessionId} had no active background retention (tier=${String(released.lifecycleTier ?? "none")}).`,
            {
              sessionId: released.sessionId,
              retention: null,
              released: released.released,
              lifecycleTier: released.lifecycleTier,
            },
          );
        }
        if (typeof rawReason !== "string") {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameter "reason" must be a non-empty string or null.',
            { field: "reason" },
            2,
          );
        }
        let ttlSeconds: number | undefined;
        if (args.ttlSeconds !== undefined) {
          if (
            typeof args.ttlSeconds !== "number" ||
            !Number.isSafeInteger(args.ttlSeconds) ||
            args.ttlSeconds < 1
          ) {
            throw new SessionRegistryError(
              "VALIDATION_ERROR",
              'Parameter "ttlSeconds" must be a positive integer.',
              { field: "ttlSeconds" },
              2,
            );
          }
          ttlSeconds = args.ttlSeconds;
        }
        const retained = registry.setSessionRetention(sessionId, {
          reason: rawReason,
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          owner: "operator",
        });
        return okResult(
          `Retained session ${retained.sessionId} until ${retained.retention.expiresAt} (tier=${String(retained.lifecycleTier ?? "none")}, reason=${retained.retention.reason}).`,
          {
            sessionId: retained.sessionId,
            retention: retained.retention,
            lifecycleTier: retained.lifecycleTier,
          },
        );
      }
      case "session_ui_fetch": {
        const sessionId = strArg(args, "sessionId", true);
        const viewUri = strArg(args, "viewUri");
        const fetched = await registry.fetchViewHtml(
          sessionId,
          viewUri,
          viewportId,
        );
        const frameUrl =
          fetched.frameUrl ??
          registry.resolveViewFrameUrl(fetched.sessionId, fetched.viewUri);
        return {
          content: [{ type: "text", text: fetched.html }],
          structuredContent: {
            sessionId: fetched.sessionId,
            viewUri: fetched.viewUri,
            webUrl: fetched.webUrl,
            ...(frameUrl ? { frameUrl } : {}),
            mimeType: fetched.mimeType,
            html: fetched.html,
            ...(fetched.meta !== undefined ? { meta: fetched.meta } : {}),
          },
          ...(fetched.meta !== undefined ? { _meta: fetched.meta } : {}),
        };
      }
      case "session_ui_call": {
        const sessionId = strArg(args, "sessionId", true);
        const tool = strArg(args, "tool", true);
        const toolArgs = recordArg(args, "arguments");
        const called = await registry.callTool(sessionId, tool, toolArgs, {
          ...(viewportId !== undefined ? { viewportId } : {}),
          caller: "app",
        });
        const downstream = called.result;
        return downstream;
      }
      case "session_ui_read_resource": {
        const sessionId = strArg(args, "sessionId", true);
        const uri = strArg(args, "uri", true);
        const resource = await registry.readSessionResource(
          sessionId,
          uri,
          viewportId,
        );
        return {
          content: [
            {
              type: "text",
              text: `Read resource ${uri} from session ${sessionId}.`,
            },
          ],
          structuredContent: {
            sessionId,
            uri,
            contents: resource.contents,
            ...(resource._meta !== undefined ? { _meta: resource._meta } : {}),
          },
          ...(resource._meta !== undefined ? { _meta: resource._meta } : {}),
        };
      }
      case "session_ui_wait": {
        const sessionId = strArg(args, "sessionId", true);
        const afterSeq = numArg(args, "afterSeq") ?? 0;
        const rawTimeout = numArg(args, "timeoutMs");
        const timeoutMs =
          rawTimeout === undefined
            ? 15_000
            : Math.max(0, Math.min(25_000, Math.floor(rawTimeout)));
        const waited = await registry.waitForSessionEvent(
          sessionId,
          afterSeq,
          timeoutMs,
          signal,
        );
        const ev = waited.event;
        return okResult(
          `Session ${ev.sessionId} state seq=${String(ev.eventSeq)} status=${ev.status}${waited.changed ? " (updated)" : " (unchanged)"}.`,
          {
            sessionId: ev.sessionId,
            eventSeq: ev.eventSeq,
            changed: waited.changed,
            status: ev.status,
            revision: ev.revision,
            targetBaseCid: ev.targetBaseCid,
            saved: ev.saved,
            outputCid: ev.outputCid,
            error: ev.error,
            updatedAt: ev.updatedAt,
          },
        );
      }

      // ---- 4. Profile ----
      case "profile_get": {
        const data = await backend.profileGet();
        return okResult(
          `Identity ${displayVal(data.identityId)} (${displayVal(data.name, "unnamed")}).`,
          data,
        );
      }
      case "profile_update": {
        const profileName = strArg(args, "name");
        const description = strArg(args, "description");
        const data = await backend.profileUpdate({
          ...(profileName !== undefined ? { name: profileName } : {}),
          ...(description !== undefined ? { description } : {}),
        });
        return okResult(
          `Updated profile for ${displayVal(data.identityId)}.`,
          data,
        );
      }
      case "config_get": {
        const key = strArg(args, "key");
        const data = await backend.configGet(key !== undefined ? { key } : {});
        const items = Array.isArray(data.items) ? data.items : [];
        return okResult(
          `Returned ${items.length} configuration item(s).`,
          data,
        );
      }
      case "daemon_status": {
        const counts = registry.counts();
        const getPressureSnapshot = (
          registry as Partial<Pick<SessionRegistry, "getPressureSnapshot">>
        ).getPressureSnapshot;
        const pressure =
          typeof getPressureSnapshot === "function"
            ? await getPressureSnapshot.call(registry, { sampleMemory: false })
            : null;
        const payload: Record<string, unknown> = {
          pid: process.pid,
          stateDir: backend.stateDir,
          startedAt: backend.startedAt,
          activeSessions: counts.activeSessions,
          detachedSessions: counts.detachedSessions,
          crashedSessions: counts.crashedSessions,
          disconnectedSessions: counts.disconnectedSessions,
          interruptedSessions: counts.interruptedSessions,
          sessionStatusVersion: 2,
          activeViewports: this.viewports.size,
          ...(pressure
            ? {
                maxSessions: pressure.maxSessions,
                activeSlots: pressure.activeSlots,
                normalActiveSlots: pressure.normalActiveSlots,
                managementSlotInUse: pressure.consoleReservedActive,
                tierCounts: pressure.tierCounts,
                memoryPressure: pressure.memoryPressure,
                recentReclaimsCount: pressure.recentReclaims.length,
                recentReclaims: pressure.recentReclaims,
              }
            : {}),
        };
        return okResult(
          pressure
            ? `Daemon pid=${process.pid}, activeSessions=${counts.activeSessions}, detachedSessions=${counts.detachedSessions}, activeSlots=${pressure.activeSlots}/${pressure.maxSessions}, memoryPressure=${pressure.memoryPressure.state}, activeViewports=${this.viewports.size}.`
            : `Daemon pid=${process.pid}, activeSessions=${counts.activeSessions}, detachedSessions=${counts.detachedSessions}, activeViewports=${this.viewports.size}.`,
          payload,
        );
      }

      // ---- 5. Apps & Bindings ----
      case "app_list": {
        assertAllowedArgs(args, ["swarm", "query"]);
        const swarm = strArg(args, "swarm");
        const query = strArg(args, "query");
        const data = await backend.appList({
          ...(swarm !== undefined ? { swarm } : {}),
          ...(query !== undefined ? { query } : {}),
        });
        const apps = Array.isArray(data.apps) ? data.apps : [];
        return okResult(`Found ${apps.length} registered App(s).`, data);
      }
      case "app_inspect": {
        assertAllowedArgs(args, ["app", "swarm"]);
        const app = strArg(args, "app", true);
        const swarm = strArg(args, "swarm");
        const data = await backend.appInspect({
          app,
          ...(swarm !== undefined ? { swarm } : {}),
        });
        const appRecord = isRecord(data.app) ? data.app : {};
        return okResult(
          `Inspected App "${displayVal(appRecord.name, app)}" (${displayVal(appRecord.cid)}).`,
          data,
        );
      }
      case "app_set": {
        assertAllowedArgs(args, [
          "name",
          "appRef",
          "swarm",
          "replace",
          "expectedCid",
        ]);
        const appName = strArg(args, "name", true);
        const appRef = strArg(args, "appRef", true);
        const swarm = strArg(args, "swarm");
        const replace = boolArg(args, "replace");
        const expectedCid = strArg(args, "expectedCid");
        const data = await backend.appSet({
          name: appName,
          appRef,
          ...(swarm !== undefined ? { swarm } : {}),
          ...(replace !== undefined ? { replace } : {}),
          ...(expectedCid !== undefined ? { expectedCid } : {}),
        });
        return okResult(
          `App "${appName}" set to ${displayVal(data.cid)} at ${displayVal(data.path)} (updated=${displayVal(data.updated, "true")}).`,
          data,
        );
      }
      case "app_rm": {
        assertAllowedArgs(args, ["name", "swarm", "expectedCid"]);
        const appName = strArg(args, "name", true);
        const swarm = strArg(args, "swarm");
        const expectedCid = strArg(args, "expectedCid");
        const data = await backend.appRm({
          name: appName,
          ...(swarm !== undefined ? { swarm } : {}),
          ...(expectedCid !== undefined ? { expectedCid } : {}),
        });
        const warnSuffix =
          typeof data.warning === "string" && data.warning.length > 0
            ? ` Warning: ${data.warning}`
            : "";
        return okResult(
          `Removed App "${appName}" (${displayVal(data.removedCid)}).${warnSuffix}`,
          data,
        );
      }
      case "binding_list": {
        assertAllowedArgs(args, ["swarm", "query", "onlyBound"]);
        const swarm = strArg(args, "swarm");
        const query = strArg(args, "query");
        const onlyBound = boolArg(args, "onlyBound");
        const data = await backend.bindingList({
          ...(swarm !== undefined ? { swarm } : {}),
          ...(query !== undefined ? { query } : {}),
          ...(onlyBound !== undefined ? { onlyBound } : {}),
        });
        const items = Array.isArray(data.items) ? data.items : [];
        return okResult(`Found ${items.length} Bundle Type(s).`, data);
      }
      case "binding_inspect": {
        assertAllowedArgs(args, ["schemaCid", "target", "swarm"]);
        const schemaCid = strArg(args, "schemaCid");
        const target = strArg(args, "target");
        const swarm = strArg(args, "swarm");
        if (schemaCid !== undefined && target !== undefined) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Parameters "schemaCid" and "target" are mutually exclusive.',
            {},
            2,
          );
        }
        if (schemaCid === undefined && target === undefined) {
          throw new SessionRegistryError(
            "VALIDATION_ERROR",
            'Either "schemaCid" or "target" is required for binding_inspect.',
            {},
            2,
          );
        }
        const data = await backend.bindingInspect({
          ...(schemaCid !== undefined ? { schemaCid } : {}),
          ...(target !== undefined ? { target } : {}),
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(
          `Inspected Schema ${displayVal(data.schemaCid)} (${displayVal(data.schemaTitle, displayVal(data.contentType, "unknown"))}).`,
          data,
        );
      }
      case "binding_resolve": {
        assertAllowedArgs(args, ["target", "schemaCid", "swarm"]);
        const target = strArg(args, "target");
        const schemaCid = strArg(args, "schemaCid");
        const swarm = strArg(args, "swarm");
        const data = await backend.bindingResolve({
          ...(target !== undefined ? { target } : {}),
          ...(schemaCid !== undefined ? { schemaCid } : {}),
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(
          `Resolved App ${displayVal(data.appName, displayVal(data.appCid, "none"))} (${displayVal(data.appCid, "none")}) for schema ${displayVal(data.schemaCid)}.`,
          data,
        );
      }
      case "binding_set": {
        assertAllowedArgs(args, ["schemaCid", "appRef", "swarm"]);
        const schemaCid = strArg(args, "schemaCid", true);
        const appRef = strArg(args, "appRef", true);
        const swarm = strArg(args, "swarm");
        const data = await backend.bindingSet({
          schemaCid,
          appRef,
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(
          `Binding set for schema ${schemaCid} -> ${displayVal(data.appCid, appRef)}.`,
          data,
        );
      }
      case "binding_rm": {
        assertAllowedArgs(args, ["schemaCid", "swarm"]);
        const schemaCid = strArg(args, "schemaCid", true);
        const swarm = strArg(args, "swarm");
        const data = await backend.bindingRm({
          schemaCid,
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(`Binding removed for schema ${schemaCid}.`, data);
      }

      // ---- 6. Templates ----
      case "template_list": {
        const swarm = strArg(args, "swarm");
        const data = await backend.templateList(
          swarm !== undefined ? { swarm } : {},
        );
        const templates = Array.isArray(data.templates) ? data.templates : [];
        return okResult(`Found ${templates.length} template(s).`, data);
      }
      case "template_inspect": {
        const template = strArg(args, "template", true);
        const swarm = strArg(args, "swarm");
        const data = await backend.templateInspect({
          template,
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(
          `Inspected template "${displayVal(data.name, template)}" (${displayVal(data.cid)}).`,
          data,
        );
      }
      case "template_set": {
        assertAllowedArgs(args, ["name", "cid", "swarm"]);
        const tplName = strArg(args, "name", true);
        const cid = strArg(args, "cid", true);
        const swarm = strArg(args, "swarm");
        const data = await backend.templateSet({
          name: tplName,
          cid,
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(`Template "${tplName}" set completed.`, data);
      }
      case "template_rm": {
        assertAllowedArgs(args, ["name", "swarm", "expectedCid"]);
        const tplName = strArg(args, "name", true);
        const swarm = strArg(args, "swarm");
        const expectedCid = strArg(args, "expectedCid");
        const data = await backend.templateRm({
          name: tplName,
          ...(swarm !== undefined ? { swarm } : {}),
          ...(expectedCid !== undefined ? { expectedCid } : {}),
        });
        return okResult(`Template "${tplName}" removed.`, data);
      }

      // ---- 7. Skills ----
      case "skill_list": {
        const swarm = strArg(args, "swarm");
        const schemaCid = strArg(args, "schemaCid");
        const data = await backend.skillList({
          ...(swarm !== undefined ? { swarm } : {}),
          ...(schemaCid !== undefined ? { schemaCid } : {}),
        });
        const skills = Array.isArray(data.skills) ? data.skills : [];
        return okResult(`Found ${skills.length} skill(s).`, data);
      }
      case "skill_get": {
        const skill = strArg(args, "skill", true);
        const swarm = strArg(args, "swarm");
        const data = await backend.skillGet({
          skill,
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(
          `Loaded skill "${displayVal(data.name, skill)}" (${displayVal(data.cid)}).`,
          data,
        );
      }
      case "skill_set": {
        assertAllowedArgs(args, ["name", "cid", "schemaCid", "swarm"]);
        const skillName = strArg(args, "name", true);
        const cid = strArg(args, "cid", true);
        const schemaCid = strArg(args, "schemaCid");
        const swarm = strArg(args, "swarm");
        const data = await backend.skillSet({
          name: skillName,
          cid,
          ...(schemaCid !== undefined ? { schemaCid } : {}),
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(`Skill "${skillName}" set completed.`, data);
      }
      case "skill_rm": {
        assertAllowedArgs(args, ["name", "schemaCid", "swarm"]);
        const skillName = strArg(args, "name", true);
        const schemaCid = strArg(args, "schemaCid");
        const swarm = strArg(args, "swarm");
        const data = await backend.skillRm({
          name: skillName,
          ...(schemaCid !== undefined ? { schemaCid } : {}),
          ...(swarm !== undefined ? { swarm } : {}),
        });
        return okResult(`Skill "${skillName}" removed.`, data);
      }
      case "skill_sync": {
        const swarm = strArg(args, "swarm");
        const data = await backend.skillSync(
          swarm !== undefined ? { swarm } : {},
        );
        const synced = Array.isArray(data.synced) ? data.synced : [];
        return okResult(`Synced ${synced.length} skill(s).`, data);
      }

      default:
        throw new SessionRegistryError(
          "TOOL_NOT_FOUND",
          `Unknown IPAB MCP tool: "${name}".`,
          { tool: name },
        );
    }
  }

  async handleHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    const requestId = extractRequestId(request.headers) ?? randomUUID();
    if (!response.headersSent) {
      response.setHeader(REQUEST_ID_HEADER, requestId);
    }
    const method = (request.method ?? "GET").toUpperCase();
    const runTraced = <T>(
      operation: string,
      fn: () => Promise<T>,
    ): Promise<T> =>
      this.telemetry
        ? this.telemetry.runWithContext(
            { source: "mcp", operation, requestId },
            fn,
          )
        : fn();
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      response
        .writeHead(405, {
          allow: "GET, POST, DELETE",
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method Not Allowed: /mcp supports GET, POST, DELETE.",
            },
            id: null,
          }),
        );
      return true;
    }

    const rawSessionHeader = request.headers["mcp-session-id"];
    const mcpSessionId =
      typeof rawSessionHeader === "string" && rawSessionHeader.trim().length > 0
        ? rawSessionHeader.trim()
        : undefined;

    if (mcpSessionId) {
      const viewport = this.viewports.get(mcpSessionId);
      if (!viewport) {
        response
          .writeHead(404, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          })
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32001,
                message: `Unknown or expired MCP session: ${mcpSessionId}`,
              },
              id: null,
            }),
          );
        return true;
      }

      viewport.lastActivityAt = Date.now();

      if (method === "POST") {
        let parsedBody: unknown;
        try {
          parsedBody = await readMcpJsonBody(request, this.maxBodyBytes);
        } catch (cause) {
          const status =
            cause instanceof HostError && cause.code === "PAYLOAD_TOO_LARGE"
              ? 413
              : 400;
          response
            .writeHead(status, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            })
            .end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32700,
                  message:
                    cause instanceof Error ? cause.message : String(cause),
                },
                id: null,
              }),
            );
          return true;
        }
        await runTraced("POST /mcp", () =>
          viewport.transport.handleRequest(request, response, parsedBody),
        );
        viewport.lastActivityAt = Date.now();
        return true;
      }

      if (method === "GET") {
        viewport.activeStreams += 1;
        let released = false;
        const releaseStream = () => {
          if (released) return;
          released = true;
          viewport.activeStreams = Math.max(0, viewport.activeStreams - 1);
          viewport.lastActivityAt = Date.now();
        };
        response.once("close", releaseStream);
        response.once("finish", releaseStream);
        response.once("error", releaseStream);
        request.once("close", releaseStream);
        try {
          await viewport.transport.handleRequest(request, response);
        } finally {
          if (
            response.writableEnded ||
            response.destroyed ||
            response.socket?.destroyed
          ) {
            releaseStream();
          }
        }
        return true;
      }

      await runTraced(`${method} /mcp`, () =>
        viewport.transport.handleRequest(request, response),
      );
      return true;
    }

    // No Mcp-Session-Id header: only POST initialize is allowed
    if (method !== "POST") {
      response
        .writeHead(400, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Bad Request: missing Mcp-Session-Id header.",
            },
            id: null,
          }),
        );
      return true;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readMcpJsonBody(request, this.maxBodyBytes);
    } catch (cause) {
      const status =
        cause instanceof HostError && cause.code === "PAYLOAD_TOO_LARGE"
          ? 413
          : 400;
      response
        .writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32700,
              message: cause instanceof Error ? cause.message : String(cause),
            },
            id: null,
          }),
        );
      return true;
    }

    if (!isInitializeMessage(parsedBody)) {
      response
        .writeHead(400, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message:
                "Bad Request: expected an initialize request or valid Mcp-Session-Id header.",
            },
            id: null,
          }),
        );
      return true;
    }

    if (this.viewports.size >= this.maxViewports) {
      await this.sweepIdleViewports();
    }
    if (this.viewports.size >= this.maxViewports) {
      response
        .writeHead(429, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: `Too many active MCP viewports (max ${this.maxViewports}). Close unused MCP clients and retry.`,
            },
            id: null,
          }),
        );
      return true;
    }

    let assignedSessionId: string | undefined;
    let cleanedUp = false;
    const cleanupViewport = (sid: string | undefined) => {
      if (cleanedUp || !sid) return;
      cleanedUp = true;
      this.viewports.delete(sid);
      if (this.viewports.size === 0) {
        this.stopSweepTimer();
      }
      void this.backend.sessionRegistry.onViewportDisconnected(sid);
    };

    const server = this.createProtocolServer(() => assignedSessionId);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: this.enableJsonResponse,
      onsessioninitialized: (sid) => {
        assignedSessionId = sid;
        const now = Date.now();
        this.viewports.set(sid, {
          mcpSessionId: sid,
          server,
          transport,
          createdAt: new Date(now).toISOString(),
          lastActivityAt: now,
          activeStreams: 0,
          cleanup: () => {
            cleanupViewport(sid);
          },
        });
        this.ensureSweepTimer();
      },
      onsessionclosed: (sid) => {
        cleanupViewport(sid);
      },
    });

    transport.onclose = () => {
      cleanupViewport(assignedSessionId);
    };

    await server.connect(transport);
    await runTraced("POST /mcp#initialize", () =>
      transport.handleRequest(request, response, parsedBody),
    );
    return true;
  }

  async close(): Promise<void> {
    this.stopSweepTimer();
    const active = [...this.viewports.values()];
    this.viewports.clear();
    await Promise.allSettled(
      active.map(async (vp) => {
        await vp.transport.close().catch(() => {});
        await vp.server.close().catch(() => {});
      }),
    );
  }
}

export function createDaemonMcpHandler(
  mcpServer: DaemonMcpServer,
): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  return (request, response) => mcpServer.handleHttpRequest(request, response);
}
