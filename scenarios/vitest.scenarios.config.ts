import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const scenariosRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    root: scenariosRoot,
    include: ["scenarios.runner.test.ts"],
    maxWorkers: 1,
    fileParallelism: false,
    retry: 0,
    testTimeout: process.platform === "win32" ? 120_000 : 90_000,
    hookTimeout: 30_000,
    coverage: {
      enabled: false,
    },
  },
});
