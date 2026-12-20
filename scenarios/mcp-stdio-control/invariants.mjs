import assert from "node:assert/strict";

export function invariants(observation) {
  assert.equal(
    observation.seedStatExitCode,
    0,
    "Seeded file /mcp-seed/hello.txt must remain readable",
  );
  assert.equal(observation.seedStat?.kind, "file");
  assert.equal(
    observation.mcpPidAlive,
    false,
    `Expected zero residual MCP process, but pid ${String(observation.mcpPid)} is still alive`,
  );
}
