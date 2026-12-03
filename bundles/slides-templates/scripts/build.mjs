import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assembleSelfContainedDeck,
  buildSlideTemplateBundle,
} from "@ipab/slides-spec/build";

const STARTER_TEMPLATE_IDS = [
  "cover",
  "bullets",
  "two-column",
  "metrics",
  "quote",
];

const root = fileURLToPath(new URL("../", import.meta.url));
const distDir = path.join(root, "dist");

await rm(distDir, { recursive: true, force: true });

const builtTemplates = {};
for (const id of STARTER_TEMPLATE_IDS) {
  const outDir = path.join(distDir, "templates", id);
  const outCar = path.join(distDir, "templates", `${id}.car`);
  const result = await buildSlideTemplateBundle({
    sourceDir: path.join(root, "src", "templates", id),
    outDir,
    outCar,
  });
  builtTemplates[id] = result.dir;
}

await assembleSelfContainedDeck({
  deckYamlPath: path.join(root, "example", "deck.yaml"),
  assetsDir: path.join(root, "example", "assets"),
  templates: builtTemplates,
  outDir: path.join(distDir, "example-deck"),
  outCar: path.join(distDir, "example-deck.car"),
});
