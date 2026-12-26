import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import {
  installManagedIfAbsent,
  preflightManagedInstall,
} from "@ipab/host/managed-service";
import { L1IpcClient } from "@ipab/host-client";
import { openSystemConsole, probeConsole } from "./console.js";
import {
  confirmStarted,
  controlHost,
  managementFailure,
  managementReader,
  type ControlAction,
} from "./control.js";
import { isDegradedCode, openDiagnostics } from "./diagnostics.js";
import {
  initialMachine,
  projectMenu,
  reduceHost,
  type Sample,
} from "./menu.js";
import { observeWorkbench } from "./observe.js";
import {
  decodeRequest,
  readFrames,
  type Action,
  type Request,
} from "./protocol.js";
import { runtimeInputs } from "./runtime.js";
import { bindScope, selectStateDir } from "./scope.js";

type Frame = Record<string, unknown> & { kind: string };
type Pending = { id: number; acknowledge?: (launched: boolean) => void };
type Control = Pending & {
  direction: "starting" | "stopping";
  deadline: number;
  expired: boolean;
};
const duration = {
  install: 90_000,
  restart: 90_000,
  start: 60_000,
  stop: 30_000,
} as const;

function hostAction(action: Action): ControlAction | "install" | undefined {
  if (
    action === "install" ||
    action === "restart" ||
    action === "start" ||
    action === "stop"
  )
    return action;
  return undefined;
}

export async function serveTray(
  dir: string,
  input: Readable,
  output: Writable,
) {
  const lifetime = new AbortController();
  const scopeLifetime = new AbortController();
  const { signal } = lifetime;
  let seq = 0;
  function disconnect() {
    lifetime.abort();
    input.destroy();
  }
  output.on("error", disconnect);
  function send(frame: Frame) {
    const line = JSON.stringify({ ...frame, v: 2, seq: ++seq }) + "\n";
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
  const scope = await bindScope(dir).catch(() => undefined);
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
  let machine = initialMachine;
  let management: Sample["management"] | undefined;
  let control: Control | undefined;
  let desktop: Pending | undefined;
  let requestId = 0;
  let revision = 0;
  let previous = "";
  let lastRun: string | undefined;
  let generation = 0;
  let scopeLost = !scope;
  let checking = false;
  let trailing = false;
  let epoch = 0;
  let sampleId = 0;
  let consoleCid: string | undefined;
  let probing = false;
  let needsProbe = false;
  let paths = { state: false, logs: false };
  let available: Action[] = [];

  function publish() {
    const state = machine.state;
    const runId = state.kind === "Running" ? state.runId : undefined;
    const { menu, available: actions } = projectMenu(state, {
      ...paths,
      ...(consoleCid !== undefined ? { console: consoleCid } : {}),
    });
    available = actions;
    const signature = JSON.stringify([
      menu,
      state,
      consoleCid,
      scopeLost,
      state.kind === "Unregistered" && management?.kind === "ok"
        ? management.value.report.key
        : undefined,
    ]);
    if (signature !== previous) {
      revision++;
      previous = signature;
      if (runId !== undefined && runId !== lastRun) {
        lastRun = runId;
        generation++;
      }
      record({
        event: "status",
        host: state.kind,
        ...(runId ? { generation } : {}),
      });
    }
    send({
      kind: "snapshot",
      revision,
      sampledAt: Date.now(),
      scopeLabel: dir,
      scopeDirectory: scopeLost ? undefined : scope?.canonicalDirectory,
      diagnosticDirectory: diagnostics?.directory,
      state: state.kind,
      menu,
    });
  }

  function loseScope() {
    scopeLost = true;
    scopeLifetime.abort();
    paths = { state: false, logs: false };
    consoleCid = undefined;
    machine = reduceHost(machine, { kind: "scopeLost" });
    publish();
  }

  function probe() {
    if (
      !scope ||
      !client ||
      scopeLost ||
      signal.aborted ||
      machine.state.kind !== "Running"
    )
      return;
    if (probing) {
      needsProbe = true;
      return;
    }
    probing = true;
    const observed = sampleId;
    const { runId } = machine.state;
    void probeConsole(
      client,
      { ...scope.identity, workbenchRunId: runId },
      signal,
    )
      .then((cid) => {
        if (
          observed === sampleId &&
          machine.state.kind === "Running" &&
          machine.state.runId === runId &&
          !signal.aborted &&
          consoleCid !== cid
        ) {
          consoleCid = cid;
          publish();
        }
      })
      .finally(() => {
        probing = false;
        if (needsProbe) {
          needsProbe = false;
          probe();
        }
      });
  }

  async function installReadiness(): Promise<Sample["install"]> {
    if (!scope) return "Scope unavailable";
    let runtime: Awaited<ReturnType<typeof runtimeInputs>>;
    try {
      runtime = await runtimeInputs();
    } catch {
      return "Runtime unavailable";
    }
    try {
      await preflightManagedInstall(
        { ...serviceInput, ...runtime },
        scope.identity.stateHash,
      );
      return "ready";
    } catch (error) {
      return managementFailure(error);
    }
  }

  async function refresh() {
    if (!scope || !client || scopeLost || signal.aborted) return;
    if (checking) {
      trailing = true;
      return;
    }
    checking = true;
    const started = epoch;
    try {
      await scope.check(true);
      const read = () =>
        Promise.all([
          observeWorkbench(client, scope.identity, signal),
          readManagement(signal),
          scope.diagnostic("state", false).then(
            () => true,
            () => false,
          ),
          scope.diagnostic("logs", false).then(
            () => true,
            () => false,
          ),
        ]);
      let [observation, managed, canState, canLogs] = await read();
      if (observation.kind === "resample")
        [observation, managed, canState, canLogs] = await read();
      if (
        observation.kind === "fault" &&
        observation.reason === "scope-mismatch"
      ) {
        loseScope();
        return;
      }
      const install =
        started === epoch &&
        !control &&
        observation.kind === "fault" &&
        observation.reason === "endpoint-unavailable" &&
        managed.kind === "ok" &&
        managed.value.idle &&
        managed.value.report.registration === "absent" &&
        managed.value.report.phase === "not-installed"
          ? await installReadiness()
          : undefined;
      await scope.check(false);
      if (
        started !== epoch ||
        lifetime.signal.aborted ||
        scopeLifetime.signal.aborted
      )
        return;
      management = managed;
      paths = { state: canState, logs: canLogs };
      sampleId++;
      const before = machine.state;
      machine = reduceHost(machine, {
        kind: "sample",
        sample: {
          observation,
          management: managed,
          ...(install ? { install } : {}),
        },
        now: performance.now(),
        ...(control ? { active: control } : {}),
      });
      if (
        machine.state.kind !== "Running" ||
        before.kind !== "Running" ||
        machine.state.runId !== before.runId
      )
        consoleCid = undefined;
      publish();
      probe();
      if (machine.absent === 1) trailing = true;
    } catch {
      if (!lifetime.signal.aborted) loseScope();
    } finally {
      checking = false;
      if (trailing) {
        trailing = false;
        void refresh();
      }
    }
  }

  async function action(request: Extract<Request, { kind: "request" }>) {
    const { id, action: selected } = request;
    if (id <= requestId) return;
    requestId = id;
    function reply(result: string, code?: string) {
      send({ kind: "reply", id, result, code });
      record({
        event: "action",
        action: selected,
        result,
        ...(code ? { code } : {}),
      });
    }
    const operation = hostAction(selected);
    if (operation ? control : desktop) {
      reply("busy", "ACTION_IN_PROGRESS");
      return;
    }
    if (
      revision !== request.revision ||
      !available.includes(selected) ||
      ((operation === "restart" || operation === "stop") && !request.confirmed)
    ) {
      reply("denied", "ACTION_UNAVAILABLE");
      return;
    }
    const accepted = machine.state;
    const cid = consoleCid;
    const limit = operation
      ? duration[operation]
      : selected === "openConsole"
        ? 10_000
        : 5000;
    const deadline = AbortSignal.timeout(limit);
    const expires = AbortSignal.any(
      operation ? [signal, deadline, scopeLifetime.signal] : [signal, deadline],
    );
    if (operation) {
      if (!scope || !client || scopeLost) {
        reply("denied", "ACTION_UNAVAILABLE");
        return;
      }
      const recovery = "recovery" in accepted ? accepted.recovery : undefined;
      const slot: Control = {
        id,
        expired: false,
        deadline: performance.now() + limit,
        direction:
          operation === "stop" ||
          (operation === "restart" && recovery?.mode === "stopThenStart")
            ? "stopping"
            : "starting",
      };
      control = slot;
      epoch++;
      consoleCid = undefined;
      const transition = () => {
        machine = reduceHost(machine, {
          kind: "control",
          direction: slot.direction,
          deadline: slot.deadline,
        });
        publish();
      };
      const timeout = () => {
        if (signal.aborted || slot.expired) return;
        slot.expired = true;
        machine = reduceHost(machine, { kind: "expired" });
        publish();
        reply("timeout", "ACTION_TIMEOUT");
      };
      deadline.addEventListener("abort", timeout, { once: true });
      transition();
      let result: Awaited<ReturnType<typeof controlHost>>;
      try {
        const check = async (verifyAcl: boolean) => {
          if (scopeLost) throw new Error("SCOPE_CHANGED");
          await scope.check(verifyAcl).catch((error: unknown) => {
            loseScope();
            throw error;
          });
          expires.throwIfAborted();
        };
        await check(true);
        if (operation === "install" && accepted.kind === "Unregistered") {
          const runtime = await runtimeInputs().catch(() => undefined);
          if (!runtime) {
            result = { result: "failed", code: "RUNTIME_UNAVAILABLE" };
          } else {
            const observed = await observeWorkbench(
              client,
              scope.identity,
              expires,
            );
            if (
              observed.kind !== "fault" ||
              observed.reason !== "endpoint-unavailable"
            )
              throw new Error("MANAGED_CONFLICT");
            await check(true);
            const installed = await installManagedIfAbsent(
              { ...serviceInput, ...runtime },
              scope.identity.stateHash,
              expires,
              () => check(true),
            );
            result = await confirmStarted(
              client,
              scope.identity,
              installed,
              undefined,
              check,
              expires,
            );
          }
        } else if (operation !== "install" && recovery) {
          result = await controlHost(
            serviceInput,
            client,
            scope.identity,
            operation,
            recovery.key,
            recovery.version,
            check,
            expires,
            recovery.mode,
            () => {
              slot.direction = "starting";
              transition();
            },
          );
        } else {
          result = { result: "denied", code: "ACTION_UNAVAILABLE" };
        }
      } catch (error) {
        const code =
          error instanceof Error && error.message === "MANAGED_CONFLICT"
            ? "MANAGED_CONFLICT"
            : managementFailure(error) === "Conflict"
              ? "MANAGED_CONFLICT"
              : managementFailure(error) === "Access denied"
                ? "ACCESS_DENIED"
                : operation === "install"
                  ? "INSTALL_FAILED"
                  : "MANAGED_FAILED";
        result = { result: "failed", code };
      } finally {
        deadline.removeEventListener("abort", timeout);
        control = undefined;
        epoch++;
      }
      if (!slot.expired && !signal.aborted) {
        if (scopeLifetime.signal.aborted) reply("denied", "ACTION_UNAVAILABLE");
        else reply(result.result, result.code);
      }
      void refresh();
      return;
    }

    const pending: Pending = { id };
    desktop = pending;
    try {
      let payload: { target: "browser" | "directory"; value: string };
      if (selected === "diagnostics" && diagnostics) {
        payload = { target: "directory", value: await diagnostics.reveal() };
      } else if (
        (selected === "state" || selected === "logs") &&
        scope &&
        !scopeLost
      ) {
        payload = {
          target: "directory",
          value: await scope.diagnostic(selected),
        };
      } else if (
        selected === "openConsole" &&
        scope &&
        client &&
        !scopeLost &&
        accepted.kind === "Running" &&
        cid
      ) {
        await scope.check(true);
        expires.throwIfAborted();
        if (request.revision !== revision) {
          reply("denied", "ACTION_UNAVAILABLE");
          return;
        }
        const opened = await openSystemConsole(
          client,
          { ...scope.identity, workbenchRunId: accepted.runId },
          participant,
          expires,
          cid,
        );
        if (opened.kind === "failed") {
          reply("failed", opened.code);
          return;
        }
        await scope.check(false);
        payload = { target: "browser", value: opened.url };
      } else {
        reply("denied", "DIAGNOSTICS_UNAVAILABLE");
        return;
      }
      expires.throwIfAborted();
      if (
        selected !== "diagnostics" &&
        (scopeLost ||
          (selected === "openConsole" && revision !== request.revision))
      ) {
        reply("denied", "ACTION_UNAVAILABLE");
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
        launched ? "done" : "failed",
        launched ? undefined : "DISPATCH_FAILED",
      );
    } catch {
      if (!signal.aborted)
        reply(
          expires.aborted ? "timeout" : "failed",
          expires.aborted
            ? "ACTION_TIMEOUT"
            : selected === "logs"
              ? "LOGS_UNAVAILABLE"
              : selected === "diagnostics"
                ? "DIAGNOSTICS_UNAVAILABLE"
                : selected === "openConsole"
                  ? "OPEN_FAILED"
                  : "STATE_UNAVAILABLE",
        );
    } finally {
      desktop = undefined;
      void refresh();
    }
  }

  let lastSeq = 0;
  if (scopeLost) loseScope();
  else publish();
  const timer = setInterval(() => void refresh(), 3000);
  void refresh();
  try {
    for await (const frame of readFrames(input)) {
      const decoded = decodeRequest(frame, lastSeq);
      if (!decoded) continue;
      lastSeq = decoded.seq;
      const { request } = decoded;
      if (request.kind === "request") void action(request);
      else if (request.kind === "refresh") void refresh();
      else if (desktop?.id === request.id)
        desktop.acknowledge?.(request.launched);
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
