import { Liquid, type Template } from "liquidjs";
import { parseBundleManifest } from "@ipab/bundle";
import {
  listTree,
  readBytes,
  type ReadonlyFileTree,
  type TreeEntry,
} from "@ipab/bundle-builder";
import { HostError } from "./errors.js";
import type { AuthoringOptions } from "./authoring.js";
import {
  templateDefinition,
  templateParameters,
} from "./template-definition.js";
import { templateSource } from "./template-source.js";
import { addTemplateOutputPath, templateOutputPath } from "./template-paths.js";
import { nodeError } from "./authoring.js";

function templateEngine() {
  const engine = new Liquid({
    strictVariables: true,
    strictFilters: true,
    ownPropertyOnly: true,
    templates: {},
    parseLimit: 1024 * 1024,
    renderLimit: 1000,
    memoryLimit: 1024 * 1024,
  });
  const tags = new Set([
    "assign",
    "capture",
    "if",
    "unless",
    "case",
    "for",
    "break",
    "continue",
    "cycle",
    "increment",
    "decrement",
    "comment",
    "#",
    "raw",
    "liquid",
    "echo",
  ]);
  for (const name of Object.keys(engine.tags))
    if (!tags.has(name)) delete engine.tags[name];
  const filters = new Set([
    "default",
    "append",
    "prepend",
    "capitalize",
    "downcase",
    "upcase",
    "strip",
    "lstrip",
    "rstrip",
    "replace",
    "replace_first",
    "remove",
    "remove_first",
    "split",
    "join",
    "size",
    "first",
    "last",
    "reverse",
    "sort",
    "uniq",
    "concat",
    "slice",
    "plus",
    "minus",
    "times",
    "divided_by",
    "modulo",
    "round",
    "ceil",
    "floor",
    "abs",
    "at_least",
    "at_most",
    "json",
  ]);
  for (const name of Object.keys(engine.filters))
    if (!filters.has(name)) engine.unregisterFilter(name);
  return engine;
}
async function liquidText(
  text: string,
  values: Record<string, unknown>,
  options: AuthoringOptions,
): Promise<string> {
  const engine = templateEngine();
  const render = engine.renderer.renderTemplates.bind(engine.renderer);
  let steps = 0,
    emittedBytes = 0;
  engine.renderer.renderTemplates = function* (templates, context, emitter) {
    const bounded: Template[] = templates.map((template) => ({
      token: template.token,
      *render(ctx, output): Generator<unknown, unknown, unknown> {
        if (++steps > 10_000)
          throw new HostError("Liquid exceeds 10000 rendering steps.");
        if (steps % 100 === 0)
          yield new Promise<void>((resolve) => setImmediate(resolve));
        options.signal?.throwIfAborted();
        const guarded = {
          get buffer() {
            return output.buffer;
          },
          set buffer(value: string) {
            output.buffer = value;
          },
          write(value: unknown) {
            emittedBytes += Buffer.byteLength(
              typeof value === "string"
                ? value
                : value === undefined
                  ? ""
                  : JSON.stringify(value),
            );
            if (emittedBytes > 1024 * 1024)
              throw new HostError(
                "Rendered template file exceeds 1 MiB emission budget.",
              );
            output.write(value);
          },
        };
        return yield template.render(ctx, guarded) as unknown;
      },
    }));
    return yield* render(bounded, context, emitter) as Generator<
      unknown,
      unknown,
      unknown
    >;
  };
  return (await engine.parseAndRender(text, values)) as string;
}
export async function renderTemplate(
  tree: ReadonlyFileTree,
  name: string,
  options: AuthoringOptions & { parameters?: readonly string[] },
) {
  const definition = templateDefinition(
    await readBytes(
      tree,
      parseBundleManifest(
        await readBytes(tree, ".bundle.yaml", 1024 * 1024, options),
      ).entry,
      64 * 1024,
      options,
    ),
  );
  const values = templateParameters(definition, name, options.parameters);
  const files = new Map<string, string | Uint8Array>();
  const paths = new Map<string, TreeEntry["kind"]>();
  let count = 0,
    total = 0;
  const collect = async (directory: string, depth: number): Promise<void> => {
    if (depth > 32)
      throw new HostError("Template project tree exceeds depth 32.");
    for (const entry of await listTree(tree, directory, options)) {
      if (++count > 256)
        throw new HostError("Template exceeds 256 project paths.");
      const source = `${directory}/${entry.name}`;
      const { target, rendered } = templateOutputPath(source, entry.kind);
      addTemplateOutputPath(paths, target, entry.kind);
      if (entry.kind === "directory") {
        await collect(source, depth + 1);
        continue;
      }
      const input = await readBytes(tree, source, 1024 * 1024, options);
      total += input.length;
      let output: string | Uint8Array = input;
      if (rendered) {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(input);
        options.signal?.throwIfAborted();
        output = await liquidText(text, values, options);
        options.signal?.throwIfAborted();
        if (Buffer.byteLength(output) > 1024 * 1024)
          throw new HostError("Rendered template file exceeds 1 MiB.");
        total += Buffer.byteLength(output);
      }
      if (total > 8 * 1024 * 1024)
        throw new HostError(
          "Template exceeds the 8 MiB input/output byte limit.",
        );
      files.set(target, output);
    }
  };
  await collect("project", 0);
  if (!files.size)
    throw new HostError("Template project tree must contain files.");
  return files;
}
export async function appTemplate(
  selector: string,
  name: string,
  options: AuthoringOptions & { parameters?: readonly string[] },
): Promise<{ files: Map<string, string | Uint8Array>; cid: string }> {
  options.signal?.throwIfAborted();
  try {
    const loaded = await templateSource(selector, options);
    return {
      files: await renderTemplate(loaded.tree, name, options),
      cid: loaded.cid,
    };
  } catch (error) {
    if (nodeError(error, "ENOENT"))
      throw new HostError(
        `Unknown template "${selector}". Use a Swarm template selector, valid Bundle directory, single-root CAR, exact CID or IPAB URI. Builtin templates and local aliases are unsupported.`,
      );
    throw error;
  }
}
