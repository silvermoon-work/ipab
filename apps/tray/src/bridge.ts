import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { L1IpcClient } from "@ipab/host-client";
import { openSystemConsole } from "./console.js";
import { controlHost, managementReader, type Management } from "./control.js";
import { isDegradedCode, openDiagnostics } from "./diagnostics.js";
import { observeWorkbench, type Observation } from "./observe.js";
import {
  decodeRequest,
  readFrames,
  type Action,
  type Request,
} from "./protocol.js";
import { bindScope, selectStateDir } from "./scope.js";

type Frame = Record<string, unknown> & { kind: string };
type Pending = { id: number; acknowledge?: (launched: boolean) => void };

export async function serveTray(
  dir: string,
  input: Readable,
  output: Writable,
) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let seq = 0;

  function disconnect() {
    lifetime.abort();
    input.destroy();
  }
  output.on("error", disconnect);

  function send(frame: Frame) {
    const line = JSON.stringify({ ...frame, v: 1, seq: ++seq }) + "\n";
    if (Buffer.byteLength(line) > 65536 || output.writableLength > 65536) {
      disconnect();
      return;
    }
    if (!signal.aborted) output.write(line);
  }

  let diagnostics: Awaited<ReturnType<typeof openDiagnostics>> | undefined;
  let diagnosticWrites: Promise<void> | undefined;
  let warned = false;
  function warnDiagnostics() {
    if (warned) return;
    warned = true;
    process.stderr.write(
      "IPAB Tray: private diagnostic storage unavailable.\n",
    );
  }
  function record(
    event: Parameters<NonNullable<typeof diagnostics>["write"]>[0],
  ) {
    diagnosticWrites = diagnostics?.write(event).catch(warnDiagnostics);
  }
  let scope: Awaited<ReturnType<typeof bindScope>> | undefined;
  try {
    scope = await bindScope(dir);
  } catch {
    send({
      kind: "snapshot",
      revision: 1,
      sampledAt: Date.now(),
      scopeLabel: dir,
      host: "fault",
      kernel: "unknown",
      running: null,
      managed: "unknown",
      allowed: [],
      reason: "STATE_UNAVAILABLE",
    });
  }
  if (scope) {
    try {
      diagnostics = await openDiagnostics(scope.identity.stateHash);
      record({ event: "startup" });
    } catch {
      warnDiagnostics();
    }
  }
  const client =
    scope && new L1IpcClient({ endpoint: scope.identity.endpoint });
  const serviceInput = { stateDir: dir, env: process.env };
  const readManagement = managementReader(serviceInput);
  const participant = `ipab-tray-${randomUUID()}`;
  let observation: Observation | undefined;
  let revision = 0;
  let previous = "";
  let checking = false;
  let scopeChanged = false;
  let available: Action[] = [];
  let requestId = 0;
  let active: Pending | undefined;
  let management: Management | undefined;
  let missingRounds = 0;
  let generation = 0;
  let lastRun: string | undefined;
  let latestSampleAt = 0;
  let wakeGeneration = 0;
  let latestSampleGeneration = 0;

  function snapshot(
    sampledAt: number,
    item?: Observation,
    managed?: Management,
  ) {
    latestSampleAt = sampledAt;
    latestSampleGeneration = wakeGeneration;
    observation = item;
    management = managed;
    const report = managed?.report;
    const phase = report?.phase;
    const health = item?.kind === "sample" ? item.health : undefined;
    available = scopeChanged ? [] : ["state", "logs"];
    if (!scopeChanged && diagnostics) available.push("diagnostics");
    let host: string =
      health?.host ?? (item?.kind === "fault" ? "fault" : "checking");
    let reason: string | undefined =
      health && "reason" in health
        ? health.reason
        : item && "reason" in item
          ? item.reason
          : undefined;
    const endpointAbsent =
      item?.kind === "fault" && item.reason === "endpoint-unavailable";
    missingRounds = endpointAbsent && managed?.idle ? missingRounds + 1 : 0;
    if (
      phase === "ready" &&
      (endpointAbsent ||
        (item?.kind === "sample" &&
          (report?.workbenchRunId !== item.runId ||
            (managed?.version?.workbenchRunId !== undefined &&
              managed.version.workbenchRunId !== item.runId))))
    ) {
      host = "fault";
      reason = "managed-ipc-conflict";
    } else if (
      (host === "online" || endpointAbsent) &&
      (phase === "starting" || phase === "recovering" || phase === "stopping")
    ) {
      host = phase;
      reason = undefined;
    } else if (
      host === "online" &&
      phase !== undefined &&
      phase !== "ready" &&
      (managed?.version?.workbenchRunId !== undefined ||
        phase === "removing" ||
        (managed?.idle && report?.registration === "enabled"))
    ) {
      host = "fault";
      reason = "managed-ipc-conflict";
    } else if (
      endpointAbsent &&
      managed?.idle &&
      (phase === "stopped" ||
        (report?.registration === "absent" && missingRounds >= 2))
    ) {
      host = "off";
      reason = undefined;
    }
    if (!scopeChanged && host === "online") available.push("openConsole");
    if (
      !scopeChanged &&
      managed?.version &&
      report?.registration === "enabled"
    ) {
      if (
        managed.idle &&
        endpointAbsent &&
        (report.phase === "stopped" ||
          (report.phase === "failed" && report.error?.code !== "STOP_TIMEOUT"))
      )
        available.push("start");
      if (
        (report.phase === "ready" &&
          item?.kind === "sample" &&
          item.runId === managed.version.workbenchRunId &&
          report.workbenchRunId === item.runId &&
          host !== "stopping") ||
        ((host === "starting" || host === "recovering") &&
          (item?.kind === "sample"
            ? item.runId === managed.version.workbenchRunId
            : managed.idle || !!managed.version.workbenchRunId))
      ) {
        available.push("stop");
        if (report.phase === "ready") available.push("restart");
      }
    }
    const hint =
      reason ??
      (item && report?.registration !== "enabled"
        ? "MANAGED_UNAVAILABLE"
        : undefined);
    const signature = JSON.stringify([
      wakeGeneration,
      host,
      hint,
      available,
      item?.kind === "sample" ? item.runId : null,
      managed?.version,
      report?.registration,
    ]);
    if (previous !== signature) {
      revision++;
      previous = signature;
      if (item?.kind === "sample" && item.runId !== lastRun) {
        lastRun = item.runId;
        generation++;
      }
      record({
        event: "status",
        host,
        ...(item?.kind === "sample" ? { generation } : {}),
      });
    }
    send({
      kind: "snapshot",
      revision,
      sampledAt,
      scopeLabel: dir,
      scopeDirectory: scopeChanged ? undefined : scope?.canonicalDirectory,
      diagnosticDirectory: scopeChanged ? undefined : diagnostics?.directory,
      host,
      kernel:
        reason === "managed-ipc-conflict"
          ? "unknown"
          : (health?.kernel ?? "unknown"),
      running:
        host === "online" && item?.kind === "sample" ? item.running : null,
      managed: report?.registration ?? "unknown",
      allowed: available,
      reason: hint,
    });
  }

  async function refresh() {
    if (!scope || !client || checking || signal.aborted || scopeChanged) return;
    checking = true;
    const sampledAt = Date.now();
    const roundGeneration = wakeGeneration;
    const expiresAt = performance.now() + 2500;
    const deadline = new AbortController();
    const round = AbortSignal.any([signal, deadline.signal]);
    function timeOut() {
      if (round.aborted) return;
      deadline.abort();
      if (!signal.aborted && roundGeneration === wakeGeneration)
        snapshot(sampledAt, { kind: "fault", reason: "timed-out" });
    }
    function canSample() {
      // A promise continuation can run before an overdue timer callback.
      if (performance.now() >= expiresAt) timeOut();
      return !round.aborted && roundGeneration === wakeGeneration;
    }
    const roundTimer = setTimeout(timeOut, 2500).unref();
    try {
      const currentScope = scope;
      const currentClient = client;
      async function sampleRound() {
        await currentScope.check(false);
        if (!canSample()) return;
        return Promise.all([
          observeWorkbench(currentClient, currentScope.identity, round),
          readManagement(round).catch((error: unknown) => {
            if (!round.aborted) throw error;
            return undefined;
          }),
        ]);
      }
      let result = await sampleRound();
      if (!canSample() || !result) return;
      if (result[0].kind === "resample") {
        snapshot(sampledAt, ...result);
        if (!canSample()) return;
        result = await sampleRound();
        if (!canSample() || !result) return;
      }
      const [sample, managed] = result;
      if (sample.kind === "fault" && sample.reason === "scope-mismatch")
        scopeChanged = true;
      snapshot(sampledAt, sample, managed);
    } catch {
      if (canSample()) {
        scopeChanged = true;
        snapshot(sampledAt, { kind: "fault", reason: "scope-mismatch" });
      }
    } finally {
      clearTimeout(roundTimer);
      // A non-abortable scope check must settle before another check can start.
      checking = false;
    }
  }

  async function action(request: Extract<Request, { kind: "request" }>) {
    const { id } = request;
    if (id <= requestId) return;
    requestId = id;
    function reply(id: number, result: string, code?: string) {
      send({ kind: "reply", id, result, code });
      record({
        event: "action",
        action: request.action,
        result,
        ...(code === undefined ? {} : { code }),
      });
    }
    const run = observation;
    const managed = management;
    const actionGeneration = wakeGeneration;
    const control =
      request.action === "start" ||
      request.action === "stop" ||
      request.action === "restart"
        ? request.action
        : undefined;
    if (active) {
      reply(id, "busy", "ACTION_IN_PROGRESS");
      return;
    }
    function selectionIsCurrent() {
      const now = Date.now();
      return (
        revision === request.revision &&
        latestSampleGeneration === actionGeneration &&
        actionGeneration === wakeGeneration &&
        now < request.validBefore &&
        now >= latestSampleAt &&
        now < latestSampleAt + 7000
      );
    }
    if (
      !scope ||
      !client ||
      !selectionIsCurrent() ||
      (control !== undefined && control !== "start" && !request.confirmed) ||
      !available.includes(request.action)
    ) {
      reply(id, "denied", "ACTION_UNAVAILABLE");
      return;
    }
    const pending: Pending = { id };
    active = pending;
    const expires = AbortSignal.any([
      signal,
      AbortSignal.timeout(
        control === "restart"
          ? 90000
          : control === "start"
            ? 60000
            : control === "stop"
              ? 30000
              : request.action === "openConsole"
                ? 10000
                : 5000,
      ),
    ]);
    try {
      if (control && managed?.version && managed.report.key) {
        await scope.check(true);
        if (!selectionIsCurrent()) {
          reply(id, "denied", "MANAGED_CONFLICT");
          return;
        }
        const result = await controlHost(
          serviceInput,
          client,
          scope.identity,
          control,
          managed.report.key,
          managed.version,
          scope.check,
          expires,
        );
        reply(id, result.result, result.code);
        return;
      }
      let payload: { target: "browser" | "directory"; value: string };
      if (request.action === "diagnostics" && diagnostics) {
        await scope.check(true);
        payload = { target: "directory", value: await diagnostics.reveal() };
        await scope.check(false);
      } else if (request.action === "state" || request.action === "logs") {
        payload = {
          target: "directory",
          value: await scope.diagnostic(request.action),
        };
      } else if (request.action === "openConsole" && run?.kind === "sample") {
        await scope.check(true);
        expires.throwIfAborted();
        if (!selectionIsCurrent()) {
          reply(id, "denied", "ACTION_UNAVAILABLE");
          return;
        }
        const opened = await openSystemConsole(
          client,
          { ...scope.identity, workbenchRunId: run.runId },
          participant,
          expires,
        );
        if (opened.kind === "failed") {
          reply(id, "failed", opened.code);
          return;
        }
        await scope.check(false);
        if (request.revision !== revision) {
          reply(id, "denied", "ACTION_UNAVAILABLE");
          return;
        }
        payload = { target: "browser", value: opened.url };
      } else {
        reply(id, "denied", "ACTION_UNAVAILABLE");
        return;
      }
      expires.throwIfAborted();
      if (scopeChanged || actionGeneration !== wakeGeneration) {
        reply(id, "denied", "ACTION_UNAVAILABLE");
        return;
      }
      const launched = await new Promise<boolean>((resolve, reject) => {
        const abort = () => {
          reject(new Error("DISPATCH_TIMEOUT"));
        };
        expires.addEventListener("abort", abort, { once: true });
        pending.acknowledge = (success) => {
          expires.removeEventListener("abort", abort);
          resolve(success);
        };
        send({ kind: "launch", id, ...payload });
      });
      reply(
        id,
        launched ? "done" : "failed",
        launched ? undefined : "DISPATCH_FAILED",
      );
    } catch {
      if (!signal.aborted) {
        reply(
          id,
          expires.aborted ? "timeout" : "failed",
          expires.aborted
            ? "ACTION_TIMEOUT"
            : request.action === "logs"
              ? "LOGS_UNAVAILABLE"
              : request.action === "diagnostics"
                ? "DIAGNOSTICS_UNAVAILABLE"
                : "STATE_UNAVAILABLE",
        );
      }
    } finally {
      active = undefined;
    }
  }

  let lastSeq = 0;
  if (scope) snapshot(Date.now());
  const timer = setInterval(() => void refresh(), 3000);
  void refresh();
  try {
    for await (const frame of readFrames(input)) {
      const decoded = decodeRequest(frame, lastSeq);
      if (!decoded) continue;
      lastSeq = decoded.seq;
      const { request } = decoded;
      if (request.kind === "request") void action(request);
      else if (request.kind === "refresh") wakeGeneration++;
      else if (active?.id === request.id)
        active.acknowledge?.(request.launched);
    }
  } finally {
    lifetime.abort();
    clearInterval(timer);
    output.off("error", disconnect);
    await diagnosticWrites;
  }
}

if (import.meta.main) {
  async function main() {
    const args = process.argv.slice(2);
    if (args[0] === "--record-diagnostic") {
      const code = isDegradedCode(args[1]);
      if (process.platform !== "linux" || !code)
        throw new Error("INVALID_DESKTOP_DIAGNOSTIC");
      const scope = await bindScope(selectStateDir(args.slice(2), process.env));
      const diagnostic = await openDiagnostics(scope.identity.stateHash);
      await diagnostic.write({ event: "desktop", code });
      return;
    }
    await serveTray(
      selectStateDir(args, process.env),
      process.stdin,
      process.stdout,
    );
  }
  void main().catch(() => {
    process.stderr.write(
      "IPAB Tray: bridge closed (invalid configuration or private protocol).\n",
    );
    process.stdin.destroy();
    process.exitCode = 1;
  });
}
