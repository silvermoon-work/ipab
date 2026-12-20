import { rejectBuiltinAppReference } from "../app-reference.js";
import { isBuiltinReference } from "../builtin-uri.js";
import {
  appInspect,
  appList,
  appRm,
  appSet,
  bindingInspect,
  bindingList,
  bindingResolve,
  bindingRm,
  bindingSet,
  KERNEL_APPS_PATH,
  KERNEL_BINDINGS_PATH,
} from "../kernel-content.js";
import type { CliCommandContext } from "./context.js";
import { printable, shortCid, table } from "./format.js";

export async function runCatalogCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const { parsed, emit, withWorkbench, first, second } = ctx;

  if (parsed.path === "app list") {
    const apps = await withWorkbench("ensure", (client) => appList(client));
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
    const app = await withWorkbench("ensure", (client) =>
      appInspect(client, first!),
    );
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
    const result = await withWorkbench("ensure", (client) =>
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
    const result = await withWorkbench("ensure", (client) =>
      appRm(client, first!, {
        ...(expect !== undefined ? { expect } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      }),
    );
    emit(result, `Removed ${result.path} (head: ${result.headCid})`);
    return 0;
  }

  if (parsed.path === "binding list") {
    const bindings = await withWorkbench("ensure", (client) =>
      bindingList(client),
    );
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
    const binding = await withWorkbench("ensure", (client) =>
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
    const result = await withWorkbench("ensure", (client) =>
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
    const result = await withWorkbench("ensure", (client) =>
      bindingRm(client, first!, {
        ...(expect !== undefined ? { expect } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      }),
    );
    emit(result, `Removed ${result.path} (head: ${result.headCid})`);
    return 0;
  }

  if (parsed.path === "binding resolve") {
    const resolution = await withWorkbench("ensure", (client) =>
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

  return undefined;
}
