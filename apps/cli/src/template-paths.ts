import type { TreeEntry } from "@ipab/bundle-builder";
import { HostError } from "./errors.js";
import { relativePath } from "./space.js";

export function templateOutputPath(source: string, kind: TreeEntry["kind"]) {
  relativePath(source);
  const original = source.slice("project/".length);
  const rendered = kind === "file" && original.endsWith(".liquid");
  const target = relativePath(
    rendered ? original.slice(0, -".liquid".length) : original,
  );
  if (
    target
      .split("/")
      .some(
        (part) =>
          ["node_modules", ".git", "dist"].includes(part.toLowerCase()) ||
          /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
      )
  )
    throw new HostError(`Unsafe template output path: ${target}.`);
  return { target, rendered };
}

export function addTemplateOutputPath(
  paths: Map<string, TreeEntry["kind"]>,
  target: string,
  kind: TreeEntry["kind"],
) {
  const key = target.toLowerCase();
  if (
    paths.has(key) ||
    [...paths].some(
      ([existing, existingKind]) =>
        (existingKind === "file" && key.startsWith(`${existing}/`)) ||
        (kind === "file" && existing.startsWith(`${key}/`)),
    )
  )
    throw new HostError(
      `Duplicate or overlapping template output path: ${target}.`,
    );
  paths.set(key, kind);
}
