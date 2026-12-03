import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const contentCandidates = [
  "./fixtures/content",
  "../fixtures/content",
  "../../fixtures/content",
];

/** @returns {string} */
function findContentDir() {
  for (const rel of contentCandidates) {
    const dir = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(dir)) return dir;
  }
  throw new Error("Missing fixtures/content directory");
}

export const name = "notes/onboarding";
export const contentDir = findContentDir();

/** @type {{ title: string; description: string; entry: string; type: string }} */
export const manifest =
  /** @type {{ title: string; description: string; entry: string; type: string }} */ (
    parse(readFileSync(join(contentDir, ".bundle.yaml"), "utf8"))
  );

/** @type {{ contentType: string; schema: Record<string, unknown> }} */
export const type =
  /** @type {{ contentType: string; schema: Record<string, unknown> }} */ (
    parse(readFileSync(join(contentDir, ".bundle-type.yaml"), "utf8"))
  );
