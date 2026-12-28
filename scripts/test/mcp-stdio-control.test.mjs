import assert from "node:assert/strict";
import test from "node:test";
import { assertActiveRunContinuity } from "../../scenarios/mcp-stdio-control/run-continuity.mjs";

const initial = {
  runId: "run-1",
  sessionId: "session-1",
  status: "running",
  argv: ["serve"],
  updatedAt: "2026-12-28T04:43:03.697Z",
};
const touched = { ...initial, updatedAt: "2026-12-28T04:43:12.689Z" };

test("active run continuity accepts an unchanged or refreshed timestamp", () => {
  assertActiveRunContinuity({ ...initial }, initial, "Service");
  assertActiveRunContinuity(touched, initial, "Service");
});

test("active run continuity rejects invalid or backwards timestamps", () => {
  for (const updatedAt of [undefined, "2026-02-30T00:00:00.000Z"]) {
    assert.throws(
      () =>
        assertActiveRunContinuity(
          { ...touched, updatedAt },
          initial,
          "Service",
        ),
      /updatedAt must be an ISO timestamp/,
    );
  }
  assert.throws(
    () => assertActiveRunContinuity(initial, touched, "Service"),
    /updatedAt moved backwards/,
  );
});

test("active run continuity rejects changes to any other field", () => {
  for (const change of [
    { runId: "run-2" },
    { sessionId: "session-2" },
    { status: "stopping" },
    { argv: ["serve", "--other"] },
    { extra: true },
  ]) {
    assert.throws(
      () =>
        assertActiveRunContinuity(
          { ...touched, ...change },
          initial,
          "Service",
        ),
      /activeRun changed/,
    );
  }
});
