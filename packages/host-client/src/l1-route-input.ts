import type {
  ActivityWaitInput,
  Change,
  ContentCommitRequest,
  ContentInspectRequest,
  ContentListRequest,
  ContentProbeRequest,
  HostTrustApplyInput,
  OpenActivityInput,
  Payload,
  RegisterServiceInput,
  Target,
  TrustInstallRequest,
  TrustListRequest,
  UpdateServiceInput,
} from "./host-types.js";
import type { EventFilter } from "./host-api.js";
import { buildEventsQuery, L1IpcError } from "./l1-ipc-wire.js";

export function reqStr(body: Record<string, unknown>, field: string): string {
  const val = body[field];
  if (typeof val !== "string" || !val.trim()) {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a nonempty string.`,
      400,
    );
  }
  return val;
}

export function optStr(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a string.`,
      400,
    );
  }
  return val;
}

export function optStrArray(
  body: Record<string, unknown>,
  field: string,
): string[] | undefined {
  const val = body[field];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || !val.every((v) => typeof v === "string")) {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a string array.`,
      400,
    );
  }
  return val;
}

export function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

export function hasInvalidPathCharacters(path: string): boolean {
  for (const character of path) {
    const code = character.codePointAt(0)!;
    if (code < 32 || code === 127 || (code >= 0xd800 && code <= 0xdfff)) {
      return true;
    }
  }
  return path.includes("\\");
}

export function contentPathError(path: string): string | undefined {
  if (path === "/") return undefined;
  if (!path.startsWith("/") || hasInvalidPathCharacters(path)) {
    return "Invalid kernel path: expected a well-formed absolute path without backslashes or control characters.";
  }
  const segments = path.slice(1).split("/");
  if (segments.length > 256)
    return "Path exceeds maximum depth of 256 segments.";
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return "Invalid path segment: empty and dot segments are not allowed.";
    }
    if (segment !== segment.normalize("NFC")) {
      return "Invalid path segment: expected Unicode NFC.";
    }
    if (Buffer.byteLength(segment, "utf8") > 255) {
      return "Path segment exceeds 255 UTF-8 bytes.";
    }
  }
  if (Buffer.byteLength(path, "utf8") > 4096)
    return "Path exceeds 4096 UTF-8 bytes.";
  return undefined;
}

export function assertContentPath(path: string): void {
  const error = contentPathError(path);
  if (error !== undefined) throw new L1IpcError("INVALID_INPUT", error, 400);
}

const spaceSelectors = new Set([
  "space",
  "private",
  "fromSpace",
  "toSpace",
  "sourceSpace",
  "scope",
  "from-space",
  "to-space",
]);

const rootSelectors = new Set(["rootid", "roots", "owner", "homeid"]);

function isRootSelector(key: string): boolean {
  return rootSelectors.has(key.toLowerCase().replaceAll("-", ""));
}

function assertNotRootSelector(key: string): void {
  if (isRootSelector(key)) {
    throw new L1IpcError("INVALID_INPUT", "Unexpected root selector.", 400);
  }
}

export function rejectRootSelectorHeaders(
  headers: Readonly<Record<string, unknown>>,
): void {
  for (const name of Object.keys(headers)) {
    assertNotRootSelector(name.toLowerCase().replace(/^ipab-/, ""));
  }
}

export function rejectRootSelectorQuery(rawSearch: string): void {
  for (const key of new URLSearchParams(rawSearch).keys()) {
    assertNotRootSelector(key);
  }
}

export function rejectRootSelectorEnvelope(
  body: Readonly<Record<string, unknown>>,
): void {
  // Only protocol fields belong here, not opaque application payloads.
  for (const key of Object.keys(body)) {
    assertNotRootSelector(key);
  }
}

export function rejectContentSelectors(input: unknown): void {
  const pending = [input];
  const visited = new WeakSet<object>();
  while (pending.length) {
    const node = pending.pop();
    if (typeof node !== "object" || node === null || visited.has(node))
      continue;
    visited.add(node);
    for (const [key, value] of Object.entries(node)) {
      assertNotRootSelector(key);
      if (spaceSelectors.has(key)) {
        if (
          value === "private" &&
          ["fromSpace", "from-space", "sourceSpace"].includes(key)
        ) {
          throw new L1IpcError(
            "PRIVATE_BIND_FORBIDDEN",
            "Cannot bind a private source directly; use explicit local copy.",
            403,
          );
        }
        throw new L1IpcError(
          "PRIVATE_SCOPE_OVERRIDE",
          "Content space cannot be changed inside a content request.",
          400,
        );
      }
      if (typeof value === "object" && value !== null) pending.push(value);
    }
  }
}

export function parseTargetField(raw: unknown): Target {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "target" must be an object with "root" and "path".',
      400,
    );
  }
  const obj = raw as Record<string, unknown>;
  assertAllowedContentFields(obj, ["root", "path"]);
  const root = obj.root;
  const pathVal = obj.path;
  if (root !== null && typeof root !== "string") {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "target.root" must be a CID string or null.',
      400,
    );
  }
  if (typeof pathVal !== "string") {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "target.path" must be a string.',
      400,
    );
  }
  assertContentPath(pathVal);
  return { root, path: pathVal };
}

function parseContentQuery(
  rawSearch: string,
  allowed: readonly string[],
): ReadonlyMap<string, string> {
  if (rawSearch.includes("#")) {
    throw new L1IpcError(
      "INVALID_INPUT",
      "Query parameters must not contain a literal fragment delimiter.",
      400,
    );
  }
  const query = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  const entries: [string, string][] = [];
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(eq === -1 ? part : part.slice(0, eq));
      value = decodeURIComponent(eq === -1 ? "" : part.slice(eq + 1));
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      throw new L1IpcError(
        "INVALID_INPUT",
        "Invalid percent-encoding in query parameters.",
        400,
      );
    }
    entries.push([key, value]);
  }
  // Preserve private-scope errors before rejecting any unsupported query keys.
  rejectContentSelectors(entries.map(([key, value]) => ({ [key]: value })));
  const params = new Map<string, string>();
  for (const [key, value] of entries) {
    if (!allowed.includes(key)) {
      throw new L1IpcError(
        "INVALID_INPUT",
        "Unexpected content query parameter.",
        400,
      );
    }
    if (params.has(key)) {
      throw new L1IpcError(
        "INVALID_INPUT",
        `Duplicate query parameter "${key}".`,
        400,
      );
    }
    params.set(key, value);
  }
  return params;
}

export function assertNoContentQuery(rawSearch: string): void {
  parseContentQuery(rawSearch, []);
}

export function parseContentTargetQuery(rawSearch: string): Target {
  const params = parseContentQuery(rawSearch, ["root", "path"]);
  const root = params.get("root");
  const path = params.get("path");
  if (!root || !path) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Query parameters "root" and "path" are required.',
      400,
    );
  }
  assertContentPath(path);
  return { root: root === "head" ? null : root, path };
}

export function parseContentInspectBody(body: unknown): ContentInspectRequest {
  assertAllowedContentFields(body, ["target"]);
  return { target: parseTargetField(body.target) };
}

export function parseContentListBody(body: unknown): ContentListRequest {
  assertAllowedContentFields(body, ["target", "after", "limit"]);
  const target = parseTargetField(body.target);
  const after = body.after;
  if (after !== null && typeof after !== "string") {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "after" must be a string or null.',
      400,
    );
  }
  const limit = body.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit)) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "limit" must be an integer.',
      400,
    );
  }
  return { target, after, limit };
}

export function parseContentProbeBody(body: unknown): ContentProbeRequest {
  assertAllowedContentFields(body, ["cids"]);
  if (
    !Array.isArray(body.cids) ||
    !body.cids.every((c) => typeof c === "string")
  ) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "cids" must be an array of strings.',
      400,
    );
  }
  return { cids: body.cids };
}

export function parseContentCommitBody(body: unknown): ContentCommitRequest {
  assertAllowedContentFields(body, ["expectedHead", "changes"]);
  const expectedHead = body.expectedHead;
  if (expectedHead !== null && typeof expectedHead !== "string") {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "expectedHead" must be a CID string or null.',
      400,
    );
  }
  if (!Array.isArray(body.changes)) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "changes" must be an array.',
      400,
    );
  }
  return {
    expectedHead,
    changes: body.changes as Change[],
  };
}

export function assertAllowedContentFields(
  body: unknown,
  allowed: readonly string[],
): asserts body is Record<string, unknown> {
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => !allowed.includes(key))
  ) {
    throw new L1IpcError(
      "INVALID_INPUT",
      "Unexpected content request field.",
      400,
    );
  }
}

export function parseRawEventFilter(
  rawSearch: string,
  lastEventIdHeader: string | string[] | undefined,
): EventFilter {
  const rawQuery = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  const params = new Map<string, string>();
  const invalid = () =>
    new L1IpcError("INVALID_INPUT", "Invalid event filters.", 400);
  try {
    for (const part of rawQuery ? rawQuery.split("&") : []) {
      const eq = part.indexOf("=");
      if (eq < 1) throw invalid();
      const key = decodeURIComponent(part.slice(0, eq));
      const value = decodeURIComponent(part.slice(eq + 1));
      if ((key !== "topics" && key !== "sessions") || params.has(key))
        throw invalid();
      params.set(key, value);
    }
    const topics = params.get("topics") ?? "*";
    const sessions = params.get("sessions") ?? "*";
    buildEventsQuery(topics.split(","), sessions.split(","));
    if (Array.isArray(lastEventIdHeader)) throw invalid();
    return {
      topics,
      sessions,
      ...(lastEventIdHeader !== undefined
        ? { lastEventId: lastEventIdHeader }
        : {}),
    };
  } catch (error) {
    if (error instanceof L1IpcError) throw error;
    throw invalid();
  }
}

export function parseServicesRegisterBody(
  body: Record<string, unknown>,
): RegisterServiceInput {
  return {
    serviceId: reqStr(body, "serviceId"),
    appCid: reqStr(body, "appCid"),
    ...compact({
      argvTemplate: optStrArray(body, "argvTemplate"),
      restartPolicy: optStr(body, "restartPolicy"),
      contractVersion: optStr(body, "contractVersion"),
    }),
  } as RegisterServiceInput;
}

export function parseServicesUpdateBody(body: Record<string, unknown>): {
  serviceId: string;
  patch: UpdateServiceInput;
} {
  return {
    serviceId: reqStr(body, "serviceId"),
    patch: compact({
      appCid: optStr(body, "appCid"),
      argvTemplate: optStrArray(body, "argvTemplate"),
      restartPolicy: optStr(body, "restartPolicy"),
      contractVersion: optStr(body, "contractVersion"),
    }) as UpdateServiceInput,
  };
}

export function parseActivitiesOpenBody(
  body: Record<string, unknown>,
): Omit<OpenActivityInput, "signal"> {
  return {
    appCid: reqStr(body, "appCid"),
    stableAppIdentity: optStr(body, "stableAppIdentity"),
    targetId: typeof body.targetId === "string" ? body.targetId : null,
    canonicalTargetIdentity:
      typeof body.canonicalTargetIdentity === "string"
        ? body.canonicalTargetIdentity
        : null,
    argv: optStrArray(body, "argv"),
    contractVersion: optStr(body, "contractVersion"),
    singleton: Boolean(body.singleton),
    forceNew: Boolean(body.forceNew),
    participantId: optStr(body, "participantId"),
    leaseTtlMs:
      typeof body.leaseTtlMs === "number" ? body.leaseTtlMs : undefined,
  } as Omit<OpenActivityInput, "signal">;
}

export function parseActivitiesAttachBody(body: Record<string, unknown>): {
  activityId: string;
  participantId: string;
  leaseTtlMs?: number;
} {
  return {
    activityId: reqStr(body, "activityId"),
    participantId: reqStr(body, "participantId"),
    ...(typeof body.leaseTtlMs === "number"
      ? { leaseTtlMs: body.leaseTtlMs }
      : {}),
  };
}

export function parseActivitiesHeartbeatBody(body: Record<string, unknown>): {
  attachmentId: string;
  leaseTtlMs?: number;
} {
  return {
    attachmentId: reqStr(body, "attachmentId"),
    ...(typeof body.leaseTtlMs === "number"
      ? { leaseTtlMs: body.leaseTtlMs }
      : {}),
  };
}

function parseOptionalExpectedSessionId(
  body: Record<string, unknown>,
): string | undefined {
  const val = optStr(body, "expectedSessionId");
  if (val !== undefined && !val.trim()) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "expectedSessionId" must be a nonempty string when provided.',
      400,
    );
  }
  return val;
}

export function parseActivitiesRequestBody(body: Record<string, unknown>): {
  activityId: string;
  payload: Payload;
  timeoutMilliseconds?: number;
  expectedSessionId?: string;
} {
  const expectedSessionId = parseOptionalExpectedSessionId(body);
  return {
    activityId: reqStr(body, "activityId"),
    payload: body.payload as Payload,
    ...(typeof body.timeoutMilliseconds === "number"
      ? { timeoutMilliseconds: body.timeoutMilliseconds }
      : {}),
    ...(expectedSessionId !== undefined ? { expectedSessionId } : {}),
  };
}

export function parseActivitiesNotifyBody(body: Record<string, unknown>): {
  activityId: string;
  payload: Payload;
  expectedSessionId?: string;
} {
  const expectedSessionId = parseOptionalExpectedSessionId(body);
  return {
    activityId: reqStr(body, "activityId"),
    payload: body.payload as Payload,
    ...(expectedSessionId !== undefined ? { expectedSessionId } : {}),
  };
}

export function parseActivitiesLogsBody(body: Record<string, unknown>): {
  activityId: string;
  offset: string | null;
  limit?: number;
} {
  return {
    activityId: reqStr(body, "activityId"),
    offset: typeof body.offset === "string" ? body.offset : null,
    ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
  };
}

function parseOptionalIntField(
  body: Record<string, unknown>,
  field: string,
): number | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "number" || !Number.isSafeInteger(val)) {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a safe integer.`,
      400,
    );
  }
  return val;
}

export function parseActivitiesWaitBody(
  body: Record<string, unknown>,
): ActivityWaitInput {
  const afterSeq = parseOptionalIntField(body, "afterSeq");
  const timeoutMs = parseOptionalIntField(body, "timeoutMs");
  const maxBytes = parseOptionalIntField(body, "maxBytes");
  const snapshotTail = parseOptionalIntField(body, "snapshotTail");
  return {
    activityId: reqStr(body, "activityId"),
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(snapshotTail !== undefined ? { snapshotTail } : {}),
  };
}

export function parseNotesSetBody(body: Record<string, unknown>): {
  activityId: string;
  expectedVersion: number;
  text: string | null;
  operationId: string;
  author?: string;
} {
  const activityId = reqStr(body, "activityId");
  const operationId = reqStr(body, "operationId");
  const expectedVersion =
    typeof body.expectedVersion === "number" ? body.expectedVersion : -1;
  const text =
    body.text === null
      ? null
      : typeof body.text === "string"
        ? body.text
        : (() => {
            throw new L1IpcError(
              "INVALID_INPUT",
              'Field "text" must be a string or null.',
              400,
            );
          })();
  const author = optStr(body, "author");
  return {
    activityId,
    expectedVersion,
    text,
    operationId,
    ...(author !== undefined ? { author } : {}),
  };
}

export function parseTrustEvaluateBody(body: Record<string, unknown>): {
  appCid: string;
  deviceId?: string;
} {
  const appCid = reqStr(body, "appCid");
  const deviceId = optStr(body, "deviceId");
  return { appCid, ...(deviceId !== undefined ? { deviceId } : {}) };
}

export function parseTrustListBody(
  body: Record<string, unknown>,
): TrustListRequest {
  return body as unknown as TrustListRequest;
}

export function parseTrustInstallBody(
  body: Record<string, unknown>,
): TrustInstallRequest {
  return body as unknown as TrustInstallRequest;
}

export function parseTrustApplyBody(
  body: Record<string, unknown>,
  allowRoster: boolean,
): HostTrustApplyInput {
  for (const key of Object.keys(body)) {
    if (key !== "decision" && key !== "roster") {
      throw new L1IpcError(
        "INVALID_INPUT",
        `Unknown field "${key}" in trust.apply request.`,
        400,
      );
    }
  }
  const hasDecision = body.decision !== undefined;
  const hasRoster = body.roster !== undefined;
  if (hasDecision && hasRoster) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Fields "decision" and "roster" are mutually exclusive.',
      400,
    );
  }
  if (hasRoster) {
    if (!allowRoster) {
      throw new L1IpcError(
        "INVALID_INPUT",
        'Field "roster" is not accepted on local trust.apply; use trust.install instead.',
        400,
      );
    }
    if (typeof body.roster !== "string" || !body.roster.trim()) {
      throw new L1IpcError(
        "INVALID_INPUT",
        'Field "roster" must be a nonempty string.',
        400,
      );
    }
    return { roster: body.roster };
  }
  if (
    !hasDecision ||
    typeof body.decision !== "string" ||
    !body.decision.trim()
  ) {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Field "decision" must be a nonempty string.',
      400,
    );
  }
  return { decision: body.decision };
}
