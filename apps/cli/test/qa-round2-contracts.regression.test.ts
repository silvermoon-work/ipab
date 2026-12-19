import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import {
  FAKE_BUNDLE_CID,
  FakeDownstreamApp,
  installFakeSessionBackend,
  startHarness,
} from "./daemon-mcp-harness.js";

describe("Round 2 QA Bug Regressions", () => {
  const tempDirs: string[] = [];
  const originalCwd = process.cwd();

  afterEach(async () => {
    process.chdir(originalCwd);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("BUG-R2-01: ipab exec should reject conflicting --swarm and ipab:// URI with exit code 2", async () => {
    const harness = await startHarness();
    const env: NodeJS.ProcessEnv = {
      HOME: join(harness.workDir, "home"),
      USERPROFILE: join(harness.workDir, "home"),
    };
    try {
      const err = vi.fn();
      const code = await runCli(
        [
          "--state-dir",
          harness.stateDir,
          "exec",
          "--swarm",
          "local",
          "--no-browser",
          "ipab://other-swarm/my-app",
        ],
        {
          tty: false,
          out: () => {},
          err,
          confirm: () => Promise.resolve(false),
        },
        env,
      );
      expect(code).toBe(2);
      expect(String(err.mock.calls[0]?.[0] ?? "")).toContain(
        "conflicts with --swarm",
      );
    } finally {
      await harness.close();
    }
  });

  it("BUG-R2-03: MCP session_call should reject non-object arguments instead of silently coercing to {}", async () => {
    const app = new FakeDownstreamApp().addTool({
      name: "echo",
      inputSchema: { type: "object", properties: { msg: { type: "string" } } },
      handler: (args) => ({
        content: [{ type: "text", text: JSON.stringify(args) }],
      }),
    });
    const harness = await startHarness({
      startupTimeoutMs: 2_000,
      graceMs: 50,
    });
    installFakeSessionBackend(harness.registry, { app });
    const mcpClient = await harness.connectClient();
    try {
      const opened = await mcpClient.callTool({
        name: "session_open",
        arguments: { target: FAKE_BUNDLE_CID },
      });
      expect(opened.isError).not.toBe(true);
      const sessionId = (opened.structuredContent as { sessionId: string })
        .sessionId;
      for (const badArgs of ["not-an-object", [1, 2], 42, null]) {
        const res = await mcpClient.callTool({
          name: "session_call",
          arguments: {
            sessionId,
            tool: "echo",
            arguments: badArgs,
          },
        });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          code: "VALIDATION_ERROR",
        });
      }
      expect(app.calls).toHaveLength(0);

      // Omitting arguments still defaults to {}.
      const ok = await mcpClient.callTool({
        name: "session_call",
        arguments: {
          sessionId,
          tool: "echo",
        },
      });
      expect(ok.isError).not.toBe(true);
      expect(app.calls).toHaveLength(1);
      expect(app.calls[0]?.args).toEqual({});
    } finally {
      await harness.close();
    }
  });
});
