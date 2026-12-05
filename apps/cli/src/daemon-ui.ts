export const daemonLogLimit = 200;
export const pivotReceiptProtocol = "/x/ipab-pivot/1.0.0";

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

export interface DaemonPivotStatus {
  peerId: string;
  selected: boolean;
  probe: "success" | "failure" | "unknown";
  probedAt: string | null;
  failures: number;
  retryAt: string | null;
  cooldown: boolean;
  addresses: string[];
  error: string | null;
}

export interface DaemonSwarmStatus {
  url: string;
  alias: string | null;
  name: string | null;
  scopeId: string | null;
  epoch: number | null;
  account: string | null;
  peerId: string | null;
  role: "pivot" | "member" | "unknown";
  running: boolean;
  receiptRpc: {
    active: boolean;
    protocol: string;
    epoch: number | null;
    headId: string | null;
  };
  updatedAt: string | null;
  verifiedAt: string | null;
  error: string | null;
  pivots: DaemonPivotStatus[];
  connections: {
    observedAt: string | null;
    error: string | null;
    peers: {
      peerId: string;
      address: string;
      transport: "direct" | "relay";
    }[];
  };
  sync: DaemonSyncState;
}

export type TelemetrySource = "cli" | "daemon-bg" | "pivot-rpc";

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
  let sanitized = text;
  for (const secret of secrets)
    if (secret) sanitized = sanitized.split(secret).join("[redacted]");
  sanitized = sanitized.replace(
    /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    "Bearer [redacted]",
  );
  return sanitized.slice(0, 2048);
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

const daemonUiHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>IPAB Daemon Status</title>
<style>
:root{color-scheme:light dark;--bg:#f5f7fa;--surface:#ffffff;--surface-2:#f0f3f8;--border:#d8dde6;--text:#18202c;--muted:#5b6677;--ok:#137333;--ok-bg:#e6f4ea;--warn:#9a6700;--warn-bg:#fff4d6;--err:#b3261e;--err-bg:#fce8e6;--accent:#1a56db;--accent-bg:#e8f0fe;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#0d1218;--surface:#151c26;--surface-2:#1b2431;--border:#293342;--text:#e6edf5;--muted:#9aa7b8;--ok:#6dd58c;--ok-bg:#133120;--warn:#f5c556;--warn-bg:#33270d;--err:#f28b82;--err-bg:#3a1918;--accent:#7cacf8;--accent-bg:#182b49}}
*{box-sizing:border-box}
html,body{height:100%;margin:0;background:var(--bg);color:var(--text);font:14px/1.5 var(--sans)}
.app{display:flex;flex-direction:column;height:100vh;min-height:100vh}
.topbar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:12px 20px;background:var(--surface);border-bottom:1px solid var(--border);flex:none}
.title{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
h1{margin:0;font-size:18px;font-weight:650}
.controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
button,select,input{font:inherit;color:var(--text);background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:5px 10px}
button{cursor:pointer}
button:hover{border-color:var(--accent)}
.shell{display:grid;grid-template-columns:280px minmax(0,1fr);flex:1;min-height:0}
.sidebar{background:var(--surface);border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0;overflow:auto;padding:14px 12px;gap:14px}
.nav-group-label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);padding:0 8px 6px;display:flex;justify-content:space-between;align-items:center}
.nav-list{display:flex;flex-direction:column;gap:4px}
.nav-item{width:100%;text-align:left;background:transparent;border:1px solid transparent;border-radius:8px;padding:9px 10px;display:flex;flex-direction:column;gap:5px;transition:background .12s,border-color .12s}
.nav-item:hover{background:var(--surface-2);border-color:var(--border)}
.nav-item.active{background:var(--accent-bg);border-color:var(--accent)}
.nav-item-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.nav-name{font-weight:600;font-size:13px;display:flex;align-items:center;gap:7px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nav-sub{font-size:11px;color:var(--muted);display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.nav-url{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dot{width:8px;height:8px;border-radius:50%;flex:none;display:inline-block}
.dot-ok{background:var(--ok)}
.dot-warn{background:var(--warn)}
.dot-err{background:var(--err)}
.dot-muted{background:var(--muted)}
.side-foot{margin-top:auto;padding:10px;border-top:1px solid var(--border);font-size:12px;color:var(--muted);display:flex;flex-direction:column;gap:4px}
.side-foot strong{color:var(--text);font-weight:600}
.main{overflow:auto;padding:20px 24px;min-width:0}
.main-inner{max-width:1040px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.badge{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid transparent;white-space:nowrap}
.badge-sm{padding:1px 6px;font-size:11px}
.b-ok{color:var(--ok);background:var(--ok-bg)}
.b-warn{color:var(--warn);background:var(--warn-bg)}
.b-err{color:var(--err);background:var(--err-bg)}
.b-info{color:var(--accent);background:var(--accent-bg)}
.b-muted{color:var(--muted);background:transparent;border-color:var(--border)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
.stat,.section-card{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:16px}
.stat .k{font-size:12px;color:var(--muted)}
.stat .v{font-size:15px;font-weight:600;margin-top:3px;word-break:break-all}
.mono{font-family:var(--mono);font-size:12px}
.detail-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid var(--border)}
.detail-title{font-size:20px;font-weight:650;margin:0}
.detail-sub{font-size:12px;color:var(--muted);margin-top:4px;overflow-wrap:anywhere}
.badges{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.section-head{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.section-title{font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:0}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px 18px;font-size:13px}
.meta-item{min-width:0;overflow-wrap:anywhere;word-break:break-word;display:flex;flex-direction:column;gap:2px}
.meta-label{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.03em;color:var(--muted)}
.err-box{background:var(--err-bg);color:var(--err);padding:10px 12px;border-radius:8px;font-size:13px;word-break:break-word}
.sync-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border);vertical-align:top;word-break:break-word}
th{color:var(--muted);font-weight:600;background:var(--surface-2)}
tr:last-child td{border-bottom:none}
tr.clickable{cursor:pointer}
tr.clickable:hover td{background:var(--surface-2)}
.empty{color:var(--muted);font-size:13px;padding:4px 0}
.log-bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}
.log-bar input[type="search"]{flex:1;min-width:180px}
.obs-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);cursor:pointer;user-select:none}
.obs-check input{margin:0;padding:0;width:auto}
.sql-fp{max-width:420px;overflow-wrap:anywhere;word-break:break-word}
.logs{max-height:360px;overflow:auto;border:1px solid var(--border);border-radius:8px;background:var(--bg);padding:8px}
.log-line{display:grid;grid-template-columns:165px 1fr;gap:8px;padding:5px 6px;border-bottom:1px solid var(--border);font-family:var(--mono);font-size:12px}
.log-line:last-child{border-bottom:none}
.log-time{color:var(--muted)}
.log-swarm{color:var(--accent);margin-right:6px}
@media (max-width:860px){
  .app{height:auto;min-height:100vh}
  .shell{grid-template-columns:1fr}
  .sidebar{border-right:none;border-bottom:1px solid var(--border);max-height:none}
  .main{padding:16px}
}
@media (max-width:640px){.log-line{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="title">
      <h1>IPAB Daemon</h1>
      <span class="badge b-muted">Read-only · 127.0.0.1</span>
      <span id="live-badge" class="badge b-info">Connecting…</span>
    </div>
    <div class="controls">
      <span id="updated-at" class="mono" style="color:var(--muted)"></span>
      <button id="toggle-poll" type="button">Pause (3s)</button>
      <button id="refresh-now" type="button">Refresh</button>
    </div>
  </header>
  <div class="shell">
    <aside class="sidebar" aria-label="Swarm navigation">
      <div>
        <div class="nav-group-label"><span>Daemon</span></div>
        <div id="nav-daemon" class="nav-list"></div>
      </div>
      <div>
        <div class="nav-group-label">
          <span>Swarms</span>
          <span id="nav-swarm-count" class="mono">0</span>
        </div>
        <div id="nav-swarms" class="nav-list"></div>
      </div>
      <div id="side-foot" class="side-foot"></div>
    </aside>
    <main class="main">
      <div class="main-inner">
        <div id="banner" class="err-box" hidden></div>
        <div id="detail"></div>
      </div>
    </main>
  </div>
</div>
<script>
(() => {
  const OVERVIEW_ID = "__overview__";
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const badge = (text, tone, sm) =>
    el("span", "badge " + (sm ? "badge-sm " : "") + "b-" + tone, text);
  const fmtTime = (iso) => {
    if (!iso) return "—";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
  };
  const fmtUptime = (iso) => {
    if (!iso) return "—";
    const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h ? h + "h " + m + "m " + s + "s" : m ? m + "m " + s + "s" : s + "s";
  };
  const swarmLabel = (s) => s.alias || s.name || s.url;
  const swarmTone = (s) => {
    if (s.error || s.sync.status === "error") return "err";
    if (!s.running) return "warn";
    return "ok";
  };

  let polling = true;
  let timer = null;
  let lastData = null;
  let selectedId = null;
  let logFilterText = "";
  let overviewLogSwarm = "";
  let obsSourceFilter = "";
  let obsSlowOnly = false;

  const liveBadge = document.getElementById("live-badge");
  const updatedAt = document.getElementById("updated-at");
  const toggleBtn = document.getElementById("toggle-poll");
  const refreshBtn = document.getElementById("refresh-now");
  const banner = document.getElementById("banner");
  const navDaemon = document.getElementById("nav-daemon");
  const navSwarms = document.getElementById("nav-swarms");
  const navSwarmCount = document.getElementById("nav-swarm-count");
  const sideFoot = document.getElementById("side-foot");
  const detailEl = document.getElementById("detail");

  const selectView = (id) => {
    selectedId = id;
    if (lastData) render(lastData);
  };

  const renderSidebar = (data) => {
    navDaemon.replaceChildren();
    const totalPeers = data.swarms.reduce((n, s) => n + s.connections.peers.length, 0);
    const overviewBtn = el(
      "button",
      "nav-item" + (selectedId === OVERVIEW_ID ? " active" : ""),
    );
    overviewBtn.type = "button";
    const ovTop = el("div", "nav-item-top");
    const ovName = el("span", "nav-name");
    const activeCount = data.observability ? data.observability.activeTasks.length : 0;
    const slowCount = data.observability ? data.observability.slowEvents.length : 0;
    ovName.append(
      el("span", "dot " + (slowCount > 0 ? "dot-warn" : "dot-ok")),
      document.createTextNode("Overview & Observability"),
    );
    ovTop.append(
      ovName,
      badge(
        activeCount > 0
          ? activeCount + " active"
          : totalPeers + " peer" + (totalPeers === 1 ? "" : "s"),
        activeCount > 0 ? "info" : "muted",
        true,
      ),
    );
    const ovSub = el("div", "nav-sub");
    ovSub.append(
      el("span", "mono", "PID " + data.pid),
      el("span", "", fmtUptime(data.startedAt)),
    );
    overviewBtn.append(ovTop, ovSub);
    overviewBtn.addEventListener("click", () => selectView(OVERVIEW_ID));
    navDaemon.append(overviewBtn);

    navSwarmCount.textContent = String(data.swarms.length);
    navSwarms.replaceChildren();
    if (!data.swarms.length) {
      navSwarms.append(el("div", "empty", "No registered Swarms."));
    } else {
      for (const s of data.swarms) {
        const btn = el(
          "button",
          "nav-item" + (selectedId === s.url ? " active" : ""),
        );
        btn.type = "button";
        const top = el("div", "nav-item-top");
        const name = el("span", "nav-name");
        name.append(
          el("span", "dot dot-" + swarmTone(s)),
          document.createTextNode(swarmLabel(s)),
        );
        const roleBadge = badge(
          s.role === "pivot" ? "Pivot" : s.role === "member" ? "Member" : "?",
          s.role === "pivot" ? "info" : "muted",
          true,
        );
        top.append(name, roleBadge);

        const sub = el("div", "nav-sub");
        const metaText =
          s.connections.peers.length +
          " peer" +
          (s.connections.peers.length === 1 ? "" : "s") +
          " · sync " +
          s.sync.status;
        sub.append(
          el("span", "nav-url mono", s.scopeId || s.url),
          el("span", "", metaText),
        );
        btn.append(top, sub);
        btn.addEventListener("click", () => selectView(s.url));
        navSwarms.append(btn);
      }
    }

    sideFoot.replaceChildren();
    const row1 = el("div");
    row1.append(el("strong", "", "Listen / Sync: "), document.createTextNode(data.listen + " · " + data.syncInterval + "s"));
    const row2 = el("div", "mono");
    row2.style.overflowWrap = "anywhere";
    row2.textContent = data.stateDir;
    sideFoot.append(row1, row2);
  };

  const makeMetaItem = (label, value, mono) => {
    const item = el("div", "meta-item");
    item.append(
      el("span", "meta-label", label),
      el("span", mono ? "mono" : "", value || "—"),
    );
    return item;
  };

  const makeSection = (title, rightText) => {
    const card = el("section", "section-card");
    const head = el("div", "section-head");
    head.append(el("h2", "section-title", title));
    if (rightText) head.append(el("span", "mono", rightText));
    card.append(head);
    return card;
  };

  const renderSyncPill = (label, sec) => {
    const tone = sec.status === "ok" ? "ok" : sec.status === "error" ? "err" : "muted";
    const text = label + ": " + sec.status + (sec.status === "ok" ? " (" + sec.count + ")" : "");
    const b = badge(text, tone);
    if (sec.error) b.title = sec.error;
    return b;
  };

  const renderLogSection = (data, scopedSwarmUrl) => {
    const sec = makeSection(
      scopedSwarmUrl ? "Swarm Diagnostic Logs" : "All Sanitized Diagnostic Logs",
      "",
    );
    const countSpan = el("span", "mono");
    sec.querySelector(".section-head").append(countSpan);

    const bar = el("div", "log-bar");
    let swarmSelect = null;
    if (!scopedSwarmUrl) {
      swarmSelect = el("select");
      const known = new Set();
      for (const s of data.swarms) known.add(s.url);
      for (const l of data.logs) if (l.swarm) known.add(l.swarm);
      const urls = [...known].sort();
      const allOpt = el("option", "", "All swarms");
      allOpt.value = "";
      swarmSelect.append(allOpt);
      for (const url of urls) {
        const match = data.swarms.find((s) => s.url === url);
        const opt = el("option", "", match ? swarmLabel(match) + " (" + url + ")" : url);
        opt.value = url;
        swarmSelect.append(opt);
      }
      if (overviewLogSwarm && urls.includes(overviewLogSwarm)) {
        swarmSelect.value = overviewLogSwarm;
      }
      swarmSelect.addEventListener("change", () => {
        overviewLogSwarm = swarmSelect.value;
        populateLogs();
      });
      bar.append(swarmSelect);
    }

    const input = el("input");
    input.id = "log-filter-input";
    input.type = "search";
    input.placeholder = "Filter logs…";
    input.setAttribute("aria-label", "Filter logs");
    input.value = logFilterText;
    input.addEventListener("input", () => {
      logFilterText = input.value;
      populateLogs();
    });
    bar.append(input);
    sec.append(bar);

    const list = el("div", "logs");
    sec.append(list);

    const populateLogs = () => {
      const target = scopedSwarmUrl || (swarmSelect ? swarmSelect.value : "");
      const q = logFilterText.trim().toLowerCase();
      const base = target ? data.logs.filter((l) => l.swarm === target) : data.logs;
      const filtered = base
        .filter((entry) => {
          if (!q) return true;
          return (entry.message + " " + (entry.swarm || "")).toLowerCase().includes(q);
        })
        .reverse();
      countSpan.textContent = filtered.length + " / " + base.length;
      list.replaceChildren();
      if (!filtered.length) {
        list.append(el("div", "empty", "No diagnostic log entries match the current filter."));
        return;
      }
      for (const entry of filtered) {
        const row = el("div", "log-line");
        row.append(el("span", "log-time", fmtTime(entry.time)));
        const msg = el("span");
        if (!scopedSwarmUrl && entry.swarm) {
          msg.append(el("span", "log-swarm", "[" + entry.swarm + "]"));
        }
        msg.append(document.createTextNode(entry.message));
        row.append(msg);
        list.append(row);
      }
    };
    populateLogs();
    return sec;
  };

  const fmtMs = (ms) => {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
    if (ms >= 1000) return (ms / 1000).toFixed(2) + "s";
    return ms.toFixed(ms < 10 ? 1 : 0) + "ms";
  };

  const sourceLabel = (src) => {
    if (src === "cli") return "CLI";
    if (src === "daemon-bg") return "Background";
    if (src === "pivot-rpc") return "Pivot RPC";
    return src || "—";
  };

  const sourceTone = (src) => {
    if (src === "cli") return "info";
    if (src === "pivot-rpc") return "ok";
    return "muted";
  };

  const renderObservabilitySections = (obs) => {
    const frag = document.createDocumentFragment();
    const thresholds = obs.thresholds || { slowSqlMs: 50, slowCoordMs: 100, slowOpMs: 2000, traceSql: false };

    // 1. Active Tasks
    const activeSec = makeSection("Active Tasks", String(obs.activeTasks.length));
    if (!obs.activeTasks.length) {
      activeSec.append(el("div", "empty", "No active tasks in flight."));
    } else {
      const tbl = el("table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["Request ID", "Source", "Operation", "Swarm", "Elapsed", "SQL", "Prepare"])
        hr.append(el("th", "", h));
      thead.append(hr);
      const tbody = el("tbody");
      for (const task of obs.activeTasks) {
        const tr = el("tr");
        tr.append(el("td", "mono", task.requestId));
        const srcTd = el("td");
        srcTd.append(badge(sourceLabel(task.source), sourceTone(task.source), true));
        tr.append(srcTd);
        tr.append(el("td", "mono", task.operation));
        tr.append(el("td", "mono", task.swarm || "—"));
        tr.append(el("td", "mono", fmtMs(task.elapsedMs)));
        tr.append(el("td", "mono", task.sqlCount + " (" + fmtMs(task.sqlDurationMs) + ")"));
        tr.append(el("td", "mono", fmtMs(task.prepareDurationMs)));
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      activeSec.append(tbl);
    }
    frag.append(activeSec);

    // 2. Recent Requests (with source & slow/error filters)
    const reqSec = makeSection("Recent Requests", "");
    const reqCountSpan = el("span", "mono");
    reqSec.querySelector(".section-head").append(reqCountSpan);

    const filterBar = el("div", "log-bar");
    const srcSelect = el("select");
    srcSelect.setAttribute("aria-label", "Filter requests by source");
    for (const [val, label] of [
      ["", "All sources"],
      ["cli", "CLI"],
      ["daemon-bg", "Background"],
      ["pivot-rpc", "Pivot RPC"],
    ]) {
      const opt = el("option", "", label);
      opt.value = val;
      srcSelect.append(opt);
    }
    srcSelect.value = obsSourceFilter;

    const slowLabel = el("label", "obs-check");
    const slowCheck = el("input");
    slowCheck.type = "checkbox";
    slowCheck.checked = obsSlowOnly;
    slowLabel.append(slowCheck, document.createTextNode("Slow / Errors only"));

    filterBar.append(srcSelect, slowLabel);
    reqSec.append(filterBar);

    const reqBodyWrap = el("div");
    reqSec.append(reqBodyWrap);

    // 3. Slow Events (Slow SQL / Slow Coordination / Errors)
    const slowSec = makeSection(
      "Slow Events (SQL / Coordination / Errors)",
      "SQL ≥ " + thresholds.slowSqlMs + "ms · Coord ≥ " + thresholds.slowCoordMs + "ms · Op ≥ " + thresholds.slowOpMs + "ms",
    );
    const slowBodyWrap = el("div");
    slowSec.append(slowBodyWrap);

    const populateFiltered = () => {
      const filteredReqs = obs.recentRequests
        .filter((r) => {
          if (obsSourceFilter && r.source !== obsSourceFilter) return false;
          if (obsSlowOnly && r.status === "ok" && r.durationMs < thresholds.slowOpMs) return false;
          return true;
        })
        .slice()
        .reverse();
      reqCountSpan.textContent = filteredReqs.length + " / " + obs.recentRequests.length;
      reqBodyWrap.replaceChildren();
      if (!filteredReqs.length) {
        reqBodyWrap.append(el("div", "empty", "No recent requests match the current filter."));
      } else {
        const tbl = el("table");
        const thead = el("thead");
        const hr = el("tr");
        for (const h of ["Time", "Source", "Operation", "Request ID", "Duration", "SQL", "Prepare", "Status"])
          hr.append(el("th", "", h));
        thead.append(hr);
        const tbody = el("tbody");
        for (const r of filteredReqs) {
          const tr = el("tr");
          tr.append(el("td", "mono", fmtTime(r.finishedAt)));
          const srcTd = el("td");
          srcTd.append(badge(sourceLabel(r.source), sourceTone(r.source), true));
          tr.append(srcTd);
          const opTd = el("td", "mono");
          opTd.append(document.createTextNode(r.operation));
          if (r.error) {
            const errLine = el("div", "", r.error);
            errLine.style.color = "var(--err)";
            opTd.append(errLine);
          }
          tr.append(opTd);
          tr.append(el("td", "mono", r.requestId));
          const isSlow = r.durationMs >= thresholds.slowOpMs;
          const durTd = el("td", "mono");
          durTd.append(
            isSlow ? badge(fmtMs(r.durationMs), "warn", true) : document.createTextNode(fmtMs(r.durationMs)),
          );
          tr.append(durTd);
          tr.append(el("td", "mono", r.sqlCount + " (" + fmtMs(r.sqlDurationMs) + ")"));
          tr.append(el("td", "mono", fmtMs(r.prepareDurationMs)));
          const stTd = el("td");
          stTd.append(
            badge(
              r.status,
              r.status === "ok" ? "ok" : r.status === "cancelled" ? "warn" : "err",
              true,
            ),
          );
          tr.append(stTd);
          tbody.append(tr);
        }
        tbl.append(thead, tbody);
        reqBodyWrap.append(tbl);
      }

      const filteredSlow = obs.slowEvents
        .filter((ev) => {
          if (obsSourceFilter && ev.source && ev.source !== obsSourceFilter) return false;
          return true;
        })
        .slice()
        .reverse();
      slowBodyWrap.replaceChildren();
      if (!filteredSlow.length) {
        slowBodyWrap.append(el("div", "empty", "No slow SQL, slow coordination, or error events recorded."));
      } else {
        const tbl = el("table");
        const thead = el("thead");
        const hr = el("tr");
        for (const h of ["Time", "Kind", "Operation", "Request ID", "Detail / SQL Fingerprint", "Duration", "Error"])
          hr.append(el("th", "", h));
        thead.append(hr);
        const tbody = el("tbody");
        for (const ev of filteredSlow) {
          const tr = el("tr");
          tr.append(el("td", "mono", fmtTime(ev.time)));
          const kindTd = el("td");
          kindTd.append(
            badge(
              ev.kind === "sql"
                ? "SQL · " + (ev.db || "?")
                : ev.kind === "coordination"
                  ? "Coord · " + (ev.phase || "?")
                  : "Request",
              ev.error ? "err" : "warn",
              true,
            ),
          );
          tr.append(kindTd);
          tr.append(el("td", "mono", ev.operation));
          tr.append(el("td", "mono", ev.requestId || "—"));
          tr.append(el("td", "mono sql-fp", ev.fingerprint || (ev.phase ? "phase=" + ev.phase : "—")));
          tr.append(el("td", "mono", fmtMs(ev.durationMs)));
          tr.append(el("td", "", ev.error || "—"));
          tbody.append(tr);
        }
        tbl.append(thead, tbody);
        slowBodyWrap.append(tbl);
      }
    };

    srcSelect.addEventListener("change", () => {
      obsSourceFilter = srcSelect.value;
      populateFiltered();
    });
    slowCheck.addEventListener("change", () => {
      obsSlowOnly = slowCheck.checked;
      populateFiltered();
    });
    populateFiltered();

    frag.append(reqSec);
    frag.append(slowSec);

    // 4. SQL Fingerprint Stats Top
    const sqlSec = makeSection("SQL Fingerprint Stats (Top)", String(obs.sqlStats.length));
    if (!obs.sqlStats.length) {
      sqlSec.append(el("div", "empty", "No SQL statements recorded yet."));
    } else {
      const tbl = el("table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["DB", "Op", "SQL Fingerprint", "Count", "Total", "Max", "Slow", "Errors"])
        hr.append(el("th", "", h));
      thead.append(hr);
      const tbody = el("tbody");
      for (const stat of obs.sqlStats) {
        const tr = el("tr");
        const dbTd = el("td");
        dbTd.append(badge(stat.db, stat.db === "state" ? "info" : "muted", true));
        tr.append(dbTd);
        tr.append(el("td", "mono", stat.op));
        tr.append(el("td", "mono sql-fp", stat.fingerprint));
        tr.append(el("td", "mono", String(stat.count)));
        tr.append(el("td", "mono", fmtMs(stat.totalMs)));
        tr.append(el("td", "mono", fmtMs(stat.maxMs)));
        const slowTd = el("td", "mono");
        slowTd.append(
          stat.slowCount > 0 ? badge(String(stat.slowCount), "warn", true) : document.createTextNode("0"),
        );
        tr.append(slowTd);
        const errTd = el("td", "mono");
        errTd.append(
          stat.errorCount > 0 ? badge(String(stat.errorCount), "err", true) : document.createTextNode("0"),
        );
        tr.append(errTd);
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      sqlSec.append(tbl);
    }
    frag.append(sqlSec);

    return frag;
  };

  const renderOverview = (data) => {
    const frag = document.createDocumentFragment();
    const head = el("div", "detail-head");
    const left = el("div");
    left.append(
      el("h2", "detail-title", "Overview & Observability"),
      el("div", "detail-sub mono", data.stateDir),
    );
    head.append(left, badge("PID " + data.pid, "info"));
    frag.append(head);

    const grid = el("div", "grid");
    const peers = data.swarms.reduce((n, s) => n + s.connections.peers.length, 0);
    const pivots = data.swarms.filter((s) => s.role === "pivot").length;
    const stats = [
      ["PID", String(data.pid), true],
      ["Uptime", fmtUptime(data.startedAt), false],
      ["Swarms", data.swarms.length + (pivots ? " (" + pivots + " pivot)" : ""), false],
      ["Kubo Peers", String(peers), false],
      ["Listen / Sync", data.listen + " · " + data.syncInterval + "s", false],
    ];
    if (data.observability) {
      stats.push(
        ["Active Tasks", String(data.observability.activeTasks.length), true],
        ["Slow / Error Events", String(data.observability.slowEvents.length), true],
      );
    }
    for (const [k, v, mono] of stats) {
      const box = el("div", "stat");
      box.append(el("div", "k", k), el("div", mono ? "v mono" : "v", v));
      grid.append(box);
    }
    frag.append(grid);

    if (data.observability) {
      frag.append(renderObservabilitySections(data.observability));
    }

    const swSec = makeSection("Registered Swarms", String(data.swarms.length));
    if (!data.swarms.length) {
      swSec.append(el("div", "empty", "No registered Swarms in this state directory."));
    } else {
      const tbl = el("table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["Swarm", "Role", "Receipt RPC", "Sync", "Peers", "Status"])
        hr.append(el("th", "", h));
      thead.append(hr);
      const tbody = el("tbody");
      for (const s of data.swarms) {
        const tr = el("tr", "clickable");
        tr.addEventListener("click", () => selectView(s.url));
        const nameCell = el("td");
        nameCell.append(
          el("div", "", swarmLabel(s)),
          el("div", "mono", s.scopeId || s.url),
        );
        tr.append(nameCell);
        const roleTd = el("td");
        roleTd.append(badge(s.role, s.role === "pivot" ? "info" : "muted", true));
        tr.append(roleTd);
        const rpcTd = el("td");
        rpcTd.append(
          s.role === "pivot" || s.receiptRpc.active
            ? badge(s.receiptRpc.active ? "Listening" : "Inactive", s.receiptRpc.active ? "ok" : "warn", true)
            : el("span", "empty", "—"),
        );
        tr.append(rpcTd);
        const syncTd = el("td");
        syncTd.append(badge(s.sync.status, s.sync.status === "ok" ? "ok" : s.sync.status === "error" ? "err" : "muted", true));
        tr.append(syncTd);
        tr.append(el("td", "mono", String(s.connections.peers.length)));
        const stTd = el("td");
        stTd.append(badge(s.error ? "Error" : s.running ? "Running" : "Idle", swarmTone(s), true));
        tr.append(stTd);
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      swSec.append(tbl);
    }
    frag.append(swSec);
    frag.append(renderLogSection(data, null));
    detailEl.replaceChildren(frag);
  };

  const renderSwarmDetail = (data, s) => {
    const frag = document.createDocumentFragment();

    const head = el("div", "detail-head");
    const left = el("div");
    left.append(
      el("h2", "detail-title", (s.alias ? s.alias + " · " : "") + (s.name || s.url)),
      el("div", "detail-sub mono", s.url),
    );
    const badges = el("div", "badges");
    badges.append(
      badge(s.running ? "Running" : "Idle", s.running ? "ok" : "warn"),
      badge(s.role === "pivot" ? "Pivot" : s.role === "member" ? "Member" : "Role unknown", s.role === "pivot" ? "info" : "muted"),
    );
    if (s.role === "pivot" || s.receiptRpc.active) {
      badges.append(badge(
        "Receipt RPC: " + (s.receiptRpc.active ? "Listening" : "Inactive"),
        s.receiptRpc.active ? "ok" : "warn",
      ));
    }
    head.append(left, badges);
    frag.append(head);

    if (s.error) {
      frag.append(el("div", "err-box", "Daemon error: " + s.error));
    }

    // Section 1: Identity & Network
    const idSec = makeSection("Identity & Network", "Updated " + fmtTime(s.updatedAt));
    const idMeta = el("div", "meta");
    idMeta.append(
      makeMetaItem("Scope / Epoch", (s.scopeId || "—") + (s.epoch !== null ? " · epoch " + s.epoch : ""), true),
      makeMetaItem("Peer ID", s.peerId, true),
      makeMetaItem("Account Public Key", s.account, true),
      makeMetaItem("Control-Plane Verified", fmtTime(s.verifiedAt), false),
    );
    if (s.role === "pivot" || s.receiptRpc.active) {
      idMeta.append(
        makeMetaItem(
          "Receipt RPC",
          (s.receiptRpc.active ? "Listening · " : "Inactive · ") +
            s.receiptRpc.protocol +
            (s.receiptRpc.headId ? " (head " + s.receiptRpc.headId + ")" : ""),
          true,
        ),
      );
    }
    idSec.append(idMeta);
    frag.append(idSec);

    // Section 2: HEAD / State & Artifact Sync
    const syncSec = makeSection(
      "HEAD / State & Artifact Sync",
      "Last ok: " + fmtTime(s.sync.lastSuccessAt) + " · Next: " + fmtTime(s.sync.nextSyncAt),
    );
    const syncRow = el("div", "sync-row");
    syncRow.append(
      badge("Sync: " + s.sync.status, s.sync.status === "ok" ? "ok" : s.sync.status === "error" ? "err" : "muted"),
      renderSyncPill("Skills", s.sync.skills),
      renderSyncPill("Type Skills", s.sync.typeSkills),
      renderSyncPill("Templates", s.sync.templates),
      renderSyncPill("Registry", s.sync.registry),
    );
    syncSec.append(syncRow);
    const syncMeta = el("div", "meta");
    syncMeta.append(
      makeMetaItem("HEAD CID", s.sync.headCid, true),
      makeMetaItem("State CID", s.sync.stateCid, true),
      makeMetaItem("Last Attempt", fmtTime(s.sync.lastAttemptAt), false),
    );
    syncSec.append(syncMeta);
    if (s.sync.error) {
      const box = el("div", "err-box", "Sync error: " + s.sync.error);
      box.style.marginTop = "10px";
      syncSec.append(box);
    }
    frag.append(syncSec);

    // Section 3: Pivot Probes & Cooldown
    const pivSec = makeSection("Pivot Probes & Cooldown", String(s.pivots.length));
    if (!s.pivots.length) {
      pivSec.append(el("div", "empty", "No remote Pivot candidates observed."));
    } else {
      const tbl = el("table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["Peer ID", "State", "Probe", "Failures", "Cooldown / Retry", "Error"])
        hr.append(el("th", "", h));
      thead.append(hr);
      const tbody = el("tbody");
      for (const p of s.pivots) {
        const tr = el("tr");
        tr.append(el("td", "mono", p.peerId));
        const st = el("td");
        if (p.selected) st.append(badge("selected", "ok", true));
        else if (p.cooldown) st.append(badge("cooldown", "warn", true));
        else st.append(badge("candidate", "muted", true));
        tr.append(st);
        tr.append(el("td", "", p.probe + (p.probedAt ? " (" + fmtTime(p.probedAt) + ")" : "")));
        tr.append(el("td", "mono", String(p.failures)));
        tr.append(el("td", "mono", p.cooldown && p.retryAt ? fmtTime(p.retryAt) : "—"));
        tr.append(el("td", "", p.error || "—"));
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      pivSec.append(tbl);
    }
    frag.append(pivSec);

    // Section 4: Kubo Connections
    const connSec = makeSection(
      "Kubo Connections (" + s.connections.peers.length + ")",
      "Observed: " + fmtTime(s.connections.observedAt),
    );
    if (s.connections.error) {
      const box = el("div", "err-box", s.connections.error);
      box.style.marginBottom = "10px";
      connSec.append(box);
    }
    if (!s.connections.peers.length) {
      connSec.append(el("div", "empty", "No active Kubo peer connections."));
    } else {
      const tbl = el("table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["Peer ID", "Transport", "Address"]) hr.append(el("th", "", h));
      thead.append(hr);
      const tbody = el("tbody");
      for (const c of s.connections.peers) {
        const tr = el("tr");
        tr.append(el("td", "mono", c.peerId));
        const tdT = el("td");
        tdT.append(badge(c.transport, c.transport === "direct" ? "ok" : "info", true));
        tr.append(tdT);
        tr.append(el("td", "mono", c.address));
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      connSec.append(tbl);
    }
    frag.append(connSec);

    // Section 5: Swarm Diagnostic Logs
    frag.append(renderLogSection(data, s.url));
    detailEl.replaceChildren(frag);
  };

  const render = (data) => {
    const active = document.activeElement;
    const keepFilterFocus = active && active.id === "log-filter-input";
    const selStart = keepFilterFocus ? active.selectionStart : null;
    const selEnd = keepFilterFocus ? active.selectionEnd : null;

    lastData = data;
    banner.hidden = true;
    updatedAt.textContent = "Updated " + fmtTime(data.updatedAt);
    liveBadge.className = "badge " + (polling ? "b-ok" : "b-warn");
    liveBadge.textContent = polling ? "Live · 3s" : "Paused";

    if (
      selectedId === null ||
      (selectedId !== OVERVIEW_ID && !data.swarms.some((s) => s.url === selectedId))
    ) {
      selectedId = data.swarms.length ? data.swarms[0].url : OVERVIEW_ID;
    }

    renderSidebar(data);
    if (selectedId === OVERVIEW_ID) {
      renderOverview(data);
    } else {
      const current = data.swarms.find((s) => s.url === selectedId);
      if (current) renderSwarmDetail(data, current);
      else renderOverview(data);
    }

    if (keepFilterFocus) {
      const nextInput = document.getElementById("log-filter-input");
      if (nextInput) {
        nextInput.focus();
        if (selStart !== null && selEnd !== null) {
          nextInput.setSelectionRange(selStart, selEnd);
        }
      }
    }
  };

  const poll = async () => {
    try {
      const res = await fetch("/api/status", { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      render(data);
    } catch (err) {
      liveBadge.className = "badge b-err";
      liveBadge.textContent = "Disconnected";
      banner.hidden = false;
      banner.textContent =
        "Cannot reach daemon status endpoint (" +
        (err && err.message ? err.message : String(err)) +
        ").";
    }
  };

  const schedule = () => {
    if (timer) clearInterval(timer);
    timer = polling ? setInterval(poll, 3000) : null;
  };

  toggleBtn.addEventListener("click", () => {
    polling = !polling;
    toggleBtn.textContent = polling ? "Pause (3s)" : "Resume (3s)";
    if (lastData) {
      liveBadge.className = "badge " + (polling ? "b-ok" : "b-warn");
      liveBadge.textContent = polling ? "Live · 3s" : "Paused";
    }
    schedule();
    if (polling) void poll();
  });
  refreshBtn.addEventListener("click", () => void poll());

  void poll();
  schedule();
})();
</script>
</body>
</html>
`;

export function renderDaemonUiHtml(): string {
  return daemonUiHtml;
}
