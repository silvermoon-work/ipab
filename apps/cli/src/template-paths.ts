import type { TreeEntry } from "@ipab/bundle-builder";
import { HostError } from "./errors.js";
import { isWindowsReservedDeviceName, relativePath } from "./space-path.js";

export function templateOutputPath(source: string, kind: TreeEntry["kind"]) {
  const original = source.slice("project/".length);
  const rendered = kind === "file" && original.endsWith(".liquid");
  const candidate = rendered ? original.slice(0, -".liquid".length) : original;
  if (
    candidate
      .split("/")
      .some(
        (part) =>
          ["node_modules", ".git", "dist"].includes(part.toLowerCase()) ||
          isWindowsReservedDeviceName(part),
      )
  )
    throw new HostError(`Unsafe template output path: ${candidate}.`);
  relativePath(source);
  const target = relativePath(candidate);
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
