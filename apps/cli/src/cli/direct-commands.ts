import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CID } from "multiformats/cid";
import { isBuiltinReference } from "../builtin-uri.js";
import {
  configKey,
  effectiveConfig,
  parseValue,
  readBundleConfig,
  readUserConfig,
  updateUserConfigKey,
} from "@ipab/host-client";
import { HostError } from "@ipab/host-client";
import {
  bundleImportKernel,
  bundleInspectKernel,
  parseKernelTarget,
} from "../kernel-content.js";
import type { CliCommandContext } from "./context.js";
import { selectContent } from "../private-content.js";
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
  const {
    parsed,
    io,
    env,
    target,
    resolveLocalStateDir,
    emit,
    withWorkbench,
    first,
    second,
  } = ctx;

  if (parsed.path === "doctor") {
    const stateDir = resolveLocalStateDir();
    const [
      { doctorDevice, doctorText },
      { checkDoctorTrust },
      { checkDoctorSystemApps, formatDoctorSystemAppsText },
    ] = await Promise.all([
      import("@ipab/host"),
      import("./doctor-trust.js"),
      import("./doctor-system-apps.js"),
    ]);
    const baseResult = await doctorDevice(stateDir, env, {
      fix: Boolean(parsed.options.fix),
      diagnostic: (text, progress) => {
        io.err(text, progress);
      },
    });
    const trustCheck = await checkDoctorTrust({
      stateDir: baseResult.stateDir,
      baseChecks: baseResult.checks,
    });
    const systemApps = await checkDoctorSystemApps({
      stateDir: baseResult.stateDir,
    });
    const result = {
      ...baseResult,
      checks: [...baseResult.checks, trustCheck],
      ready: baseResult.ready && trustCheck.status === "ok",
      systemApps,
    };
    emit(
      result,
      `${doctorText(result)}\n${formatDoctorSystemAppsText(systemApps, {
        fix: Boolean(parsed.options.fix),
      })}`,
    );
    return result.ready ? 0 : 1;
  }

  if (parsed.path === "bundle build") {
    const stateDir = resolveLocalStateDir();
    const { buildBundle } = await import("../authoring.js");
    const bundleConfig = await readBundleConfig(stateDir);
    const items = effectiveConfig(bundleConfig, parsed.flags, env);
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
    if (parsed.options["no-import"]) {
      const stateDir = resolveLocalStateDir();
      const { assembleBundle } = await import("../assembly.js");
      const bundleConfig = await readBundleConfig(stateDir);
      const items = effectiveConfig(bundleConfig, parsed.flags, env);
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
      emit(
        built,
        `Assembled ${built.kind} (${built.cid}) → ${built.output} (${storageBytes(built.bytes)})`,
      );
      return 0;
    }

    const { built, imported } = await withWorkbench(async (client) => {
      const { assembleBundle } = await import("../assembly.js");
      const defaultOutputDir =
        target.kind === "local"
          ? String(
              effectiveConfig(
                await readBundleConfig(target.stateDir),
                parsed.flags,
                env,
              ).find((i) => i.key === "bundle.outputDir")?.value ?? "dist",
            )
          : (env.IPAB_BUNDLE_OUTPUT_DIR ?? "dist");
      const assembled = await assembleBundle(first ?? ".", {
        ...(typeof parsed.options.output === "string"
          ? { output: parsed.options.output }
          : {}),
        outputDir:
          typeof parsed.options["output-dir"] === "string"
            ? parsed.options["output-dir"]
            : defaultOutputDir,
        replace: Boolean(parsed.options.replace),
      });
      const imp = await bundleImportKernel(client, assembled.output);
      return { built: assembled, imported: imp };
    });
    emit(
      { ...built, imported },
      `Assembled and imported ${built.cid} → ${built.output} (${imported.uploadedBlocks}/${imported.totalBlocks} blocks uploaded)`,
    );
    return 0;
  }

  if (parsed.path === "bundle diff") {
    const { diffBundles } = await import("../bundle-diff.js");
    const controller = new AbortController();
    const abort = () => {
      controller.abort();
    };
    process.on("SIGINT", abort);
    process.on("SIGTERM", abort);
    try {
      io.out(
        await diffBundles(first!, second!, {
          stateDir: resolveLocalStateDir(),
          env,
          json: Boolean(parsed.flags.json),
          signal: controller.signal,
        }),
      );
      return 0;
    } finally {
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
    }
  }

  if (parsed.path === "bundle inspect") {
    const inspectTarget = first!;
    if (!parsed.options.private && looksLikeLocalPath(inspectTarget)) {
      if (target.kind === "remote") {
        throw new HostError(
          `Inspecting local path "${inspectTarget}" is local-only and cannot be used with --remote "${target.name}".`,
          1,
          "LOCAL_ONLY",
          "target",
          { targetKind: "remote", name: target.name, command: parsed.path },
        );
      }
      const { inspectBundle } = await import("../authoring.js");
      const result = await inspectBundle(inspectTarget);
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
    const kernelTarget = parseKernelTarget(inspectTarget, {
      allowRoot: true,
      allowEmpty: false,
    });
    const result = await withWorkbench((client) =>
      bundleInspectKernel(
        selectContent(client, parsed.options.private ? "private" : "shared"),
        kernelTarget,
      ),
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
    const result = await withWorkbench((client) =>
      bundleImportKernel(
        selectContent(client, parsed.options.private ? "private" : "shared"),
        first!,
      ),
    );
    emit(
      result,
      `Imported ${result.cid} (schema: ${result.schemaCid}, uploaded: ${result.uploadedBlocks}/${result.totalBlocks}, skipped complete: ${result.skippedComplete})`,
    );
    return 0;
  }

  if (parsed.path === "config list") {
    const stateDir = resolveLocalStateDir();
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
    const stateDir = resolveLocalStateDir();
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
    const stateDir = resolveLocalStateDir();
    const key = configKey(first!);
    const parsedVal = parseValue(key, second!, true);
    await updateUserConfigKey(stateDir, key, parsedVal);
    emit(
      { key, value: parsedVal },
      `${key} = ${parsedVal === null ? "null" : String(parsedVal)}`,
    );
    return 0;
  }

  if (parsed.path === "config unset") {
    const stateDir = resolveLocalStateDir();
    const key = configKey(first!);
    await updateUserConfigKey(stateDir, key, undefined);
    emit({ key, unset: true }, `Unset ${key}`);
    return 0;
  }

  return undefined;
}
