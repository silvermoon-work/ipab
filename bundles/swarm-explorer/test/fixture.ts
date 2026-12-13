import { execFile, spawn } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { swarmRootType } from "@ipab/bundle/swarm-state";

interface FixtureDaemonEndpoint {
  port: number;
  token: string;
}

async function readDaemonEndpoint(
  stateDir: string,
): Promise<FixtureDaemonEndpoint | null> {
  let raw: string;
  try {
    raw = await readFile(
      join(stateDir, "swarm-daemon", "endpoint.json"),
      "utf8",
    );
  } catch (cause) {
    if (
      cause &&
      typeof cause === "object" &&
      "code" in cause &&
      cause.code === "ENOENT"
    )
      return null;
    throw cause;
  }
  const parsed: unknown = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("port" in parsed) ||
    !("token" in parsed) ||
    typeof parsed.port !== "number" ||
    typeof parsed.token !== "string"
  )
    return null;
  return { port: parsed.port, token: parsed.token };
}

export async function explorerFixture() {
  const root = resolve(import.meta.dirname, "..");
  const work = await mkdtemp(
    join(await realpath(tmpdir()), "ipab-explorer-fixture-"),
  );
  const cli = resolve(root, "..", "..", "apps", "cli", "dist", "main.js");
  const env = {
    ...process.env,
    HOME: join(work, "home"),
    USERPROFILE: join(work, "home"),
    TASK_CONTENT_CONFIG: join(work, "store.json"),
  };
  await mkdir(env.HOME, { recursive: true });
  await writeFile(
    env.TASK_CONTENT_CONFIG,
    JSON.stringify({
      backend: "local",
      dataDir: join(work, "blocks"),
    }),
  );
  const args = ["--state-dir", join(work, "state"), "--json"];
  async function cleanup() {
    const stateDir = join(work, "state");
    const endpoint = await readDaemonEndpoint(stateDir);
    if (endpoint) {
      await fetch(
        `http://127.0.0.1:${String(endpoint.port)}/v1/daemon/shutdown`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      ).catch(() => undefined);
      const deadline = Date.now() + 10_000;
      while (await readDaemonEndpoint(stateDir)) {
        if (Date.now() >= deadline)
          throw new Error("Fixture daemon did not shut down");
        await delay(50);
      }
    }
    await rm(work, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
  async function command(values: string[]) {
    const result = await promisify(execFile)(
      process.execPath,
      [cli, ...args, ...values],
      { env },
    );
    const data: unknown = JSON.parse(result.stdout);
    if (
      !data ||
      typeof data !== "object" ||
      !("cid" in data) ||
      typeof data.cid !== "string"
    )
      throw new Error("CLI did not return a CID");
    return data.cid;
  }
  async function bundle(
    name: string,
    type: unknown,
    value: string,
    mounts: string[] = [],
  ) {
    const folder = join(work, name);
    await mkdir(folder);
    for (const [path, content] of Object.entries({
      ".bundle.yaml": JSON.stringify({
        title: name,
        entry: "entry.json",
        type: ".bundle-type.yaml",
      }),
      ".bundle-type.yaml": JSON.stringify(type),
      "entry.json": value,
    }))
      await writeFile(join(folder, path), content);
    for (const path of mounts) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await cp(join(work, "Field notes"), join(folder, path), {
        recursive: true,
      });
    }
    if (mounts.length)
      await writeFile(
        join(folder, "README.md"),
        "# Example Swarm\nAn isolated UnixFS fixture.\n",
      );
    return command([
      "bundle",
      "build",
      folder,
      "--output",
      join(work, `${name}.car`),
    ]);
  }
  let sessionId: string | undefined;
  let endpoint: FixtureDaemonEndpoint | null = null;
  let daemonProc: ReturnType<typeof spawn> | undefined;
  let daemonClosed: Promise<number | null> | undefined;
  try {
    const target = await bundle(
      "Field notes",
      { contentType: "application/json" },
      '{"note":"Isolated Explorer fixture"}',
    );
    const state = await bundle(
      "Example Swarm State",
      swarmRootType,
      JSON.stringify({
        v: 7,
        configUrl:
          "https://example.invalid/v1/0123456789abcdef/fedcba9876543210",
        templatePath: "ipab/template",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      }),
      [
        "notes/field-notes",
        "notes/readme",
        "ipab/template/web-app",
        "ipab/registry/example",
        "ipab/skills/ipab",
      ],
    );
    const app = await command([
      "bundle",
      "import",
      join(root, "dist", "app.car"),
    ]);

    const stateDir = join(work, "state");
    daemonProc = spawn(
      process.execPath,
      [cli, "--state-dir", stateDir, "daemon", "run"],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let daemonStderr = "";
    daemonProc.stderr!.on("data", (bytes: Buffer) => {
      daemonStderr += bytes.toString();
    });
    daemonClosed = new Promise<number | null>((resolve, reject) => {
      daemonProc!.once("error", reject);
      daemonProc!.once("close", resolve);
    });
    let daemonExit: number | null | undefined;
    void daemonClosed.then((code) => {
      daemonExit = code;
    });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (daemonExit !== undefined) {
        throw new Error(
          `Fixture daemon exited ${String(daemonExit)}: ${daemonStderr}`,
        );
      }
      endpoint = await readDaemonEndpoint(stateDir);
      if (endpoint) break;
      await delay(50);
    }
    if (!endpoint) {
      throw new Error(`Fixture daemon startup timeout: ${daemonStderr}`);
    }

    const baseUrl = `http://127.0.0.1:${String(endpoint.port)}`;
    const execRes = await fetch(`${baseUrl}/v1/sessions/exec`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        app,
        argv: [state, "--no-open"],
        openBrowser: false,
      }),
    });
    if (!execRes.ok) {
      throw new Error(
        `Daemon session exec failed (${String(execRes.status)}): ${await execRes.text()}`,
      );
    }
    const execBody = (await execRes.json()) as {
      session: { sessionId: string };
      browserHostPath: string | null;
    };
    sessionId = execBody.session.sessionId;
    const uiPath = execBody.browserHostPath;
    if (!uiPath) {
      throw new Error("Daemon session did not expose a browserHostPath");
    }

    const url = `${baseUrl}${uiPath}`;
    const hostPageRes = await fetch(url);
    if (!hostPageRes.ok) {
      throw new Error(
        `Browser host page failed with status ${String(hostPageRes.status)}`,
      );
    }
    const setCookie = hostPageRes.headers.get("set-cookie") ?? "";
    const cookie = setCookie.split(";")[0] ?? "";
    const rpcUrl = `${baseUrl}/ui/sessions/${encodeURIComponent(sessionId)}/rpc`;
    let rpcSeq = 1;

    async function rpc(method: string, params: Record<string, unknown>) {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          "x-ipab-ui-rpc": "1",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params }),
      });
      if (!res.ok) {
        throw new Error(`MCP RPC failed with status ${String(res.status)}`);
      }
      const data = (await res.json()) as {
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (data.error) {
        throw new Error(data.error.message ?? "MCP RPC error");
      }
      return data.result ?? {};
    }

    const activeSessionId = sessionId;
    const activeEndpoint = endpoint;
    const activeDaemon = daemonProc;
    const activeDaemonClosed = daemonClosed;
    return {
      url,
      sessionId: activeSessionId,
      state,
      target,
      callTool: (name: string, args: Record<string, unknown> = {}) =>
        rpc("tools/call", { name, arguments: args }),
      readResource: (uri: string) => rpc("resources/read", { uri }),
      closed: activeDaemonClosed,
      async close() {
        await fetch(
          `http://127.0.0.1:${String(activeEndpoint.port)}/v1/sessions/${encodeURIComponent(activeSessionId)}/close`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${activeEndpoint.token}`,
              "content-type": "application/json",
            },
            body: "{}",
          },
        ).catch(() => undefined);
        await cleanup();
        if (activeDaemon.exitCode === null && activeDaemon.signalCode === null)
          activeDaemon.kill("SIGTERM");
        await activeDaemonClosed;
      },
    };
  } catch (cause) {
    if (sessionId && endpoint) {
      await fetch(
        `http://127.0.0.1:${String(endpoint.port)}/v1/sessions/${encodeURIComponent(sessionId)}/close`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      ).catch(() => undefined);
    }
    await cleanup();
    if (
      daemonProc &&
      daemonProc.exitCode === null &&
      daemonProc.signalCode === null
    )
      daemonProc.kill("SIGTERM");
    await daemonClosed;
    throw cause;
  }
}
if (process.argv.includes("--serve")) {
  const fixture = await explorerFixture();
  console.log(
    JSON.stringify({
      url: fixture.url,
      state: fixture.state,
      target: fixture.target,
    }),
  );
  try {
    await fixture.closed;
  } finally {
    await fixture.close();
  }
}
