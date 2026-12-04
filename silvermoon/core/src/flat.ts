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
export function computeRawCidV1(bytes: Uint8Array): string {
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

export type EventSchemaVersion = "v1" | "v2";

export const eventSchemaV1 = {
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

export const eventSchemaV2 = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  anyOf: [
    ...eventSchemaV1.anyOf,
    {
      additionalProperties: false,
      properties: {
        at: { format: "date-time", type: "string" },
        mode: {
          anyOf: [
            { type: "null" },
            { const: "consensus", type: "string" },
            { const: "delegated", type: "string" },
          ],
        },
        object: {
          anyOf: STAGE_IDS.map((id) => ({ const: id, type: "string" })),
        },
        type: { const: "setCheckpointAcceptance", type: "string" },
      },
      required: ["at", "mode", "object", "type"],
      type: "object",
    },
    {
      additionalProperties: false,
      properties: {
        at: { format: "date-time", type: "string" },
        eventSchemaCid: { minLength: 1, pattern: "\\S", type: "string" },
        fromEventSchemaCid: { minLength: 1, pattern: "\\S", type: "string" },
        type: { const: "upgradeEventSchema", type: "string" },
      },
      required: ["at", "eventSchemaCid", "fromEventSchemaCid", "type"],
      type: "object",
    },
  ],
} as const;

export const eventSchema = eventSchemaV2;

const schemaV1Bytes = Buffer.from(jcs(eventSchemaV1), "utf8");
const schemaV2Bytes = Buffer.from(jcs(eventSchemaV2), "utf8");

export const legacyEventSchemaCid = computeRawCidV1(schemaV1Bytes);

export function eventSchemaBytes(): Uint8Array {
  return Uint8Array.from(schemaV2Bytes);
}
export const eventSchemaCid = computeRawCidV1(schemaV2Bytes);

export interface TrustedEventSchema {
  readonly version: EventSchemaVersion;
  readonly cid: string;
  readonly bytes: Uint8Array;
  readonly localName: string;
}

export const TRUSTED_EVENT_SCHEMA_LIST: readonly TrustedEventSchema[] =
  Object.freeze([
    Object.freeze({
      version: "v1" as const,
      cid: legacyEventSchemaCid,
      bytes: schemaV1Bytes,
      localName: ".silvermoon/schemas/events/v1",
    }),
    Object.freeze({
      version: "v2" as const,
      cid: eventSchemaCid,
      bytes: schemaV2Bytes,
      localName: ".silvermoon/schemas/events/v2",
    }),
  ]);

export function trustedEventSchemas(): readonly TrustedEventSchema[] {
  return TRUSTED_EVENT_SCHEMA_LIST.map((entry) => ({
    ...entry,
    bytes: Uint8Array.from(entry.bytes),
  }));
}

export const TRUSTED_EVENT_SCHEMAS: ReadonlyMap<string, EventSchemaVersion> =
  new Map(TRUSTED_EVENT_SCHEMA_LIST.map((entry) => [entry.cid, entry.version]));

export const ALLOWED_SCHEMA_UPGRADES: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([[legacyEventSchemaCid, new Set([eventSchemaCid])]]);

export type SetCheckpointAcceptanceEvent = {
  readonly at: string;
  readonly type: "setCheckpointAcceptance";
  readonly object: StageId;
  readonly mode: AcceptanceMode | null;
};

export type UpgradeEventSchemaEvent = {
  readonly at: string;
  readonly type: "upgradeEventSchema";
  readonly eventSchemaCid: string;
  readonly fromEventSchemaCid: string;
};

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
    }
  | SetCheckpointAcceptanceEvent
  | UpgradeEventSchemaEvent;

export type TupleEvent = Extract<FlatEvent, { type: "submit" | "accept" }>;

export interface FlatIdea {
  readonly bootstrap: {
    readonly id: string;
    readonly createdAt: string;
    readonly eventSchemaCid: string;
  };
  readonly activeEventSchemaCid: string;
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

function isV1FlatEvent(value: unknown): value is FlatEvent {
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

function isSetCheckpointAcceptanceEvent(
  value: unknown,
): value is SetCheckpointAcceptanceEvent {
  if (
    !isRecord(value) ||
    !timestamp(value.at) ||
    value.type !== "setCheckpointAcceptance"
  )
    return false;
  return (
    hasExactKeys(value, ["at", "type", "object", "mode"]) &&
    typeof value.object === "string" &&
    isStageId(value.object) &&
    (value.mode === null ||
      value.mode === "consensus" ||
      value.mode === "delegated")
  );
}

function isUpgradeEventSchemaEvent(
  value: unknown,
): value is UpgradeEventSchemaEvent {
  if (
    !isRecord(value) ||
    !timestamp(value.at) ||
    value.type !== "upgradeEventSchema"
  )
    return false;
  return (
    hasExactKeys(value, [
      "at",
      "type",
      "eventSchemaCid",
      "fromEventSchemaCid",
    ]) &&
    isNonEmptyString(value.eventSchemaCid) &&
    isNonEmptyString(value.fromEventSchemaCid)
  );
}

function isV2FlatEvent(value: unknown): value is FlatEvent {
  return (
    isV1FlatEvent(value) ||
    isSetCheckpointAcceptanceEvent(value) ||
    isUpgradeEventSchemaEvent(value)
  );
}

function isFlatEventForVersion(
  version: EventSchemaVersion,
  value: unknown,
): value is FlatEvent {
  return version === "v1" ? isV1FlatEvent(value) : isV2FlatEvent(value);
}

export function parseFlatEvents(source: string, id: string): FlatEvent[] {
  invariant(
    Buffer.byteLength(source) <= 1024 * 1024 &&
      source.endsWith("\n") &&
      !source.includes("\r") &&
      !source.startsWith("\uFEFF"),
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
  const initialSchemaCid = first.eventSchemaCid;
  const initialVersion = TRUSTED_EVENT_SCHEMAS.get(initialSchemaCid);
  invariant(
    initialVersion !== undefined,
    "schema-trust",
    "Unknown or untrusted event Schema CID; no fallback or implicit migration is allowed.",
  );
  invariant(
    id.startsWith(first.at.slice(0, 16).replaceAll(/[-T:]/g, "")),
    "identity",
    "Creation time must match the Idea ID's UTC minute.",
  );
  invariant(
    isFlatEventForVersion(initialVersion, first) && jcs(first) === firstLine,
    "events",
    "Event does not satisfy the immutable trusted Schema or canonical encoding.",
  );
  if ("language" in first && typeof first.language === "string") {
    language(first.language);
  }

  let activeSchemaCid = initialSchemaCid;
  let activeVersion: EventSchemaVersion = initialVersion;
  const events: FlatEvent[] = [first];

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    const event: unknown = JSON.parse(line);
    if (isRecord(event) && event.type === "upgradeEventSchema") {
      invariant(
        isUpgradeEventSchemaEvent(event) && jcs(event) === line,
        "events",
        "Event does not satisfy the immutable trusted Schema or canonical encoding.",
      );
      const targetVersion = TRUSTED_EVENT_SCHEMAS.get(event.eventSchemaCid);
      invariant(
        targetVersion !== undefined,
        "schema-trust",
        "Unknown or untrusted event Schema CID; no fallback or implicit migration is allowed.",
      );
      invariant(
        event.fromEventSchemaCid === activeSchemaCid &&
          !!ALLOWED_SCHEMA_UPGRADES.get(activeSchemaCid)?.has(
            event.eventSchemaCid,
          ),
        "events",
        "Event schema upgrade must follow an allowed unidirectional transition from the active schema CID.",
      );
      activeSchemaCid = event.eventSchemaCid;
      activeVersion = targetVersion;
      events.push(event);
      continue;
    }

    invariant(
      isFlatEventForVersion(activeVersion, event) && jcs(event) === line,
      "events",
      "Event does not satisfy the immutable trusted Schema or canonical encoding.",
    );
    invariant(
      event.type !== "created",
      "events",
      "Creation must be first and unique.",
    );
    if (event.type === "setLanguage" && event.language !== null) {
      language(event.language);
    }
    events.push(event);
  }

  flatHistory(events);
  return events;
}

export type AcceptanceSource = "idea" | "project" | "default";

export interface ResolvedAcceptance {
  readonly mode: AcceptanceMode;
  readonly source: AcceptanceSource;
}

export interface EvaluatedAccept {
  readonly event: Extract<FlatEvent, { type: "accept" }>;
  readonly effectiveModeAtAccept: AcceptanceMode;
  readonly effectiveSourceAtAccept: AcceptanceSource;
  readonly authorized: boolean;
}

export interface EvaluatedRequest {
  readonly event: Extract<FlatEvent, { type: "submit" }>;
  readonly predecessor?: EvaluatedRequest;
  readonly acceptances: EvaluatedAccept[];
}

export interface EvaluatedFlatHistory {
  readonly latest: ReadonlyMap<StageId, EvaluatedRequest>;
  readonly abandoned: boolean;
  readonly ideaOverrides: ReadonlyMap<StageId, AcceptanceMode>;
  readonly acceptanceModes: Record<StageId, AcceptanceMode>;
  readonly acceptanceSources: Record<StageId, AcceptanceSource>;
}

export function defaultAcceptanceMode(id: StageId): AcceptanceMode {
  return id === "test-spec" || id === "implementation"
    ? "delegated"
    : "consensus";
}

export function resolveStageAcceptance(
  id: StageId,
  ideaOverride: AcceptanceMode | undefined,
  projectPolicy: AcceptancePolicy = {},
): ResolvedAcceptance {
  if (ideaOverride !== undefined) {
    return { mode: ideaOverride, source: "idea" };
  }
  const projectMode = projectPolicy[id];
  if (projectMode !== undefined) {
    return { mode: projectMode, source: "project" };
  }
  return { mode: defaultAcceptanceMode(id), source: "default" };
}

export function acceptanceModes(
  policy: AcceptancePolicy = {},
): Record<StageId, AcceptanceMode> {
  return Object.fromEntries(
    STAGE_IDS.map((id) => [id, policy[id] ?? defaultAcceptanceMode(id)]),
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
  let activeEventSchemaCid = created.eventSchemaCid;
  for (const event of events) {
    if (event.type === "upgradeEventSchema") {
      activeEventSchemaCid = event.eventSchemaCid;
    }
  }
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
    activeEventSchemaCid,
    files,
    revisions,
    events,
    eventSource,
  };
}

export function evaluateFlatHistory(
  events: readonly FlatEvent[],
  projectPolicy: AcceptancePolicy = {},
): EvaluatedFlatHistory {
  flatHistory(events);

  const latest = new Map<StageId, EvaluatedRequest>();
  const ideaOverrides = new Map<StageId, AcceptanceMode>();
  let abandoned = false;

  for (const event of events) {
    if (event.type === "abandon") {
      abandoned = true;
      continue;
    }
    if (event.type === "resume") {
      abandoned = false;
      continue;
    }
    if (event.type === "setCheckpointAcceptance") {
      if (event.mode === null) {
        ideaOverrides.delete(event.object);
      } else {
        ideaOverrides.set(event.object, event.mode);
      }
      continue;
    }
    if (event.type === "submit") {
      const parent = STAGE_IDS[STAGE_IDS.indexOf(event.object) - 1];
      const previous = parent ? latest.get(parent) : undefined;
      const request = latest.get(event.object);
      if (
        request &&
        sameTuple(request.event, event) &&
        request.predecessor === previous
      ) {
        continue;
      }
      latest.set(event.object, {
        event,
        acceptances: [],
        ...(previous ? { predecessor: previous } : {}),
      });
      continue;
    }
    if (event.type === "accept") {
      const request = latest.get(event.object)!;
      const resolved = resolveStageAcceptance(
        event.object,
        ideaOverrides.get(event.object),
        projectPolicy,
      );
      const authorized =
        event.authority === "user" || resolved.mode === "delegated";
      request.acceptances.push({
        event,
        effectiveModeAtAccept: resolved.mode,
        effectiveSourceAtAccept: resolved.source,
        authorized,
      });
    }
  }

  const modes = {} as Record<StageId, AcceptanceMode>;
  const sources = {} as Record<StageId, AcceptanceSource>;
  for (const id of STAGE_IDS) {
    const resolved = resolveStageAcceptance(
      id,
      ideaOverrides.get(id),
      projectPolicy,
    );
    modes[id] = resolved.mode;
    sources[id] = resolved.source;
  }

  return {
    latest,
    abandoned,
    ideaOverrides,
    acceptanceModes: modes,
    acceptanceSources: sources,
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

export type StageDiagnostic =
  | {
      readonly kind: "submit-missing";
    }
  | {
      readonly kind: "submit-stale";
      readonly reason:
        "revision-changed" | "upstream-changed" | "predecessor-changed";
      readonly submittedRevision: string;
      readonly currentRevision: string;
      readonly submittedUpstream: string | null;
      readonly currentUpstream: string | null;
    }
  | {
      readonly kind: "accept-missing";
      readonly currentMode: AcceptanceMode;
      readonly currentSource: AcceptanceSource;
    }
  | {
      readonly kind: "accept-insufficient-authority";
      readonly currentMode: AcceptanceMode;
      readonly currentSource: AcceptanceSource;
      readonly latestRejectedAccept: {
        readonly at: string;
        readonly authority: "user" | "delegate";
        readonly effectiveModeAtAccept: AcceptanceMode;
        readonly effectiveSourceAtAccept: AcceptanceSource;
      };
    }
  | {
      readonly kind: "synchronization-pending";
      readonly reason:
        | "primary-missing"
        | "revision-mismatch"
        | "submit-unsynchronized"
        | "accept-unsynchronized";
    };

export interface FlatState extends ReturnType<typeof flatFacts> {
  readonly level: StageId | "completed" | "abandoned";
  readonly step?: "submit" | "accept" | "synchronization";
  readonly acceptanceModes: Record<StageId, AcceptanceMode>;
  readonly acceptanceSources: Record<StageId, AcceptanceSource>;
  readonly submitted: Partial<Record<StageId, TupleEvent>>;
  readonly accepted: Partial<
    Record<StageId, Extract<FlatEvent, { type: "accept" }>>
  >;
  readonly diagnostic?: StageDiagnostic;
}

function buildSubmitDiagnostic(
  request: EvaluatedRequest | undefined,
  currentRevision: string,
  currentUpstream: string | null,
  parentRequest: EvaluatedRequest | undefined,
): StageDiagnostic {
  if (!request) return { kind: "submit-missing" };
  const reason:
    "revision-changed" | "upstream-changed" | "predecessor-changed" =
    parentRequest !== undefined && request.predecessor !== parentRequest
      ? "predecessor-changed"
      : request.event.upstream !== currentUpstream
        ? "upstream-changed"
        : "revision-changed";
  return {
    kind: "submit-stale",
    reason,
    submittedRevision: request.event.revision,
    currentRevision,
    submittedUpstream: request.event.upstream,
    currentUpstream,
  };
}

function buildAcceptDiagnostic(
  acceptances: readonly EvaluatedAccept[],
  currentMode: AcceptanceMode,
  currentSource: AcceptanceSource,
): StageDiagnostic {
  const latest = acceptances[acceptances.length - 1];
  if (!latest) {
    return {
      kind: "accept-missing",
      currentMode,
      currentSource,
    };
  }
  return {
    kind: "accept-insufficient-authority",
    currentMode,
    currentSource,
    latestRejectedAccept: {
      at: latest.event.at,
      authority: latest.event.authority,
      effectiveModeAtAccept: latest.effectiveModeAtAccept,
      effectiveSourceAtAccept: latest.effectiveSourceAtAccept,
    },
  };
}

function checkSynchronization(
  primary: FlatIdea | undefined,
  id: StageId,
  currentRevision: string,
  submittedEvent: Extract<FlatEvent, { type: "submit" }>,
  winningAccept: Extract<FlatEvent, { type: "accept" }>,
): StageDiagnostic | undefined {
  if (!primary) {
    return { kind: "synchronization-pending", reason: "primary-missing" };
  }
  if (primary.revisions[id] !== currentRevision) {
    return { kind: "synchronization-pending", reason: "revision-mismatch" };
  }
  if (!primary.events.some((event) => jcs(event) === jcs(submittedEvent))) {
    return {
      kind: "synchronization-pending",
      reason: "submit-unsynchronized",
    };
  }
  if (!primary.events.some((event) => jcs(event) === jcs(winningAccept))) {
    return {
      kind: "synchronization-pending",
      reason: "accept-unsynchronized",
    };
  }
  return undefined;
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
  const evaluated = evaluateFlatHistory(current.events, options.policy);
  const submitted: Partial<Record<StageId, TupleEvent>> = {};
  const accepted: Partial<
    Record<StageId, Extract<FlatEvent, { type: "accept" }>>
  > = {};
  const state = {
    ...facts,
    acceptanceModes: evaluated.acceptanceModes,
    acceptanceSources: evaluated.acceptanceSources,
    submitted,
    accepted,
  };
  if (facts.abandoned) return { ...state, level: "abandoned" };
  for (const id of STAGE_IDS) {
    const request = evaluated.latest.get(id);
    const parent = STAGE_IDS[STAGE_IDS.indexOf(id) - 1];
    const upstream = parent ? current.revisions[parent] : null;
    const parentRequest = parent ? evaluated.latest.get(parent) : undefined;
    if (
      !request ||
      request.event.revision !== current.revisions[id] ||
      request.event.upstream !== upstream ||
      (parent && request.predecessor !== parentRequest)
    ) {
      return {
        ...state,
        level: id,
        step: "submit",
        diagnostic: buildSubmitDiagnostic(
          request,
          current.revisions[id],
          upstream,
          parentRequest,
        ),
      };
    }
    submitted[id] = request.event;
    let winning: EvaluatedAccept | undefined;
    for (let index = request.acceptances.length - 1; index >= 0; index -= 1) {
      const candidate = request.acceptances[index];
      if (candidate?.authorized) {
        winning = candidate;
        break;
      }
    }
    if (!winning) {
      return {
        ...state,
        level: id,
        step: "accept",
        diagnostic: buildAcceptDiagnostic(
          request.acceptances,
          evaluated.acceptanceModes[id],
          evaluated.acceptanceSources[id],
        ),
      };
    }
    accepted[id] = winning.event;
    const syncDiag = checkSynchronization(
      options.primary,
      id,
      current.revisions[id],
      request.event,
      winning.event,
    );
    if (syncDiag) {
      return {
        ...state,
        level: id,
        step: "synchronization",
        diagnostic: syncDiag,
      };
    }
  }
  return { ...state, level: "completed" };
}
