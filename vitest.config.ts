import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

function configuredMaxWorkers(): number {
  const raw = process.env.VITEST_MAX_WORKERS?.trim();
  if (!raw) return 2;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 2;
}

export default defineConfig({
  resolve: {
    alias: {
      "#gateway": fileURLToPath(
        new URL("./packages/gateway/src/index.ts", import.meta.url),
      ),
      "#gateway-client": fileURLToPath(
        new URL("./packages/gateway/src/client.ts", import.meta.url),
      ),
      "#gateway-identity": fileURLToPath(
        new URL("./packages/gateway/src/identity.ts", import.meta.url),
      ),
    },
  },
  test: {
    maxWorkers: configuredMaxWorkers(),
    testTimeout: process.platform === "win32" ? 30_000 : 5_000,
    hookTimeout: process.platform === "win32" ? 30_000 : 10_000,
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
