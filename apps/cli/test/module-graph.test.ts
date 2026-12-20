import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

function collectTsFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...collectTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      result.push(full);
    }
  }
  return result.sort();
}

function resolveLocalModule(
  fromFile: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.mjs$/, ".ts"),
    `${base}.ts`,
    join(base, "index.ts"),
  ];
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

function extractRuntimeEdges(files: readonly string[]): {
  staticEdges: Map<string, Set<string>>;
  combinedEdges: Map<string, Set<string>>;
  staticExternalImports: Map<string, Set<string>>;
} {
  const fileSet = new Set(files);
  const staticEdges = new Map<string, Set<string>>();
  const combinedEdges = new Map<string, Set<string>>();
  const staticExternalImports = new Map<string, Set<string>>();

  for (const file of files) {
    staticEdges.set(file, new Set());
    combinedEdges.set(file, new Set());
    staticExternalImports.set(file, new Set());
  }

  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (!clause?.isTypeOnly) {
          let hasRuntime = !clause;
          if (clause) {
            if (clause.name) hasRuntime = true;
            if (clause.namedBindings) {
              if (ts.isNamespaceImport(clause.namedBindings)) {
                hasRuntime = true;
              } else if (
                clause.namedBindings.elements.some((el) => !el.isTypeOnly)
              ) {
                hasRuntime = true;
              }
            }
          }
          if (hasRuntime && ts.isStringLiteral(node.moduleSpecifier)) {
            const spec = node.moduleSpecifier.text;
            const target = resolveLocalModule(file, spec, fileSet);
            if (target) {
              staticEdges.get(file)!.add(target);
              combinedEdges.get(file)!.add(target);
            } else if (!spec.startsWith(".")) {
              staticExternalImports.get(file)!.add(spec);
            }
          }
        }
      } else if (ts.isExportDeclaration(node)) {
        if (
          !node.isTypeOnly &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          let hasRuntime = true;
          if (node.exportClause && ts.isNamedExports(node.exportClause)) {
            hasRuntime = node.exportClause.elements.some(
              (el) => !el.isTypeOnly,
            );
          }
          if (hasRuntime) {
            const spec = node.moduleSpecifier.text;
            const target = resolveLocalModule(file, spec, fileSet);
            if (target) {
              staticEdges.get(file)!.add(target);
              combinedEdges.get(file)!.add(target);
            } else if (!spec.startsWith(".")) {
              staticExternalImports.get(file)!.add(spec);
            }
          }
        }
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const target = resolveLocalModule(
          file,
          node.arguments[0].text,
          fileSet,
        );
        if (target) {
          combinedEdges.get(file)!.add(target);
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  return { staticEdges, combinedEdges, staticExternalImports };
}

function collectStaticTransitiveExternalImports(
  entryFile: string,
  staticEdges: ReadonlyMap<string, ReadonlySet<string>>,
  staticExternalImports: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, string[]> {
  const visited = new Set<string>();
  const queue: string[] = [entryFile];
  const found = new Map<string, string[]>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    for (const ext of staticExternalImports.get(current) ?? []) {
      const importers = found.get(ext) ?? [];
      importers.push(relative(srcDir, current).replace(/\\/g, "/"));
      found.set(ext, importers);
    }

    for (const next of staticEdges.get(current) ?? []) {
      if (!visited.has(next)) {
        queue.push(next);
      }
    }
  }

  return found;
}

function findCircularSccs(
  nodes: readonly string[],
  adj: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongconnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1 || adj.get(v)?.has(v)) {
        sccs.push(
          scc.map((file) => relative(srcDir, file).replace(/\\/g, "/")).sort(),
        );
      }
    }
  };

  for (const node of nodes) {
    if (!indices.has(node)) strongconnect(node);
  }

  return sccs;
}

describe("apps/cli/src runtime module graph", { tags: ["unit"] }, () => {
  it(
    "has zero static runtime circular dependencies (DAG)",
    { timeout: 30_000 },
    () => {
      const files = collectTsFiles(srcDir);
      expect(files.length).toBeGreaterThan(0);
      const { staticEdges } = extractRuntimeEdges(files);
      const sccs = findCircularSccs(files, staticEdges);
      expect(sccs).toEqual([]);
    },
  );

  it(
    "has zero combined static + dynamic runtime circular dependencies (DAG)",
    { timeout: 30_000 },
    () => {
      const files = collectTsFiles(srcDir);
      const { combinedEdges } = extractRuntimeEdges(files);
      const sccs = findCircularSccs(files, combinedEdges);
      expect(sccs).toEqual([]);
    },
  );

  it(
    "enforces Stage Two package boundary: apps/cli/src has zero direct @ipab/kernel, @ipab/kernel-client, or node:sqlite imports, and MCP/client/content static runtime transitive closures never load @ipab/host",
    { timeout: 30_000 },
    () => {
      const files = collectTsFiles(srcDir);
      const { staticEdges, staticExternalImports } = extractRuntimeEdges(files);
      const manifest = JSON.parse(
        readFileSync(resolve(srcDir, "../package.json"), "utf8"),
      ) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      expect(manifest.dependencies?.["@ipab/kernel"]).toBeUndefined();
      expect(manifest.dependencies?.["@ipab/kernel-client"]).toBeUndefined();
      expect(manifest.dependencies?.["@ipab/host"]).toBe("workspace:*");
      expect(manifest.dependencies?.["@ipab/host-client"]).toBe("workspace:*");

      const forbiddenGlobally = (spec: string) =>
        spec === "@ipab/kernel" ||
        spec.startsWith("@ipab/kernel/") ||
        spec === "@ipab/kernel-client" ||
        spec.startsWith("@ipab/kernel-client/") ||
        spec === "node:sqlite";

      const forbiddenInStaticClosure = (spec: string) =>
        forbiddenGlobally(spec) ||
        spec === "@ipab/host" ||
        spec.startsWith("@ipab/host/");

      const hostFreeEntries = [
        resolve(srcDir, "cli.ts"),
        resolve(srcDir, "l1-mcp.ts"),
        resolve(srcDir, "kernel-content.ts"),
        resolve(srcDir, "workbench-client.ts"),
        resolve(srcDir, "cli", "fs-commands.ts"),
        resolve(srcDir, "cli", "catalog-commands.ts"),
      ];

      // 1. Direct import check across all apps/cli/src files (static + dynamic)
      for (const file of files) {
        const text = readFileSync(file, "utf8");
        const sourceFile = ts.createSourceFile(
          file,
          text,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.TS,
        );
        const specifiers: string[] = [];
        const visit = (node: ts.Node) => {
          if (
            (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
          ) {
            specifiers.push(node.moduleSpecifier.text);
          } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length >= 1 &&
            ts.isStringLiteral(node.arguments[0]!)
          ) {
            specifiers.push(node.arguments[0].text);
          }
          ts.forEachChild(node, visit);
        };
        visit(sourceFile);

        for (const spec of specifiers) {
          expect(
            forbiddenGlobally(spec),
            `${relative(srcDir, file)} must not import ${spec}`,
          ).toBe(false);
        }
      }

      // 2. Static runtime transitive closure check for MCP / pure client / content entries
      for (const entry of hostFreeEntries) {
        const transitiveExternals = collectStaticTransitiveExternalImports(
          entry,
          staticEdges,
          staticExternalImports,
        );
        for (const [spec, importers] of transitiveExternals) {
          expect(
            forbiddenInStaticClosure(spec),
            `Static runtime transitive closure of ${relative(srcDir, entry)} must not import ${spec} (imported by: ${importers.join(", ")})`,
          ).toBe(false);
        }
      }
    },
  );
});
