import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(pkgRoot, "src");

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

describe(
  "@ipab/host-client boundary and DAG checks",
  { tags: ["unit"] },
  () => {
    it("has zero @ipab/kernel, @ipab/kernel-client, @ipab/host, sqlite, or HTTP server dependencies", () => {
      const pkg = JSON.parse(
        readFileSync(join(pkgRoot, "package.json"), "utf8"),
      ) as { dependencies?: Record<string, string> };
      const deps = Object.keys(pkg.dependencies ?? {});
      expect(deps).not.toContain("@ipab/kernel");
      expect(deps).not.toContain("@ipab/kernel-client");
      expect(deps).not.toContain("@ipab/host");

      const files = collectTsFiles(srcDir);
      expect(files.length).toBeGreaterThan(0);

      for (const file of files) {
        const text = readFileSync(file, "utf8");
        const sf = ts.createSourceFile(
          file,
          text,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.TS,
        );
        const visit = (node: ts.Node) => {
          if (
            (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
          ) {
            const spec = node.moduleSpecifier.text;
            expect(spec).not.toBe("@ipab/kernel");
            expect(spec).not.toBe("@ipab/kernel-client");
            expect(spec).not.toBe("@ipab/host");
            expect(spec).not.toBe("node:sqlite");
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
        expect(text).not.toContain("createServer(");
      }
    });
  },
);
