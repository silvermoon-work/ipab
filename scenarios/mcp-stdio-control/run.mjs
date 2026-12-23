import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isPidAlive } from "../harness/process-ownership.mjs";

const EXPECTED_21_TOOLS = [
  "app_list",
  "fs_get",
  "fs_ls",
  "fs_set",
  "fs_stat",
  "host_status",
  "service_authorize",
  "service_inspect",
  "service_list",
  "service_start",
  "service_stop",
  "session_inspect",
  "session_kill",
  "session_list",
  "session_note_get",
  "session_note_history",
  "session_note_set",
  "session_open",
  "session_suspend",
  "trust_evaluate",
  "trust_inspect",
];

function parseToolJsonText(result, toolName) {
  assert.ok(
    !result.isError,
    `MCP tool "${toolName}" returned unexpected error: ${JSON.stringify(result)}`,
  );
  const firstText = result.content?.find((item) => item.type === "text");
  assert.ok(
    firstText && typeof firstText.text === "string",
    `MCP tool "${toolName}" returned no text content`,
  );
  return JSON.parse(firstText.text);
}

async function waitForExit(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(50);
  }
  return !isPidAlive(pid);
}

export async function run(ctx) {
  // Seed a file into the isolated content tree so fs_ls / fs_stat inspect real data.
  const seedFile = path.join(ctx.workDir, "seed.txt");
  const seedRes = await ctx.execIpab([
    "fs",
    "set",
    "/mcp-seed/hello.txt",
    seedFile,
    "--json",
  ]);
  assert.equal(
    seedRes.exitCode,
    0,
    `Failed to seed /mcp-seed/hello.txt: ${seedRes.stderr || seedRes.stdout}`,
  );

  const transportErrors = [];
  ctx.signal?.throwIfAborted();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ctx.cliBinPath, "--state-dir", ctx.stateDir, "mcp"],
    cwd: ctx.workDir,
    env: ctx.env,
    stderr: "pipe",
  });
  transport.onerror = (err) => {
    transportErrors.push(err);
  };

  const client = new Client({
    name: "ipab-scenario-mcp-client",
    version: "0.1.0",
  });

  const onMcpAbort = () => {
    void client.close().catch(() => {});
    void transport.close().catch(() => {});
  };
  ctx.signal?.addEventListener("abort", onMcpAbort, { once: true });

  let mcpPid;
  try {
    await client.connect(transport);
    mcpPid = transport.pid;
    if (mcpPid !== undefined) {
      ctx.ownership.trackPid(mcpPid, "ipab-mcp");
      ctx.state.mcpPid = mcpPid;
    }

    // 1. Verify stdout cleanliness (no JSON-RPC parse errors on transport)
    assert.equal(
      transportErrors.length,
      0,
      `Dirty stdout or transport errors during MCP connect: ${transportErrors.map(String).join("; ")}`,
    );

    // 2. tools/list returns all 21 expected static tools
    const listed = await client.listTools(undefined, {
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    const toolNames = listed.tools.map((t) => t.name).sort();
    assert.equal(
      toolNames.length,
      21,
      `Expected 21 MCP tools, got ${toolNames.length}: ${toolNames.join(", ")}`,
    );
    assert.deepEqual(toolNames, EXPECTED_21_TOOLS);

    const callTool = (name, args = {}) =>
      client.callTool(
        { name, arguments: args },
        undefined,
        ctx.signal ? { signal: ctx.signal } : undefined,
      );

    // 3. host_status
    const hostStatusRes = await callTool("host_status");
    const hostStatus = parseToolJsonText(hostStatusRes, "host_status");
    assert.ok(
      typeof hostStatus.deviceId === "string" && hostStatus.deviceId.length > 0,
      "host_status must return a non-empty deviceId",
    );
    assert.equal(hostStatus.watchdog?.state, "healthy");
    if (typeof hostStatus.watchdog?.pid === "number") {
      ctx.ownership.trackPid(hostStatus.watchdog.pid, "ipab-kernel");
    }

    // 4. fs_ls & fs_stat
    const fsLsRes = await callTool("fs_ls", { target: "/mcp-seed" });
    const fsLsData = parseToolJsonText(fsLsRes, "fs_ls");
    const lsPaths = (fsLsData.entries?.entries ?? fsLsData.entries ?? []).map(
      (e) => e.path ?? e.name,
    );
    assert.ok(
      lsPaths.some((p) => String(p).includes("hello.txt")),
      `fs_ls should include hello.txt, got: ${JSON.stringify(fsLsData)}`,
    );

    const fsStatRes = await callTool("fs_stat", {
      target: "/mcp-seed/hello.txt",
    });
    const fsStatData = parseToolJsonText(fsStatRes, "fs_stat");
    assert.equal(fsStatData.kind, "file");

    const fsSetRes = await callTool("fs_set", {
      path: "/mcp-seed/via-mcp.txt",
      source: seedFile,
    });
    const fsSetData = parseToolJsonText(fsSetRes, "fs_set");
    assert.ok(
      typeof fsSetData.cid === "string" && fsSetData.cid.length > 0,
      "fs_set must return a non-empty cid",
    );

    const fetchedPath = path.join(ctx.workDir, "via-mcp-fetched.txt");
    const fsGetRes = await callTool("fs_get", {
      target: "/mcp-seed/via-mcp.txt",
      output: fetchedPath,
    });
    const fsGetData = parseToolJsonText(fsGetRes, "fs_get");
    assert.equal(fsGetData.cid, fsSetData.cid);

    const appListRes = await callTool("app_list");
    const appListData = parseToolJsonText(appListRes, "app_list");
    assert.ok(
      Array.isArray(appListData.apps),
      "app_list.apps must be an array",
    );

    // 5. service_list & session_list
    const svcListRes = await callTool("service_list");
    const svcListData = parseToolJsonText(svcListRes, "service_list");
    assert.ok(
      Array.isArray(svcListData.services),
      "service_list.services must be an array",
    );

    const sessListRes = await callTool("session_list");
    const sessListData = parseToolJsonText(sessListRes, "session_list");
    assert.ok(
      Array.isArray(sessListData.activities),
      "session_list.activities must be an array",
    );

    // 6. trust_inspect without --trust-root: strictly separate RPC invocation
    // from response assertions. In this isolated scenario without --trust-root,
    // hostStatus.trustUnavailable MUST be true and trust_inspect MUST return
    // isError: true with trust.unavailable / 503.
    assert.equal(
      hostStatus.trustUnavailable,
      true,
      "host_status.trustUnavailable must be true in isolated scenario without --trust-root",
    );

    const trustRes = await callTool("trust_inspect");
    assert.equal(
      trustRes.isError,
      true,
      `Expected trust_inspect without --trust-root to return isError: true, got: ${JSON.stringify(trustRes)}`,
    );
    const trustTextItems = Array.isArray(trustRes.content)
      ? trustRes.content.filter(
          (item) => item.type === "text" && typeof item.text === "string",
        )
      : [];
    assert.ok(
      trustTextItems.length > 0,
      `Expected trust_inspect error to include text content, got: ${JSON.stringify(trustRes)}`,
    );
    const trustErrText = trustTextItems
      .map((item) => item.text)
      .join("\n")
      .trim();
    assert.ok(
      trustErrText.length > 0,
      "Expected trust_inspect error text to be non-empty",
    );
    assert.match(
      trustErrText,
      /trust\.unavailable|503/i,
      `Expected trust_inspect error to cite trust.unavailable or 503, got: ${trustErrText}`,
    );

    // Server must still be alive and responsive after trust_inspect error
    const followUpStatus = parseToolJsonText(
      await callTool("host_status"),
      "host_status (post-error)",
    );
    assert.equal(followUpStatus.deviceId, hostStatus.deviceId);

    // Still zero dirty-stdout / transport errors
    assert.equal(
      transportErrors.length,
      0,
      `Transport errors occurred during MCP session: ${transportErrors.map(String).join("; ")}`,
    );
  } finally {
    ctx.signal?.removeEventListener("abort", onMcpAbort);
    await client.close().catch(() => {});
  }

  // 7. After client closes, `ipab mcp` child process must exit cleanly with zero residual
  ctx.signal?.throwIfAborted();
  if (mcpPid !== undefined) {
    const exited = await waitForExit(mcpPid, 5_000);
    assert.equal(
      exited,
      true,
      `ipab mcp process (pid=${mcpPid}) failed to exit cleanly after client close`,
    );
    ctx.state.mcpExitedCleanly = true;
  }

  // 8. Closing stdin (EOF) directly without SIGTERM must cause `ipab mcp` to exit cleanly with code 0
  ctx.signal?.throwIfAborted();
  const eofChild = spawn(
    process.execPath,
    [ctx.cliBinPath, "--state-dir", ctx.stateDir, "mcp"],
    {
      cwd: ctx.workDir,
      env: ctx.env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  if (eofChild.pid !== undefined) {
    ctx.ownership.trackPid(eofChild.pid, "ipab-mcp-eof");
  }
  const onEofAbort = () => {
    if (eofChild.exitCode === null && eofChild.signalCode === null) {
      eofChild.kill("SIGTERM");
    }
  };
  ctx.signal?.addEventListener("abort", onEofAbort, { once: true });
  try {
    const initMsg = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "eof-probe", version: "0.1.0" },
      },
    })}\n`;
    const gotInitResponse = new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(
        () => {
          reject(
            new Error(
              "Timed out waiting for initialize response from ipab mcp",
            ),
          );
        },
        process.platform === "win32" ? 15_000 : 5_000,
      );
      eofChild.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\n")) {
          clearTimeout(timer);
          resolve(buf);
        }
      });
      eofChild.once("exit", (code, sig) => {
        clearTimeout(timer);
        reject(
          new Error(
            `ipab mcp exited before initialize response (code=${String(code)}, signal=${String(sig)})`,
          ),
        );
      });
    });
    eofChild.stdin.write(initMsg);
    await gotInitResponse;

    const eofExitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            "ipab mcp did not exit within 3000ms after stdin EOF (without SIGTERM)",
          ),
        );
      }, 3_000);
      eofChild.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    eofChild.stdin.end();
    const { code, signal } = await eofExitPromise;
    assert.equal(
      signal,
      null,
      `Expected ipab mcp to exit cleanly on stdin EOF, got signal=${String(signal)}`,
    );
    assert.equal(
      code,
      0,
      `Expected ipab mcp exit code 0 on stdin EOF, got ${String(code)}`,
    );
  } finally {
    ctx.signal?.removeEventListener("abort", onEofAbort);
    if (eofChild.exitCode === null && eofChild.signalCode === null) {
      eofChild.kill("SIGTERM");
    }
  }
}
