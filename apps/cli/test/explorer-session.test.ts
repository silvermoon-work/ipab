import { describe, expect, it, vi } from "vitest";
import { swarmRootType } from "@ipab/bundle/swarm-state/contract";
import { startHarness } from "./daemon-mcp-harness.js";
import { importFiles } from "./helpers.js";
import { object } from "../src/errors.js";
import { builtinContent } from "../src/builtins.js";

vi.mock("../src/kubo-install.js", () => ({
  ensureKubo() {
    throw new Error("Explorer must not install Kubo");
  },
}));
vi.mock("../src/kubo.js", () => ({
  startKubo() {
    throw new Error("Explorer must not start Kubo");
  },
}));

describe("real packaged Explorer session", { tags: ["release-e2e"] }, () => {
  it("opens the built-in App through the Daemon MCP container, shares Web/text state, detaches and closes explicitly", async () => {
    const harness = await startHarness();
    try {
      const state = await importFiles(harness.store, {
        ".bundle.yaml": JSON.stringify({
          title: "Offline Swarm",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(swarmRootType),
        "entry.json": JSON.stringify({
          v: 7,
          configUrl:
            "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
          templatePath: "ipab/template",
          registryPath: "ipab/registry",
          skillPath: "ipab/skills",
        }),
        "README.md": "Offline Explorer session fixture",
      });
      for (const mode of ["session_exec", "session_open"]) {
        const client = await harness.connectClient({
          capabilities: {
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: ["text/html;profile=mcp-app"],
              },
            },
          },
        });
        const opened = await client.callTool({
          name: mode,
          arguments:
            mode === "session_exec"
              ? {
                  app: "builtin:app.swarm-explorer",
                  argv: [state],
                  openBrowser: false,
                }
              : { target: state, openBrowser: false },
        });
        expect(opened.isError, JSON.stringify(opened)).toBeFalsy();
        const body = object(opened.structuredContent, "Opened session");
        const sessionId = body.sessionId;
        if (typeof sessionId !== "string")
          throw new Error("Missing session ID");
        const called = await client.callTool({
          name: "session_call",
          arguments: { sessionId, tool: "show_explorer", arguments: {} },
        });
        expect(called.isError, JSON.stringify(called)).toBeFalsy();
        expect(JSON.stringify(called)).toContain(state);
        const inspected = await harness.client.sessions.inspect(sessionId);
        expect(inspected.session.appCid).toBe(
          (await builtinContent()).pins[0]!.cid,
        );
        const webUrl = inspected.session.webUrl;
        if (!webUrl) throw new Error("Missing Web fallback");
        const response = await fetch(new URL("frame/index.html", webUrl));
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain(state);
        expect(html).toContain("README.md");
        expect(html).toContain("explorer-state");
        expect(html).not.toContain('src="https://');
        const view = await client.callTool({
          name: "session_view",
          arguments: { sessionId },
        });
        expect(view.isError, JSON.stringify(view)).toBeFalsy();
        const shell = await client.readResource({
          uri: "ui://ipab/session-host",
        });
        expect(JSON.stringify(shell)).toContain("text/html;profile=mcp-app");
        const native = await client.callTool({
          name: "session_ui_fetch",
          arguments: { sessionId, viewUri: "ui://ipab-swarm-explorer/viewer" },
        });
        expect(native.isError, JSON.stringify(native)).toBeFalsy();
        const document = object(
          native.structuredContent,
          "Native Explorer view",
        );
        expect(document.mimeType).toBe("text/html;profile=mcp-app");
        expect(document.html).toContain('id="explorer"');
        expect(document.html).toContain("explorer_action");
        expect(document.html).not.toContain('src="https://');
        await harness.terminate(client);
        expect(
          (await harness.client.sessions.inspect(sessionId)).session.status,
        ).toBe("detached");
        const attached = await harness.connectClient();
        const stillReadable = await attached.callTool({
          name: "session_call",
          arguments: {
            sessionId,
            tool: "explorer_action",
            arguments: { method: "list", input: "" },
          },
        });
        expect(
          stillReadable.isError,
          JSON.stringify(stillReadable),
        ).toBeFalsy();
        expect(JSON.stringify(stillReadable)).toContain("README.md");
        expect(
          (await harness.client.sessions.inspect(sessionId)).session.status,
        ).toBe("active");
        const closed = await attached.callTool({
          name: "session_close",
          arguments: { sessionId, save: false },
        });
        expect(closed.isError, JSON.stringify(closed)).toBeFalsy();
        expect((await harness.client.sessions.list()).sessions).toHaveLength(0);
      }
    } finally {
      await harness.close();
    }
  }, 45_000);
});
