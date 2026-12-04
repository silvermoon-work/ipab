import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Durable Object classes import this Workers-only module. Node tests run
      // them against an in-memory DurableObjectState instead, so the import is
      // resolved to a local stand-in at test time while TypeScript keeps using
      // the real declarations from @cloudflare/workers-types.
      "cloudflare:workers": fileURLToPath(
        new URL(
          "./bundles/variables-worker/test/cloudflare-workers.ts",
          import.meta.url,
        ),
      ),
    },
  },
  test: {
    maxWorkers: 2,
    setupFiles: [fileURLToPath(new URL("./vitest.setup.ts", import.meta.url))],
    tags: [
      {
        name: "unit",
        description: "Isolated unit tests without real application execution",
      },
      {
        name: "mock",
        description:
          "Tests with mocked external execution and service boundaries",
      },
      {
        name: "release-e2e",
        description:
          "Real builds, application execution and service/storage integration validated before release",
      },
    ],
    coverage: {
      include: ["src/**/*.{ts,tsx,mjs}"],
      provider: "v8",
      reporter: ["text", "json", "html"],
      thresholds: {
        branches: 90,
        functions: 90,
        lines: 90,
        statements: 90,
      },
    },
    include: ["test/**/*.test.{ts,tsx}"],
  },
});
