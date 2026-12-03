import { createHash } from "node:crypto";
import {
  invariant,
  isNonEmptyString,
  isRecord,
  jcs,
  language,
  safeRelative,
  text,
  validIdeaId,
} from "./domain.js";
import {
  STAGE_IDS,
  isStageId,
  type AcceptanceMode,
  type AcceptancePolicy,
  type Files,
  type Modes,
  type StageId,
  type TreeRevisions,
} from "./types.js";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Encode CIDv1 (raw codec 0x55, sha2-256 0x12) as multibase base32 lowercase. */
function computeRawCidV1(bytes: Uint8Array): string {
  const hash = createHash("sha256").update(bytes).digest();
  const cidBytes = new Uint8Array(4 + hash.byteLength);
  cidBytes[0] = 0x01; // CIDv1
  cidBytes[1] = 0x55; // raw
  cidBytes[2] = 0x12; // sha2-256
  cidBytes[3] = 0x20; // 32 bytes
  cidBytes.set(hash, 4);

  let bits = 0;
  let value = 0;
  let output = "b";
  for (const byte of cidBytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(value >>> bits) & 31] ?? "";
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31] ?? "";
  }
  return output;
}

const treePattern = "^(?:[a-f0-9]{40}|[a-f0-9]{64})$";
const treeRegex = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const aliasRegex = /^[a-z][a-z0-9-]{0,63}$/;

export const eventSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  anyOf: [
    {
      additionalProperties: false,
      properties: {
        at: { format: "date-time", type: "string" },
        eventSchemaCid: { minLength: 1, pattern: "\\S", type: "string" },
        idea: { minLength: 1, pattern: "\\S", type: "string" },
        language: { minLength: 1, pattern: "\\S", type: "string" },
        type: { const: "created", type: "string" },
      },
      required: ["at", "type", "idea", "eventSchemaCid"],
      type: "object",
    },
    {
      additionalProperties: false,
      properties: {
        at: { format: "date-time", type: "string" },
        object: {
          anyOf: STAGE_IDS.map((id) => ({ const: id, type: "string" })),
        },
        revision: { pattern: treePattern, type: "string" },
        type: { const: "submit", type: "string" },
        upstream: {
          anyOf: [{ type: "null" }, { pattern: treePattern, type: "string" }],
        },
      },
      required: ["at", "object", "revision", "upstream", "type"],
      type: "object",
    },
    {
      additionalProperties: false,
      properties: {
        at: { format: "date-time", type: "string" },
        authority: {
          anyOf: [
            { const: "user", type: "string" },
            { const: "delegate", type: "string" },
          ],
        },
        object: {
          anyOf: STAGE_IDS.map((id) => ({ const: id, type: "string" })),
        },
        revision: { pattern: treePattern, type: "string" },
        type: { const: "accept", type: "string" },
        upstream: {
          anyOf: [{ type: "null" }, { pattern: treePattern, type: "string" }],
        },
      },
      required: ["at", "object", "revision", "upstream", "type", "authority"],
      type: "object",
    },
    {
      additionalProperties: false,
      properties: {
        alias: {
          anyOf: [
            { type: "null" },
            { pattern: "^[a-z][a-z0-9-]{0,63}$", type: "string" },
          ],
        },
        at: { format: "date-time", type: "string" },
        type: { const: "setAlias", type: "string" },
      },
      required: ["at", "type", "alias"],
      type: "object",
    },
    {
      additionalProperties: false,
      properties: {
        at: { format: "date-time", type: "string" },
        language: {
          anyOf: [
            { type: "null" },
            { minLength: 1, pattern: "\\S", type: "string" },
          ],
        },
        type: { const: "setLanguage", type: "string" },
      },
      required: ["at", "type", "language"],
      type: "object",
    },
    {
      additionalProperties: false,
      properties: {
        at: { format: "date-time", type: "string" },
        reason: { minLength: 1, pattern: "\\S", type: "string" },
        type: { const: "abandon", type: "string" },
      },
      required: ["at", "type", "reason"],
      type: "object",
    },
    {
      additionalProperties: false,
      properties: {
        at: { format: "date-time", type: "string" },
        type: { const: "resume", type: "string" },
      },
      required: ["at", "type"],
      type: "object",
    },
  ],
} as const;

const schemaBytes = Buffer.from(jcs(eventSchema), "utf8");
export function eventSchemaBytes(): Uint8Array {
  return Uint8Array.from(schemaBytes);
}
export const eventSchemaCid = computeRawCidV1(schemaBytes);

export type FlatEvent =
  | {
      readonly at: string;
      readonly type: "created";
      readonly idea: string;
      readonly eventSchemaCid: string;
      readonly language?: string;
    }
  | {
      readonly at: string;
      readonly type: "submit";
      readonly object: StageId;
      readonly revision: string;
      readonly upstream: string | null;
    }
  | {
      readonly at: string;
      readonly type: "accept";
      readonly object: StageId;
      readonly revision: string;
      readonly upstream: string | null;
      readonly authority: "user" | "delegate";
    }
  | {
      readonly at: string;
      readonly type: "setAlias";
      readonly alias: string | null;
    }
  | {
      readonly at: string;
      readonly type: "setLanguage";
      readonly language: string | null;
    }
  | {
      readonly at: string;
      readonly type: "abandon";
      readonly reason: string;
    }
  | {
      readonly at: string;
      readonly type: "resume";
    };

export type TupleEvent = Extract<FlatEvent, { type: "submit" | "accept" }>;

export interface FlatIdea {
  readonly bootstrap: {
    readonly id: string;
    readonly createdAt: string;
    readonly eventSchemaCid: string;
  };
  readonly files: Files;
  readonly revisions: TreeRevisions;
  readonly events: readonly FlatEvent[];
  readonly eventSource: string;
}

function timestamp(at: unknown): at is string {
  if (typeof at !== "string") return false;
  const date = new Date(at);
  return Number.isFinite(date.getTime()) && date.toISOString() === at;
}

function hasExactKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!(key in record)) return false;
  }
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isFlatEvent(value: unknown): value is FlatEvent {
  if (
    !isRecord(value) ||
    !timestamp(value.at) ||
    typeof value.type !== "string"
  )
    return false;
  switch (value.type) {
    case "created":
      return (
        hasExactKeys(
          value,
          ["at", "type", "idea", "eventSchemaCid"],
          ["language"],
        ) &&
        isNonEmptyString(value.idea) &&
        isNonEmptyString(value.eventSchemaCid) &&
        (value.language === undefined || isNonEmptyString(value.language))
      );
    case "submit":
      return (
        hasExactKeys(value, ["at", "type", "object", "revision", "upstream"]) &&
        typeof value.object === "string" &&
        isStageId(value.object) &&
        typeof value.revision === "string" &&
        treeRegex.test(value.revision) &&
        (value.upstream === null ||
          (typeof value.upstream === "string" &&
            treeRegex.test(value.upstream)))
      );
    case "accept":
      return (
        hasExactKeys(value, [
          "at",
          "type",
          "object",
          "revision",
          "upstream",
          "authority",
        ]) &&
        typeof value.object === "string" &&
        isStageId(value.object) &&
        typeof value.revision === "string" &&
        treeRegex.test(value.revision) &&
        (value.upstream === null ||
          (typeof value.upstream === "string" &&
            treeRegex.test(value.upstream))) &&
        (value.authority === "user" || value.authority === "delegate")
      );
    case "setAlias":
      return (
        hasExactKeys(value, ["at", "type", "alias"]) &&
        (value.alias === null ||
          (typeof value.alias === "string" && aliasRegex.test(value.alias)))
      );
    case "setLanguage":
      return (
        hasExactKeys(value, ["at", "type", "language"]) &&
        (value.language === null || isNonEmptyString(value.language))
      );
    case "abandon":
      return (
        hasExactKeys(value, ["at", "type", "reason"]) &&
        isNonEmptyString(value.reason)
      );
    case "resume":
      return hasExactKeys(value, ["at", "type"]);
    default:
      return false;
  }
}

export function parseFlatEvents(source: string, id: string): FlatEvent[] {
  invariant(
    Buffer.byteLength(source) <= 1024 * 1024 &&
      source.endsWith("\n") &&
      !source.includes("\r"),
    "events",
    "events.jsonl must be bounded canonical UTF-8/LF with a final newline.",
  );
  const lines = source.slice(0, -1).split("\n");
  invariant(
    lines.length <= 4096,
    "capacity",
    "Event history exceeds 4096 rows.",
  );
  const firstLine = lines[0];
  invariant(
    firstLine !== undefined,
    "events",
    "events.jsonl must not be empty.",
  );
  const first: unknown = JSON.parse(firstLine);
  invariant(
    isRecord(first) &&
      first.type === "created" &&
      first.idea === id &&
      validIdeaId(id) &&
      timestamp(first.at) &&
      typeof first.eventSchemaCid === "string",
    "identity",
    "First row must declare created identity, time and eventSchemaCid.",
  );
  invariant(
    first.eventSchemaCid === eventSchemaCid,
    "schema-trust",
    "Unknown or untrusted event Schema CID; no fallback or implicit migration is allowed.",
  );
  invariant(
    id.startsWith(first.at.slice(0, 16).replaceAll(/[-T:]/g, "")),
    "identity",
    "Creation time must match the Idea ID's UTC minute.",
  );
  const events = lines.map((line) => {
    const event: unknown = JSON.parse(line);
    invariant(
      isFlatEvent(event) && jcs(event) === line,
      "events",
      "Event does not satisfy the immutable trusted Schema or canonical encoding.",
    );
    if (
      (event.type === "created" || event.type === "setLanguage") &&
      event.language !== undefined &&
      event.language !== null
    )
      language(event.language);
    return event;
  });
  invariant(
    events.slice(1).every((event) => event.type !== "created"),
    "events",
    "Creation must be first and unique.",
  );
  flatHistory(events);
  return events;
}

export function acceptanceModes(
  policy: AcceptancePolicy = {},
): Record<StageId, AcceptanceMode> {
  return Object.fromEntries(
    STAGE_IDS.map((id) => [
      id,
      policy[id] ??
        (id === "test-spec" || id === "implementation"
          ? "delegated"
          : "consensus"),
    ]),
  ) as Record<StageId, AcceptanceMode>;
}

interface Request {
  readonly event: Extract<FlatEvent, { type: "submit" }>;
  readonly predecessor?: Request;
  readonly accepted: Extract<FlatEvent, { type: "accept" }>[];
}

function sameTuple(a: TupleEvent, b: TupleEvent): boolean {
  return (
    a.object === b.object &&
    a.revision === b.revision &&
    a.upstream === b.upstream
  );
}

export function flatHistory(events: readonly FlatEvent[]) {
  const latest = new Map<StageId, Request>();
  let abandoned = false;
  const valid = (request: Request | undefined): boolean =>
    !!request &&
    latest.get(request.event.object) === request &&
    request.accepted.length > 0 &&
    (!request.predecessor || valid(request.predecessor));
  for (const event of events) {
    if (event.type === "abandon") {
      invariant(!abandoned, "events", "Idea is already abandoned.");
      abandoned = true;
    } else if (event.type === "resume") {
      invariant(abandoned, "events", "Resume requires abandonment.");
      abandoned = false;
    } else {
      invariant(
        !abandoned,
        "events",
        "Resume before recording lifecycle facts.",
      );
      if (event.type !== "submit" && event.type !== "accept") continue;
      const parent = STAGE_IDS[STAGE_IDS.indexOf(event.object) - 1];
      const previous = parent ? latest.get(parent) : undefined;
      invariant(
        parent
          ? valid(previous) && previous?.event.revision === event.upstream
          : event.upstream === null,
        "events",
        "Lifecycle fact requires the accepted current direct predecessor; root upstream is null.",
      );
      const request = latest.get(event.object);
      if (event.type === "submit") {
        if (
          request &&
          sameTuple(request.event, event) &&
          request.predecessor === previous
        )
          continue;
        latest.set(event.object, {
          event,
          accepted: [],
          ...(previous ? { predecessor: previous } : {}),
        });
      } else {
        invariant(
          request &&
            sameTuple(request.event, event) &&
            request.predecessor === previous,
          "events",
          "Acceptance must follow the latest submission with the same complete tuple.",
        );
        request.accepted.push(event);
      }
    }
  }
  return { latest, abandoned };
}

export function gitObject(
  kind: "blob" | "tree",
  bytes: Uint8Array,
  format: "sha1" | "sha256",
): string {
  return createHash(format)
    .update(`${kind} ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
}

/** Hash an ordinary directory tree, preserving Git modes and raw object IDs. */
export function directoryTree(
  files: Files,
  modes: Modes = new Map(),
  format: "sha1" | "sha256" = "sha1",
): string {
  const children = new Map<string, Map<string, Uint8Array>>();
  const entries: {
    name: string;
    mode: string;
    oid: string;
    directory: boolean;
  }[] = [];
  for (const [path, bytes] of files) {
    invariant(safeRelative(path), "path", "Unsafe directory path.");
    const slash = path.indexOf("/");
    if (slash < 0)
      entries.push({
        name: path,
        mode: modes.get(path) ?? "100644",
        oid: gitObject("blob", bytes, format),
        directory: false,
      });
    else {
      const name = path.slice(0, slash);
      let group = children.get(name);
      if (!group) {
        group = new Map();
        children.set(name, group);
      }
      group.set(path.slice(slash + 1), bytes);
    }
  }
  for (const [name, group] of children) {
    invariant(
      !entries.some((entry) => entry.name === name),
      "path",
      "A path cannot be both a file and a directory.",
    );
    const childModes = new Map(
      [...modes]
        .filter(([path]) => path.startsWith(name + "/"))
        .map(([path, mode]) => [path.slice(name.length + 1), mode]),
    );
    entries.push({
      name,
      mode: "40000",
      oid: directoryTree(group, childModes, format),
      directory: true,
    });
  }
  entries.sort((a, b) =>
    Buffer.compare(
      Buffer.from(a.name + (a.directory ? "/" : "")),
      Buffer.from(b.name + (b.directory ? "/" : "")),
    ),
  );
  return gitObject(
    "tree",
    Buffer.concat(
      entries.map(({ name, mode, oid }) =>
        Buffer.concat([
          Buffer.from(`${mode} ${name}\0`),
          Buffer.from(oid, "hex"),
        ]),
      ),
    ),
    format,
  );
}

export function flatIdea(
  files: Files,
  id: string,
  modes?: Modes,
  format?: "sha1" | "sha256",
): FlatIdea {
  invariant(
    [...files.keys()].every(
      (path) =>
        safeRelative(path) &&
        (path === "events.jsonl" ||
          STAGE_IDS.some((stageId) => path.startsWith(stageId + "/"))),
    ),
    "layout",
    "Flat Ideas contain events.jsonl and the seven checkpoint folders only.",
  );
  const bytes = files.get("events.jsonl");
  invariant(bytes, "layout", "Missing events.jsonl.");
  invariant(
    !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf),
    "events",
    "Canonical UTF-8 events cannot contain a BOM.",
  );
  const eventSource = text(bytes);
  const events = parseFlatEvents(eventSource, id);
  const created = events[0];
  invariant(created?.type === "created", "identity", "Missing creation.");
  const revisions = Object.fromEntries(
    STAGE_IDS.map((stageId) => {
      const prefix = stageId + "/";
      const group = new Map(
        [...files]
          .filter(([path]) => path.startsWith(prefix))
          .map(([path, fileBytes]) => [path.slice(prefix.length), fileBytes]),
      );
      invariant(
        group.size > 0,
        "layout",
        `Missing readable material folder: ${stageId}`,
      );
      const groupModes = new Map(
        [...(modes ?? [])]
          .filter(([path]) => path.startsWith(prefix))
          .map(([path, mode]) => [path.slice(prefix.length), mode]),
      );
      return [stageId, directoryTree(group, groupModes, format)];
    }),
  ) as TreeRevisions;
  return {
    bootstrap: {
      id,
      createdAt: created.at,
      eventSchemaCid: created.eventSchemaCid,
    },
    files,
    revisions,
    events,
    eventSource,
  };
}

export function flatFacts(
  current: FlatIdea,
  projectLanguage?: string,
  userLanguage?: string,
) {
  let override: string | undefined;
  let alias: string | null = null;
  for (const event of current.events) {
    if (event.type === "created") override = event.language;
    if (event.type === "setLanguage") override = event.language ?? undefined;
    if (event.type === "setAlias") alias = event.alias;
  }
  return {
    contentLanguage: override ?? projectLanguage ?? userLanguage ?? "en-US",
    alias,
    abandoned: flatHistory(current.events).abandoned,
    revisions: current.revisions,
  };
}

export interface FlatState extends ReturnType<typeof flatFacts> {
  readonly level: StageId | "completed" | "abandoned";
  readonly step?: "submit" | "accept" | "synchronization";
  readonly acceptanceModes: Record<StageId, AcceptanceMode>;
  readonly submitted: Partial<Record<StageId, TupleEvent>>;
  readonly accepted: Partial<
    Record<StageId, Extract<FlatEvent, { type: "accept" }>>
  >;
}

export function reduceFlat(
  current: FlatIdea,
  options: {
    primary?: FlatIdea;
    policy?: AcceptancePolicy;
    projectLanguage?: string;
    userLanguage?: string;
  } = {},
): FlatState {
  const facts = flatFacts(
    current,
    options.projectLanguage,
    options.userLanguage,
  );
  const history = flatHistory(current.events);
  const modes = acceptanceModes(options.policy);
  const submitted: Partial<Record<StageId, TupleEvent>> = {};
  const accepted: Partial<
    Record<StageId, Extract<FlatEvent, { type: "accept" }>>
  > = {};
  const state = { ...facts, acceptanceModes: modes, submitted, accepted };
  if (facts.abandoned) return { ...state, level: "abandoned" };
  for (const id of STAGE_IDS) {
    const request = history.latest.get(id);
    const parent = STAGE_IDS[STAGE_IDS.indexOf(id) - 1];
    const upstream = parent ? current.revisions[parent] : null;
    if (
      !request ||
      request.event.revision !== current.revisions[id] ||
      request.event.upstream !== upstream ||
      (parent && request.predecessor !== history.latest.get(parent))
    )
      return { ...state, level: id, step: "submit" };
    submitted[id] = request.event;
    let acceptance: Extract<FlatEvent, { type: "accept" }> | undefined;
    for (let index = request.accepted.length - 1; index >= 0; index -= 1) {
      const candidate = request.accepted[index];
      if (
        candidate &&
        (candidate.authority === "user" || modes[id] === "delegated")
      ) {
        acceptance = candidate;
        break;
      }
    }
    if (!acceptance) return { ...state, level: id, step: "accept" };
    accepted[id] = acceptance;
    const primary = options.primary;
    if (
      !primary ||
      primary.revisions[id] !== current.revisions[id] ||
      !primary.events.some((event) => jcs(event) === jcs(request.event)) ||
      !primary.events.some((event) => jcs(event) === jcs(acceptance))
    )
      return { ...state, level: id, step: "synchronization" };
  }
  return { ...state, level: "completed" };
}
