import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { nodeError } from "./authoring.js";
import { HostError, object } from "./errors.js";
import { protectedPath, secureNew } from "./identity.js";
import { renderDaemonUiHtml, type DaemonStatusSnapshot } from "./daemon-ui.js";
import {
  privateDirectory,
  readPrivate,
  withPrivateLock,
  writePrivate,
} from "./swarm-files.js";

interface Endpoint {
  pid: number;
  port: number;
  token: string;
}

export interface DaemonEndpointInfo {
  pid: number;
  port: number;
  url: string;
  stateDir: string;
}

export interface ServeDaemonOptions {
  port?: number;
  status?: () => DaemonStatusSnapshot;
  onListen?: (info: { port: number; url: string }) => void;
}

function allowedLoopbackHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const normalized = host.toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`
  );
}

function allowedLoopbackOrigin(
  origin: string | undefined,
  port: number,
): boolean {
  if (origin === undefined) return true;
  const normalized = origin.toLowerCase();
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}`
  );
}

export async function daemonEndpoint(
  stateDir: string,
): Promise<DaemonEndpointInfo | null> {
  let raw: unknown;
  try {
    raw = await readPrivate<unknown>(
      join(stateDir, "swarm-daemon"),
      "endpoint.json",
    );
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return null;
    throw cause;
  }
  if (raw === undefined) return null;
  const endpoint = object(raw, "daemon endpoint");
  if (
    !Number.isSafeInteger(endpoint.pid) ||
    Number(endpoint.pid) < 1 ||
    !Number.isSafeInteger(endpoint.port) ||
    Number(endpoint.port) < 1 ||
    Number(endpoint.port) > 65535 ||
    typeof endpoint.token !== "string" ||
    !/^[a-f0-9]{64}$/.test(endpoint.token)
  )
    throw new HostError(
      "Invalid daemon endpoint; inspect the protected swarm-daemon/endpoint.json before retrying.",
    );
  const resolvedDir = resolve(stateDir);
  const pid = Number(endpoint.pid);
  const port = Number(endpoint.port);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { authorization: `Bearer ${endpoint.token}` },
      signal: AbortSignal.timeout(750),
      redirect: "error",
    });
    if (!response.ok) return null;
    if (
      (await response.text()) !==
      JSON.stringify({
        pid,
        stateDir: resolvedDir,
      })
    )
      return null;
    return {
      pid,
      port,
      url: `http://127.0.0.1:${port}/`,
      stateDir: resolvedDir,
    };
  } catch (cause) {
    if (
      cause instanceof TypeError ||
      (cause instanceof Error &&
        ["TimeoutError", "AbortError"].includes(cause.name))
    )
      return null;
    throw cause;
  }
}

export async function daemonResponsive(stateDir: string): Promise<boolean> {
  return (await daemonEndpoint(stateDir)) !== null;
}

export function openLoopbackUrl(url: string): void {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url))
    throw new HostError("Refusing to open a non-loopback daemon status URL.");
  const [command, args]: [string, string[]] =
    process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, {
    detached: true,
    windowsHide: true,
    shell: false,
    stdio: "ignore",
  });
  child.unref();
}

// Called only after acquiring the daemon's lifetime lock, before network work.
export async function serveDaemon(
  stateDir: string,
  options: ServeDaemonOptions = {},
): Promise<() => Promise<void>> {
  const requestedPort = options.port ?? 0;
  if (
    !Number.isSafeInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  )
    throw new HostError("Daemon UI port must be an integer from 0 to 65535.");
  const directory = await privateDirectory(stateDir, "swarm-daemon");
  const token = randomBytes(32).toString("hex");
  const resolvedDir = resolve(stateDir);
  const startedAt = new Date().toISOString();
  let boundPort = 0;

  const defaultSnapshot = (): DaemonStatusSnapshot => ({
    v: 1,
    pid: process.pid,
    stateDir: resolvedDir,
    startedAt,
    updatedAt: new Date().toISOString(),
    uiUrl: `http://127.0.0.1:${boundPort}/`,
    listen: "lan",
    syncInterval: 60,
    swarms: [],
    logs: [],
  });

  const server = createServer((request, response) => {
    const pathname = (request.url ?? "").split("?", 1)[0];
    if (pathname === "/health") {
      if (
        request.method !== "GET" ||
        request.url !== "/health" ||
        request.headers.authorization !== `Bearer ${token}`
      ) {
        response.writeHead(403).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.setHeader("cache-control", "no-store");
      response.end(
        JSON.stringify({
          pid: process.pid,
          stateDir: resolvedDir,
        }),
      );
      return;
    }

    if (pathname === "/" || pathname === "/api/status") {
      if (
        !allowedLoopbackHost(request.headers.host, boundPort) ||
        !allowedLoopbackOrigin(request.headers.origin, boundPort)
      ) {
        response
          .writeHead(403, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end("Forbidden: invalid Host or Origin header.");
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        response
          .writeHead(405, {
            allow: "GET, HEAD",
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          })
          .end("Method Not Allowed: daemon status UI is read-only.");
        return;
      }
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("referrer-policy", "no-referrer");
      response.setHeader("x-frame-options", "DENY");
      if (pathname === "/") {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.setHeader(
          "content-security-policy",
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        );
        const body = renderDaemonUiHtml();
        response.writeHead(200);
        response.end(request.method === "HEAD" ? undefined : body);
        return;
      }
      response.setHeader("content-type", "application/json; charset=utf-8");
      const snapshot = options.status ? options.status() : defaultSnapshot();
      const payload = JSON.stringify(snapshot).split(token).join("[redacted]");
      response.writeHead(200);
      response.end(request.method === "HEAD" ? undefined : payload);
      return;
    }

    response.writeHead(403).end();
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 32;
  const close = () =>
    new Promise<void>((accept, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else accept();
      });
      server.closeAllConnections();
    });
  try {
    await new Promise<void>((accept, reject) => {
      server.once("error", (cause) => {
        if (requestedPort !== 0 && nodeError(cause, "EADDRINUSE")) {
          reject(
            new HostError(
              `Daemon UI port ${requestedPort} on 127.0.0.1 is already in use; change daemon.uiPort / IPAB_DAEMON_UI_PORT or set it to 0 for automatic selection.`,
            ),
          );
          return;
        }
        reject(cause);
      });
      server.listen(requestedPort, "127.0.0.1", () => {
        server.removeAllListeners("error");
        accept();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new HostError(
        "Daemon did not bind its loopback readiness endpoint.",
      );
    boundPort = address.port;
    const endpoint: Endpoint = {
      pid: process.pid,
      port: boundPort,
      token,
    };
    await writePrivate(directory, "endpoint.json", endpoint);
    options.onListen?.({
      port: boundPort,
      url: `http://127.0.0.1:${boundPort}/`,
    });
  } catch (cause) {
    if (server.listening) await close();
    throw cause;
  }
  return async () => {
    try {
      await unlink(join(directory, "endpoint.json"));
    } finally {
      await close();
    }
  };
}

export async function ensureDaemon(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  diagnostic?: (text: string) => void,
): Promise<void> {
  if (await daemonResponsive(stateDir)) return;
  const directory = await privateDirectory(stateDir, "swarm-daemon");
  const launch = await privateDirectory(directory, "launch");
  await withPrivateLock(launch, async () => {
    if (await daemonResponsive(stateDir)) return;
    const logfile = join(directory, "daemon.log");
    let log;
    let created = false;
    try {
      log = await open(logfile, "ax", 0o600);
      created = true;
    } catch (cause) {
      if (!nodeError(cause, "EEXIST")) throw cause;
      await protectedPath(logfile);
      log = await open(logfile, "a");
    }
    try {
      if (created) await secureNew(logfile);
    } catch (cause) {
      await log.close();
      throw cause;
    }
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/main.js", import.meta.url)),
        "--state-dir",
        resolve(stateDir),
        "daemon",
      ],
      {
        env,
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        detached: true,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", log.fd, log.fd],
      },
    );
    child.unref();
    let failure: Error | undefined;
    const onError = (error: Error) => {
      failure = error;
    };
    const onExit = (code: number | null) => {
      failure = new HostError(
        `Daemon exited before readiness (exit ${code ?? "signal"}).`,
      );
    };
    child.once("error", onError);
    child.once("exit", onExit);
    try {
      const deadline = Date.now() + 15_000;
      do {
        const live = await daemonEndpoint(stateDir);
        if (live) {
          diagnostic?.(
            `IPAB daemon is running in the background. UI: ${live.url} Log: ${logfile}`,
          );
          return;
        }
        if (failure) throw failure;
        await delay(100);
      } while (Date.now() < deadline);
      throw new HostError("Timed out waiting for daemon readiness.");
    } catch (cause) {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        child.kill();
      throw new HostError(
        `Could not start background IPAB daemon. Inspect ${logfile}. ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    } finally {
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      await log.close();
    }
  });
}
