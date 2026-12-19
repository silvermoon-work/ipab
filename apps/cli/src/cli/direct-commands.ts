import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CID } from "multiformats/cid";
import { isBuiltinReference } from "../builtin-uri.js";
import {
  configKey,
  effectiveConfig,
  parseValue,
  readUserConfig,
  writeUserConfig,
} from "../config.js";
import { HostError } from "../host-error.js";
import {
  bundleImportKernel,
  bundleInspectKernel,
  parseKernelTarget,
} from "../kernel-content.js";
import type { CliCommandContext } from "./context.js";
import { printable, storageBytes, table } from "./format.js";

function looksLikeLocalPath(target: string): boolean {
  if (isBuiltinReference(target)) return true;
  if (target.startsWith("ipfs://")) return false;
  if (!target.includes("/") && !target.includes("\\")) {
    try {
      CID.parse(target);
      return false;
    } catch {
      // Fall through to filesystem check.
    }
  }
  return existsSync(resolve(target));
}

export async function runDirectCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const { parsed, io, env, stateDir, emit, withKernel, first, second } = ctx;

  if (parsed.path === "doctor") {
    const { doctorDevice, doctorText } = await import("../doctor.js");
    const result = await doctorDevice(stateDir, env, {
      fix: Boolean(parsed.options.fix),
      diagnostic: (text, progress) => {
        io.err(text, progress);
      },
    });
    emit(result, doctorText(result));
    return result.ready ? 0 : 1;
  }

  if (parsed.path === "bundle build") {
    const { buildBundle } = await import("../authoring.js");
    const userConfig = await readUserConfig(stateDir);
    const items = effectiveConfig(userConfig, parsed.flags, env);
    const defaultOutputDir = String(
      items.find((i) => i.key === "bundle.outputDir")?.value ?? "dist",
    );
    const result = await buildBundle(first ?? ".", {
      ...(typeof parsed.options.output === "string"
        ? { output: parsed.options.output }
        : {}),
      outputDir:
        typeof parsed.options["output-dir"] === "string"
          ? parsed.options["output-dir"]
          : defaultOutputDir,
      replace: Boolean(parsed.options.replace),
    });
    emit(
      result,
      `Built ${result.kind} (${result.cid}) → ${result.output} (${storageBytes(result.bytes)})`,
    );
    return 0;
  }

  if (parsed.path === "bundle assemble") {
    const { assembleBundle } = await import("../assembly.js");
    const userConfig = await readUserConfig(stateDir);
    const items = effectiveConfig(userConfig, parsed.flags, env);
    const defaultOutputDir = String(
      items.find((i) => i.key === "bundle.outputDir")?.value ?? "dist",
    );
    const built = await assembleBundle(first ?? ".", {
      ...(typeof parsed.options.output === "string"
        ? { output: parsed.options.output }
        : {}),
      outputDir:
        typeof parsed.options["output-dir"] === "string"
          ? parsed.options["output-dir"]
          : defaultOutputDir,
      replace: Boolean(parsed.options.replace),
    });
    if (parsed.options["no-import"]) {
      emit(
        built,
        `Assembled ${built.kind} (${built.cid}) → ${built.output} (${storageBytes(built.bytes)})`,
      );
      return 0;
    }
    const imported = await withKernel((client) =>
      bundleImportKernel(client, built.output),
    );
    emit(
      { ...built, imported },
      `Assembled and imported ${built.cid} → ${built.output} (${imported.uploadedBlocks}/${imported.totalBlocks} blocks uploaded)`,
    );
    return 0;
  }

  if (parsed.path === "bundle inspect") {
    const target = first!;
    if (looksLikeLocalPath(target)) {
      const { inspectBundle } = await import("../authoring.js");
      const result = await inspectBundle(target);
      emit(
        result,
        [
          `Kind: ${result.kind}`,
          `Source: ${result.sourceKind}`,
          ...(result.cid ? [`CID: ${result.cid}`] : []),
          `Schema CID: ${result.schemaCid}`,
          `Content-Type: ${result.type.contentType}`,
          ...(result.manifest
            ? [
                `Title: ${printable(result.manifest.title)}`,
                `Entry: ${result.manifest.entry}`,
              ]
            : []),
        ].join("\n"),
      );
      return 0;
    }
    const kernelTarget = parseKernelTarget(target, {
      allowRoot: true,
      allowEmpty: false,
    });
    const result = await withKernel((client) =>
      bundleInspectKernel(client, kernelTarget),
    );
    emit(
      result,
      [
        `Kind: ${result.kind}`,
        `Source: kernel`,
        ...(result.cid ? [`CID: ${result.cid}`] : []),
        `Schema CID: ${result.schemaCid}`,
        `Content-Type: ${result.type.contentType}`,
        ...(result.manifest
          ? [
              `Title: ${printable(result.manifest.title)}`,
              `Entry: ${result.manifest.entry}`,
            ]
          : []),
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.path === "bundle import") {
    const result = await withKernel((client) =>
      bundleImportKernel(client, first!),
    );
    emit(
      result,
      `Imported ${result.cid} (schema: ${result.schemaCid}, uploaded: ${result.uploadedBlocks}/${result.totalBlocks}, skipped complete: ${result.skippedComplete})`,
    );
    return 0;
  }

  if (parsed.path === "config list") {
    const userConfig = await readUserConfig(stateDir);
    const items = effectiveConfig(userConfig, parsed.flags, env);
    emit(
      items,
      table(
        ["KEY", "VALUE", "SOURCE"],
        items.map((item) => [
          item.key,
          item.value === null ? "null" : String(item.value),
          item.source,
        ]),
        "No configuration items.",
      ),
    );
    return 0;
  }

  if (parsed.path === "config get") {
    const key = configKey(first!);
    const userConfig = await readUserConfig(stateDir);
    const items = effectiveConfig(userConfig, parsed.flags, env);
    const item = items.find((i) => i.key === key)!;
    emit(
      item,
      `${item.key} = ${item.value === null ? "null" : String(item.value)} (${item.source})`,
    );
    return 0;
  }

  if (parsed.path === "config set") {
    const key = configKey(first!);
    const parsedVal = parseValue(key, second!, true);
    const userConfig = await readUserConfig(stateDir);
    userConfig[key] = parsedVal;
    await writeUserConfig(stateDir, userConfig);
    emit(
      { key, value: parsedVal },
      `${key} = ${parsedVal === null ? "null" : String(parsedVal)}`,
    );
    return 0;
  }

  if (parsed.path === "config unset") {
    const key = configKey(first!);
    const userConfig = await readUserConfig(stateDir);
    delete userConfig[key];
    await writeUserConfig(stateDir, userConfig);
    emit({ key, unset: true }, `Unset ${key}`);
    return 0;
  }

  if (
    parsed.path === "daemon status" ||
    parsed.path === "session list" ||
    parsed.path === "open" ||
    parsed.path === "exec" ||
    parsed.path === "mcp"
  ) {
    throw new HostError(
      `Command "${parsed.path}" is being migrated to the 0.3.0 L1 host shell (Steps 4-5).`,
      1,
      "MIGRATION_IN_PROGRESS",
    );
  }

  return undefined;
}
