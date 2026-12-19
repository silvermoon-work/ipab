import { resolve } from "node:path";
import { rejectBuiltinAppReference } from "../app-reference.js";
import { isBuiltinReference } from "../builtin-uri.js";
import {
  prepareCliAppReference,
  resolveLocalBindingTarget,
  resolveLocalPathIfPresent,
} from "../cli-daemon.js";
import { isLocalSwarm, LOCAL_SWARM_ALIAS } from "../config.js";
import { HostError } from "../host-error.js";
import { parseNameReference } from "../name-reference.js";
import type { Association } from "../state.js";
import type { CliCommandContext } from "./context.js";
import { printable, shortCid, table } from "./format.js";
import { assertSwarmTargetConsistent } from "./parse.js";

export async function runCatalogCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const {
    parsed,
    client,
    emit,
    resolveSwarm,
    value,
    selectedSwarm,
    requireSwarm,
    explicitRefresh,
    first,
    second,
  } = ctx;

  // ---- app list/inspect/set/rm ----
  if (parsed.path.startsWith("app ")) {
    if (parsed.path === "app list") {
      const cid = requireSwarm();
      const query =
        typeof parsed.options.query === "string"
          ? parsed.options.query
          : undefined;
      const result = await client.swarms.appsList(
        {
          swarm: cid,
          ...(query !== undefined ? { query } : {}),
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
        },
        { ndjson: true },
      );
      emit(
        result,
        [
          `Swarm: ${result.alias ? printable(result.alias) : "(no local alias)"}`,
          `Config URL: ${result.swarm}`,
          `App Path: ${result.appPath}`,
          `Apps: ${result.apps.length}`,
          "",
          table(
            ["NAME", "TITLE", "MODE", "TYPES (DEFAULT)", "SOURCE", "CID"],
            result.apps.map((app) => [
              app.appName ? printable(app.appName) : "(unregistered)",
              app.title ? printable(app.title) : printable(app.name),
              app.discovery?.mode ?? "-",
              `${String(app.supportedTypes.length)} (${String(app.defaultForSchemas.length)})`,
              app.source,
              shortCid(app.cid),
            ]),
            query?.trim()
              ? `No Apps matching query "${printable(query.trim())}" in this Swarm.`
              : "No Apps registered in this Swarm.\nRegister an App: ipab app set NAME SOURCE_OR_CID",
          ),
        ].join("\n"),
      );
      return 0;
    }

    if (parsed.path === "app inspect") {
      const preparedApp = await prepareCliAppReference(first!);
      const named = parseNameReference(first!);
      assertSwarmTargetConsistent(
        named?.swarm,
        parsed.flags.swarm,
        resolveSwarm,
      );
      const swarm = named?.swarm ? resolveSwarm(named.swarm) : requireSwarm();
      const result = await client.swarms.appsInspect(
        {
          swarm,
          app: preparedApp.app,
          ...(preparedApp.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: preparedApp.appLocalFallbackPath }
            : {}),
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
        },
        { ndjson: true },
      );
      const app = result.app;
      const lines = [
        `Title: ${app.title ? printable(app.title) : printable(app.name)}`,
        ...(app.appName ? [`Name: ${printable(app.appName)}`] : []),
        ...(app.appNames.length > 1
          ? [`Aliases: ${app.appNames.map((n) => printable(n)).join(", ")}`]
          : []),
        `Path: ${app.path ?? "(not registered under ipab/apps)"}`,
        `CID: ${app.cid}`,
        ...(app.version ? [`Version: ${printable(app.version)}`] : []),
        `Source: ${app.source}`,
        ...(app.description
          ? [`Description: ${printable(app.description)}`]
          : []),
        ...(app.author
          ? [
              `Author: ${printable(app.author.name)}${app.author.email ? ` <${printable(app.author.email)}>` : ""}`,
            ]
          : []),
        ...(app.license ? [`License: ${printable(app.license)}`] : []),
        ...(app.discovery
          ? [
              `Discovery Mode: ${app.discovery.mode ?? "-"}`,
              ...(app.discovery.capabilities.length
                ? [`Capabilities: ${app.discovery.capabilities.join(", ")}`]
                : []),
              ...(app.discovery.tags.length
                ? [`Tags: ${app.discovery.tags.join(", ")}`]
                : []),
              ...(app.discovery.summary
                ? [`Summary: ${printable(app.discovery.summary)}`]
                : []),
            ]
          : app.discoveryStatus === "invalid"
            ? [
                `Discovery: invalid (${printable(app.discoveryError ?? app.degradedReason ?? "invalid resources/ipab-discovery.v1.json")})`,
              ]
            : []),
        "",
        table(
          ["TYPE / SCHEMA", "DEFAULT"],
          app.supportedTypes.map((type) => [
            type.title
              ? `${printable(type.title)} (${shortCid(type.schemaCid)})`
              : type.contentType
                ? `${printable(type.contentType)} (${shortCid(type.schemaCid)})`
                : shortCid(type.schemaCid),
            type.isDefault ? "yes" : "no",
          ]),
          "No supported Bundle Types declared.",
        ),
      ];
      emit(result, lines.join("\n"));
      return 0;
    }

    if (parsed.path === "app set") {
      const cid = requireSwarm();
      if (isBuiltinReference(second!.trim())) {
        rejectBuiltinAppReference(second!.trim());
      }
      const sourceRef = await resolveLocalPathIfPresent(second!);
      const expect =
        typeof parsed.options.expect === "string"
          ? parsed.options.expect
          : undefined;
      const result = await client.swarms.appsSet(
        {
          swarm: cid,
          name: first!,
          source: sourceRef,
          replace: Boolean(parsed.options.replace),
          ...(expect !== undefined ? { expect } : {}),
        },
        { ndjson: true },
      );
      const lines = [
        `${result.path} → ${result.cid}${result.updated ? "" : " (unchanged)"}`,
        ...(result.app.discoveryStatus === "invalid"
          ? [
              `Warning: App discovery metadata (resources/ipab-discovery.v1.json) is invalid: ${printable(result.app.discoveryError ?? result.app.degradedReason ?? "validation failed")}`,
            ]
          : []),
      ];
      emit(result, lines.join("\n"));
      return 0;
    }

    if (parsed.path === "app rm") {
      const cid = requireSwarm();
      const expect =
        typeof parsed.options.expect === "string"
          ? parsed.options.expect
          : undefined;
      const result = await client.swarms.appsRm(
        {
          swarm: cid,
          name: first!,
          ...(expect !== undefined ? { expect } : {}),
        },
        { ndjson: true },
      );
      const lines = [
        `Removed ${result.path} (${result.removedCid}).`,
        ...(result.warning ? [`Warning: ${result.warning}`] : []),
      ];
      emit(result, lines.join("\n"));
      return 0;
    }
  }

  // ---- binding list/inspect/resolve/set/rm ----
  if (parsed.path.startsWith("binding ")) {
    const displaySwarm = (url: string): string =>
      isLocalSwarm(url) ? LOCAL_SWARM_ALIAS : url;

    if (parsed.path === "binding inspect") {
      const targetOrSchema = resolveLocalBindingTarget(first!);
      const named = parseNameReference(first!);
      assertSwarmTargetConsistent(
        named?.swarm,
        parsed.flags.swarm,
        resolveSwarm,
      );
      const swarm = named?.swarm ? resolveSwarm(named.swarm) : requireSwarm();
      const inspected = await client.swarms.bindingsInspect(
        {
          swarm,
          targetOrSchema,
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
        },
        { ndjson: true },
      );
      const lines = [
        ...(inspected.target ? [`Target: ${inspected.target}`] : []),
        `Schema CID: ${inspected.schemaCid}`,
        ...(inspected.schemaTitle
          ? [`Title: ${printable(inspected.schemaTitle)}`]
          : []),
        ...(inspected.contentType
          ? [`Content Type: ${printable(inspected.contentType)}`]
          : []),
        ...(inspected.schemaDescription
          ? [`Description: ${printable(inspected.schemaDescription)}`]
          : []),
        `Default App: ${inspected.defaultApp ? `${printable(inspected.defaultApp.name)} (${inspected.defaultApp.cid})` : "(none)"}`,
        ...(inspected.candidateApps.length
          ? [
              "Candidate Apps:",
              ...inspected.candidateApps.map(
                (app) =>
                  `  - ${printable(app.name)}${app.appName ? ` [${printable(app.appName)}]` : ""}${app.isDefault ? " (default)" : ""} (${shortCid(app.cid)})`,
              ),
            ]
          : ["Candidate Apps: (none)"]),
        ...(inspected.bundleType
          ? [
              "",
              "JSON Schema:",
              JSON.stringify(inspected.bundleType.schema, null, 2),
            ]
          : []),
      ];
      emit(inspected, lines.join("\n"));
      return 0;
    }

    if (parsed.path === "binding resolve") {
      const targetOrSchema = resolveLocalBindingTarget(first!);
      const named = parseNameReference(first!);
      assertSwarmTargetConsistent(
        named?.swarm,
        parsed.flags.swarm,
        resolveSwarm,
      );
      const swarm = named?.swarm ? resolveSwarm(named.swarm) : selectedSwarm;
      const resolved = await client.swarms.resolveBinding(
        {
          targetOrSchema,
          ...(swarm !== undefined ? { swarm } : {}),
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
        },
        { ndjson: true },
      );
      emit(
        resolved,
        [
          ...(resolved.target ? [`Target: ${resolved.target}`] : []),
          `Schema CID: ${resolved.schemaCid}`,
          ...(resolved.schema?.title
            ? [`Schema Title: ${printable(resolved.schema.title)}`]
            : []),
          `App CID: ${resolved.appCid}`,
          ...(resolved.appName && resolved.appName !== resolved.appCid
            ? [`App: ${printable(resolved.appName)}`]
            : []),
          `Source: ${displaySwarm(resolved.source)}`,
          ...(resolved.candidateApps && resolved.candidateApps.length > 0
            ? [
                `Candidates: ${resolved.candidateApps.map((app) => printable(app.appName ?? app.name)).join(", ")}`,
              ]
            : []),
        ].join("\n"),
      );
      return 0;
    }

    const references = parsed.bindingSwarms?.length
      ? parsed.bindingSwarms
      : selectedSwarm
        ? [selectedSwarm]
        : [];
    if (!references.length) {
      throw new HostError(
        "Binding requires a selected Swarm. Pass --swarm URL_OR_ALIAS, or save a default with ipab swarm use URL_OR_ALIAS.",
      );
    }
    const targets = [
      ...new Set(references.map((reference) => resolveSwarm(reference))),
    ];
    const results: (
      | { items: readonly unknown[] }
      | { association: Association }
      | { removed: string[] }
    )[] = [];
    const completed: string[] = [];
    const human: string[] = [];
    const preparedBindingApp =
      parsed.path === "binding set"
        ? await prepareCliAppReference(second!)
        : undefined;
    if (parsed.path === "binding set" && targets.length > 1) {
      const batch = await client.swarms.fsSet(
        {
          swarm: targets[0]!,
          swarms: [targets[0]!, ...targets.slice(1)],
          kind: "register",
          schema: first!,
          app: preparedBindingApp!.app,
          ...(preparedBindingApp?.appLocalFallbackPath !== undefined
            ? {
                appLocalFallbackPath: preparedBindingApp.appLocalFallbackPath,
              }
            : {}),
          argv: ["%"],
          replace: Boolean(parsed.options.replace),
        },
        { ndjson: true },
      );
      for (let i = 0; i < targets.length; i++) {
        const association = batch.associations[i]!;
        results.push({ association });
        human.push(
          `${displaySwarm(targets[i]!)}: ${association.schemaCid} → ${association.appCid}`,
        );
      }
      emit(
        {
          swarms: results.map((result, index) => ({
            configUrl: targets[index],
            ...result,
          })),
        },
        human.join("\n\n"),
      );
      return 0;
    }
    for (const configUrl of targets) {
      try {
        if (parsed.path === "binding list") {
          const query =
            typeof parsed.options.query === "string"
              ? parsed.options.query
              : undefined;
          const onlyBound = !parsed.options.all;
          const response = await client.swarms.bindingsList(
            {
              swarm: configUrl,
              onlyBound,
              ...(query !== undefined ? { query } : {}),
              ...(explicitRefresh !== undefined
                ? { refresh: explicitRefresh }
                : {}),
            },
            { ndjson: true },
          );
          results.push({ items: response.items });
          const trimmedQuery = query?.trim();
          const countLabel = onlyBound ? "Bindings" : "Types";
          const emptyMessage = trimmedQuery
            ? onlyBound
              ? `No bound types matching query "${printable(trimmedQuery)}" in this Swarm.\nTip: pass --all to also search unbound candidate types declared by Apps.`
              : `No Bundle Types matching query "${printable(trimmedQuery)}" in this Swarm.`
            : onlyBound
              ? "No bindings registered in this Swarm.\nTip: pass --all to view unbound candidate types declared by Apps, or bind one with: ipab binding set SCHEMA APP --swarm URL_OR_ALIAS"
              : "No Bundle Types found in this Swarm.\nRegister an App or bind a Schema: ipab binding set SCHEMA APP --swarm URL_OR_ALIAS";
          const cidHint =
            response.items.length > 0
              ? "\n\nTip: pass --json to view full Schema and App CIDs."
              : "";
          human.push(
            `Swarm: ${response.alias ? printable(response.alias) : "(no local alias)"}\nConfig URL: ${configUrl}\n${countLabel}: ${response.items.length}\n\n${table(
              ["TYPE / SCHEMA", "DEFAULT APP", "CANDIDATES"],
              response.items.map((item) => [
                item.schemaTitle
                  ? `${printable(item.schemaTitle)} (${shortCid(item.schemaCid)})`
                  : item.contentType
                    ? `${printable(item.contentType)} (${shortCid(item.schemaCid)})`
                    : shortCid(item.schemaCid),
                item.defaultApp
                  ? `${printable(item.defaultApp.appName ?? item.defaultApp.name)} (${shortCid(item.defaultApp.cid)})`
                  : "(unbound)",
                String(item.candidateApps.length),
              ]),
              emptyMessage,
            )}${cidHint}`,
          );
        } else if (parsed.path === "binding set") {
          const association = await client.swarms.fsSet(
            {
              swarm: configUrl,
              kind: "register",
              schema: first!,
              app: preparedBindingApp!.app,
              ...(preparedBindingApp?.appLocalFallbackPath !== undefined
                ? {
                    appLocalFallbackPath:
                      preparedBindingApp.appLocalFallbackPath,
                  }
                : {}),
              argv: ["%"],
              replace: Boolean(parsed.options.replace),
            },
            { ndjson: true },
          );
          results.push({ association });
          human.push(
            `${displaySwarm(configUrl)}: ${association.schemaCid} → ${association.appCid}`,
          );
        } else {
          const response = (await client.swarms.fsRm(
            { swarm: configUrl, kind: "register", schema: first! },
            { ndjson: true },
          )) as unknown as { removed: string };
          results.push({ removed: [response.removed] });
          human.push(
            `${displaySwarm(configUrl)}: removed binding for ${response.removed}.`,
          );
        }
        completed.push(configUrl);
      } catch (cause) {
        const { message } = await import("../errors.js");
        const displayTarget = displaySwarm(configUrl);
        const displayCompleted = completed.map(displaySwarm);
        throw new HostError(
          parsed.path === "binding list"
            ? `Cannot list bindings for Swarm ${displayTarget}: ${message(cause)}`
            : `Binding operation failed for ${displayTarget}: ${message(cause)}. Completed Swarms: ${displayCompleted.length ? displayCompleted.join(", ") : "(none)"}. Multiple Swarm edits are not atomic.`,
          cause instanceof HostError ? cause.exitCode : 1,
          cause instanceof HostError ? cause.code : "REGISTRY_FAILED",
          "publication",
        );
      }
    }
    emit(
      {
        swarms: results.map((result, index) => ({
          configUrl: targets[index],
          ...result,
        })),
      },
      human.join("\n\n"),
    );
    return 0;
  }

  switch (parsed.path) {
    // ---- bundle build/assemble/inspect/import ----
    case "bundle assemble":
    case "bundle build":
    case "bundle inspect":
    case "bundle import": {
      const controller = new AbortController();
      let cancelled = 0;
      const interrupt = () => {
        cancelled = 130;
        controller.abort(new Error("Interrupted."));
      };
      const terminate = () => {
        cancelled = 143;
        controller.abort(new Error("Terminated."));
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
      try {
        const requestOpts = { signal: controller.signal, ndjson: true };
        const outputOpt =
          typeof parsed.options.output === "string"
            ? resolve(parsed.options.output)
            : undefined;
        const outputDirOpt = String(value("bundle.outputDir"));
        let result: Record<string, unknown>;
        if (parsed.path === "bundle assemble") {
          const sourcePath = first ? resolve(first) : process.cwd();
          result = (await client.store.import(
            {
              mode: "assemble",
              path: sourcePath,
              replace: Boolean(parsed.options.replace),
              output: outputOpt,
              outputDir: outputDirOpt,
              autoImport: !parsed.options["no-import"],
            },
            requestOpts,
          )) as Record<string, unknown>;
        } else if (parsed.path === "bundle build") {
          const sourcePath = await resolveLocalPathIfPresent(first!);
          result = (await client.store.import(
            {
              mode: "build",
              path: sourcePath,
              schemaOnly: Boolean(parsed.options["schema-only"]),
              replace: Boolean(parsed.options.replace),
              output: outputOpt,
              outputDir: outputDirOpt,
              autoImport: !parsed.options["no-import"],
            },
            requestOpts,
          )) as Record<string, unknown>;
        } else if (parsed.path === "bundle import") {
          const sourcePath = resolve(first!);
          result = (await client.store.import(
            { mode: "car", path: sourcePath },
            requestOpts,
          )) as Record<string, unknown>;
        } else {
          const sourceRef = await resolveLocalPathIfPresent(first!);
          result = (await client.store.inspect(
            {
              ref: sourceRef,
              swarm: selectedSwarm,
            },
            requestOpts,
          )) as Record<string, unknown>;
        }

        controller.signal.throwIfAborted();

        if ("output" in result) {
          const importing = Boolean(result.imported);
          const validation = result.validation as
            { status?: string } | null | undefined;
          emit(
            result,
            `CID: ${String(result.cid)}\nSchema CID: ${String(result.schemaCid)}\nCAR: ${String(result.output)}${validation !== undefined ? `\nEntry validation: ${validation?.status ?? "not-applicable"}` : ""}\nStore: ${importing ? "imported" : "not imported (--no-import)"}`,
          );
        } else if (result.kind === "bundle-import") {
          const source = String(result.source);
          const validation = result.validation as
            { status?: string } | null | undefined;
          emit(
            result,
            `Imported CID: ${String(result.cid)}\nSchema CID: ${String(result.schemaCid)}\nBlocks: ${String(result.blocks)}\n${source.toLowerCase().endsWith(".car") ? "CAR" : "Source"}: ${source}\nEntry validation: ${validation?.status ?? "not-applicable"}`,
          );
        } else {
          const manifest = result.manifest as
            { title: string; entry: string; type: string } | undefined;
          const type = result.type as { contentType: string };
          const validation = result.validation as {
            storage: string;
            entry?: { status: string } | null;
          };
          emit(
            result,
            `Kind: ${String(result.kind)}\n${manifest ? `Title: ${printable(manifest.title)}\nEntry: ${manifest.entry}\nType file: ${manifest.type}\n` : ""}Type CID: ${String(result.schemaCid)}\nContent type: ${type.contentType}\nDefinition validation: passed\nStorage verification: ${validation.storage}\nEntry validation: ${validation.entry?.status ?? "not-applicable"}`,
          );
        }
      } catch (cause) {
        if (cancelled) {
          const { message } = await import("../errors.js");
          throw new HostError(
            message(cause),
            cancelled,
            "ABORTED",
            "authoring",
          );
        }
        throw cause;
      } finally {
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
      }
      break;
    }

    default:
      return undefined;
  }
  return 0;
}
