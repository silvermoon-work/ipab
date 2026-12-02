import type { RenderedTemplateFile } from "./render.js";

export interface FileTreeDirectoryNode {
  kind: "directory";
  name: string;
  path: string;
  children: FileTreeNode[];
  hasError: boolean;
}

export interface FileTreeFileNode {
  kind: "file";
  name: string;
  path: string;
  entry: RenderedTemplateFile;
}

export type FileTreeNode = FileTreeDirectoryNode | FileTreeFileNode;

interface MutableDirectory {
  name: string;
  path: string;
  dirs: Map<string, MutableDirectory>;
  files: FileTreeFileNode[];
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function finalizeDirectory(dir: MutableDirectory): FileTreeNode[] {
  const directories: FileTreeDirectoryNode[] = [...dir.dirs.values()]
    .sort((a, b) => compareNames(a.name, b.name))
    .map((child) => {
      const children = finalizeDirectory(child);
      return {
        kind: "directory",
        name: child.name,
        path: child.path,
        children,
        hasError: children.some((node) =>
          node.kind === "directory" ? node.hasError : node.entry.error !== null,
        ),
      };
    });

  const files = [...dir.files].sort((a, b) => compareNames(a.name, b.name));
  return [...directories, ...files];
}

export function buildFileTree(
  entries: readonly RenderedTemplateFile[],
): FileTreeNode[] {
  const root: MutableDirectory = {
    name: "",
    path: "",
    dirs: new Map(),
    files: [],
  };

  for (const entry of entries) {
    const segments = entry.file.outputPath.split("/").filter(Boolean);
    if (segments.length === 0) continue;

    let current = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i]!;
      const nextPath = current.path ? `${current.path}/${segment}` : segment;
      let next = current.dirs.get(segment);
      if (!next) {
        next = {
          name: segment,
          path: nextPath,
          dirs: new Map(),
          files: [],
        };
        current.dirs.set(segment, next);
      }
      current = next;
    }

    current.files.push({
      kind: "file",
      name: segments.at(-1)!,
      path: entry.file.outputPath,
      entry,
    });
  }

  return finalizeDirectory(root);
}
