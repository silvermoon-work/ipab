import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { L1IpcClient } from "@ipab/host-client";
import { openSystemConsole } from "./console.js";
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

  function reply(id: number, result: string, code?: string) {
    send({ kind: "reply", id, result, code });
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
  const client =
    scope && new L1IpcClient({ endpoint: scope.identity.endpoint });
  const participant = `ipab-tray-${randomUUID()}`;
  let observation: Observation | undefined;
  let revision = 0;
  let previous = "";
  let checking = false;
  let scopeChanged = false;
  let available: Action[] = [];
  let requestId = 0;
  let active: Pending | undefined;

  function snapshot(sampledAt: number, item?: Observation) {
    observation = item;
    const health = item?.kind === "sample" ? item.health : undefined;
    available = scopeChanged ? [] : ["state", "logs"];
    if (health?.host === "online") available.push("openConsole");
    const host =
      health?.host ?? (item?.kind === "fault" ? "fault" : "checking");
    const reason =
      health && "reason" in health
        ? health.reason
        : item && "reason" in item
          ? item.reason
          : undefined;
    const signature = JSON.stringify([
      host,
      reason,
      available,
      item?.kind === "sample" ? item.runId : null,
    ]);
    if (previous !== signature) {
      revision++;
      previous = signature;
    }
    send({
      kind: "snapshot",
      revision,
      sampledAt,
      scopeLabel: dir,
      scopeDirectory: scopeChanged ? undefined : scope?.canonicalDirectory,
      host,
      kernel: health?.kernel ?? "unknown",
      running: item?.kind === "sample" ? item.running : null,
      managed: "unknown",
      allowed: available,
      reason,
    });
  }

  async function refresh() {
    if (!scope || !client || checking || signal.aborted || scopeChanged) return;
    checking = true;
    const sampledAt = Date.now();
    try {
      await scope.check(false);
    } catch {
      scopeChanged = true;
      snapshot(sampledAt, { kind: "fault", reason: "scope-mismatch" });
      checking = false;
      return;
    }
    try {
      const sample = await observeWorkbench(client, scope.identity, signal);
      if (sample.kind === "fault" && sample.reason === "scope-mismatch")
        scopeChanged = true;
      snapshot(sampledAt, sample);
      if (sample.kind === "resample") {
        const secondStart = Date.now();
        await scope.check(false);
        const second = await observeWorkbench(client, scope.identity, signal);
        if (second.kind === "fault" && second.reason === "scope-mismatch")
          scopeChanged = true;
        snapshot(secondStart, second);
      }
    } catch {
      scopeChanged = true;
      snapshot(sampledAt, { kind: "fault", reason: "scope-mismatch" });
    } finally {
      checking = false;
    }
  }

  async function action(request: Extract<Request, { kind: "request" }>) {
    const { id } = request;
    if (id <= requestId) return;
    requestId = id;
    const run = observation;
    if (active) {
      reply(id, "busy", "ACTION_IN_PROGRESS");
      return;
    }
    if (
      !scope ||
      !client ||
      revision !== request.revision ||
      !available.includes(request.action)
    ) {
      reply(id, "denied", "ACTION_UNAVAILABLE");
      return;
    }
    const pending: Pending = { id };
    active = pending;
    const expires = AbortSignal.any([
      signal,
      AbortSignal.timeout(request.action === "openConsole" ? 10000 : 5000),
    ]);
    try {
      let payload: { target: "browser" | "directory"; value: string };
      if (request.action === "state" || request.action === "logs") {
        payload = {
          target: "directory",
          value: await scope.diagnostic(request.action),
        };
      } else if (request.action === "openConsole" && run?.kind === "sample") {
        await scope.check(true);
        expires.throwIfAborted();
        if (request.revision !== revision) {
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
              : "STATE_UNAVAILABLE",
        );
      }
    } finally {
      active = undefined;
      void refresh();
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
      else if (request.kind === "refresh") void refresh();
      else if (active?.id === request.id)
        active.acknowledge?.(request.launched);
    }
  } finally {
    lifetime.abort();
    clearInterval(timer);
    output.off("error", disconnect);
  }
}

if (import.meta.main) {
  async function main() {
    await serveTray(
      selectStateDir(process.argv.slice(2), process.env),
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
