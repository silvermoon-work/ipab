import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  prepareCliAppReference,
  resolveOpenOrExecTarget,
} from "../cli-daemon.js";
import type { SessionStatus } from "../daemon-session-registry.js";
import { HostError, syntax } from "../host-error.js";
import { parseNameReference } from "../name-reference.js";
import { classifyOpenDocumentTarget } from "../open-document-target.js";
import { visibleOutputCid } from "../space-path.js";
import type { CliCommandContext } from "./context.js";
import { runDetails, table } from "./format.js";
import { assertSwarmTargetConsistent, parseJsonObject } from "./parse.js";

export async function runSessionCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const {
    parsed,
    io,
    env,
    client,
    emit,
    resolveSwarm,
    value,
    selectedSwarm,
    explicitRefresh,
    first,
    second,
  } = ctx;

  switch (parsed.path) {
    // ---- session list / show / note / view / call / close / kill / rm ----
    case "session list": {
      const formatNoteSummary = (rawNote: unknown): string => {
        if (typeof rawNote !== "string" || rawNote.length === 0) return "-";
        const collapsed = rawNote.replace(/\s+/g, " ").trim();
        if (!collapsed) return "-";
        const chars = Array.from(collapsed);
        return chars.length <= 40
          ? collapsed
          : `${chars.slice(0, 39).join("")}\u2026`;
      };
      const page = await client.sessions.list({
        ...(parsed.options.all ? { all: true } : {}),
        ...(typeof parsed.options.status === "string"
          ? { status: parsed.options.status as SessionStatus }
          : {}),
        ...(typeof parsed.options.app === "string"
          ? { app: parsed.options.app }
          : {}),
        ...(typeof parsed.options.since === "string"
          ? { since: parsed.options.since }
          : {}),
        ...(typeof parsed.options.until === "string"
          ? { until: parsed.options.until }
          : {}),
        limit: Number(parsed.options.limit ?? value("history.limit")),
        ...(typeof parsed.options.before === "string"
          ? { before: parsed.options.before }
          : {}),
      });
      const formatSessionMemory = (bytes: unknown, status: string): string => {
        if (typeof bytes === "number" && Number.isFinite(bytes)) {
          return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
        }
        if (
          status === "finished" ||
          status === "interrupted" ||
          status === "crashed"
        ) {
          return "-";
        }
        return "unknown";
      };
      const formatSessionTier = (s: Record<string, unknown>): string => {
        const tier =
          typeof s.lifecycleTier === "string" ? s.lifecycleTier : "-";
        const ret = s.backgroundRetention as
          | { readonly active?: boolean; readonly owner?: string }
          | null
          | undefined;
        if (ret?.active) {
          return `${tier} (retained:${ret.owner ?? "operator"})`;
        }
        return tier;
      };
      emit(
        page,
        table(
          [
            "SESSION",
            "MODE",
            "STATUS",
            "TIER",
            "MEMORY",
            "APP CID",
            "TARGET",
            "NOTE",
          ],
          page.sessions.map((s) => [
            s.sessionId,
            s.mode,
            s.status,
            formatSessionTier(s),
            formatSessionMemory(s.memoryBytes, s.status),
            s.appCid ?? "-",
            s.target ?? "-",
            formatNoteSummary(s.note),
          ]),
          "No matching sessions.",
        ) +
          (page.nextBefore
            ? `\nMore matches; use --before ${page.nextBefore} with the same filters.`
            : ""),
      );
      break;
    }

    case "session show": {
      const detail = await client.sessions.inspect(first!);
      const s = detail.session;
      const formatBytesMiB = (bytes: number | null | undefined): string =>
        typeof bytes === "number" && Number.isFinite(bytes)
          ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
          : "unknown";
      const lines: string[] = [
        `Session: ${s.sessionId}`,
        `Mode: ${s.mode}`,
        `Status: ${s.status}`,
        ...(s.lifecycleTier !== undefined && s.lifecycleTier !== null
          ? [`Lifecycle Tier: ${s.lifecycleTier}`]
          : []),
        ...(typeof s.reclaimable === "boolean"
          ? [`Reclaimable: ${s.reclaimable ? "yes" : "no"}`]
          : []),
        ...(s.backgroundRetention
          ? [
              `Background Retention: active (owner=${s.backgroundRetention.owner}, until=${s.backgroundRetention.expiresAt}, reason=${s.backgroundRetention.reason})`,
            ]
          : []),
        ...(s.memoryBytes !== undefined || s.memorySource !== undefined
          ? [
              `Memory: ${formatBytesMiB(s.memoryBytes)}${s.memorySource ? ` (${s.memorySource})` : ""}`,
            ]
          : []),
        ...(s.lastActivityAt ? [`Last Activity: ${s.lastActivityAt}`] : []),
        ...(s.detachedAt ? [`Detached At: ${s.detachedAt}`] : []),
        ...(s.reason ? [`Reason: ${s.reason.code}`] : []),
        ...(s.endedAt ? [`Ended At: ${s.endedAt}`] : []),
        ...(s.pid !== null ? [`PID: ${s.pid}`] : []),
        `App CID: ${s.appCid}`,
        ...(s.target ? [`Target: ${s.target}`] : []),
        ...(s.webUrl ? [`Web URL: ${s.webUrl}`] : []),
        `Revision: ${String(s.revision ?? 0)}`,
        `Checkpoints: ${String(Array.isArray(s.checkpoints) ? s.checkpoints.length : 0)}`,
      ];
      if (typeof s.note === "string" && s.note.length > 0) {
        lines.push(
          "",
          `Note: ${s.note}`,
          ...(s.noteUpdatedAt ? [`Note Updated At: ${s.noteUpdatedAt}`] : []),
          ...(typeof s.noteVersion === "number"
            ? [`Note Version: ${String(s.noteVersion)}`]
            : []),
        );
      }
      if (detail.views.length > 0) {
        lines.push(
          "",
          "Views:",
          ...detail.views.map(
            (v) => `  ${v.uri}${v.name ? ` (${v.name})` : ""}`,
          ),
        );
      }
      if (detail.tools.length > 0) {
        lines.push(
          "",
          "Tools:",
          ...detail.tools.map(
            (t) => `  ${t.name}${t.description ? ` — ${t.description}` : ""}`,
          ),
        );
      }
      if (detail.run) {
        lines.push("", runDetails(detail.run));
      }
      emit(detail, lines.join("\n"));
      break;
    }

    case "session note get":
    case "session note set":
    case "session note clear":
    case "session note history": {
      const sessionId = first!;

      const parseStrictIntFlag = (
        raw: string,
        flagName: string,
        min: number,
        max?: number,
      ): number => {
        if (!/^-?\d+$/.test(raw.trim())) {
          syntax(`Option "${flagName}" must be an integer.`);
        }
        const n = Number(raw.trim());
        if (
          !Number.isSafeInteger(n) ||
          n < min ||
          (max !== undefined && n > max)
        ) {
          syntax(
            max !== undefined
              ? `Option "${flagName}" must be an integer between ${String(min)} and ${String(max)}.`
              : `Option "${flagName}" must be an integer >= ${String(min)}.`,
          );
        }
        return n;
      };

      if (parsed.path === "session note history") {
        const limitRaw =
          typeof parsed.options.limit === "string"
            ? parsed.options.limit
            : undefined;
        const orderRaw =
          typeof parsed.options.order === "string"
            ? parsed.options.order
            : undefined;
        const beforeSeqRaw =
          typeof parsed.options["before-seq"] === "string"
            ? parsed.options["before-seq"]
            : undefined;
        const afterSeqRaw =
          typeof parsed.options["after-seq"] === "string"
            ? parsed.options["after-seq"]
            : undefined;
        if (beforeSeqRaw !== undefined && afterSeqRaw !== undefined) {
          syntax("Cannot specify both --before-seq and --after-seq.");
        }
        let order: "desc" | "asc" | undefined;
        if (orderRaw !== undefined) {
          if (orderRaw !== "desc" && orderRaw !== "asc") {
            syntax('Option "--order" must be "asc" or "desc".');
          }
          order = orderRaw;
        }
        const effectiveOrder = order ?? "desc";
        if (beforeSeqRaw !== undefined && effectiveOrder !== "desc") {
          syntax('Option "--before-seq" requires --order desc.');
        }
        if (afterSeqRaw !== undefined && effectiveOrder !== "asc") {
          syntax('Option "--after-seq" requires --order asc.');
        }
        const limit =
          limitRaw !== undefined
            ? parseStrictIntFlag(limitRaw, "--limit", 1, 200)
            : undefined;
        const beforeSeq =
          beforeSeqRaw !== undefined
            ? parseStrictIntFlag(beforeSeqRaw, "--before-seq", 1)
            : undefined;
        const afterSeq =
          afterSeqRaw !== undefined
            ? parseStrictIntFlag(afterSeqRaw, "--after-seq", 0)
            : undefined;
        const history = await client.sessions.noteHistory(sessionId, {
          ...(limit !== undefined ? { limit } : {}),
          ...(order !== undefined ? { order } : {}),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
        });
        const cursorHint =
          history.nextCursorSeq !== null
            ? `\nMore events; use ${history.order === "asc" ? `--after-seq ${String(history.nextCursorSeq)}` : `--before-seq ${String(history.nextCursorSeq)}`}.`
            : "";
        emit(
          history,
          table(
            ["SEQ", "TIME", "BEFORE", "AFTER"],
            history.events.map((ev) => [
              `#${String(ev.seq)}`,
              ev.createdAt,
              ev.previousNote ?? "(none)",
              ev.nextNote ?? "(none)",
            ]),
            "No note history events.",
          ) + cursorHint,
        );
        break;
      }

      if (parsed.path === "session note get") {
        const current = await client.sessions.noteGet(sessionId);
        emit(
          current,
          current.note === null
            ? `No note set (version: ${String(current.noteVersion)}).`
            : [
                `Note: ${current.note}`,
                `Note Updated At: ${current.noteUpdatedAt ?? "-"}`,
                `Note Version: ${String(current.noteVersion)}`,
              ].join("\n"),
        );
        break;
      }

      const isClear = parsed.path === "session note clear";
      const noteText = isClear ? null : parsed.positional[1]!;
      const expectVersionRaw =
        typeof parsed.options["expect-version"] === "string"
          ? parsed.options["expect-version"]
          : undefined;
      const expectedNoteVersion =
        expectVersionRaw !== undefined
          ? parseStrictIntFlag(expectVersionRaw, "--expect-version", 0)
          : (await client.sessions.noteGet(sessionId)).noteVersion;

      try {
        const updated = await client.sessions.noteSet(sessionId, {
          note: noteText,
          expectedNoteVersion,
        });
        emit(
          updated,
          !updated.changed
            ? `Session ${updated.sessionId} note unchanged (version: ${String(updated.noteVersion)}).`
            : updated.note === null
              ? `Cleared note for session ${updated.sessionId} (version: ${String(updated.noteVersion)}).`
              : `Updated note for session ${updated.sessionId} (version: ${String(updated.noteVersion)}).`,
        );
      } catch (cause) {
        if (
          cause instanceof HostError &&
          cause.code === "NOTE_VERSION_CONFLICT"
        ) {
          const d = cause.details ?? {};
          const curVer =
            typeof d.currentNoteVersion === "number"
              ? String(d.currentNoteVersion)
              : "unknown";
          const curNote =
            d.currentNote === null
              ? "(none)"
              : typeof d.currentNote === "string"
                ? JSON.stringify(d.currentNote)
                : "unknown";
          throw new HostError(
            `NOTE_VERSION_CONFLICT: expected version ${String(expectedNoteVersion)}, current version is ${curVer} (current note: ${curNote}).`,
            3,
            "NOTE_VERSION_CONFLICT",
            "session",
            cause.details,
          );
        }
        throw cause;
      }
      break;
    }

    case "session view": {
      const viewUri =
        typeof parsed.options["view-uri"] === "string"
          ? parsed.options["view-uri"]
          : undefined;
      const viewed = await client.sessions.view(first!, {
        ...(viewUri !== undefined ? { viewUri } : {}),
      });
      let effectiveWebUrl = viewed.webUrl;
      let isDaemonSessionUi = false;
      if (!effectiveWebUrl && viewed.browserHostPath) {
        const endpoint = await client.resolveEndpoint();
        effectiveWebUrl = `http://127.0.0.1:${endpoint.port}${viewed.browserHostPath}`;
        isDaemonSessionUi = true;
      }
      if (!parsed.options["no-browser"] && effectiveWebUrl) {
        try {
          if (isDaemonSessionUi) {
            const { openBrowserSessionUrl } = await import("../daemon.js");
            openBrowserSessionUrl(effectiveWebUrl, env);
          } else {
            const { openBrowserSessionUrl, openWebAppUrl } =
              await import("../daemon.js");
            if (
              viewed.mode === "exec" &&
              (viewed.status === "active" || viewed.status === "detached")
            ) {
              const endpoint = await client.resolveEndpoint();
              openWebAppUrl(effectiveWebUrl, env, {
                excludePort: endpoint.port,
              });
            } else {
              openBrowserSessionUrl(effectiveWebUrl, env);
            }
          }
        } catch (cause) {
          const { message } = await import("../errors.js");
          io.err(`Warning: failed to open browser: ${message(cause)}`);
        }
      }
      emit(
        { ...viewed, webUrl: effectiveWebUrl },
        effectiveWebUrl
          ? `Session ${viewed.sessionId} view: ${effectiveWebUrl}`
          : `Session ${viewed.sessionId} has no web view.`,
      );
      break;
    }

    case "session call": {
      let toolArgs: Record<string, unknown> = {};
      if (typeof parsed.options.args === "string") {
        toolArgs = parseJsonObject(parsed.options.args, "--args");
      } else if (typeof parsed.options["args-file"] === "string") {
        const argsFile = resolve(parsed.options["args-file"]);
        let rawText: string;
        try {
          rawText = await readFile(argsFile, "utf8");
        } catch (cause) {
          throw new HostError(
            `Failed to read --args-file "${argsFile}": ${cause instanceof Error ? cause.message : String(cause)}`,
            1,
            "ENOENT",
          );
        }
        toolArgs = parseJsonObject(rawText, "--args-file");
      }
      const result = await client.sessions.call(first!, {
        tool: second!,
        arguments: toolArgs,
      });
      const formatToolContent = (items: readonly unknown[]): string =>
        items
          .map((item) =>
            typeof item === "object" &&
            item !== null &&
            "text" in item &&
            typeof item.text === "string"
              ? item.text
              : JSON.stringify(item),
          )
          .join("\n");
      if (result.isError) {
        if (parsed.flags.json) {
          io.out(JSON.stringify(result));
        }
        const errText = formatToolContent(result.content);
        io.err(errText || `Tool "${second!}" returned an error.`);
        return 1;
      }
      const humanText = formatToolContent(result.content);
      emit(result, humanText || "OK");
      break;
    }

    case "session close": {
      const publishTarget =
        typeof parsed.options.publish === "string"
          ? parsed.options.publish
          : undefined;
      const result = await client.sessions.close(first!, {
        ...(publishTarget !== undefined ? { publishTarget } : {}),
      });
      const displayOutputCid = visibleOutputCid(result.outputCid);
      const appSummary = result.negotiation.appReason
        ? ` — ${result.negotiation.appReason}`
        : "";
      emit(
        result,
        displayOutputCid
          ? `Closed session ${result.sessionId} (outputCid: ${displayOutputCid})${appSummary}.`
          : `Closed session ${result.sessionId}${appSummary}.`,
      );
      break;
    }

    case "session kill": {
      const result = await client.sessions.kill(first!);
      emit(
        result,
        result.killed
          ? `Killed session ${result.sessionId} (status: ${result.status}).`
          : `Session ${result.sessionId} was already ${result.status}.`,
      );
      break;
    }

    case "session retain": {
      const reason = String(parsed.options.reason);
      const ttlSeconds =
        typeof parsed.options.ttl === "string"
          ? Number(parsed.options.ttl.trim())
          : undefined;
      const result = await client.setSessionRetention(first!, {
        reason,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      });
      emit(
        result,
        `Retained session ${result.sessionId} until ${result.retention.expiresAt} (tier: ${String(result.lifecycleTier ?? "none")}, reason: ${result.retention.reason}).`,
      );
      break;
    }

    case "session unretain": {
      const result = await client.releaseSessionRetention(first!);
      emit(
        result,
        result.released
          ? `Released background retention for session ${result.sessionId} (tier: ${String(result.lifecycleTier ?? "none")}).`
          : `Session ${result.sessionId} had no active background retention (tier: ${String(result.lifecycleTier ?? "none")}).`,
      );
      break;
    }

    case "session pressure": {
      const snapshot = await client.getSessionPressure({
        refresh: Boolean(parsed.options.refresh),
      });
      const formatMiB = (bytes: number | null): string =>
        bytes === null
          ? "unknown"
          : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
      const mp = snapshot.memoryPressure;
      const lines: string[] = [
        `Session Pressure (${snapshot.sampledAt})`,
        `  Slots: ${String(snapshot.activeSlots)}/${String(snapshot.maxSessions)} (normal=${String(snapshot.normalActiveSlots)}, managementSlotInUse=${snapshot.managementSlotInUse ? "yes" : "no"})`,
        `  Tiers: foreground=${String(snapshot.tierCounts.foreground)}, background_retained=${String(snapshot.tierCounts.backgroundRetained)}, background_reclaimable=${String(snapshot.tierCounts.backgroundReclaimable)}`,
        `  Memory State: ${mp.state} (budget=${mp.budgetState}, host=${mp.hostState})`,
        `  Daemon RSS: ${formatMiB(mp.daemonRssBytes)}`,
        `  Managed Sessions Memory: ${formatMiB(mp.managedSessionsMemoryBytes)} (known=${String(mp.knownMemorySessions)}, unknown=${String(mp.unknownMemorySessions)}${mp.memoryLimitMb !== null ? `, limit=${String(mp.memoryLimitMb)} MiB` : ""})`,
        `  Host Memory: available=${formatMiB(mp.hostMemoryAvailableBytes)} / total=${formatMiB(mp.hostMemoryTotalBytes)}${mp.hostMemoryUsedPercent !== null ? ` (${mp.hostMemoryUsedPercent.toFixed(1)}% used)` : " (unknown)"}`,
      ];
      if (snapshot.quotaCandidates.length > 0) {
        lines.push(
          "",
          "Quota Reclaim Candidates:",
          table(
            ["RANK", "SESSION", "TIER", "MEMORY", "REASON"],
            snapshot.quotaCandidates.map((c) => [
              String(c.rank),
              c.sessionId,
              c.lifecycleTier,
              formatMiB(c.memoryBytes),
              c.reasonSummary,
            ]),
            "No quota reclaim candidates.",
          ),
        );
      }
      if (snapshot.recentReclaims.length > 0) {
        lines.push(
          "",
          `Recent Reclaims (${String(snapshot.recentReclaims.length)}):`,
          table(
            ["TIME", "SESSION", "TRIGGER", "OUTCOME", "MEMORY"],
            snapshot.recentReclaims
              .slice(-10)
              .map((r) => [
                r.timestamp,
                r.sessionId,
                r.trigger,
                r.outcome,
                formatMiB(r.memoryBytes),
              ]),
            "No recent reclaims.",
          ),
        );
      }
      emit(snapshot, lines.join("\n"));
      break;
    }

    case "session rm": {
      const deleteOutput = Boolean(parsed.options["delete-output"]);
      const isFilterMode = parsed.positional.length === 0;
      const needsConfirm = deleteOutput || isFilterMode;
      const filterObj = {
        ...(typeof parsed.options.app === "string"
          ? { app: parsed.options.app }
          : {}),
        ...(typeof parsed.options.status === "string"
          ? { status: parsed.options.status as SessionStatus }
          : {}),
        ...(typeof parsed.options.since === "string"
          ? { since: parsed.options.since }
          : {}),
        ...(typeof parsed.options.until === "string"
          ? { until: parsed.options.until }
          : {}),
      };
      let frozenIds: string[] | undefined;
      if (needsConfirm && !parsed.options.yes) {
        if (!io.tty) {
          syntax(
            "Non-interactive session rm with filters or --delete-output requires --yes.",
          );
        }
        if (isFilterMode) {
          const preview = await client.sessions.list({
            all: true,
            ...filterObj,
          });
          frozenIds = preview.sessions.map((s) => s.sessionId);
          if (frozenIds.length === 0) {
            const emptyResult = {
              removedSessions: [] as string[],
              removedRuns: [] as string[],
              deletedOutputs: [] as string[],
              failed: [] as Array<{ id: string; error: string }>,
            };
            emit(emptyResult, "Removed 0 session(s) and 0 run record(s).");
            break;
          }
        }
        const count = frozenIds ? frozenIds.length : parsed.positional.length;
        const promptText = deleteOutput
          ? `Remove ${count} session(s) and unmount recorded outputs from local Swarm?`
          : `Remove ${count} session(s)? Mounted outputs in local Swarm are kept unless --delete-output is passed.`;
        if (!(await io.confirm(promptText))) {
          throw new HostError("Session removal cancelled.");
        }
      }
      const rmParams = frozenIds
        ? {
            ids: frozenIds,
            deleteOutput,
          }
        : isFilterMode
          ? {
              filters: filterObj,
              deleteOutput,
            }
          : {
              ids: parsed.positional,
              deleteOutput,
            };
      const result = await client.sessions.rm(rmParams, { ndjson: true });
      const summary = [
        `Removed ${result.removedSessions.length} session(s) and ${result.removedRuns.length} run record(s).`,
        ...(result.deletedOutputs.length
          ? [`Deleted outputs: ${result.deletedOutputs.join(", ")}`]
          : []),
        ...(result.failed.length
          ? [
              `Failed (${result.failed.length}):`,
              ...result.failed.map((f) => `  ${f.id}: ${f.error}`),
            ]
          : []),
      ].join("\n");
      emit(result, summary);
      if (result.failed.length > 0) return 1;
      break;
    }

    // ---- open & exec ----
    case "exec":
    case "open": {
      const swarmExplicit = parsed.flags.swarm !== undefined;
      const named =
        parsed.path === "open"
          ? (() => {
              const classified = classifyOpenDocumentTarget(first!, {
                swarmExplicit,
              });
              return classified.kind === "swarm-uri"
                ? {
                    ...(classified.swarm !== undefined
                      ? { swarm: classified.swarm }
                      : {}),
                    name: classified.path,
                  }
                : undefined;
            })()
          : parseNameReference(first!);
      assertSwarmTargetConsistent(
        named?.swarm,
        parsed.flags.swarm,
        resolveSwarm,
      );
      if (parsed.path === "open") {
        const registrySwarm = named?.swarm
          ? resolveSwarm(named.swarm)
          : selectedSwarm;
        if (!registrySwarm && typeof parsed.options.app !== "string") {
          throw new HostError(
            "Open requires a selected Swarm. Use ipab://URL_OR_ALIAS/PATH, pass --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS. To select an App directly, use ipab exec.",
          );
        }
      }
      if (parsed.options.log && !value("history.enabled")) {
        throw new HostError("Execution logging requires history.enabled=true.");
      }
      const waitForExit = Boolean(parsed.options.wait);

      const waitWithDetach = async (sessionId: string) => {
        const waitController = new AbortController();
        const onSignal = () => {
          waitController.abort(
            new HostError("Detached from session.", 130, "CANCELLED", "cli"),
          );
        };
        process.on("SIGINT", onSignal);
        process.on("SIGTERM", onSignal);
        try {
          const waited = await client.sessions.wait(sessionId, {
            signal: waitController.signal,
          });
          return { detached: false as const, waited };
        } catch (cause) {
          if (waitController.signal.aborted) {
            return { detached: true as const };
          }
          throw cause;
        } finally {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
        }
      };

      const openBrowserIfNeeded = async (
        shouldOpen: boolean,
        webUrl: string | null,
        kind: "daemon-session" | "web-app" = "daemon-session",
      ): Promise<void> => {
        if (!shouldOpen || !webUrl) return;
        try {
          if (kind === "web-app") {
            const { openWebAppUrl } = await import("../daemon.js");
            const endpoint = await client.resolveEndpoint();
            openWebAppUrl(webUrl, env, { excludePort: endpoint.port });
          } else {
            const { openBrowserSessionUrl } = await import("../daemon.js");
            openBrowserSessionUrl(webUrl, env);
          }
        } catch (cause) {
          const { message } = await import("../errors.js");
          io.err(`Warning: failed to open browser: ${message(cause)}`);
        }
      };

      if (parsed.path === "open") {
        const resolvedFirst = await resolveOpenOrExecTarget(
          first!,
          parsed.flags.swarm,
        );
        const preparedApp =
          typeof parsed.options.app === "string"
            ? await prepareCliAppReference(parsed.options.app, {
                verifyExplicitPathExists: true,
                allowLocalCwdFallback: !swarmExplicit,
              })
            : undefined;
        const opened = await client.sessions.open({
          target: resolvedFirst,
          ...(selectedSwarm &&
          (swarmExplicit ||
            !(resolvedFirst.startsWith("/") && !resolvedFirst.startsWith("//")))
            ? { swarm: selectedSwarm }
            : {}),
          swarmExplicit,
          ...(preparedApp !== undefined ? { app: preparedApp.app } : {}),
          ...(preparedApp?.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: preparedApp.appLocalFallbackPath }
            : {}),
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
          ...(parsed.options.new ? { newSession: true } : {}),
          ...(parsed.options.raw ? { raw: true } : {}),
          ...(parsed.options.log ? { log: true } : {}),
          openBrowser: false,
        });
        let effectiveWebUrl = opened.session.webUrl;
        if (!effectiveWebUrl && opened.browserHostPath) {
          const endpoint = await client.resolveEndpoint();
          effectiveWebUrl = `http://127.0.0.1:${endpoint.port}${opened.browserHostPath}`;
        }
        await openBrowserIfNeeded(
          !parsed.options["no-browser"],
          effectiveWebUrl,
        );

        const basePayload = {
          sessionId: opened.session.sessionId,
          mode: "open" as const,
          reused: opened.reused,
          status: opened.session.status,
          target: opened.session.target,
          bundleCid: opened.session.bundleCid,
          appCid: opened.session.appCid,
          webUrl: effectiveWebUrl,
          viewUri: opened.session.viewUri,
        };

        if (!waitForExit) {
          emit(
            basePayload,
            `Opened session ${opened.session.sessionId}${opened.reused ? " (reused)" : ""}${effectiveWebUrl ? `: ${effectiveWebUrl}` : ""}`,
          );
          return 0;
        }

        const outcome = await waitWithDetach(opened.session.sessionId);
        if (outcome.detached) {
          io.err(
            `Detached from session ${opened.session.sessionId}; session remains running in Daemon.`,
          );
          return 130;
        }
        const { waited } = outcome;
        const finalPayload = {
          ...basePayload,
          status: waited.status,
          exitCode: waited.exitCode,
          saved: waited.saved,
          outputCid: waited.outputCid,
          error: waited.error,
        };
        if (waited.exitCode !== 0 && waited.error) {
          if (parsed.flags.json) {
            io.out(JSON.stringify(finalPayload, null, 2));
          }
          io.err(`Error: ${waited.error}`);
          return waited.exitCode;
        }
        const displayOutputCid = visibleOutputCid(waited.outputCid);
        emit(
          finalPayload,
          displayOutputCid
            ? `Session ${waited.sessionId} ${waited.status} (outputCid: ${displayOutputCid}).`
            : `Session ${waited.sessionId} ${waited.status}.`,
        );
        return waited.exitCode;
      }

      // exec
      const preparedApp = await prepareCliAppReference(first!, {
        verifyExplicitPathExists: true,
        allowLocalCwdFallback: !swarmExplicit,
      });
      const appArgv = parsed.positional.slice(1);
      const execNoBrowser = Boolean(parsed.options["no-browser"]);
      const launched = await client.sessions.exec({
        app: preparedApp.app,
        ...(preparedApp.appLocalFallbackPath !== undefined
          ? { appLocalFallbackPath: preparedApp.appLocalFallbackPath }
          : {}),
        ...(appArgv.length ? { argv: appArgv } : {}),
        ...(selectedSwarm ? { swarm: selectedSwarm } : {}),
        swarmExplicit,
        ...(explicitRefresh !== undefined ? { refresh: explicitRefresh } : {}),
        ...(parsed.options.log ? { log: true } : {}),
        openBrowser: false,
      });
      let effectiveWebUrl = launched.session.webUrl;
      let isDaemonSessionUi = false;
      if (!effectiveWebUrl && launched.browserHostPath) {
        const endpoint = await client.resolveEndpoint();
        effectiveWebUrl = `http://127.0.0.1:${endpoint.port}${launched.browserHostPath}`;
        isDaemonSessionUi = true;
      }
      const isLiveWebAppUrl =
        !isDaemonSessionUi &&
        effectiveWebUrl !== null &&
        (launched.session.status === "active" ||
          launched.session.status === "detached");
      await openBrowserIfNeeded(
        !execNoBrowser,
        effectiveWebUrl,
        isLiveWebAppUrl ? "web-app" : "daemon-session",
      );

      const basePayload = {
        sessionId: launched.session.sessionId,
        runId: launched.session.runId,
        mode: "exec" as const,
        reused: launched.reused,
        status: launched.session.status,
        appCid: launched.session.appCid,
        webUrl: effectiveWebUrl,
        viewUri: launched.session.viewUri,
        tools: launched.tools,
        views: launched.views,
      };

      if (!waitForExit) {
        emit(
          basePayload,
          `${launched.reused ? "Reused" : "Started"} exec session ${launched.session.sessionId} (${launched.session.status})${effectiveWebUrl ? `: ${effectiveWebUrl}` : ""}`,
        );
        return 0;
      }

      const outcome = await waitWithDetach(launched.session.sessionId);
      if (outcome.detached) {
        io.err(
          `Detached from session ${launched.session.sessionId}; session remains running in Daemon.`,
        );
        return 130;
      }
      const { waited } = outcome;
      const finalPayload = {
        ...basePayload,
        status: waited.status,
        exitCode: waited.exitCode,
        saved: waited.saved,
        outputCid: waited.outputCid,
        error: waited.error,
      };
      if (waited.exitCode !== 0 && waited.error) {
        if (parsed.flags.json) {
          io.out(JSON.stringify(finalPayload, null, 2));
        }
        io.err(`Error: ${waited.error}`);
        return waited.exitCode;
      }
      const displayOutputCid = visibleOutputCid(waited.outputCid);
      emit(
        finalPayload,
        displayOutputCid
          ? `Session ${waited.sessionId} ${waited.status} (outputCid: ${displayOutputCid}).`
          : `Session ${waited.sessionId} ${waited.status}.`,
      );
      return waited.exitCode;
    }

    default:
      return undefined;
  }
  return 0;
}
