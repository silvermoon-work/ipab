import {
  listTree,
  type ReadonlyFileTree,
  type TreeEntry,
} from "@ipab/bundle-builder";
import type { IpfsStore } from "@ipab/ipfs-store";
import { bundleLimits, ContentBundleError } from "@ipab/bundle";
import type {
  TemplateDefinition,
  TemplateParameter,
} from "./template-definition.js";
import { addTemplateOutputPath, templateOutputPath } from "./template-paths.js";
import { templateSource } from "./template-source.js";

class PreviewLimit extends Error {}

function previewLimit(cause: unknown) {
  for (let depth = 0; depth < 16 && cause instanceof Error; depth++) {
    if (cause instanceof PreviewLimit) return cause;
    cause = cause.cause;
  }
  return undefined;
}

export async function projectOutputTree(tree: ReadonlyFileTree) {
  const entries: { path: string; kind: TreeEntry["kind"] }[] = [];
  const paths = new Map<string, TreeEntry["kind"]>();
  let pathBytes = 0;
  const collect = async (directory: string, depth: number): Promise<void> => {
    if (depth >= 8) throw new PreviewLimit("depth limit (8)");
    for (const entry of await listTree(tree, directory)) {
      if (entries.length >= 64) throw new PreviewLimit("entry limit (64)");
      const source = `${directory}/${entry.name}`;
      const { target } = templateOutputPath(source, entry.kind);
      pathBytes += Buffer.byteLength(target);
      if (pathBytes > 16 * 1024)
        throw new PreviewLimit("path byte limit (16 KiB)");
      addTemplateOutputPath(paths, target, entry.kind);
      entries.push({ path: target, kind: entry.kind });
      if (entry.kind === "directory") await collect(source, depth + 1);
    }
  };
  let truncated: string | undefined;
  try {
    await collect("project", 0);
  } catch (cause) {
    const limit = previewLimit(cause);
    if (!limit) throw cause;
    truncated = limit.message;
  }
  return { entries, truncated };
}

export async function templateOutputTree(store: IpfsStore, cid: string) {
  let reads = 0,
    bytes = 0;
  try {
    const source = await templateSource(cid, {
      async resolveCid(key, options) {
        if (++reads > 512) throw new PreviewLimit("content read limit (512)");
        const block = await store.block.get(key.toString(), options);
        if (block.byteLength > bundleLimits.blockBytes)
          throw new ContentBundleError(
            "LIMIT_EXCEEDED",
            "Template source exceeds the Bundle block byte limit.",
          );
        bytes += block.byteLength;
        if (bytes > 2 * 1024 * 1024)
          throw new PreviewLimit("content byte limit (2 MiB)");
        return block;
      },
    });
    return await projectOutputTree(source.tree);
  } catch (cause) {
    const limit = previewLimit(cause);
    if (!limit) throw cause;
    return { entries: [], truncated: limit.message };
  }
}

function hasDefault(parameter: TemplateParameter) {
  return Object.hasOwn(parameter, "default");
}

export function templateParameterRows(definition: TemplateDefinition) {
  const names = Object.keys(definition.parameters).sort();
  const ordered = [
    "name",
    "description",
    ...names.filter((name) => name !== "name" && name !== "description"),
  ];
  return ordered
    .filter((name) => Object.hasOwn(definition.parameters, name))
    .map((name) => {
      const parameter = definition.parameters[name]!;
      return [
        name,
        parameter.type,
        parameter.required && !hasDefault(parameter) ? "yes" : "no",
        hasDefault(parameter) ? JSON.stringify(parameter.default) : "-",
        name === "name"
          ? "NAME positional"
          : name === "description"
            ? "--description TEXT"
            : `--param ${name}=VALUE`,
      ];
    });
}

export function templateRenderExample(
  selector: string,
  swarm: string,
  definition: TemplateDefinition,
  shell: "powershell" | "posix",
) {
  const quote = (value: string) => {
    // Shell controls cannot safely be embedded in a copyable, single-line example.
    const safe = [...value].some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    );
    if (safe)
      throw new Error(
        "Cannot produce a render example containing control characters.",
      );
    return shell === "powershell"
      ? `'${value.replaceAll("'", "''")}'`
      : `'${value.replaceAll("'", "'\\''")}'`;
  };
  const args = [
    "ipab",
    "--swarm",
    quote(swarm),
    "templates",
    "render",
    quote(selector),
    quote("my-project"),
  ];
  for (const name of Object.keys(definition.parameters).sort()) {
    const parameter = definition.parameters[name]!;
    if (name === "name" || !parameter.required || hasDefault(parameter))
      continue;
    const example = {
      string: "VALUE",
      number: "0",
      boolean: "true",
      json: "null",
    }[parameter.type];
    args.push("--param", quote(`${name}=${example}`));
  }
  return args.join(" ");
}
