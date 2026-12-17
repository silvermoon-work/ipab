import { redactText } from "./redaction.js";

export const daemonLogLimit = 200;

export interface DaemonLogEntry {
  seq: number;
  time: string;
  swarm: string | null;
  message: string;
}

export interface DaemonSyncSection {
  status: "ok" | "error" | "skipped";
  count: number;
  error: string | null;
}

export interface DaemonSyncSummary {
  headCid: string | null;
  stateCid: string | null;
  skills: DaemonSyncSection;
  typeSkills: DaemonSyncSection;
  templates: DaemonSyncSection;
  registry: DaemonSyncSection;
}

export interface DaemonSyncState extends DaemonSyncSummary {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  nextSyncAt: string | null;
  status: "idle" | "ok" | "error";
  error: string | null;
}

export interface DaemonHubHealthSnapshot {
  observedAt: string;
  reachability: "ok" | "error" | "unknown";
  trust: "ok" | "denied" | "error" | "unknown";
  read: "ok" | "denied" | "error" | "unknown";
  write: "ok" | "denied" | "error" | "unknown";
  lastSeq: number | null;
  lastHeadCid: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface DaemonSwarmStatus {
  transport: "local" | "hub";
  url: string;
  alias: string | null;
  name: string | null;
  swarmId: string | null;
  owner: string | null;
  knownAuthorityEpoch: number | null;
  lastSeq: number | null;
  lastHeadCid: string | null;
  running: boolean;
  updatedAt: string | null;
  verifiedAt: string | null;
  error: string | null;
  health: DaemonHubHealthSnapshot | null;
  sync: DaemonSyncState;
}

export type TelemetrySource = "cli" | "daemon-bg" | "mcp" | "browser" | "hub";

export type TelemetryRequestStatus = "ok" | "error" | "cancelled";

export type TelemetryDbName = "state" | "retention";

export type TelemetryCoordinationPhase = "wait" | "hold" | "prepare" | "gc";

export interface DaemonTelemetryThresholds {
  slowSqlMs: number;
  slowCoordMs: number;
  slowOpMs: number;
  traceSql: boolean;
}

export interface DaemonActiveTask {
  requestId: string;
  source: TelemetrySource;
  operation: string;
  swarm: string | null;
  startedAt: string;
  elapsedMs: number;
  sqlCount: number;
  sqlDurationMs: number;
  prepareDurationMs: number;
}

export interface DaemonRequestSummary {
  requestId: string;
  source: TelemetrySource;
  operation: string;
  swarm: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: TelemetryRequestStatus;
  sqlCount: number;
  sqlDurationMs: number;
  prepareDurationMs: number;
  error: string | null;
}

export interface DaemonSlowEvent {
  seq: number;
  time: string;
  kind: "sql" | "coordination" | "request";
  requestId: string | null;
  source: TelemetrySource | null;
  operation: string;
  swarm: string | null;
  db: TelemetryDbName | null;
  sqlOp: string | null;
  phase: TelemetryCoordinationPhase | null;
  fingerprint: string | null;
  durationMs: number;
  error: string | null;
}

export interface DaemonSqlStat {
  db: TelemetryDbName;
  op: string;
  fingerprint: string;
  count: number;
  totalMs: number;
  maxMs: number;
  slowCount: number;
  errorCount: number;
}

export interface DaemonObservabilitySnapshot {
  activeTasks: DaemonActiveTask[];
  recentRequests: DaemonRequestSummary[];
  slowEvents: DaemonSlowEvent[];
  sqlStats: DaemonSqlStat[];
  thresholds: DaemonTelemetryThresholds;
}

export interface DaemonStatusSnapshot {
  v: 1;
  pid: number;
  stateDir: string;
  startedAt: string;
  updatedAt: string;
  uiUrl: string;
  listen: "lan" | "loopback";
  syncInterval: number;
  swarms: DaemonSwarmStatus[];
  logs: DaemonLogEntry[];
  observability?: DaemonObservabilitySnapshot;
}

export function emptySyncState(): DaemonSyncState {
  return {
    lastAttemptAt: null,
    lastSuccessAt: null,
    nextSyncAt: null,
    status: "idle",
    error: null,
    headCid: null,
    stateCid: null,
    skills: { status: "skipped", count: 0, error: null },
    typeSkills: { status: "skipped", count: 0, error: null },
    templates: { status: "skipped", count: 0, error: null },
    registry: { status: "skipped", count: 0, error: null },
  };
}

export function redactDaemonText(
  text: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  return redactText(text, secrets, {
    placeholder: "[redacted]",
    maxLength: 2048,
  });
}

export class DaemonLogBuffer {
  private readonly items: DaemonLogEntry[] = [];
  private seq = 0;

  constructor(private readonly maxEntries = daemonLogLimit) {}

  push(
    raw: string,
    secrets: readonly (string | undefined)[] = [],
    now = Date.now(),
  ): DaemonLogEntry {
    const clean = redactDaemonText(raw, secrets);
    const match = /^\[(https?:\/\/[^\]]+)\]\s*(.*)$/.exec(clean);
    const entry: DaemonLogEntry = {
      seq: ++this.seq,
      time: new Date(now).toISOString(),
      swarm: match ? match[1]! : null,
      message: match ? match[2]! : clean,
    };
    this.items.push(entry);
    if (this.items.length > this.maxEntries)
      this.items.splice(0, this.items.length - this.maxEntries);
    return entry;
  }

  entries(): DaemonLogEntry[] {
    return [...this.items];
  }
}
