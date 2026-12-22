import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { createDaemonMcpHandler, DaemonMcpServer } from "../src/daemon-mcp.js";
import { serveDaemon } from "../src/daemon.js";
import { object } from "../src/errors.js";
import { State } from "../src/state.js";
import { seedTemplateSource } from "../src/template-source.js";
import { cli } from "./helpers.js";
import { projectTools, result } from "./app-authoring-helpers.js";

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = resolve(".test-work", `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function startPersistentDaemon(workRoot: string): Promise<{
  readonly stateDir: string;
  readonly service: DaemonService;
}> {
  const stateDir = join(workRoot, "state");
  const state = new State(stateDir);
  const store = new IpfsStore({
    backend: "local",
    dataDir: join(workRoot, "blocks"),
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    IPAB_NO_OPEN_BROWSER: "1",
  };
  const service = await DaemonService.create({
    stateDir,
    state,
    store,
    env,
  });
  const mcpServer = new DaemonMcpServer({
    backend: service.createMcpBackend(),
  });
  let daemonPort = 0;
  const stopDaemon = await serveDaemon(stateDir, {
    env,
    apiHandler: createDaemonApiHandler(service),
    mcpHandler: createDaemonMcpHandler(mcpServer),
    browserHostHandler: createDaemonBrowserHostHandler(
      service.sessionRegistry,
      { getPort: () => daemonPort },
    ),
    onListen: (info) => {
      daemonPort = info.port;
      service.setDaemonPort(info.port);
    },
    hasActiveWork: () =>
      service.hasActiveWork() || mcpServer.hasActiveViewports(),
  });
  cleanups.push(async () => {
    await service.sessionRegistry.shutdown({ force: true }).catch(() => {});
    await stopDaemon().catch(() => {});
    await mcpServer.close().catch(() => {});
    await service.close().catch(() => {});
    await store.close().catch(() => {});
    state.close();
  });
  return { stateDir, service };
}

async function runPnpmScript(
  cwd: string,
  script: string,
): Promise<{
  readonly stdout: string;
  readonly stderr: string;
}> {
  const runner = process.env.npm_execpath;
  if (!runner || !/pnpm(?:\.cjs|\.mjs|\.js|\.exe)?$/i.test(runner)) {
    throw new Error("Expected pnpm runner in process.env.npm_execpath.");
  }
  const native = !/\.[cm]?js$/i.test(runner);
  return execFileAsync(
    native ? runner : process.execPath,
    [...(native ? [] : [runner]), "run", script],
    { cwd, windowsHide: true },
  );
}

describe(
  "Web App template managed exec readiness (BUG-017)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "renders stock web-app seed, builds with Vite + esbuild, starts live managed exec before browser connection, serves host bridge, and closes cleanly",
      { timeout: 120_000 },
      async () => {
        const workRoot = await makeTempDir("web-template-exec");
        const { stateDir, service } = await startPersistentDaemon(workRoot);
        const webProject = join(workRoot, "web-demo");
        const nodeProject = join(workRoot, "node-demo");

        // 1. Render stock web-app template from the freshly seeded offline CAR via real CLI
        const webSeed = await seedTemplateSource("web-app");
        const renderedWeb = await cli(stateDir, [
          "template",
          "render",
          "web-app",
          "web-demo",
          "-o",
          webProject,
          "--json",
        ]);
        expect(renderedWeb.code).toBe(0);
        expect(result(renderedWeb.out).templateCid).toBe(webSeed.cid);

        const serverMainSource = await readFile(
          join(webProject, "src", "server", "main.ts"),
          "utf8",
        );
        expect(serverMainSource).toContain("openBrowser: false");
        expect(serverMainSource).toContain('"ipab.web/v1"');

        // Verify stock defaults in rendered package.json before linking isolated packages
        const pkgPath = join(webProject, "package.json");
        const pkg = object(
          JSON.parse(await readFile(pkgPath, "utf8")) as unknown,
          "package",
        );
        const workspace = object(
          JSON.parse(
            await readFile(resolve("..", "..", "package.json"), "utf8"),
          ) as unknown,
          "workspace",
        );
        const cliPkg = object(
          JSON.parse(
            await readFile(resolve("package.json"), "utf8"),
          ) as unknown,
          "cli package",
        );
        const deps = object(pkg.dependencies, "dependencies");
        const devDeps = object(pkg.devDependencies, "devDependencies");
        expect(pkg.packageManager).toBe(workspace.packageManager);
        expect(deps["@ipab/web-app-sdk"]).toBe("0.1.0-rc.2");
        expect(devDeps["@ipab/cli"]).toBe(cliPkg.version);

        // Link isolated matching packages from the workspace into the rendered project
        await projectTools(webProject);
        for (const name of [
          "esbuild",
          "vite",
          "@ipab/web-app-sdk",
          "@ipab/cli",
        ]) {
          if (name.startsWith("@ipab/")) {
            await mkdir(join(webProject, "node_modules", "@ipab"), {
              recursive: true,
            });
          }
          await symlink(
            dirname(require.resolve(`${name}/package.json`)),
            join(webProject, "node_modules", name),
            process.platform === "win32" ? "junction" : "dir",
          );
        }

        // Point the project's build script at this worktree's built CLI + private stateDir
        const scripts = object(pkg.scripts, "scripts");
        await writeFile(
          pkgPath,
          JSON.stringify({
            ...pkg,
            scripts: {
              ...scripts,
              build: String(scripts.build).replace(
                "ipab bundle assemble ",
                `node ${JSON.stringify(resolve("dist", "main.js"))} --state-dir ${JSON.stringify(stateDir)} bundle assemble --json `,
              ),
            },
          }),
        );

        // Run strict typecheck and full Vite + esbuild + CAR assembly
        await runPnpmScript(webProject, "typecheck");
        const built = await runPnpmScript(webProject, "build");
        expect(result(built.stdout)).toMatchObject({
          kind: "content-bundle",
          imported: true,
        });

        const webCarPath = join(webProject, "dist", "app.car");

        // 2. Execute the Web App CAR with real CLI + Daemon WITHOUT forwarded --no-open workaround
        const launchedRes = await cli(stateDir, [
          "exec",
          "--no-browser",
          "--json",
          webCarPath,
        ]);
        expect(launchedRes.code, launchedRes.err).toBe(0);
        const launched = result(launchedRes.out);
        expect(launched.status).toBe("active");
        expect(launched.mode).toBe("exec");
        expect(launched.tools).toEqual([]);
        expect(launched.views).toEqual([]);
        expect(typeof launched.sessionId).toBe("string");
        expect(typeof launched.webUrl).toBe("string");
        const sessionId = String(launched.sessionId);
        const webUrl = String(launched.webUrl);
        expect(webUrl).toMatch(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/);

        // 3. Verify session view returns the same live Web URL before any browser connection
        const viewedRes = await cli(stateDir, [
          "session",
          "view",
          sessionId,
          "--no-browser",
          "--json",
        ]);
        expect(viewedRes.code, viewedRes.err).toBe(0);
        const viewed = result(viewedRes.out);
        expect(viewed.webUrl).toBe(webUrl);
        expect(viewed.browserHostPath).toBeNull();

        // 4. Exercise the real served Web App host page and /session -> /call -> /poll bridge
        const hostResponse = await fetch(webUrl);
        expect(hostResponse.status).toBe(200);
        const hostHtml = await hostResponse.text();
        const secretMatch = /"X-IPAB-Web":"([a-f0-9]+)"/.exec(hostHtml);
        expect(secretMatch).not.toBeNull();
        const secret = secretMatch![1]!;

        const frameResponse = await fetch(`${webUrl}frame/index.html`, {
          headers: { Origin: "null" },
        });
        expect(frameResponse.status).toBe(200);
        expect(await frameResponse.text()).toContain("<title>web-demo</title>");

        const bridgeHeaders = {
          "Content-Type": "application/json",
          Origin: webUrl.slice(0, -1),
          "X-IPAB-Web": secret,
        };
        const sessionResp = await fetch(`${webUrl}session`, {
          method: "POST",
          headers: bridgeHeaders,
          body: JSON.stringify({}),
        });
        expect(sessionResp.status).toBe(200);
        const webSession = object(await sessionResp.json(), "web session");
        const webSessionId = String(webSession.session);
        expect(webSessionId.length).toBeGreaterThan(0);

        const callResp = await fetch(`${webUrl}call`, {
          method: "POST",
          headers: bridgeHeaders,
          body: JSON.stringify({
            session: webSessionId,
            id: "req-1",
            method: "greet",
            input: { name: "QA" },
          }),
        });
        expect(callResp.status).toBe(200);
        expect(await callResp.json()).toEqual({
          type: "result",
          id: "req-1",
          value: { message: "Hello, QA. Your App is listening." },
        });

        const pollResp = await fetch(`${webUrl}poll`, {
          method: "POST",
          headers: bridgeHeaders,
          body: JSON.stringify({ session: webSessionId }),
        });
        expect(pollResp.status).toBe(200);
        expect(await pollResp.json()).toEqual({
          events: [
            {
              type: "event",
              name: "greeting",
              data: { name: "QA" },
            },
          ],
        });

        // 5. Graceful negotiated close tears down the child and releases the TCP listener
        const closeRes = await cli(stateDir, [
          "session",
          "close",
          sessionId,
          "--json",
        ]);
        expect(closeRes.code, closeRes.err).toBe(0);
        await expect(fetch(webUrl)).rejects.toThrow();

        // 5b. Exercise DaemonService openBrowser: true path (suppressed by IPAB_NO_OPEN_BROWSER=1)
        const directLaunched = await service.sessionRegistry.execSession({
          app: webCarPath,
          openBrowser: true,
        });
        expect(directLaunched.session.status).toBe("active");
        expect(directLaunched.session.webUrl).toMatch(
          /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/,
        );
        const directClose = await cli(stateDir, [
          "session",
          "close",
          directLaunched.session.sessionId,
          "--json",
        ]);
        expect(directClose.code, directClose.err).toBe(0);
        await expect(fetch(directLaunched.session.webUrl!)).rejects.toThrow();

        // 6. Control: stock one-shot Node template batch exec still completes cleanly
        const renderedNode = await cli(stateDir, [
          "template",
          "render",
          "node",
          "node-demo",
          "-o",
          nodeProject,
          "--json",
        ]);
        expect(renderedNode.code).toBe(0);
        await projectTools(nodeProject);
        await mkdir(join(nodeProject, "node_modules", "@ipab"), {
          recursive: true,
        });
        await symlink(
          dirname(require.resolve("@ipab/cli/package.json")),
          join(nodeProject, "node_modules", "@ipab/cli"),
          process.platform === "win32" ? "junction" : "dir",
        );
        const nodePkgPath = join(nodeProject, "package.json");
        const nodePkg = object(
          JSON.parse(await readFile(nodePkgPath, "utf8")) as unknown,
          "node package",
        );
        const nodeScripts = object(nodePkg.scripts, "node scripts");
        await writeFile(
          nodePkgPath,
          JSON.stringify({
            ...nodePkg,
            scripts: {
              ...nodeScripts,
              build: String(nodeScripts.build).replace(
                "ipab bundle assemble ",
                `node ${JSON.stringify(resolve("dist", "main.js"))} --state-dir ${JSON.stringify(stateDir)} bundle assemble --json `,
              ),
            },
          }),
        );
        await runPnpmScript(nodeProject, "build");
        const nodeCarPath = join(nodeProject, "dist", "app.car");
        const nodeExecRes = await cli(stateDir, [
          "exec",
          "--wait",
          "--no-browser",
          "--log",
          "--json",
          nodeCarPath,
        ]);
        expect(nodeExecRes.code).toBe(0);
        const nodeExec = result(nodeExecRes.out);
        expect(nodeExec.status).toBe("finished");
        expect(nodeExec.exitCode).toBe(0);
      },
    );
  },
);
