import type {
  HubInfoResponse,
  HubMemberSummary,
  HubPendingRequest,
} from "./hub-protocol.js";

export type HubUiMode = "remote-proxy" | "same-host-local";

export type HubUiReadOnlyReason =
  "read-only-flag" | "not-owner" | "trust-verification-failed" | null;

export type HubUiChangeKind = "fs" | "membership" | "profiles" | "authority";

export interface HubUiHistoryEntry {
  seq: number;
  snapshotCid: string;
  updatedAt: string;
  fsRootCid: string;
  membershipCid: string;
  profilesCid: string;
  authorityCid: string;
  changes: HubUiChangeKind[];
  current: boolean;
}

export interface HubUiAuthorityKeyEntry {
  publicKey: string;
  active: boolean;
  role?: "primary" | "standby";
  syncLagSeq?: number | null;
  health?: "ok" | "lagging" | "unreachable" | "unknown";
}

export interface HubUiTrustStatus {
  verified: boolean;
  errorCode?: string;
  reason?: string;
  headSignatureValid: boolean;
  authoritySignatureValid: boolean;
  hubKeyAuthorized: boolean;
  signedAtFresh: boolean;
  verifiedAt: string;
}

export interface HubUiStorageTelemetry {
  available: boolean;
  scope: "same-host-local" | "remote-only";
  hubDir?: string;
  blockCount?: number;
  totalBytes?: number;
  maxHistory?: number;
  note: string;
}

export interface HubUiPolicyBaseline {
  source: "default-baseline";
  maxPendingRequests: number;
  requestTtlMs: number;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  maxJoinRequestBodyBytes: number;
  note: string;
}

export interface HubUiInvites {
  joinCommand: string;
  connectCommand: string;
}

export interface HubOwnerUiMemberRow extends HubMemberSummary {
  isOwner: boolean;
  immutable: boolean;
}

export interface HubOwnerUiSnapshot {
  v: 1;
  fetchedAt: string;
  mode: HubUiMode;
  target: {
    hubUrl: string;
    expectedOwner: string;
    source: "static" | "swarm-config" | "variable-service";
    alias?: string;
  };
  session: {
    localPublicKey: string;
    isOwner: boolean;
    readOnlyFlag: boolean;
    writable: boolean;
    readOnlyReason: HubUiReadOnlyReason;
    readOnlyMessage?: string;
  };
  trust: HubUiTrustStatus;
  info?: HubInfoResponse & { capabilities?: Record<string, unknown> };
  pointers?: {
    headCid: string;
    snapshotCid: string;
    fsRootCid: string;
    membershipCid: string;
    profilesCid: string;
    authorityCid: string;
    updatedAt: string;
  };
  authority?: {
    authorityEpoch: number;
    updatedAt: string;
    authorityCid: string;
    authorizedHubKeys: string[];
    keys: HubUiAuthorityKeyEntry[];
  };
  history: HubUiHistoryEntry[];
  historyWindow: {
    observedCount: number;
    configuredMax: number | null;
    defaultMax: number;
    source: "same-host-local" | "default-baseline";
  };
  requests: {
    available: boolean;
    reason?: string;
    items: HubPendingRequest[];
    pendingCount: number;
    maxPendingRequests: number;
  };
  members: {
    available: boolean;
    reason?: string;
    items: HubOwnerUiMemberRow[];
    totalCount: number;
    rwCount: number;
    roCount: number;
  };
  storage: HubUiStorageTelemetry;
  policy: HubUiPolicyBaseline;
  invites: HubUiInvites;
  upstreamError?: {
    status: number;
    code: string;
    message: string;
  };
}

export interface RenderHubOwnerUiHtmlOptions {
  csrfToken: string;
  scriptNonce: string;
  mode: HubUiMode;
  writable: boolean;
}

export function redactHubUiText(
  text: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.split(secret).join("[redacted]");
    }
  }
  sanitized = sanitized.replace(
    /IPAB-Ed25519\s+(?:[a-zA-Z]+=(?:"[^"]*"|\\"(?:\\.|[^"\\])*\\")(?:\s*,\s*)?)+/gi,
    "IPAB-Ed25519 [redacted]",
  );
  sanitized = sanitized.replace(
    /IPAB-Ed25519\s+(?!\[redacted\])[^\r\n{}]+/gi,
    "IPAB-Ed25519 [redacted]",
  );
  sanitized = sanitized.replace(
    /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    "Bearer [redacted]",
  );
  sanitized = sanitized.replace(
    /("privateKey"\s*:\s*")[^"]+(")/gi,
    "$1[redacted]$2",
  );
  sanitized = sanitized.replace(
    /("privatePkcs8"\s*:\s*")[^"]+(")/gi,
    "$1[redacted]$2",
  );
  return sanitized.slice(0, 2048);
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

const HUB_UI_STYLE = `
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
button:hover:not(:disabled){border-color:var(--accent)}
button:disabled,select:disabled,input:disabled{opacity:.55;cursor:not-allowed}
.btn-primary{background:var(--accent);color:#fff;border-color:var(--accent);font-weight:600}
.btn-primary:hover:not(:disabled){filter:brightness(1.08);border-color:var(--accent)}
.btn-danger{background:var(--err-bg);color:var(--err);border-color:var(--err);font-weight:600}
.btn-danger:hover:not(:disabled){background:var(--err);color:#fff}
.btn-sm{padding:3px 8px;font-size:12px}
.copy-btn{padding:2px 7px;font-size:11px;font-family:var(--sans)}
.shell{display:grid;grid-template-columns:270px minmax(0,1fr);flex:1;min-height:0}
.sidebar{background:var(--surface);border-right:1px solid var(--border);display:flex;flex-direction:column;min-height:0;overflow:auto;padding:14px 12px;gap:14px}
.nav-group-label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);padding:0 8px 6px;display:flex;justify-content:space-between;align-items:center}
.nav-list{display:flex;flex-direction:column;gap:4px}
.nav-item{width:100%;text-align:left;background:transparent;border:1px solid transparent;border-radius:8px;padding:9px 10px;display:flex;flex-direction:column;gap:4px;transition:background .12s,border-color .12s}
.nav-item:hover{background:var(--surface-2);border-color:var(--border)}
.nav-item.active{background:var(--accent-bg);border-color:var(--accent)}
.nav-item-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.nav-name{font-weight:600;font-size:13px;display:flex;align-items:center;gap:7px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dot{width:8px;height:8px;border-radius:50%;flex:none;display:inline-block}
.dot-ok{background:var(--ok)}
.dot-warn{background:var(--warn)}
.dot-err{background:var(--err)}
.dot-muted{background:var(--muted)}
.side-foot{margin-top:auto;padding:10px;border-top:1px solid var(--border);font-size:12px;color:var(--muted);display:flex;flex-direction:column;gap:6px;overflow-wrap:anywhere}
.side-foot strong{color:var(--text);font-weight:600}
.main{overflow:auto;padding:20px 24px;min-width:0}
.main-inner{max-width:1080px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.badge{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid transparent;white-space:nowrap}
.badge-sm{padding:1px 6px;font-size:11px}
.b-ok{color:var(--ok);background:var(--ok-bg)}
.b-warn{color:var(--warn);background:var(--warn-bg)}
.b-err{color:var(--err);background:var(--err-bg)}
.b-info{color:var(--accent);background:var(--accent-bg)}
.b-muted{color:var(--muted);background:transparent;border-color:var(--border)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
.stat,.section-card{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:16px}
.stat.clickable{cursor:pointer;text-align:left;width:100%}
.stat.clickable:hover{border-color:var(--accent);background:var(--surface-2)}
.stat .k{font-size:12px;color:var(--muted)}
.stat .v{font-size:16px;font-weight:650;margin-top:3px;word-break:break-word;font-variant-numeric:tabular-nums}
.stat .sub{font-size:11px;color:var(--muted);margin-top:3px;font-variant-numeric:tabular-nums}
.mono{font-family:var(--mono);font-size:12px;font-variant-numeric:tabular-nums}
.num{font-variant-numeric:tabular-nums}
.detail-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid var(--border)}
.detail-title{font-size:20px;font-weight:650;margin:0}
.detail-sub{font-size:12px;color:var(--muted);margin-top:4px;overflow-wrap:anywhere}
.badges{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.section-head{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.section-title{font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:0}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px 18px;font-size:13px}
.meta-item{min-width:0;overflow-wrap:anywhere;word-break:break-word;display:flex;flex-direction:column;gap:3px}
.meta-label{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.03em;color:var(--muted)}
.val-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.banner-box{padding:11px 14px;border-radius:8px;font-size:13px;word-break:break-word;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.banner-err{background:var(--err-bg);color:var(--err);border:1px solid var(--err)}
.banner-warn{background:var(--warn-bg);color:var(--warn);border:1px solid var(--warn)}
.banner-info{background:var(--accent-bg);color:var(--accent);border:1px solid var(--accent)}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}
.toolbar input[type="search"],.toolbar input[type="text"]{flex:1;min-width:190px}
.form-box{background:var(--surface-2);border:1px solid var(--border);border-radius:8px;padding:12px;display:flex;flex-direction:column;gap:10px;margin-bottom:12px}
.form-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.form-row input{flex:1;min-width:220px}
.code-block{background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 12px;font-family:var(--mono);font-size:12px;overflow-wrap:anywhere;word-break:break-all;display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.progress-track{height:8px;border-radius:999px;background:var(--surface-2);border:1px solid var(--border);overflow:hidden;margin:6px 0}
.progress-bar{height:100%;background:var(--accent);transition:width .18s}
.progress-bar.warn{background:var(--warn)}
.progress-bar.err{background:var(--err)}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border);vertical-align:top;overflow-wrap:anywhere;word-break:break-word}
th{color:var(--muted);font-weight:600;background:var(--surface-2)}
tr:last-child td{border-bottom:none}
.actions-cell{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.empty{color:var(--muted);font-size:13px;padding:8px 0;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.skeleton{height:68px;border-radius:10px;background:var(--surface-2);border:1px solid var(--border)}
dialog.confirm-dialog{background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:12px;padding:18px 20px;max-width:520px;width:calc(100% - 32px);box-shadow:0 12px 36px rgba(0,0,0,.28)}
dialog.confirm-dialog::backdrop{background:rgba(13,18,24,.58)}
.dialog-title{margin:0 0 8px;font-size:17px;font-weight:650}
.dialog-body{font-size:13px;color:var(--text);display:flex;flex-direction:column;gap:10px;overflow-wrap:anywhere}
.dialog-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.toast-stack{position:fixed;right:18px;bottom:18px;display:flex;flex-direction:column;gap:8px;z-index:50;max-width:380px}
.toast{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px 14px;font-size:13px;box-shadow:0 6px 20px rgba(0,0,0,.18);overflow-wrap:anywhere}
.toast.ok{border-color:var(--ok);color:var(--ok);background:var(--ok-bg)}
.toast.err{border-color:var(--err);color:var(--err);background:var(--err-bg)}
.toast.info{border-color:var(--accent);color:var(--accent);background:var(--accent-bg)}
.muted{color:var(--muted)}
.small{font-size:12px}
@media (max-width:860px){
  .app{height:auto;min-height:100vh}
  .shell{grid-template-columns:1fr}
  .sidebar{border-right:none;border-bottom:1px solid var(--border);max-height:none}
  .main{padding:16px}
}
`;

const HUB_UI_SCRIPT = String.raw`
(() => {
  const csrfMeta = document.querySelector('meta[name="ipab-csrf-token"]');
  const csrfToken = csrfMeta ? csrfMeta.getAttribute("content") || "" : "";

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const badge = (text, tone, sm) =>
    el("span", "badge " + (sm ? "badge-sm " : "") + "b-" + tone, text);
  const shortKey = (value, head = 10, tail = 6) => {
    if (!value) return "—";
    const s = String(value);
    return s.length <= head + tail + 1 ? s : s.slice(0, head) + "…" + s.slice(-tail);
  };
  const fmtTime = (iso) => {
    if (!iso) return "—";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
  };
  const fmtBytes = (bytes) => {
    if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let val = bytes;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return (idx === 0 ? String(val) : val.toFixed(2)) + " " + units[idx];
  };
  const fmtRelativeRemaining = (expiresIso) => {
    const ms = Date.parse(expiresIso) - Date.now();
    if (!Number.isFinite(ms)) return { text: "—", urgent: false };
    if (ms <= 0) return { text: "Expired", urgent: true };
    const hours = Math.floor(ms / 3600000);
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    if (days > 0) return { text: days + "d " + remHours + "h left", urgent: false };
    const mins = Math.floor((ms % 3600000) / 60000);
    return { text: hours + "h " + mins + "m left", urgent: hours < 24 };
  };
  const isValidPubkeyShape = (value) => /^[A-Za-z0-9_-]{42,44}$/.test(value.trim());

  const VIEWS = [
    { id: "overview", label: "Overview" },
    { id: "requests", label: "Join Requests" },
    { id: "members", label: "Members" },
    { id: "authority", label: "Hub Authority" },
  ];

  let activeView = "overview";
  let snapshot = null;
  let pendingSnapshot = null;
  let polling = true;
  let pollTimer = null;
  let fetchInFlight = false;
  let queuedForceRefresh = false;
  let requestFilter = "";
  let memberFilter = "";
  let memberPermFilter = "all";
  let addMemberOpen = false;
  let addMemberPubkey = "";
  let addMemberPerm = "rw";
  let inviteJoinCode = "";
  let inviteAlias = "";
  let newHubKeyInput = "";
  let replaceTargetKey = "";
  let replaceNewKeyInput = "";
  const busyKeys = new Set();
  const rejectConfirmIds = new Set();
  const requestPermChoice = new Map();

  const swarmBadge = document.getElementById("swarm-badge");
  const trustBadge = document.getElementById("trust-badge");
  const modeBadge = document.getElementById("mode-badge");
  const updatedAtEl = document.getElementById("updated-at");
  const pendingUpdateBtn = document.getElementById("apply-pending");
  const togglePollBtn = document.getElementById("toggle-poll");
  const refreshBtn = document.getElementById("refresh-now");
  const shortcutsBtn = document.getElementById("open-shortcuts");
  const navListEl = document.getElementById("nav-list");
  const sideFootEl = document.getElementById("side-foot");
  const bannersEl = document.getElementById("banners");
  const mainContentEl = document.getElementById("main-content");
  const toastStackEl = document.getElementById("toast-stack");
  const confirmDialog = document.getElementById("confirm-dialog");
  const shortcutsDialog = document.getElementById("shortcuts-dialog");

  const showToast = (message, tone = "info") => {
    const item = el("div", "toast " + tone, message);
    toastStackEl.appendChild(item);
    window.setTimeout(() => {
      item.remove();
    }, 4500);
  };

  const copyText = async (text, label) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast("Copied " + label + " to clipboard.", "ok");
    } catch {
      showToast("Clipboard unavailable; select and copy manually.", "err");
    }
  };

  const makeCopyButton = (text, label) => {
    const btn = el("button", "copy-btn", "Copy");
    btn.type = "button";
    btn.setAttribute("aria-label", "Copy " + label);
    btn.addEventListener("click", () => {
      void copyText(text, label);
    });
    return btn;
  };

  const makeMonoValue = (full, label, head = 12, tail = 8) => {
    const wrap = el("span", "val-row");
    const code = el("span", "mono", shortKey(full, head, tail));
    code.title = full;
    wrap.append(code, makeCopyButton(full, label));
    return wrap;
  };

  const isUserInteracting = () => {
    if (confirmDialog.open || shortcutsDialog.open) return true;
    const active = document.activeElement;
    if (!active || !mainContentEl.contains(active)) return false;
    const tag = active.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  };

  const postApi = async (path, payload) => {
    const res = await fetch(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ipab-csrf-token": csrfToken,
      },
      body: JSON.stringify(payload),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const errObj = data && data.error ? data.error : {};
      const err = new Error(errObj.message || "Request failed (HTTP " + res.status + ")");
      err.status = res.status;
      err.code = errObj.code || "ERROR";
      err.details = errObj.details;
      throw err;
    }
    return data;
  };

  const openConfirmModal = (opts) => {
    confirmDialog.replaceChildren();
    const titleEl = el("h2", "dialog-title", opts.title);
    const bodyEl = el("div", "dialog-body");
    for (const para of opts.paragraphs) {
      bodyEl.appendChild(el("p", para.cls || "", para.text));
    }
    if (opts.codeText) {
      bodyEl.appendChild(el("div", "code-block", opts.codeText));
    }
    let typedInput = null;
    if (opts.requireTypedMatch) {
      const label = el(
        "label",
        "small",
        'Type "' + opts.requireTypedMatch + '" to confirm this action:',
      );
      typedInput = el("input", "mono");
      typedInput.type = "text";
      typedInput.autocomplete = "off";
      typedInput.placeholder = opts.requireTypedMatch;
      bodyEl.append(label, typedInput);
    }
    const actionsEl = el("div", "dialog-actions");
    const cancelBtn = el("button", "", "Cancel");
    cancelBtn.type = "button";
    const confirmBtn = el(
      "button",
      opts.danger ? "btn-danger" : "btn-primary",
      opts.confirmLabel,
    );
    confirmBtn.type = "button";
    if (opts.requireTypedMatch) {
      confirmBtn.disabled = true;
      typedInput.addEventListener("input", () => {
        confirmBtn.disabled = typedInput.value.trim() !== opts.requireTypedMatch;
      });
    }
    const closeAndFlush = () => {
      if (confirmDialog.open) confirmDialog.close();
      if (pendingSnapshot) {
        snapshot = pendingSnapshot;
        pendingSnapshot = null;
        pendingUpdateBtn.hidden = true;
        renderAll();
      }
    };
    cancelBtn.addEventListener("click", closeAndFlush);
    confirmBtn.addEventListener("click", async () => {
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      try {
        await opts.onConfirm();
        closeAndFlush();
      } catch (cause) {
        showToast(cause instanceof Error ? cause.message : String(cause), "err");
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    });
    actionsEl.append(cancelBtn, confirmBtn);
    confirmDialog.append(titleEl, bodyEl, actionsEl);
    confirmDialog.showModal();
  };

  const renderTopbar = () => {
    if (!snapshot) {
      swarmBadge.textContent = "Connecting…";
      trustBadge.className = "badge b-info";
      trustBadge.textContent = "Verifying…";
      return;
    }
    const swarmName =
      (snapshot.info && snapshot.info.name) ||
      snapshot.target.alias ||
      snapshot.target.hubUrl;
    swarmBadge.textContent = swarmName;

    if (snapshot.upstreamError) {
      trustBadge.className = "badge b-err";
      trustBadge.textContent = "Upstream " + snapshot.upstreamError.code;
    } else if (snapshot.trust.verified) {
      trustBadge.className = "badge b-ok";
      trustBadge.textContent =
        "Verified · hub " +
        shortKey(snapshot.info ? snapshot.info.hubPublicKey : "", 8, 4);
    } else {
      trustBadge.className = "badge b-err";
      trustBadge.textContent = "Trust verification failed";
    }

    modeBadge.className = "badge b-muted";
    modeBadge.textContent =
      (snapshot.mode === "same-host-local" ? "Local Hub" : "Remote Proxy") +
      (snapshot.session.writable ? " · Writable" : " · Read-only");
    updatedAtEl.textContent = "Updated " + fmtTime(snapshot.fetchedAt);
  };

  const renderSidebar = () => {
    navListEl.replaceChildren();
    for (const view of VIEWS) {
      const btn = el(
        "button",
        "nav-item" + (activeView === view.id ? " active" : ""),
      );
      btn.type = "button";
      if (activeView === view.id) btn.setAttribute("aria-current", "page");
      const top = el("div", "nav-item-top");
      const nameWrap = el("span", "nav-name");
      let dotCls = "dot dot-ok";
      let countBadge = null;
      if (snapshot) {
        if (view.id === "overview") {
          dotCls = snapshot.trust.verified && !snapshot.upstreamError ? "dot dot-ok" : "dot dot-err";
        } else if (view.id === "requests") {
          const pct = snapshot.requests.maxPendingRequests
            ? snapshot.requests.pendingCount / snapshot.requests.maxPendingRequests
            : 0;
          dotCls = !snapshot.requests.available
            ? "dot dot-muted"
            : pct >= 0.9
              ? "dot dot-err"
              : pct >= 0.75
                ? "dot dot-warn"
                : "dot dot-ok";
          countBadge = badge(
            snapshot.requests.available ? String(snapshot.requests.pendingCount) : "—",
            pct >= 0.9 ? "err" : pct >= 0.75 ? "warn" : "info",
            true,
          );
        } else if (view.id === "members") {
          dotCls = snapshot.members.available ? "dot dot-ok" : "dot dot-muted";
          countBadge = badge(
            snapshot.members.available ? String(snapshot.members.totalCount) : "—",
            "muted",
            true,
          );
        } else if (view.id === "authority") {
          dotCls = snapshot.trust.hubKeyAuthorized ? "dot dot-ok" : "dot dot-err";
          countBadge = badge(
            snapshot.authority ? "e" + snapshot.authority.authorityEpoch : "—",
            snapshot.trust.hubKeyAuthorized ? "muted" : "err",
            true,
          );
        }
      } else {
        dotCls = "dot dot-muted";
      }
      nameWrap.append(el("span", dotCls), document.createTextNode(view.label));
      top.appendChild(nameWrap);
      if (countBadge) top.appendChild(countBadge);
      btn.appendChild(top);
      btn.addEventListener("click", () => {
        activeView = view.id;
        renderAll();
      });
      navListEl.appendChild(btn);
    }

    sideFootEl.replaceChildren();
    if (snapshot) {
      const hubRow = el("div");
      hubRow.append(el("strong", "", "Hub: "), document.createTextNode(snapshot.target.hubUrl));
      const ownerRow = el("div", "val-row");
      ownerRow.append(
        el("strong", "", "Owner: "),
        makeMonoValue(snapshot.target.expectedOwner, "Owner public key", 8, 6),
      );
      const localRow = el("div", "val-row");
      localRow.append(
        el("strong", "", "Local: "),
        makeMonoValue(snapshot.session.localPublicKey, "Local public key", 8, 6),
      );
      sideFootEl.append(hubRow, ownerRow, localRow);
    }
  };

  const renderBanners = () => {
    bannersEl.replaceChildren();
    if (!snapshot) return;

    if (snapshot.upstreamError) {
      const box = el("div", "banner-box banner-err");
      box.setAttribute("role", "alert");
      const text = el(
        "span",
        "",
        "Hub error (" +
          snapshot.upstreamError.status +
          " " +
          snapshot.upstreamError.code +
          "): " +
          snapshot.upstreamError.message,
      );
      const retry = el("button", "btn-sm", "Retry now");
      retry.type = "button";
      retry.addEventListener("click", () => {
        void loadSnapshot(true);
      });
      box.append(text, retry);
      bannersEl.appendChild(box);
    } else if (!snapshot.trust.verified) {
      const box = el("div", "banner-box banner-err");
      box.setAttribute("role", "alert");
      box.appendChild(
        el(
          "span",
          "",
          "CRITICAL: Hub trust chain verification failed — all write operations are blocked. " +
            (snapshot.trust.reason || "Check Hub authority and headSignature."),
        ),
      );
      bannersEl.appendChild(box);
    }

    if (!snapshot.session.writable && snapshot.session.readOnlyReason !== "trust-verification-failed") {
      const cls =
        snapshot.session.readOnlyReason === "not-owner"
          ? "banner-box banner-warn"
          : "banner-box banner-info";
      const box = el("div", cls);
      box.setAttribute("role", "status");
      box.textContent =
        snapshot.session.readOnlyMessage ||
        "Read-only mode active; write actions are disabled.";
      bannersEl.appendChild(box);
    }
  };

  const buildJoinSnippet = () => {
    if (!snapshot) return { join: "", connect: "" };
    const baseJoin = [
      "ipab swarm join",
      snapshot.target.hubUrl,
      "--owner",
      snapshot.target.expectedOwner,
    ];
    const baseConnect = [
      "ipab swarm connect",
      snapshot.target.hubUrl,
      "--owner",
      snapshot.target.expectedOwner,
    ];
    const codeVal = inviteJoinCode.trim();
    const aliasVal = inviteAlias.trim();
    if (codeVal) baseJoin.push("--code", JSON.stringify(codeVal));
    if (aliasVal) {
      baseJoin.push("--alias", aliasVal);
      baseConnect.push("--alias", aliasVal);
    }
    return { join: baseJoin.join(" "), connect: baseConnect.join(" ") };
  };

  const renderOverview = (root) => {
    const head = el("div", "detail-head");
    const left = el("div");
    left.append(
      el("h2", "detail-title", "Overview"),
      el(
        "div",
        "detail-sub",
        snapshot.info
          ? "Swarm " + snapshot.info.swarmId + " · " + snapshot.info.name
          : snapshot.target.hubUrl,
      ),
    );
    const rightBadges = el("div", "badges");
    rightBadges.appendChild(
      badge(
        snapshot.trust.verified ? "2-hop Verified" : "Unverified",
        snapshot.trust.verified ? "ok" : "err",
      ),
    );
    rightBadges.appendChild(
      badge(
        snapshot.session.writable ? "Owner Writable" : "Read-only",
        snapshot.session.writable ? "ok" : "warn",
      ),
    );
    head.append(left, rightBadges);
    root.appendChild(head);

    const kpiGrid = el("div", "grid");
    const addKpi = (label, value, sub, onClick) => {
      const card = el(onClick ? "button" : "div", "stat" + (onClick ? " clickable" : ""));
      if (onClick) {
        card.type = "button";
        card.addEventListener("click", onClick);
      }
      card.append(el("div", "k", label), el("div", "v", value));
      if (sub) card.appendChild(el("div", "sub", sub));
      kpiGrid.appendChild(card);
    };

    addKpi(
      "Sequence (seq)",
      snapshot.info ? "#" + snapshot.info.seq : "—",
      snapshot.pointers ? fmtTime(snapshot.pointers.updatedAt) : "Unavailable",
    );
    addKpi(
      "Pending Requests",
      snapshot.requests.available
        ? snapshot.requests.pendingCount + " / " + snapshot.requests.maxPendingRequests
        : "Owner only",
      snapshot.requests.available
        ? "Click to review queue"
        : snapshot.requests.reason || "Unavailable",
      () => {
        activeView = "requests";
        renderAll();
      },
    );
    addKpi(
      "Members",
      snapshot.members.available ? String(snapshot.members.totalCount) : "—",
      snapshot.members.available
        ? snapshot.members.rwCount + " RW · " + snapshot.members.roCount + " RO"
        : snapshot.members.reason || "Unavailable",
      () => {
        activeView = "members";
        renderAll();
      },
    );
    addKpi(
      "History Window",
      snapshot.historyWindow.configuredMax !== null
        ? snapshot.historyWindow.observedCount + " / " + snapshot.historyWindow.configuredMax
        : "observed " +
            snapshot.historyWindow.observedCount +
            " / default " +
            snapshot.historyWindow.defaultMax,
      snapshot.historyWindow.source === "same-host-local"
        ? "Exact persisted maxHistory"
        : "Default baseline maxHistory",
    );
    addKpi(
      "Authority",
      snapshot.authority ? "Epoch " + snapshot.authority.authorityEpoch : "—",
      snapshot.authority
        ? snapshot.authority.authorizedHubKeys.length + " authorized key(s)"
        : "Unavailable",
      () => {
        activeView = "authority";
        renderAll();
      },
    );
    addKpi(
      "Storage & GC",
      snapshot.storage.available
        ? snapshot.storage.blockCount + " blocks · " + fmtBytes(snapshot.storage.totalBytes)
        : "Local-only",
      snapshot.storage.available
        ? "Read-only scan of --hub-dir"
        : "Unavailable over remote Hub v1",
    );
    root.appendChild(kpiGrid);

    const idCard = el("section", "section-card");
    const idHead = el("div", "section-head");
    idHead.appendChild(el("h3", "section-title", "Swarm Identity & Live Attestation"));
    idCard.appendChild(idHead);
    const meta = el("div", "meta");
    const addMeta = (label, nodeOrText) => {
      const item = el("div", "meta-item");
      item.appendChild(el("span", "meta-label", label));
      if (typeof nodeOrText === "string") item.appendChild(el("div", "", nodeOrText));
      else item.appendChild(nodeOrText);
      meta.appendChild(item);
    };
    addMeta("Swarm ID", snapshot.info ? snapshot.info.swarmId : "—");
    addMeta("Name", snapshot.info ? snapshot.info.name : "—");
    addMeta("Owner Anchor", makeMonoValue(snapshot.target.expectedOwner, "Owner public key"));
    addMeta(
      "Active Hub Key",
      snapshot.info
        ? makeMonoValue(snapshot.info.hubPublicKey, "Hub public key")
        : "—",
    );
    addMeta(
      "Attestation",
      snapshot.trust.verified
        ? "Valid headSignature (" + fmtTime(snapshot.info && snapshot.info.signedAt) + ")"
        : snapshot.trust.reason || "Unverified",
    );
    if (snapshot.pointers) {
      addMeta("headCid", makeMonoValue(snapshot.pointers.headCid, "headCid"));
      addMeta("snapshotCid", makeMonoValue(snapshot.pointers.snapshotCid, "snapshotCid"));
      addMeta("fsRootCid", makeMonoValue(snapshot.pointers.fsRootCid, "fsRootCid"));
      addMeta("membershipCid", makeMonoValue(snapshot.pointers.membershipCid, "membershipCid"));
      addMeta("profilesCid", makeMonoValue(snapshot.pointers.profilesCid, "profilesCid"));
      addMeta("authorityCid", makeMonoValue(snapshot.pointers.authorityCid, "authorityCid"));
    }
    idCard.appendChild(meta);
    root.appendChild(idCard);

    const inviteCard = el("section", "section-card");
    const invHead = el("div", "section-head");
    invHead.appendChild(el("h3", "section-title", "Invite Commands (Ephemeral, Never Persisted)"));
    inviteCard.appendChild(invHead);
    const invControls = el("div", "form-row");
    const codeInput = el("input");
    codeInput.type = "text";
    codeInput.placeholder = "Optional --code (temporary, memory-only)";
    codeInput.value = inviteJoinCode;
    const aliasInput = el("input");
    aliasInput.type = "text";
    aliasInput.placeholder = "Optional --alias (e.g. work)";
    aliasInput.value = inviteAlias;
    invControls.append(codeInput, aliasInput);
    const snippetsWrap = el("div", "dialog-body");
    const renderSnippets = () => {
      snippetsWrap.replaceChildren();
      const s = buildJoinSnippet();
      const joinBox = el("div", "code-block");
      joinBox.append(el("span", "", s.join), makeCopyButton(s.join, "swarm join command"));
      const connBox = el("div", "code-block");
      connBox.append(el("span", "", s.connect), makeCopyButton(s.connect, "swarm connect command"));
      snippetsWrap.append(
        el("div", "meta-label", "Request to Join (non-member)"),
        joinBox,
        el("div", "meta-label", "Connect Directly (pre-authorized member)"),
        connBox,
      );
    };
    codeInput.addEventListener("input", () => {
      inviteJoinCode = codeInput.value;
      renderSnippets();
    });
    aliasInput.addEventListener("input", () => {
      inviteAlias = aliasInput.value;
      renderSnippets();
    });
    renderSnippets();
    inviteCard.append(invControls, snippetsWrap);
    root.appendChild(inviteCard);

    const histCard = el("section", "section-card");
    const histHead = el("div", "section-head");
    histHead.appendChild(el("h3", "section-title", "Bounded History Window"));
    histHead.appendChild(
      badge(snapshot.history.length + " snapshot(s)", "muted", true),
    );
    histCard.appendChild(histHead);
    if (snapshot.history.length === 0) {
      histCard.appendChild(el("div", "empty", "No snapshots loaded."));
    } else {
      const tbl = el("table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["Seq", "Snapshot CID", "Updated", "FS Root", "Changes"]) {
        hr.appendChild(el("th", "", h));
      }
      thead.appendChild(hr);
      const tbody = el("tbody");
      for (const item of snapshot.history) {
        const tr = el("tr");
        const seqCell = el("td", "num");
        seqCell.append(
          document.createTextNode("#" + item.seq + " "),
          ...(item.current ? [badge("HEAD", "info", true)] : []),
        );
        const snapCell = el("td");
        snapCell.appendChild(makeMonoValue(item.snapshotCid, "snapshotCid", 10, 6));
        const timeCell = el("td", "num", fmtTime(item.updatedAt));
        const fsCell = el("td");
        fsCell.appendChild(makeMonoValue(item.fsRootCid, "fsRootCid", 10, 6));
        const chCell = el("td", "badges");
        if (item.changes.length === 0) {
          chCell.appendChild(badge("Baseline", "muted", true));
        } else {
          const labels = {
            fs: "FS",
            membership: "Membership",
            profiles: "Profile",
            authority: "Authority",
          };
          for (const ch of item.changes) {
            chCell.appendChild(badge(labels[ch] || ch, "info", true));
          }
        }
        tr.append(seqCell, snapCell, timeCell, fsCell, chCell);
        tbody.appendChild(tr);
      }
      tbl.append(thead, tbody);
      histCard.appendChild(tbl);
    }
    root.appendChild(histCard);

    const limCard = el("section", "section-card");
    const limHead = el("div", "section-head");
    limHead.appendChild(el("h3", "section-title", "Protocol Limits & Queue Pressure"));
    limHead.appendChild(badge("Default baseline policy", "muted", true));
    limCard.appendChild(limHead);
    if (snapshot.info && snapshot.info.limits) {
      const limGrid = el("div", "meta");
      const addLim = (k, v) => {
        const it = el("div", "meta-item");
        it.append(el("span", "meta-label", k), el("div", "mono", v));
        limGrid.appendChild(it);
      };
      addLim("maxBlockBytes", fmtBytes(snapshot.info.limits.maxBlockBytes));
      addLim("maxBatchCids", String(snapshot.info.limits.maxBatchCids));
      addLim("maxBatchBytes", fmtBytes(snapshot.info.limits.maxBatchBytes));
      addLim("maxMutationOps", String(snapshot.info.limits.maxMutationOps));
      limCard.appendChild(limGrid);
    }
    const pct = snapshot.requests.maxPendingRequests
      ? Math.min(100, Math.round((snapshot.requests.pendingCount / snapshot.requests.maxPendingRequests) * 100))
      : 0;
    const track = el("div", "progress-track");
    const bar = el("div", "progress-bar" + (pct >= 90 ? " err" : pct >= 75 ? " warn" : ""));
    bar.style.width = pct + "%";
    track.appendChild(bar);
    limCard.append(
      el(
        "div",
        "small muted",
        "Join request queue: " +
          snapshot.requests.pendingCount +
          " / " +
          snapshot.requests.maxPendingRequests +
          " (" +
          pct +
          "%)",
      ),
      track,
      el("div", "small muted", snapshot.policy.note),
    );
    root.appendChild(limCard);
  };

  const renderRequests = (root) => {
    const head = el("div", "detail-head");
    const left = el("div");
    left.append(
      el("h2", "detail-title", "Join Requests"),
      el("div", "detail-sub", "Review pending membership applications submitted via ipab swarm join."),
    );
    const right = el("div", "badges");
    right.appendChild(
      badge(
        snapshot.requests.pendingCount + " / " + snapshot.requests.maxPendingRequests,
        snapshot.requests.pendingCount >= snapshot.requests.maxPendingRequests * 0.9 ? "err" : "info",
      ),
    );
    head.append(left, right);
    root.appendChild(head);

    const card = el("section", "section-card");
    if (!snapshot.requests.available) {
      card.appendChild(
        el(
          "div",
          "empty",
          snapshot.requests.reason || "Join requests require Owner identity.",
        ),
      );
      root.appendChild(card);
      return;
    }

    const toolbar = el("div", "toolbar");
    const search = el("input");
    search.type = "search";
    search.id = "view-search";
    search.placeholder = "Filter by applicant name, note, or public key…";
    search.value = requestFilter;
    search.addEventListener("input", () => {
      requestFilter = search.value;
      renderAll();
    });
    toolbar.appendChild(search);
    card.appendChild(toolbar);

    const q = requestFilter.trim().toLowerCase();
    const filtered = snapshot.requests.items.filter((item) => {
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        (item.note || "").toLowerCase().includes(q) ||
        item.publicKey.toLowerCase().includes(q)
      );
    });

    if (filtered.length === 0) {
      const empty = el(
        "div",
        "empty",
        snapshot.requests.items.length === 0
          ? "No pending join requests."
          : "No join requests match the current filter.",
      );
      if (snapshot.requests.items.length === 0) {
        const goOverview = el("button", "btn-sm", "Copy invite command in Overview");
        goOverview.type = "button";
        goOverview.addEventListener("click", () => {
          activeView = "overview";
          renderAll();
        });
        empty.appendChild(goOverview);
      }
      card.appendChild(empty);
      root.appendChild(card);
      return;
    }

    const tbl = el("table");
    const thead = el("thead");
    const hr = el("tr");
    for (const h of ["Applicant", "Public Key", "Submitted / Expires", "Grant Permission", "Actions"]) {
      hr.appendChild(el("th", "", h));
    }
    thead.appendChild(hr);
    const tbody = el("tbody");
    for (const req of filtered) {
      const tr = el("tr");
      const appCell = el("td");
      appCell.appendChild(el("div", "", req.name));
      if (req.note) appCell.appendChild(el("div", "small muted", req.note));

      const keyCell = el("td");
      keyCell.appendChild(makeMonoValue(req.publicKey, "Applicant public key", 10, 6));

      const timeCell = el("td", "num");
      const rem = fmtRelativeRemaining(req.expiresAt);
      timeCell.append(
        el("div", "small", fmtTime(req.createdAt)),
        badge(rem.text, rem.urgent ? "warn" : "muted", true),
      );

      const permCell = el("td");
      const sel = el("select");
      const optRw = el("option", "", "Read + Write");
      optRw.value = "rw";
      const optRo = el("option", "", "Read only");
      optRo.value = "ro";
      sel.append(optRw, optRo);
      sel.value = requestPermChoice.get(req.requestId) || "rw";
      sel.disabled = !snapshot.session.writable || busyKeys.has(req.requestId);
      sel.addEventListener("change", () => {
        requestPermChoice.set(req.requestId, sel.value);
      });
      permCell.appendChild(sel);

      const actCell = el("td", "actions-cell");
      if (!snapshot.session.writable) {
        actCell.appendChild(badge("Read-only", "muted", true));
      } else if (busyKeys.has(req.requestId)) {
        actCell.appendChild(badge("Saving…", "info", true));
      } else if (rejectConfirmIds.has(req.requestId)) {
        const confirmRej = el("button", "btn-danger btn-sm", "Confirm Reject");
        confirmRej.type = "button";
        confirmRej.addEventListener("click", async () => {
          busyKeys.add(req.requestId);
          rejectConfirmIds.delete(req.requestId);
          renderAll();
          try {
            await postApi("/api/requests/review", {
              requestId: req.requestId,
              decision: "reject",
            });
            showToast("Rejected join request from " + req.name + ".", "info");
          } catch (cause) {
            showToast(
              cause && cause.code === "REQUEST_NOT_FOUND"
                ? "Request was already handled or expired; refreshing queue."
                : cause instanceof Error
                  ? cause.message
                  : String(cause),
              cause && cause.code === "REQUEST_NOT_FOUND" ? "info" : "err",
            );
          } finally {
            busyKeys.delete(req.requestId);
            await loadSnapshot(true);
          }
        });
        const cancelRej = el("button", "btn-sm", "Cancel");
        cancelRej.type = "button";
        cancelRej.addEventListener("click", () => {
          rejectConfirmIds.delete(req.requestId);
          renderAll();
        });
        actCell.append(confirmRej, cancelRej);
      } else {
        const approveBtn = el("button", "btn-primary btn-sm", "Approve");
        approveBtn.type = "button";
        approveBtn.addEventListener("click", async () => {
          busyKeys.add(req.requestId);
          renderAll();
          const chosen = requestPermChoice.get(req.requestId) || "rw";
          const permissions = chosen === "ro" ? ["read"] : ["read", "write"];
          try {
            const receipt = await postApi("/api/requests/review", {
              requestId: req.requestId,
              decision: "approve",
              permissions,
            });
            showToast(
              "Approved " + req.name + " (seq #" + receipt.seq + ").",
              "ok",
            );
          } catch (cause) {
            showToast(
              cause && cause.code === "REQUEST_NOT_FOUND"
                ? "Request was already handled or expired; refreshing queue."
                : cause instanceof Error
                  ? cause.message
                  : String(cause),
              cause && cause.code === "REQUEST_NOT_FOUND" ? "info" : "err",
            );
          } finally {
            busyKeys.delete(req.requestId);
            await loadSnapshot(true);
          }
        });
        const rejectBtn = el("button", "btn-danger btn-sm", "Reject");
        rejectBtn.type = "button";
        rejectBtn.addEventListener("click", () => {
          rejectConfirmIds.add(req.requestId);
          renderAll();
        });
        actCell.append(approveBtn, rejectBtn);
      }

      tr.append(appCell, keyCell, timeCell, permCell, actCell);
      tbody.appendChild(tr);
    }
    tbl.append(thead, tbody);
    card.appendChild(tbl);
    root.appendChild(card);
  };

  const renderMembers = (root) => {
    const head = el("div", "detail-head");
    const left = el("div");
    left.append(
      el("h2", "detail-title", "Members"),
      el("div", "detail-sub", "Audit self-signed profiles, adjust permissions, or remove members."),
    );
    const right = el("div", "badges");
    if (snapshot.session.writable) {
      const addToggle = el("button", "btn-primary btn-sm", addMemberOpen ? "Close Add Member" : "+ Add Member");
      addToggle.type = "button";
      addToggle.addEventListener("click", () => {
        addMemberOpen = !addMemberOpen;
        renderAll();
      });
      right.appendChild(addToggle);
    }
    head.append(left, right);
    root.appendChild(head);

    const card = el("section", "section-card");
    if (!snapshot.members.available) {
      card.appendChild(el("div", "empty", snapshot.members.reason || "Members unavailable."));
      root.appendChild(card);
      return;
    }

    if (addMemberOpen && snapshot.session.writable) {
      const form = el("form", "form-box");
      const row = el("div", "form-row");
      const keyInput = el("input", "mono");
      keyInput.type = "text";
      keyInput.placeholder = "Member Ed25519 public key (base64url)";
      keyInput.value = addMemberPubkey;
      keyInput.addEventListener("input", () => {
        addMemberPubkey = keyInput.value;
      });
      const permSel = el("select");
      const o1 = el("option", "", "Read + Write");
      o1.value = "rw";
      const o2 = el("option", "", "Read only");
      o2.value = "ro";
      permSel.append(o1, o2);
      permSel.value = addMemberPerm;
      permSel.addEventListener("change", () => {
        addMemberPerm = permSel.value;
      });
      const submitBtn = el("button", "btn-primary", "Add Member");
      submitBtn.type = "submit";
      row.append(keyInput, permSel, submitBtn);
      const hint = el(
        "div",
        "small muted",
        "If this public key has a pending join request, adding it will automatically clear the pending request.",
      );
      form.append(row, hint);
      form.addEventListener("submit", async (evt) => {
        evt.preventDefault();
        const pk = addMemberPubkey.trim();
        if (!isValidPubkeyShape(pk)) {
          showToast("Enter a valid base64url Ed25519 public key.", "err");
          return;
        }
        submitBtn.disabled = true;
        try {
          const receipt = await postApi("/api/members/mutate", {
            op: "set",
            publicKey: pk,
            permissions: addMemberPerm === "ro" ? ["read"] : ["read", "write"],
          });
          addMemberPubkey = "";
          addMemberOpen = false;
          showToast("Added member (seq #" + receipt.seq + ").", "ok");
          await loadSnapshot(true);
        } catch (cause) {
          showToast(cause instanceof Error ? cause.message : String(cause), "err");
          submitBtn.disabled = false;
        }
      });
      card.appendChild(form);
    }

    const toolbar = el("div", "toolbar");
    const search = el("input");
    search.type = "search";
    search.id = "view-search";
    search.placeholder = "Filter by profile name, description, or public key…";
    search.value = memberFilter;
    search.addEventListener("input", () => {
      memberFilter = search.value;
      renderAll();
    });
    const permFilter = el("select");
    for (const [val, label] of [
      ["all", "All permissions"],
      ["rw", "Read + Write"],
      ["ro", "Read only"],
    ]) {
      const opt = el("option", "", label);
      opt.value = val;
      permFilter.appendChild(opt);
    }
    permFilter.value = memberPermFilter;
    permFilter.addEventListener("change", () => {
      memberPermFilter = permFilter.value;
      renderAll();
    });
    toolbar.append(search, permFilter);
    card.appendChild(toolbar);

    const q = memberFilter.trim().toLowerCase();
    const filtered = snapshot.members.items.filter((m) => {
      const isRw = m.permissions.includes("write");
      if (memberPermFilter === "rw" && !isRw) return false;
      if (memberPermFilter === "ro" && isRw) return false;
      if (!q) return true;
      return (
        m.publicKey.toLowerCase().includes(q) ||
        (m.profile && m.profile.name.toLowerCase().includes(q)) ||
        (m.profile && (m.profile.description || "").toLowerCase().includes(q))
      );
    });

    if (filtered.length === 0) {
      card.appendChild(el("div", "empty", "No members match the current filter."));
      root.appendChild(card);
      return;
    }

    const tbl = el("table");
    const thead = el("thead");
    const hr = el("tr");
    for (const h of ["Profile", "Public Key", "Permissions", "Actions"]) {
      hr.appendChild(el("th", "", h));
    }
    thead.appendChild(hr);
    const tbody = el("tbody");
    for (const m of filtered) {
      const tr = el("tr");
      const profCell = el("td");
      if (m.profile) {
        profCell.appendChild(el("div", "", m.profile.name));
        if (m.profile.description) {
          profCell.appendChild(el("div", "small muted", m.profile.description));
        }
      } else {
        profCell.appendChild(el("span", "muted", "No self-signed profile"));
      }
      if (m.isOwner) {
        const tagRow = el("div", "badges");
        tagRow.appendChild(badge("Owner", "info", true));
        profCell.appendChild(tagRow);
      }

      const keyCell = el("td");
      keyCell.appendChild(makeMonoValue(m.publicKey, "Member public key", 10, 6));

      const permCell = el("td");
      const isRw = m.permissions.includes("write");
      if (m.immutable || !snapshot.session.writable) {
        permCell.appendChild(badge(isRw ? "Read + Write" : "Read only", isRw ? "ok" : "muted", true));
      } else {
        const sel = el("select");
        const o1 = el("option", "", "Read + Write");
        o1.value = "rw";
        const o2 = el("option", "", "Read only");
        o2.value = "ro";
        sel.append(o1, o2);
        sel.value = isRw ? "rw" : "ro";
        sel.disabled = busyKeys.has(m.publicKey);
        sel.addEventListener("change", async () => {
          busyKeys.add(m.publicKey);
          renderAll();
          try {
            const receipt = await postApi("/api/members/mutate", {
              op: "set",
              publicKey: m.publicKey,
              permissions: sel.value === "ro" ? ["read"] : ["read", "write"],
            });
            showToast("Updated member permissions (seq #" + receipt.seq + ").", "ok");
          } catch (cause) {
            showToast(cause instanceof Error ? cause.message : String(cause), "err");
          } finally {
            busyKeys.delete(m.publicKey);
            await loadSnapshot(true);
          }
        });
        permCell.appendChild(sel);
      }

      const actCell = el("td", "actions-cell");
      if (m.immutable) {
        actCell.appendChild(badge("Immutable", "muted", true));
      } else if (!snapshot.session.writable) {
        actCell.appendChild(badge("Read-only", "muted", true));
      } else if (busyKeys.has(m.publicKey)) {
        actCell.appendChild(badge("Saving…", "info", true));
      } else {
        const removeBtn = el("button", "btn-danger btn-sm", "Remove");
        removeBtn.type = "button";
        removeBtn.addEventListener("click", () => {
          openConfirmModal({
            title: "Remove Swarm Member",
            danger: true,
            confirmLabel: "Confirm Remove",
            paragraphs: [
              {
                text:
                  "Removing this member immediately blocks all of their read and write requests on this Hub (403 MEMBER_EXCLUDED).",
              },
              {
                text: "Other members stay unaffected and historical snapshot blocks remain intact.",
                cls: "muted",
              },
              ...(m.profile ? [{ text: "Profile: " + m.profile.name }] : []),
            ],
            codeText: m.publicKey,
            onConfirm: async () => {
              const receipt = await postApi("/api/members/mutate", {
                op: "remove",
                publicKey: m.publicKey,
              });
              showToast("Removed member (seq #" + receipt.seq + ").", "ok");
              await loadSnapshot(true);
            },
          });
        });
        actCell.appendChild(removeBtn);
      }

      tr.append(profCell, keyCell, permCell, actCell);
      tbody.appendChild(tr);
    }
    tbl.append(thead, tbody);
    card.appendChild(tbl);
    root.appendChild(card);
  };

  const renderAuthority = (root) => {
    const head = el("div", "detail-head");
    const left = el("div");
    left.append(
      el("h2", "detail-title", "Hub Authority"),
      el("div", "detail-sub", "Owner-signed set of Hub host keys authorized to attest HEAD pointers."),
    );
    const right = el("div", "badges");
    if (snapshot.authority) {
      right.appendChild(badge("Epoch " + snapshot.authority.authorityEpoch, "info"));
    }
    head.append(left, right);
    root.appendChild(head);

    const noteBox = el(
      "div",
      "banner-box banner-info",
      "HubAuthority only increments authorityEpoch when adding, rotating, or revoking a Hub host key. Daily file and member changes never touch authorityEpoch.",
    );
    root.appendChild(noteBox);

    if (!snapshot.authority) {
      root.appendChild(el("div", "section-card empty", "HubAuthority data is currently unavailable."));
      return;
    }

    const auth = snapshot.authority;
    const statusCard = el("section", "section-card");
    const stHead = el("div", "section-head");
    stHead.appendChild(el("h3", "section-title", "Authorized Hub Keys"));
    stHead.appendChild(badge(auth.keys.length + " key(s)", "muted", true));
    statusCard.appendChild(stHead);

    const meta = el("div", "meta");
    const addM = (k, v) => {
      const it = el("div", "meta-item");
      it.appendChild(el("span", "meta-label", k));
      if (typeof v === "string") it.appendChild(el("div", "num", v));
      else it.appendChild(v);
      meta.appendChild(it);
    };
    addM("Authority Epoch", String(auth.authorityEpoch));
    addM("Updated At", fmtTime(auth.updatedAt));
    addM("Authority CID", makeMonoValue(auth.authorityCid, "authorityCid"));
    statusCard.appendChild(meta);

    const tbl = el("table");
    const thead = el("thead");
    const hr = el("tr");
    for (const h of ["Hub Public Key", "Status", "Actions"]) {
      hr.appendChild(el("th", "", h));
    }
    thead.appendChild(hr);
    const tbody = el("tbody");
    for (const entry of auth.keys) {
      const tr = el("tr");
      const keyCell = el("td");
      keyCell.appendChild(makeMonoValue(entry.publicKey, "Hub public key", 14, 8));

      const statusCell = el("td", "badges");
      if (entry.active) statusCell.appendChild(badge("Active Hub", "ok", true));
      else statusCell.appendChild(badge("Authorized Standby", "muted", true));

      const actCell = el("td", "actions-cell");
      if (!snapshot.session.writable) {
        actCell.appendChild(badge("Read-only", "muted", true));
      } else {
        const replaceBtn = el("button", "btn-sm", "Replace");
        replaceBtn.type = "button";
        replaceBtn.addEventListener("click", () => {
          replaceTargetKey = entry.publicKey;
          renderAll();
        });
        actCell.appendChild(replaceBtn);

        const revokeBtn = el("button", "btn-danger btn-sm", "Revoke");
        revokeBtn.type = "button";
        if (auth.keys.length <= 1) {
          revokeBtn.disabled = true;
          revokeBtn.title = "Cannot revoke the last authorized Hub key; use Replace Key instead.";
        }
        revokeBtn.addEventListener("click", () => {
          const nextKeys = auth.authorizedHubKeys.filter((k) => k !== entry.publicKey);
          openConfirmModal({
            title: entry.active ? "Revoke ACTIVE Hub Key" : "Revoke Authorized Hub Key",
            danger: true,
            confirmLabel: "Confirm Revoke",
            paragraphs: [
              {
                text:
                  "Authority Epoch: " +
                  auth.authorityEpoch +
                  " -> " +
                  (auth.authorityEpoch + 1),
              },
              ...(entry.active
                ? [
                    {
                      text:
                        "WARNING: This key belongs to the currently active Hub! Revoking it immediately invalidates this Hub's headSignature attestation for all clients until traffic switches to another authorized Hub.",
                    },
                  ]
                : [
                    {
                      text: "This removes the standby Hub key from future attestation authority.",
                      cls: "muted",
                    },
                  ]),
            ],
            codeText: entry.publicKey,
            requireTypedMatch: entry.active ? entry.publicKey.slice(-8) : undefined,
            onConfirm: async () => {
              try {
                const receipt = await postApi("/api/authority/update", {
                  authorizedHubKeys: nextKeys,
                  expectedAuthorityEpoch: auth.authorityEpoch + 1,
                });
                showToast("Revoked Hub key (epoch " + receipt.authorityEpoch + ").", "ok");
                await loadSnapshot(true);
              } catch (cause) {
                if (cause && cause.code === "INVALID_AUTHORITY_EPOCH") {
                  showToast(
                    (cause instanceof Error ? cause.message : String(cause)) +
                      " Refreshing latest authority epoch.",
                    "err",
                  );
                  if (confirmDialog.open) confirmDialog.close();
                  await loadSnapshot(true);
                  return;
                }
                throw cause;
              }
            },
          });
        });
        actCell.appendChild(revokeBtn);
      }
      tr.append(keyCell, statusCell, actCell);
      tbody.appendChild(tr);
    }
    tbl.append(thead, tbody);
    statusCard.appendChild(tbl);
    if (auth.keys.length <= 1 && snapshot.session.writable) {
      statusCard.appendChild(
        el(
          "div",
          "small muted",
          "Self-lockout guard active: the last remaining authorized Hub key cannot be revoked directly. Use Atomic Replace Key below to swap in one epoch.",
        ),
      );
    }
    root.appendChild(statusCard);

    if (snapshot.session.writable) {
      const addCard = el("section", "section-card");
      addCard.appendChild(el("h3", "section-title", "Authorize New Hub Key"));
      const addForm = el("form", "form-box");
      const addRow = el("div", "form-row");
      const inp = el("input", "mono");
      inp.type = "text";
      inp.placeholder = "New Hub Ed25519 public key (base64url)";
      inp.value = newHubKeyInput;
      inp.addEventListener("input", () => {
        newHubKeyInput = inp.value;
      });
      const sub = el("button", "btn-primary", "Authorize Key (Epoch " + (auth.authorityEpoch + 1) + ")");
      sub.type = "submit";
      addRow.append(inp, sub);
      addForm.append(
        addRow,
        el(
          "div",
          "small muted",
          "Preview: authorityEpoch " +
            auth.authorityEpoch +
            " -> " +
            (auth.authorityEpoch + 1) +
            " (adds 1 key).",
        ),
      );
      addForm.addEventListener("submit", async (evt) => {
        evt.preventDefault();
        const key = newHubKeyInput.trim();
        if (!isValidPubkeyShape(key)) {
          showToast("Enter a valid base64url Ed25519 public key.", "err");
          return;
        }
        if (auth.authorizedHubKeys.includes(key)) {
          showToast("That Hub key is already authorized.", "err");
          return;
        }
        sub.disabled = true;
        try {
          const receipt = await postApi("/api/authority/update", {
            authorizedHubKeys: [...auth.authorizedHubKeys, key],
            expectedAuthorityEpoch: auth.authorityEpoch + 1,
          });
          newHubKeyInput = "";
          showToast("Authorized new Hub key (epoch " + receipt.authorityEpoch + ").", "ok");
          await loadSnapshot(true);
        } catch (cause) {
          showToast(cause instanceof Error ? cause.message : String(cause), "err");
          sub.disabled = false;
          if (cause && cause.code === "INVALID_AUTHORITY_EPOCH") {
            await loadSnapshot(true);
          }
        }
      });
      addCard.appendChild(addForm);
      root.appendChild(addCard);

      const repCard = el("section", "section-card");
      repCard.appendChild(el("h3", "section-title", "Atomic Replace Key (Zero-Downtime / Anti-Lockout)"));
      const repForm = el("form", "form-box");
      const repRow = el("div", "form-row");
      const oldSel = el("select", "mono");
      for (const k of auth.authorizedHubKeys) {
        const opt = el("option", "", shortKey(k, 14, 8));
        opt.value = k;
        oldSel.appendChild(opt);
      }
      if (!auth.authorizedHubKeys.includes(replaceTargetKey)) {
        replaceTargetKey = auth.authorizedHubKeys[0] || "";
      }
      oldSel.value = replaceTargetKey;
      oldSel.addEventListener("change", () => {
        replaceTargetKey = oldSel.value;
      });
      const newInp = el("input", "mono");
      newInp.type = "text";
      newInp.placeholder = "Replacement Hub Ed25519 public key";
      newInp.value = replaceNewKeyInput;
      newInp.addEventListener("input", () => {
        replaceNewKeyInput = newInp.value;
      });
      const repSub = el("button", "btn-primary", "Replace in Epoch " + (auth.authorityEpoch + 1));
      repSub.type = "submit";
      repRow.append(oldSel, newInp, repSub);
      repForm.append(
        repRow,
        el(
          "div",
          "small muted",
          "Atomically adds the replacement key and removes the selected key in a single Owner-signed HubAuthority update.",
        ),
      );
      repForm.addEventListener("submit", async (evt) => {
        evt.preventDefault();
        const replacement = replaceNewKeyInput.trim();
        if (!isValidPubkeyShape(replacement)) {
          showToast("Enter a valid replacement Ed25519 public key.", "err");
          return;
        }
        const nextKeys = [
          ...new Set(
            auth.authorizedHubKeys.map((k) => (k === replaceTargetKey ? replacement : k)),
          ),
        ];
        repSub.disabled = true;
        try {
          const receipt = await postApi("/api/authority/update", {
            authorizedHubKeys: nextKeys,
            expectedAuthorityEpoch: auth.authorityEpoch + 1,
          });
          replaceNewKeyInput = "";
          showToast("Replaced Hub key atomically (epoch " + receipt.authorityEpoch + ").", "ok");
          await loadSnapshot(true);
        } catch (cause) {
          showToast(cause instanceof Error ? cause.message : String(cause), "err");
          repSub.disabled = false;
          if (cause && cause.code === "INVALID_AUTHORITY_EPOCH") {
            await loadSnapshot(true);
          }
        }
      });
      repCard.appendChild(repForm);
      root.appendChild(repCard);
    }
  };

  const renderMain = () => {
    const scrollTop = mainContentEl.parentElement ? mainContentEl.parentElement.scrollTop : 0;
    const activeEl = document.activeElement;
    const preserveSearch =
      activeEl instanceof HTMLInputElement && activeEl.id === "view-search"
        ? {
            start: activeEl.selectionStart,
            end: activeEl.selectionEnd,
          }
        : null;
    mainContentEl.replaceChildren();
    if (!snapshot) {
      mainContentEl.append(
        el("div", "skeleton"),
        el("div", "skeleton"),
        el("div", "skeleton"),
      );
      return;
    }
    if (activeView === "overview") renderOverview(mainContentEl);
    else if (activeView === "requests") renderRequests(mainContentEl);
    else if (activeView === "members") renderMembers(mainContentEl);
    else renderAuthority(mainContentEl);
    if (mainContentEl.parentElement) mainContentEl.parentElement.scrollTop = scrollTop;
    if (preserveSearch) {
      const nextSearch = document.getElementById("view-search");
      if (nextSearch instanceof HTMLInputElement) {
        nextSearch.focus();
        if (preserveSearch.start !== null && preserveSearch.end !== null) {
          nextSearch.setSelectionRange(preserveSearch.start, preserveSearch.end);
        }
      }
    }
  };

  const renderAll = () => {
    renderTopbar();
    renderSidebar();
    renderBanners();
    renderMain();
  };

  const flushPendingSnapshot = () => {
    if (pendingSnapshot && !isUserInteracting()) {
      snapshot = pendingSnapshot;
      pendingSnapshot = null;
      pendingUpdateBtn.hidden = true;
      renderAll();
    }
  };
  confirmDialog.addEventListener("close", flushPendingSnapshot);
  shortcutsDialog.addEventListener("close", flushPendingSnapshot);

  const loadSnapshot = async (forceApply = false) => {
    if (fetchInFlight) {
      if (forceApply) queuedForceRefresh = true;
      return;
    }
    fetchInFlight = true;
    try {
      const res = await fetch("/api/snapshot", { cache: "no-store" });
      if (!res.ok) throw new Error("Snapshot HTTP " + res.status);
      const next = await res.json();
      if (!forceApply && snapshot && isUserInteracting()) {
        pendingSnapshot = next;
        pendingUpdateBtn.hidden = false;
        renderTopbar();
      } else {
        snapshot = next;
        pendingSnapshot = null;
        pendingUpdateBtn.hidden = true;
        renderAll();
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      trustBadge.className = "badge b-err";
      trustBadge.textContent = "BFF Unreachable";
      if (!snapshot) {
        bannersEl.replaceChildren(el("div", "banner-box banner-err", "Unable to reach local BFF: " + msg));
      } else {
        showToast("Refresh failed: " + msg, "err");
      }
    } finally {
      fetchInFlight = false;
      if (queuedForceRefresh) {
        queuedForceRefresh = false;
        void loadSnapshot(true);
      }
    }
  };

  const schedulePoll = () => {
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = null;
    if (polling) {
      pollTimer = window.setInterval(() => {
        void loadSnapshot(false);
      }, 5000);
    }
    togglePollBtn.textContent = polling ? "Pause (5s)" : "Resume (5s)";
  };

  pendingUpdateBtn.addEventListener("click", () => {
    if (pendingSnapshot) {
      snapshot = pendingSnapshot;
      pendingSnapshot = null;
      pendingUpdateBtn.hidden = true;
      renderAll();
    }
  });
  togglePollBtn.addEventListener("click", () => {
    polling = !polling;
    schedulePoll();
  });
  refreshBtn.addEventListener("click", () => {
    void loadSnapshot(true);
  });
  shortcutsBtn.addEventListener("click", () => {
    if (shortcutsDialog.open) shortcutsDialog.close();
    else shortcutsDialog.showModal();
  });
  document.getElementById("close-shortcuts").addEventListener("click", () => {
    if (shortcutsDialog.open) shortcutsDialog.close();
  });

  document.addEventListener("keydown", (evt) => {
    if (evt.metaKey || evt.ctrlKey || evt.altKey) return;
    if (confirmDialog.open || shortcutsDialog.open) return;
    if (evt.key === "Escape") {
      if (addMemberOpen) {
        addMemberOpen = false;
        renderAll();
      } else if (requestFilter || memberFilter) {
        requestFilter = "";
        memberFilter = "";
        renderAll();
      }
      return;
    }
    const target = evt.target;
    if (
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
    ) {
      return;
    }
    if (evt.key === "1") { activeView = "overview"; renderAll(); }
    else if (evt.key === "2") { activeView = "requests"; renderAll(); }
    else if (evt.key === "3") { activeView = "members"; renderAll(); }
    else if (evt.key === "4") { activeView = "authority"; renderAll(); }
    else if (evt.key === "r") { void loadSnapshot(true); }
    else if (evt.key === "p") { polling = !polling; schedulePoll(); }
    else if (evt.key === "/") {
      const searchEl = document.getElementById("view-search");
      if (searchEl) {
        evt.preventDefault();
        searchEl.focus();
      }
    } else if (evt.key === "?") {
      shortcutsDialog.showModal();
    }
  });

  renderAll();
  schedulePoll();
  void loadSnapshot(true);
})();
`;

export function renderHubOwnerUiHtml(
  options: RenderHubOwnerUiHtmlOptions,
): string {
  const modeLabel =
    options.mode === "same-host-local" ? "Local Hub" : "Remote Proxy";
  const accessLabel = options.writable ? "Writable" : "Read-only";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="ipab-csrf-token" content="${escapeHtmlAttr(options.csrfToken)}">
<title>IPAB Hub Owner</title>
<style>${HUB_UI_STYLE}</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="title">
      <h1>IPAB Hub Owner</h1>
      <span id="swarm-badge" class="badge b-muted">Connecting…</span>
      <span id="trust-badge" class="badge b-info">Verifying…</span>
      <span id="mode-badge" class="badge b-muted">${escapeHtmlAttr(modeLabel)} · ${escapeHtmlAttr(accessLabel)}</span>
    </div>
    <div class="controls">
      <span id="updated-at" class="mono muted"></span>
      <button id="apply-pending" type="button" class="btn-primary btn-sm" hidden>New update ready</button>
      <button id="toggle-poll" type="button">Pause (5s)</button>
      <button id="refresh-now" type="button">Refresh</button>
      <button id="open-shortcuts" type="button" aria-label="Keyboard shortcuts">?</button>
    </div>
  </header>
  <div class="shell">
    <aside class="sidebar">
      <nav aria-label="Hub owner navigation">
        <div class="nav-group-label"><span>Navigation</span></div>
        <div id="nav-list" class="nav-list"></div>
      </nav>
      <div id="side-foot" class="side-foot"></div>
    </aside>
    <main class="main">
      <div class="main-inner">
        <div id="banners"></div>
        <div id="main-content"></div>
      </div>
    </main>
  </div>
</div>
<dialog id="confirm-dialog" class="confirm-dialog"></dialog>
<dialog id="shortcuts-dialog" class="confirm-dialog">
  <h2 class="dialog-title">Keyboard Shortcuts</h2>
  <div class="dialog-body">
    <div class="meta">
      <div class="meta-item"><span class="meta-label">1 / 2 / 3 / 4</span><span>Switch Overview / Requests / Members / Authority</span></div>
      <div class="meta-item"><span class="meta-label">r</span><span>Refresh snapshot immediately</span></div>
      <div class="meta-item"><span class="meta-label">p</span><span>Pause or resume 5s auto-polling</span></div>
      <div class="meta-item"><span class="meta-label">/</span><span>Focus search filter in current view</span></div>
      <div class="meta-item"><span class="meta-label">Esc</span><span>Close dialog, drawer, or clear search</span></div>
      <div class="meta-item"><span class="meta-label">?</span><span>Toggle this shortcut guide</span></div>
    </div>
  </div>
  <div class="dialog-actions">
    <button id="close-shortcuts" type="button" class="btn-primary">Close</button>
  </div>
</dialog>
<div id="toast-stack" class="toast-stack" aria-live="polite"></div>
<script nonce="${escapeHtmlAttr(options.scriptNonce)}">${HUB_UI_SCRIPT}</script>
</body>
</html>`;
}
