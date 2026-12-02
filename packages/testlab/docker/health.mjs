import { access } from "node:fs/promises";

try {
  await access("/home/lab/.ready");
  const response = await fetch("https://variables.test:8787/_health", {
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok)
    throw new Error(
      `Variables Worker health returned HTTP ${response.status}.`,
    );
  const body = await response.json();
  if (body.ok !== true || body.protocol !== "scope-variable/1")
    throw new Error(
      "Variables Worker health returned an unexpected readiness response.",
    );
} catch (error) {
  console.error("Testlab health check failed:", error);
  process.exitCode = 1;
}
