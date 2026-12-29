import { rejectBuiltinAppReference } from "../app-reference.js";
import { isBuiltinReference } from "../builtin-uri.js";
import {
  appInspect,
  appList,
  appRm,
  appSet,
  bindingFallbackInspect,
  bindingFallbackRm,
  bindingFallbackSet,
  bindingInspect,
  bindingList,
  bindingResolve,
  bindingRm,
  bindingSet,
  KERNEL_APPS_PATH,
  KERNEL_BINDINGS_PATH,
} from "../kernel-content.js";
import {
  installSystemApps,
  rollbackSystemApp,
  upgradeSystemApps,
  type SystemAppOperationResult,
} from "../system-app-lifecycle.js";
import type { CliCommandContext } from "./context.js";
import { parseContentSpace, rejectPrivateBinding } from "../private-content.js";
import { printable, shortCid, table } from "./format.js";

function formatTrustLabel(verdict: {
  readonly status: "evaluated" | "unavailable";
  readonly trusted?: boolean;
  readonly reason?: string;
}): string {
  if (verdict.status === "evaluated") {
    return verdict.trusted ? "trusted" : "untrusted";
  }
  return `unavailable (${verdict.reason ?? "unknown"})`;
}

function formatSystemAppResult(result: SystemAppOperationResult): string {
  if (result.items.length === 0) {
    return `No System Apps matched for ${result.operation}.`;
  }
  const lines: string[] = [];
  for (const item of result.items) {
    const versionPart = item.previousVersion
      ? `${item.previousVersion} → ${item.targetVersion}`
      : item.targetVersion;
    lines.push(`${printable(item.name)} [${item.status}] ${versionPart}`);
    lines.push(`  target: ${item.targetCid}`);
    if (item.previousCid) {
      lines.push(`  previous: ${item.previousCid}`);
    }
    if (item.sha256) {
      lines.push(`  sha256: ${item.sha256}`);
    }
    lines.push(
      `  compatibility: ${item.compatibility.compatible ? "compatible" : `incompatible (${item.compatibility.reasons.join("; ")})`}`,
    );
    if (item.receiptId) {
      lines.push(`  receipt: ${item.receiptId}`);
    }
    if (item.rereadStatus === "unknown") {
      lines.push(
        `  reread: unknown (${item.rereadError ?? "post-write reread failed"})`,
      );
    } else if (item.observedCid !== null) {
      lines.push(`  registered: ${item.observedCid}`);
    }
    if (item.bindingsPlan.length > 0) {
      for (const b of item.bindingsPlan) {
        const applied = item.bindingsApplied.find((a) => a.route === b.route);
        const tag =
          item.status === "dry-run" || item.status === "check"
            ? b.willApply
              ? "would-apply"
              : "skip"
            : (applied?.outcome ?? "skipped");
        lines.push(
          `  binding ${b.route}: ${b.action} (${tag})${applied?.reason ? ` — ${applied.reason}` : b.reason ? ` — ${b.reason}` : ""}`,
        );
      }
    }
    if (item.effectiveRoutes.length > 0) {
      for (const r of item.effectiveRoutes) {
        lines.push(
          `  open ${r.route}: ${r.effectiveAppCid ?? "unbound"} (${r.effectiveVia})${r.note ? ` — ${r.note}` : ""}`,
        );
      }
    }
    if (item.previousCid && item.previousTrust) {
      lines.push(
        `  trust (${item.previousCid}): ${formatTrustLabel(item.previousTrust)}`,
      );
    }
    if (item.targetTrust) {
      lines.push(
        `  trust (${item.targetCid}): ${formatTrustLabel(item.targetTrust)}`,
      );
    }
    for (const [cid, verdict] of Object.entries(item.trustByCid)) {
      if (cid === item.targetCid || cid === item.previousCid) continue;
      lines.push(`  trust (${cid}): ${formatTrustLabel(verdict)}`);
    }
    if (item.nextCommands.length > 0) {
      lines.push("  next:");
      for (const cmd of item.nextCommands) {
        lines.push(`    ${cmd}`);
      }
    }
  }
  return lines.join("\n");
}

export async function runCatalogCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const { parsed, emit, withWorkbench, first, second } = ctx;
  if (
    (parsed.path === "app set" || parsed.path === "binding set") &&
    parsed.options["from-space"] !== undefined
  ) {
    if (
      parseContentSpace(parsed.options["from-space"], "--from-space") ===
      "private"
    )
      rejectPrivateBinding();
  }

  if (parsed.path === "app list") {
    const apps = await withWorkbench((client) => appList(client));
    emit(
      { appPath: KERNEL_APPS_PATH, apps },
      table(
        ["NAME", "TITLE", "KIND", "CID"],
        apps.map((app) => [
          printable(app.name),
          app.title ? printable(app.title) : "-",
          app.kind,
          shortCid(app.cid),
        ]),
        `No Apps registered under ${KERNEL_APPS_PATH}.`,
      ),
    );
    return 0;
  }

  if (parsed.path === "app inspect") {
    const app = await withWorkbench((client) => appInspect(client, first!));
    const lines = [
      `Name: ${printable(app.name)}`,
      ...(app.path ? [`Path: ${app.path}`] : []),
      `CID: ${app.cid}`,
      `Kind: ${app.kind}`,
      ...(app.title ? [`Title: ${printable(app.title)}`] : []),
      ...(app.description
        ? [`Description: ${printable(app.description)}`]
        : []),
      ...(app.tid ? [`TID: ${app.tid}`] : []),
      `Discovery: ${app.discoveryStatus}${app.discoveryError ? ` (${app.discoveryError})` : ""}`,
    ];
    emit(app, lines.join("\n"));
    return 0;
  }

  if (parsed.path === "app set") {
    if (isBuiltinReference(second!.trim())) {
      rejectBuiltinAppReference(second!.trim());
    }
    const expect =
      typeof parsed.options.expect === "string"
        ? parsed.options.expect
        : undefined;
    const expectedHead =
      typeof parsed.options["expected-head"] === "string"
        ? parsed.options["expected-head"]
        : undefined;
    const result = await withWorkbench((client) =>
      appSet(client, first!, second!, {
        replace: Boolean(parsed.options.replace),
        ...(expect !== undefined ? { expect } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      }),
    );
    emit(result, `${result.path} → ${result.cid} (head: ${result.headCid})`);
    return 0;
  }

  if (parsed.path === "app rm") {
    const expect =
      typeof parsed.options.expect === "string"
        ? parsed.options.expect
        : undefined;
    const expectedHead =
      typeof parsed.options["expected-head"] === "string"
        ? parsed.options["expected-head"]
        : undefined;
    const result = await withWorkbench((client) =>
      appRm(client, first!, {
        ...(expect !== undefined ? { expect } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      }),
    );
    emit(result, `Removed ${result.path} (head: ${result.headCid})`);
    if (result.warning) {
      ctx.io.err(`Warning: ${result.warning}`);
    }
    return 0;
  }

  if (parsed.path === "app install" || parsed.path === "app upgrade") {
    const version =
      typeof parsed.options.version === "string"
        ? parsed.options.version
        : undefined;
    const manifestUrl =
      typeof parsed.options["manifest-url"] === "string"
        ? parsed.options["manifest-url"]
        : undefined;
    const manifestFile =
      typeof parsed.options["manifest-file"] === "string"
        ? parsed.options["manifest-file"]
        : undefined;
    const stateDir = ctx.resolveLocalStateDir();
    const opts = {
      names: parsed.positional,
      all: Boolean(parsed.options.all),
      ...(version !== undefined ? { version } : {}),
      ...(parsed.path === "app upgrade"
        ? { check: Boolean(parsed.options.check) }
        : {}),
      ...(manifestUrl !== undefined ? { manifestUrl } : {}),
      ...(manifestFile !== undefined ? { manifestFile } : {}),
      applyBindings: Boolean(parsed.options["apply-bindings"]),
      noBindings: Boolean(parsed.options["no-bindings"]),
      forceBindings: Boolean(parsed.options["force-bindings"]),
      yes: Boolean(parsed.options.yes),
      dryRun: Boolean(parsed.options["dry-run"]),
    };
    const deps = {
      interactive: ctx.io.tty && !parsed.flags.json,
      confirmBindings: (summary: string, signal?: AbortSignal) =>
        ctx.io.confirm(summary, signal),
    };
    const result = await withWorkbench((client) =>
      parsed.path === "app install"
        ? installSystemApps(client, stateDir, opts, deps)
        : upgradeSystemApps(client, stateDir, opts, deps),
    );
    emit(result, formatSystemAppResult(result));
    return 0;
  }

  if (parsed.path === "app rollback") {
    const stateDir = ctx.resolveLocalStateDir();
    const receipt =
      typeof parsed.options.receipt === "string"
        ? parsed.options.receipt
        : undefined;
    const result = await withWorkbench((client) =>
      rollbackSystemApp(
        client,
        stateDir,
        {
          name: first!,
          ...(receipt !== undefined ? { receipt } : {}),
          applyBindings: Boolean(parsed.options["apply-bindings"]),
          noBindings: Boolean(parsed.options["no-bindings"]),
          cleanupAddedBindings: Boolean(
            parsed.options["cleanup-added-bindings"],
          ),
          keepAddedBindings: Boolean(parsed.options["keep-added-bindings"]),
          yes: Boolean(parsed.options.yes),
          dryRun: Boolean(parsed.options["dry-run"]),
        },
        {
          interactive: ctx.io.tty && !parsed.flags.json,
          confirmBindings: (summary: string, signal?: AbortSignal) =>
            ctx.io.confirm(summary, signal),
          confirmCleanupAddedBindings: (
            summary: string,
            signal?: AbortSignal,
          ) => ctx.io.confirm(summary, signal),
        },
      ),
    );
    emit(result, formatSystemAppResult(result));
    return 0;
  }

  if (parsed.path === "binding list") {
    const bindings = await withWorkbench((client) => bindingList(client));
    emit(
      { bindingPath: KERNEL_BINDINGS_PATH, bindings },
      table(
        ["SCHEMA CID", "APP CID", "KIND"],
        bindings.map((b) => [
          shortCid(b.schemaCid),
          shortCid(b.appCid),
          b.kind,
        ]),
        `No bindings registered under ${KERNEL_BINDINGS_PATH}.`,
      ),
    );
    return 0;
  }

  if (parsed.path === "binding inspect") {
    const binding = await withWorkbench((client) =>
      bindingInspect(client, first!),
    );
    emit(
      binding,
      [
        `Schema CID: ${binding.schemaCid}`,
        `Path: ${binding.path}`,
        `App CID: ${binding.appCid}`,
        `Kind: ${binding.kind}`,
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.path === "binding set") {
    const expect =
      typeof parsed.options.expect === "string"
        ? parsed.options.expect
        : undefined;
    const expectedHead =
      typeof parsed.options["expected-head"] === "string"
        ? parsed.options["expected-head"]
        : undefined;
    const result = await withWorkbench((client) =>
      bindingSet(client, first!, second!, {
        replace: Boolean(parsed.options.replace),
        ...(expect !== undefined ? { expect } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      }),
    );
    emit(result, `${result.path} → ${result.cid} (head: ${result.headCid})`);
    return 0;
  }

  if (parsed.path === "binding rm") {
    const expect =
      typeof parsed.options.expect === "string"
        ? parsed.options.expect
        : undefined;
    const expectedHead =
      typeof parsed.options["expected-head"] === "string"
        ? parsed.options["expected-head"]
        : undefined;
    const result = await withWorkbench((client) =>
      bindingRm(client, first!, {
        ...(expect !== undefined ? { expect } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      }),
    );
    emit(result, `Removed ${result.path} (head: ${result.headCid})`);
    return 0;
  }

  if (parsed.path === "binding resolve") {
    const resolution = await withWorkbench((client) =>
      bindingResolve(client, first!),
    );
    emit(
      resolution,
      resolution.appCid
        ? `Schema ${resolution.schemaCid} → ${resolution.appCid} (${resolution.bindingPath})`
        : `No binding found for schema ${resolution.schemaCid} (${resolution.bindingPath}).`,
    );
    return 0;
  }

  if (parsed.path === "binding fallback inspect") {
    const fallback = await withWorkbench((client) =>
      bindingFallbackInspect(client),
    );
    emit(
      fallback,
      [
        `Route: fallback`,
        `Path: ${fallback.path}`,
        `App CID: ${fallback.appCid}`,
        `Kind: ${fallback.kind}`,
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.path === "binding fallback set") {
    if (isBuiltinReference(first!.trim())) {
      rejectBuiltinAppReference(first!.trim());
    }
    const expect =
      typeof parsed.options.expect === "string"
        ? parsed.options.expect
        : undefined;
    const expectedHead =
      typeof parsed.options["expected-head"] === "string"
        ? parsed.options["expected-head"]
        : undefined;
    const result = await withWorkbench((client) =>
      bindingFallbackSet(client, first!, {
        replace: Boolean(parsed.options.replace),
        ...(expect !== undefined ? { expect } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      }),
    );
    emit(result, `${result.path} → ${result.cid} (head: ${result.headCid})`);
    return 0;
  }

  if (parsed.path === "binding fallback rm") {
    const expect =
      typeof parsed.options.expect === "string"
        ? parsed.options.expect
        : undefined;
    const expectedHead =
      typeof parsed.options["expected-head"] === "string"
        ? parsed.options["expected-head"]
        : undefined;
    const result = await withWorkbench((client) =>
      bindingFallbackRm(client, {
        ...(expect !== undefined ? { expect } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      }),
    );
    emit(result, `Removed ${result.path} (head: ${result.headCid})`);
    return 0;
  }

  return undefined;
}
