import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
} from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execIpab, parseJsonStdout } from "../harness/env-isolation.mjs";
import { startHostRun, stopHostRun } from "../harness/host-lifecycle.mjs";
import { isPidAlive } from "../harness/process-ownership.mjs";

const TRUSTED_SERVICE_ID = "svc-mcp-persist";

function generateEd25519Identity() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const publicJwk = { kty: "OKP", crv: "Ed25519", x: jwk.x };
  const canonical = JSON.stringify({
    crv: "Ed25519",
    kty: "OKP",
    x: publicJwk.x,
  });
  const keyId = createHash("sha256").update(canonical).digest("base64url");
  return { publicJwk, privateKey, keyId };
}

function signJws(signer, typ, payload) {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: "EdDSA", kid: signer.keyId, typ }),
    "utf8",
  ).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
  const sigB64 = cryptoSign(null, signingInput, signer.privateKey).toString(
    "base64url",
  );
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

function signRoster(root, generation, epoch, members) {
  const sorted = [...members].sort((a, b) =>
    a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0,
  );
  return signJws(root, "ipab-roster-v1+jws", {
    root: root.keyId,
    generation,
    epoch,
    members: sorted,
  });
}

function signApprove(
  issuer,
  rootKeyId,
  epoch,
  appCid,
  deviceId,
  counter,
  barrier,
) {
  return signJws(issuer, "ipab-decision-v1+jws", {
    root: rootKeyId,
    epoch,
    appCid,
    deviceId,
    action: "approve",
    counter,
    barrier,
  });
}

function execIpabInStateDir(ctx, stateDir, args, opts = {}) {
  return execIpab(["--state-dir", stateDir, ...args], {
    cwd: ctx.workDir,
    env: { ...ctx.env, IPAB_STATE_DIR: stateDir },
    cliBinPath: ctx.cliBinPath,
    trackChild: (child, label) => ctx.ownership.trackChild(child, label),
    signal: ctx.signal,
    ...opts,
  });
}

async function readHostLock(stateDir) {
  const raw = await readFile(path.join(stateDir, "l1-host.lock"), "utf8");
  return JSON.parse(raw);
}

async function snapshotDirectoryFiles(rootDir) {
  const entries = [];
  async function walk(currentDir) {
    const items = await readdir(currentDir, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const fullPath = path.join(currentDir, item.name);
      const relPath = path.relative(rootDir, fullPath).replaceAll("\\", "/");
      if (item.isDirectory()) {
        entries.push({ path: relPath, kind: "dir" });
        await walk(fullPath);
      } else {
        const info = await stat(fullPath);
        const bytes = await readFile(fullPath);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        entries.push({ path: relPath, kind: "file", size: info.size, sha256 });
      }
    }
  }
  await walk(rootDir);
  return entries;
}

async function readLaunchLogPids(launchLogPath) {
  try {
    const raw = await readFile(launchLogPath, "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

async function createPersistEchoAppBundle(workDir, launchLogPath) {
  const appDir = path.join(workDir, "persist-echo-app");
  await mkdir(appDir, { recursive: true });
  await writeFile(
    path.join(appDir, ".bundle.yaml"),
    [
      "title: Persist Echo App",
      "description: Executable echo app recording startup PIDs and returning process.pid in responses.",
      "entry: index.mjs",
      "type: type.yaml",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(appDir, "type.yaml"),
    "contentType: text/javascript\n",
    "utf8",
  );
  const indexSource = `import { appendFileSync } from "node:fs";
import readline from "node:readline";

const LAUNCH_LOG_PATH = ${JSON.stringify(launchLogPath)};
appendFileSync(LAUNCH_LOG_PATH, \`\${process.pid}\\n\`, "utf8");

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.kind === "request") {
    const text = Buffer.from(msg.payload.data, "base64url").toString("utf8");
    const reply = Buffer.from(\`echo:\${process.pid}:\${text}\`, "utf8").toString("base64url");
    process.stdout.write(
      \`\${JSON.stringify({ kind: "response", id: msg.id, payload: { data: reply } })}\\n\`,
    );
  } else if (msg.kind === "notify") {
    const text = Buffer.from(msg.payload.data, "base64url").toString("utf8");
    process.stderr.write(\`notify:\${text}\\n\`);
  } else if (msg.kind === "stop") {
    process.stderr.write("graceful-stop\\n");
    process.exit(0);
  }
});
`;
  await writeFile(path.join(appDir, "index.mjs"), indexSource, "utf8");
  return appDir;
}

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
  // 0. Offline MCP startup (STAB-06 / STAB-30): `ipab mcp` without a running Host must
  // complete initialize and static tools/list (21 tools), return structured HOST_NOT_RUNNING
  // on routed tool calls without auto-starting L1Host, and exit cleanly on transport close.
  const coldTransportErrors = [];
  ctx.signal?.throwIfAborted();
  const coldTransport = new StdioClientTransport({
    command: process.execPath,
    args: [ctx.cliBinPath, "--state-dir", ctx.stateDir, "mcp"],
    cwd: ctx.workDir,
    env: ctx.env,
    stderr: "pipe",
  });
  coldTransport.onerror = (err) => {
    coldTransportErrors.push(err);
  };
  const coldClient = new Client({
    name: "ipab-scenario-cold-mcp-client",
    version: "0.1.0",
  });
  const onColdAbort = () => {
    void coldClient.close().catch(() => {});
    void coldTransport.close().catch(() => {});
  };
  ctx.signal?.addEventListener("abort", onColdAbort, { once: true });
  let coldMcpPid;
  try {
    await coldClient.connect(coldTransport);
    coldMcpPid = coldTransport.pid;
    if (coldMcpPid !== undefined) {
      ctx.ownership.trackPid(coldMcpPid, "ipab-mcp-cold");
    }
    assert.equal(
      coldTransportErrors.length,
      0,
      `Dirty stdout or transport errors during offline MCP connect: ${coldTransportErrors.map(String).join("; ")}`,
    );
    const coldListed = await coldClient.listTools(undefined, {
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    const coldToolNames = coldListed.tools.map((t) => t.name).sort();
    assert.deepEqual(
      coldToolNames,
      EXPECTED_21_TOOLS,
      `Expected 21 static tools while offline, got: ${coldToolNames.join(", ")}`,
    );
    const coldCallRes = await coldClient.callTool(
      { name: "host_status", arguments: {} },
      undefined,
      ctx.signal ? { signal: ctx.signal } : undefined,
    );
    assert.equal(
      coldCallRes.isError,
      true,
      `Expected offline host_status tool call to return isError=true, got: ${JSON.stringify(coldCallRes)}`,
    );
    const coldErrText =
      coldCallRes.content?.find((item) => item.type === "text")?.text ?? "";
    assert.match(
      coldErrText,
      /HOST_NOT_RUNNING|not running/i,
      `Expected HOST_NOT_RUNNING in offline tool error, got: ${coldErrText}`,
    );
  } finally {
    ctx.signal?.removeEventListener("abort", onColdAbort);
    await coldClient.close().catch(() => {});
    await coldTransport.close().catch(() => {});
  }
  if (coldMcpPid !== undefined) {
    const coldExited = await waitForExit(coldMcpPid, 5_000);
    assert.equal(
      coldExited,
      true,
      `Offline MCP child process (pid=${coldMcpPid}) did not exit cleanly after EOF`,
    );
  }
  const coldHostStatus = await ctx.execIpab(["host", "status", "--json"]);
  assert.notEqual(
    coldHostStatus.exitCode,
    0,
    "Offline ipab mcp must not auto-start L1Host",
  );

  // 0b. Explicitly start the local L1 Host for the duration of the MCP scenario.
  const { child: hostChild, startedStatus } = await startHostRun(ctx);
  try {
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
        typeof hostStatus.deviceId === "string" &&
          hostStatus.deviceId.length > 0,
        "host_status must return a non-empty deviceId",
      );
      assert.equal(hostStatus.deviceId, startedStatus.deviceId);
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

    // 7b. Dual concurrent MCP stdio clients sharing the same running Host without lock contention
    ctx.signal?.throwIfAborted();
    const transportA = new StdioClientTransport({
      command: process.execPath,
      args: [ctx.cliBinPath, "--state-dir", ctx.stateDir, "mcp"],
      cwd: ctx.workDir,
      env: ctx.env,
      stderr: "pipe",
    });
    const transportB = new StdioClientTransport({
      command: process.execPath,
      args: [ctx.cliBinPath, "--state-dir", ctx.stateDir, "mcp"],
      cwd: ctx.workDir,
      env: ctx.env,
      stderr: "pipe",
    });
    const clientA = new Client({ name: "ipab-dual-a", version: "0.1.0" });
    const clientB = new Client({ name: "ipab-dual-b", version: "0.1.0" });
    const onDualAbort = () => {
      void clientA.close().catch(() => {});
      void clientB.close().catch(() => {});
      void transportA.close().catch(() => {});
      void transportB.close().catch(() => {});
    };
    ctx.signal?.addEventListener("abort", onDualAbort, { once: true });
    let pidA;
    let pidB;
    try {
      await Promise.all([
        clientA.connect(transportA),
        clientB.connect(transportB),
      ]);
      pidA = transportA.pid;
      pidB = transportB.pid;
      if (pidA !== undefined) ctx.ownership.trackPid(pidA, "ipab-mcp-dual-a");
      if (pidB !== undefined) ctx.ownership.trackPid(pidB, "ipab-mcp-dual-b");

      const callOpts = ctx.signal ? { signal: ctx.signal } : undefined;
      const [statusARes, statusBRes, lsARes, statBRes] = await Promise.all([
        clientA.callTool(
          { name: "host_status", arguments: {} },
          undefined,
          callOpts,
        ),
        clientB.callTool(
          { name: "host_status", arguments: {} },
          undefined,
          callOpts,
        ),
        clientA.callTool(
          { name: "fs_ls", arguments: { target: "/mcp-seed" } },
          undefined,
          callOpts,
        ),
        clientB.callTool(
          { name: "fs_stat", arguments: { target: "/mcp-seed/hello.txt" } },
          undefined,
          callOpts,
        ),
      ]);
      const statusA = parseToolJsonText(statusARes, "dual A host_status");
      const statusB = parseToolJsonText(statusBRes, "dual B host_status");
      assert.equal(statusA.deviceId, startedStatus.deviceId);
      assert.equal(statusB.deviceId, startedStatus.deviceId);
      parseToolJsonText(lsARes, "dual A fs_ls");
      const statB = parseToolJsonText(statBRes, "dual B fs_stat");
      assert.equal(statB.kind, "file");

      const primaryLockBefore = await readHostLock(ctx.stateDir);
      assert.equal(primaryLockBefore.pid, hostChild.pid);

      // Closing clientA must leave clientB and the shared Host healthy (same Host PID & workbenchRunId)
      await clientA.close();
      if (pidA !== undefined) {
        assert.equal(
          await waitForExit(pidA, 5_000),
          true,
          `Dual MCP client A (pid=${pidA}) failed to exit cleanly`,
        );
      }
      assert.equal(
        isPidAlive(hostChild.pid),
        true,
        `Primary Host PID ${String(hostChild.pid)} must remain alive after closing MCP client A`,
      );
      const primaryLockAfter = await readHostLock(ctx.stateDir);
      assert.equal(primaryLockAfter.pid, hostChild.pid);
      assert.equal(
        primaryLockAfter.workbenchRunId,
        primaryLockBefore.workbenchRunId,
      );
      const afterAClose = parseToolJsonText(
        await clientB.callTool(
          { name: "host_status", arguments: {} },
          undefined,
          callOpts,
        ),
        "dual B host_status after A close",
      );
      assert.equal(afterAClose.deviceId, startedStatus.deviceId);
      assert.equal(afterAClose.watchdog?.pid, startedStatus.watchdog?.pid);
      const cliStatusAfterClose = await ctx.execIpab([
        "host",
        "status",
        "--json",
      ]);
      assert.equal(cliStatusAfterClose.exitCode, 0);
      const cliStatusJson = parseJsonStdout(
        cliStatusAfterClose,
        "CLI host status after A close",
      );
      assert.equal(cliStatusJson.deviceId, startedStatus.deviceId);
      assert.equal(cliStatusJson.watchdog?.pid, startedStatus.watchdog?.pid);
    } finally {
      ctx.signal?.removeEventListener("abort", onDualAbort);
      await clientA.close().catch(() => {});
      await clientB.close().catch(() => {});
    }
    if (pidB !== undefined) {
      assert.equal(
        await waitForExit(pidB, 5_000),
        true,
        `Dual MCP client B (pid=${pidB}) failed to exit cleanly`,
      );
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
      ctx.ownership.trackChild(eofChild, "ipab-mcp-eof");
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

    // Capture pre-stop online evidence on primary stateDir before stopping Host
    const preStopStatRes = await ctx.execIpab([
      "fs",
      "stat",
      "/mcp-seed/hello.txt",
      "--json",
    ]);
    assert.equal(
      preStopStatRes.exitCode,
      0,
      `Pre-stop fs stat /mcp-seed/hello.txt failed: ${preStopStatRes.stderr || preStopStatRes.stdout}`,
    );
    const preStopSeedStat = parseJsonStdout(
      preStopStatRes,
      "pre-stop mcp seed stat",
    );
    assert.equal(preStopSeedStat.kind, "file");

    ctx.state.preStopObservation = {
      seedStatExitCode: preStopStatRes.exitCode,
      seedStat: preStopSeedStat,
      trustedContinuity: null,
      stoppedEnabledServiceColdZeroWrite: null,
    };
  } finally {
    await stopHostRun(ctx, hostChild);
  }

  // 9. Trusted Host continuity & stopped-dir enabled-service cold-command zero-write/zero-reconciliation
  const trustedStateDir = path.join(ctx.workDir, "trusted-state");
  const launchLogPath = path.join(ctx.workDir, "persist-echo-launches.log");
  const echoAppDir = await createPersistEchoAppBundle(
    ctx.workDir,
    launchLogPath,
  );
  const root = generateEd25519Identity();
  const deviceKey = generateEd25519Identity();
  const rootPath = path.join(ctx.workDir, "trusted-root.jwk.json");
  await writeFile(rootPath, JSON.stringify(root.publicJwk), "utf8");
  await chmod(rootPath, 0o400);

  const { child: trustedHostChild, startedStatus: trustedStarted } =
    await startHostRun(ctx, ["--trust-root", rootPath, "--init-trust"], {
      stateDir: trustedStateDir,
      label: "ipab-host-run-trusted",
    });
  const trustedHostPid = trustedHostChild.pid;
  const trustedKernelPid = trustedStarted?.watchdog?.pid ?? null;
  let trustedHostStopped = false;
  try {
    assert.equal(
      trustedStarted.watchdog?.state,
      "healthy",
      `unexpected trustedStarted: ${JSON.stringify(trustedStarted)}`,
    );
    assert.equal(trustedStarted.trustUnavailable, false);
    assert.ok(typeof trustedHostPid === "number" && trustedHostPid > 0);
    assert.ok(typeof trustedKernelPid === "number" && trustedKernelPid > 0);

    const trustedLockBefore = await readHostLock(trustedStateDir);
    assert.equal(trustedLockBefore.pid, trustedHostPid);

    // Import persist-echo-app, install roster, approve app
    const importRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "bundle",
      "import",
      echoAppDir,
      "--json",
    ]);
    assert.equal(
      importRes.exitCode,
      0,
      `trusted bundle import failed: ${importRes.stderr || importRes.stdout}`,
    );
    const echoCid = parseJsonStdout(importRes, "trusted bundle import").cid;

    const rosterPath = path.join(ctx.workDir, "trusted-roster.jws");
    await writeFile(
      rosterPath,
      signRoster(root, "1", "1", [
        { deviceId: trustedStarted.deviceId, key: deviceKey.publicJwk },
      ]),
      "utf8",
    );
    const installRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "trust",
      "install",
      rosterPath,
      "--json",
    ]);
    assert.equal(
      installRes.exitCode,
      0,
      `trusted roster install failed: ${installRes.stderr || installRes.stdout}`,
    );

    const evalBeforeRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "trust",
      "evaluate",
      echoCid,
      "--json",
    ]);
    assert.equal(evalBeforeRes.exitCode, 0);
    const evalBefore = parseJsonStdout(
      evalBeforeRes,
      "trusted evaluate before",
    );

    const approvePath = path.join(ctx.workDir, "trusted-approve.jws");
    await writeFile(
      approvePath,
      signApprove(
        deviceKey,
        root.keyId,
        "1",
        echoCid,
        null,
        "1",
        evalBefore.barrier,
      ),
      "utf8",
    );
    const applyRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "trust",
      "apply",
      approvePath,
      "--json",
    ]);
    assert.equal(
      applyRes.exitCode,
      0,
      `trusted approve apply failed: ${applyRes.stderr || applyRes.stdout}`,
    );

    // Register, authorize, enable, and start resident service
    const regRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "service",
      "register",
      TRUSTED_SERVICE_ID,
      echoCid,
      "--restart-policy",
      "on-failure",
      "--json",
    ]);
    assert.equal(regRes.exitCode, 0, regRes.stderr || regRes.stdout);
    const authRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "service",
      "authorize",
      TRUSTED_SERVICE_ID,
      "--json",
    ]);
    assert.equal(authRes.exitCode, 0, authRes.stderr || authRes.stdout);
    const enableRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "service",
      "enable",
      TRUSTED_SERVICE_ID,
      "--json",
    ]);
    assert.equal(enableRes.exitCode, 0, enableRes.stderr || enableRes.stdout);
    const startSvcRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "service",
      "start",
      TRUSTED_SERVICE_ID,
      "--json",
    ]);
    assert.equal(
      startSvcRes.exitCode,
      0,
      startSvcRes.stderr || startSvcRes.stdout,
    );

    const initialSvcRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "service",
      "inspect",
      TRUSTED_SERVICE_ID,
      "--json",
    ]);
    assert.equal(initialSvcRes.exitCode, 0);
    const initialSvc = parseJsonStdout(
      initialSvcRes,
      "initial service inspect",
    );
    assert.equal(initialSvc.service.enabled, true);
    assert.equal(initialSvc.runtime.status, "running");
    assert.ok(
      initialSvc.activeRun !== null,
      "Expected activeRun for running service",
    );

    // Seed document & open interactive session, verify echo with session process PID
    const docPath = path.join(ctx.workDir, "trusted-persist.md");
    await writeFile(docPath, "# Persist Session Doc\n", "utf8");
    const setDocRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "fs",
      "set",
      "/docs/persist.md",
      docPath,
      "--json",
    ]);
    assert.equal(setDocRes.exitCode, 0, setDocRes.stderr || setDocRes.stdout);

    const openRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "open",
      "/docs/persist.md",
      "--app",
      echoCid,
      "--participant",
      "alice",
      "--lease-ttl-ms",
      "60000",
      "--no-browser",
      "--json",
    ]);
    assert.equal(openRes.exitCode, 0, openRes.stderr || openRes.stdout);
    const opened = parseJsonStdout(openRes, "trusted open session");
    const activityId = opened.activityId;
    assert.ok(typeof activityId === "string" && activityId.length > 0);

    const reqBeforeRes = await execIpabInStateDir(ctx, trustedStateDir, [
      "session",
      "request",
      activityId,
      "before-close-a",
      "--json",
    ]);
    assert.equal(
      reqBeforeRes.exitCode,
      0,
      reqBeforeRes.stderr || reqBeforeRes.stdout,
    );
    const reqBefore = parseJsonStdout(
      reqBeforeRes,
      "session request before close A",
    );
    const beforeMatch = /^echo:(\d+):before-close-a$/.exec(reqBefore.text);
    assert.ok(
      beforeMatch,
      `Expected echo:<pid>:before-close-a, got: ${String(reqBefore.text)}`,
    );
    const sessionProcessPid = beforeMatch[1];

    const launchesBeforeCloseA = await readLaunchLogPids(launchLogPath);
    assert.equal(
      launchesBeforeCloseA.length,
      2,
      `Expected exactly 2 app launches (1 service + 1 session) before dual MCP, got: ${JSON.stringify(launchesBeforeCloseA)}`,
    );

    // Connect dual MCP clients A and B against trustedStateDir
    const trustedTransportA = new StdioClientTransport({
      command: process.execPath,
      args: [ctx.cliBinPath, "--state-dir", trustedStateDir, "mcp"],
      cwd: ctx.workDir,
      env: { ...ctx.env, IPAB_STATE_DIR: trustedStateDir },
      stderr: "pipe",
    });
    const trustedTransportB = new StdioClientTransport({
      command: process.execPath,
      args: [ctx.cliBinPath, "--state-dir", trustedStateDir, "mcp"],
      cwd: ctx.workDir,
      env: { ...ctx.env, IPAB_STATE_DIR: trustedStateDir },
      stderr: "pipe",
    });
    const trustedClientA = new Client(
      { name: "trusted-dual-a", version: "0.1.0" },
      { capabilities: {} },
    );
    const trustedClientB = new Client(
      { name: "trusted-dual-b", version: "0.1.0" },
      { capabilities: {} },
    );
    let trustedPidA;
    let trustedPidB;
    const onTrustedDualAbort = () => {
      void trustedClientA.close().catch(() => {});
      void trustedClientB.close().catch(() => {});
    };
    ctx.signal?.addEventListener("abort", onTrustedDualAbort, { once: true });
    try {
      await Promise.all([
        trustedClientA.connect(trustedTransportA),
        trustedClientB.connect(trustedTransportB),
      ]);
      trustedPidA = trustedTransportA.pid;
      trustedPidB = trustedTransportB.pid;
      if (trustedPidA !== undefined) {
        ctx.ownership.trackPid(trustedPidA, "ipab-mcp-trusted-a");
      }
      if (trustedPidB !== undefined) {
        ctx.ownership.trackPid(trustedPidB, "ipab-mcp-trusted-b");
      }

      const callOpts = ctx.signal ? { signal: ctx.signal } : undefined;
      await Promise.all([
        trustedClientA.callTool(
          { name: "host_status", arguments: {} },
          undefined,
          callOpts,
        ),
        trustedClientB.callTool(
          { name: "host_status", arguments: {} },
          undefined,
          callOpts,
        ),
      ]);

      // Close client A and wait for exit
      await trustedClientA.close();
      if (trustedPidA !== undefined) {
        assert.equal(
          await waitForExit(trustedPidA, 5_000),
          true,
          `Trusted MCP client A (pid=${trustedPidA}) failed to exit cleanly`,
        );
      }

      // Verify via client B: same Host, existing session alive, original service instance running
      const bHostStatus = parseToolJsonText(
        await trustedClientB.callTool(
          { name: "host_status", arguments: {} },
          undefined,
          callOpts,
        ),
        "trusted B host_status after A close",
      );
      assert.equal(bHostStatus.deviceId, trustedStarted.deviceId);
      assert.equal(bHostStatus.watchdog?.pid, trustedKernelPid);

      const bSessionInspect = parseToolJsonText(
        await trustedClientB.callTool(
          { name: "session_inspect", arguments: { activityId } },
          undefined,
          callOpts,
        ),
        "trusted B session_inspect after A close",
      );
      assert.equal(bSessionInspect.activity?.activityId, activityId);
      assert.ok(
        bSessionInspect.activeRun,
        "trusted B session_inspect must have an activeRun",
      );

      const bServiceInspect = parseToolJsonText(
        await trustedClientB.callTool(
          {
            name: "service_inspect",
            arguments: { serviceId: TRUSTED_SERVICE_ID },
          },
          undefined,
          callOpts,
        ),
        "trusted B service_inspect after A close",
      );
      assert.equal(bServiceInspect.runtime.status, "running");
      assert.deepEqual(bServiceInspect.activeRun, initialSvc.activeRun);

      // Verify via independent CLI: same Host PID & lock, existing session responds with SAME process.pid, original service activeRun unchanged
      assert.equal(
        isPidAlive(trustedHostPid),
        true,
        `Trusted Host PID ${String(trustedHostPid)} must remain alive after closing MCP client A`,
      );
      const trustedLockAfter = await readHostLock(trustedStateDir);
      assert.equal(trustedLockAfter.pid, trustedHostPid);
      assert.equal(
        trustedLockAfter.workbenchRunId,
        trustedLockBefore.workbenchRunId,
      );

      const cliHostStatusRes = await execIpabInStateDir(ctx, trustedStateDir, [
        "host",
        "status",
        "--json",
      ]);
      assert.equal(cliHostStatusRes.exitCode, 0);
      const cliHostStatus = parseJsonStdout(
        cliHostStatusRes,
        "trusted CLI host status after A close",
      );
      assert.equal(cliHostStatus.deviceId, trustedStarted.deviceId);
      assert.equal(cliHostStatus.watchdog?.pid, trustedKernelPid);

      const reqAfterRes = await execIpabInStateDir(ctx, trustedStateDir, [
        "session",
        "request",
        activityId,
        "after-close-a",
        "--json",
      ]);
      assert.equal(
        reqAfterRes.exitCode,
        0,
        `Existing session request after closing client A failed: ${reqAfterRes.stderr || reqAfterRes.stdout}`,
      );
      const reqAfter = parseJsonStdout(
        reqAfterRes,
        "session request after close A",
      );
      assert.equal(
        reqAfter.text,
        `echo:${sessionProcessPid}:after-close-a`,
        "Existing session must continue serving from the exact same process after closing MCP client A",
      );

      const cliSvcRes = await execIpabInStateDir(ctx, trustedStateDir, [
        "service",
        "inspect",
        TRUSTED_SERVICE_ID,
        "--json",
      ]);
      assert.equal(cliSvcRes.exitCode, 0);
      const cliSvc = parseJsonStdout(
        cliSvcRes,
        "trusted CLI service inspect after A close",
      );
      assert.equal(cliSvc.runtime.status, "running");
      assert.deepEqual(cliSvc.activeRun, initialSvc.activeRun);

      const launchesAfterCloseA = await readLaunchLogPids(launchLogPath);
      assert.deepEqual(
        launchesAfterCloseA,
        launchesBeforeCloseA,
        "Closing MCP client A must not restart the resident service or session",
      );

      ctx.state.preStopObservation.trustedContinuity = {
        sameHostPid: trustedLockAfter.pid === trustedHostPid,
        sameWorkbenchRunId:
          trustedLockAfter.workbenchRunId === trustedLockBefore.workbenchRunId,
        sameKernelPid:
          bHostStatus.watchdog?.pid === trustedKernelPid &&
          cliHostStatus.watchdog?.pid === trustedKernelPid,
        sessionResponseAfterCloseA: reqAfter.text,
        serviceStillRunning:
          bServiceInspect.runtime.status === "running" &&
          cliSvc.runtime.status === "running",
        serviceActiveRunUnchanged:
          JSON.stringify(bServiceInspect.activeRun) ===
            JSON.stringify(initialSvc.activeRun) &&
          JSON.stringify(cliSvc.activeRun) ===
            JSON.stringify(initialSvc.activeRun),
        launchCountUnchanged:
          launchesAfterCloseA.length === launchesBeforeCloseA.length,
      };
    } finally {
      ctx.signal?.removeEventListener("abort", onTrustedDualAbort);
      await trustedClientA.close().catch(() => {});
      await trustedClientB.close().catch(() => {});
    }
    if (trustedPidB !== undefined) {
      assert.equal(
        await waitForExit(trustedPidB, 5_000),
        true,
        `Trusted MCP client B (pid=${trustedPidB}) failed to exit cleanly`,
      );
    }

    // Stop trusted Host cleanly while svc-mcp-persist remains ENABLED in l1-host.sqlite
    await stopHostRun(ctx, trustedHostChild, {
      stateDir: trustedStateDir,
      kernelPid: trustedKernelPid,
    });
    trustedHostStopped = true;
    assert.equal(
      isPidAlive(trustedHostPid),
      false,
      `Trusted Host PID ${String(trustedHostPid)} must exit after stopHostRun`,
    );
    assert.equal(
      isPidAlive(trustedKernelPid),
      false,
      `Trusted Kernel PID ${String(trustedKernelPid)} must exit after stopHostRun`,
    );

    // Cold-command zero-write & zero-reconciliation check on stopped trustedStateDir with enabled service
    const filesBeforeCold = await snapshotDirectoryFiles(trustedStateDir);
    const launchesBeforeCold = await readLaunchLogPids(launchLogPath);

    const coldStatus = await execIpabInStateDir(ctx, trustedStateDir, [
      "host",
      "status",
      "--json",
    ]);
    assert.notEqual(coldStatus.exitCode, 0);
    assert.match(
      `${coldStatus.stdout}\n${coldStatus.stderr}`,
      /HOST_NOT_RUNNING/,
    );

    const coldSvcList = await execIpabInStateDir(ctx, trustedStateDir, [
      "service",
      "list",
      "--json",
    ]);
    assert.notEqual(coldSvcList.exitCode, 0);
    assert.match(
      `${coldSvcList.stdout}\n${coldSvcList.stderr}`,
      /HOST_NOT_RUNNING/,
    );

    const coldMcp = await execIpabInStateDir(ctx, trustedStateDir, ["mcp"]);
    assert.equal(
      coldMcp.exitCode,
      0,
      `Expected cold ipab mcp on EOF to exit 0 (STAB-06/30), got exitCode=${coldMcp.exitCode}, stderr=${coldMcp.stderr}`,
    );
    assert.equal(coldMcp.stdout, "", "Cold ipab mcp must not write to stdout");

    const filesAfterCold = await snapshotDirectoryFiles(trustedStateDir);
    const launchesAfterCold = await readLaunchLogPids(launchLogPath);

    assert.deepEqual(
      filesAfterCold,
      filesBeforeCold,
      "Cold commands against a stopped stateDir with an enabled service must perform zero file writes",
    );
    assert.deepEqual(
      launchesAfterCold,
      launchesBeforeCold,
      "Cold commands against a stopped stateDir with an enabled service must perform zero service reconciliation",
    );

    ctx.state.preStopObservation.stoppedEnabledServiceColdZeroWrite = {
      coldHostStatusFailed: coldStatus.exitCode !== 0,
      coldServiceListFailed: coldSvcList.exitCode !== 0,
      coldMcpOfflineCleanEof: coldMcp.exitCode === 0 && coldMcp.stdout === "",
      fileCountBefore: filesBeforeCold.length,
      fileCountAfter: filesAfterCold.length,
      filesIdentical:
        JSON.stringify(filesAfterCold) === JSON.stringify(filesBeforeCold),
      launchCountBefore: launchesBeforeCold.length,
      launchCountAfter: launchesAfterCold.length,
      zeroReconciliation:
        JSON.stringify(launchesAfterCold) ===
        JSON.stringify(launchesBeforeCold),
    };
  } finally {
    if (!trustedHostStopped) {
      await stopHostRun(ctx, trustedHostChild, {
        stateDir: trustedStateDir,
        kernelPid: trustedKernelPid,
      });
    }
  }
}
