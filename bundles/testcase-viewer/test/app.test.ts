import { spawn, execFile } from "node:child_process";
import {
  access,
  cp,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseOpenDescriptor } from "@ipab/bundle/open";
import { MCP_APPS_MIME_TYPE } from "@ipab/open-sdk/mcp-apps";
import { describe, expect, test, vi } from "vitest";
import { VIEWER_RESOURCE_URI } from "../src/server/app.js";
import { CASE_WEB_STATE_ID } from "../src/shared/model.js";
import { mcpPost } from "./mcp-apps.test.js";

describe("built read-only case App CAR", { tags: ["release-e2e"] }, () => {
  test.each(["cid", "folder"])(
    "serves real case and inert assertion text from %s",
    async (mode) => {
      const work = await realpath(
        await mkdtemp(join(tmpdir(), "ipab-case-viewer-")),
      );
      const cli = fileURLToPath(
        new URL("../../../apps/cli/dist/main.js", import.meta.url),
      );
      const example = fileURLToPath(
        new URL(
          "../../../packages/testlab/examples/shell-case",
          import.meta.url,
        ),
      );
      const env = {
        ...process.env,
        HOME: work,
        USERPROFILE: work,
        TASK_CONTENT_CONFIG: join(work, "store.json"),
      };
      await writeFile(
        env.TASK_CONTENT_CONFIG,
        JSON.stringify({ backend: "local", dataDir: join(work, "blocks") }),
      );
      const command = async (args: string[]) => {
        const { stdout } = await promisify(execFile)(
          process.execPath,
          [cli, "--state-dir", join(work, "state"), "--json", ...args],
          { env, timeout: 30000 },
        );
        return JSON.parse(stdout) as { cid: string };
      };
      let child: ReturnType<typeof spawn> | undefined;
      let closed: Promise<number | null> | undefined;
      try {
        const folder = join(work, "case");
        await cp(example, folder, { recursive: true });
        const sentinel = join(work, "MUST-NOT-EXECUTE");
        const source = `import {writeFileSync} from "node:fs";\nwriteFileSync(${JSON.stringify(sentinel)}, "executed");\nthrow new Error("DO NOT IMPORT");\n// </script><script>window.UNSAFE=true</script>`;
        await writeFile(join(folder, "assertions.mjs"), source);
        const app = await command([
          "bundle",
          "import",
          fileURLToPath(new URL("../dist/app.car", import.meta.url)),
        ]);
        const input =
          mode === "cid"
            ? (
                await command([
                  "bundle",
                  "build",
                  folder,
                  "--output",
                  join(work, "case.car"),
                ])
              ).cid
            : folder;
        child = spawn(
          process.execPath,
          [
            cli,
            "--state-dir",
            join(work, "state"),
            "exec",
            app.cid,
            input,
            "--no-open",
          ],
          {
            env,
            shell: false,
            stdio: ["ignore", mode === "cid" ? "pipe" : "ignore", "pipe"],
          },
        );
        let log = "";
        let stdoutBuf = "";
        let readyResolve!: (value: {
          readonly url: string;
          readonly mcpUrl?: string;
        }) => void;
        let readyReject!: (error: Error) => void;
        const ready = new Promise<{
          readonly url: string;
          readonly mcpUrl?: string;
        }>((resolve, reject) => {
          readyResolve = resolve;
          readyReject = reject;
        });
        if (mode === "cid") {
          child.stdout!.on("data", (chunk: Buffer) => {
            stdoutBuf += chunk.toString();
            const newline = stdoutBuf.indexOf("\n");
            if (newline >= 0) {
              try {
                const descriptor = parseOpenDescriptor(
                  JSON.parse(stdoutBuf.slice(0, newline)) as unknown,
                );
                readyResolve({
                  url: descriptor.interfaces.web!.url,
                  mcpUrl: descriptor.interfaces.mcp!.url,
                });
              } catch (error) {
                readyReject(
                  error instanceof Error ? error : new Error(String(error)),
                );
              }
            }
          });
        }
        child.stderr!.on("data", (chunk: Buffer) => {
          log += chunk.toString();
          if (mode === "folder") {
            const url = /http:\/\/127\.0\.0\.1:\d+\//.exec(log)?.[0];
            if (url) readyResolve({ url });
          }
        });
        closed = new Promise((resolve, reject) => {
          child!.once("error", (error) => {
            readyReject(error);
            reject(error);
          });
          child!.once("close", (code) => {
            readyReject(new Error(`App exited: ${log}`));
            resolve(code);
          });
        });
        const deadline = setTimeout(() => {
          readyReject(new Error(`Viewer readiness timed out: ${log}`));
        }, 15000);
        let url: string;
        let mcpUrl: string | undefined;
        try {
          ({ url, mcpUrl } = await ready);
        } finally {
          clearTimeout(deadline);
        }
        const host = await fetch(url).then((response) => response.text());
        const secret = /nonce="([^"]+)"/.exec(host)![1]!;
        const post = (path: string, data: unknown) =>
          fetch(new URL(path, url), {
            method: "POST",
            headers: {
              Origin: new URL(url).origin,
              "X-IPAB-Web": secret,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(data),
          });
        const session: unknown = await post("/session", {}).then((response) =>
          response.json(),
        );
        const response = await fetch(new URL("frame/index.html", url));
        const html = await response.text();
        expect(response.status, log).toBe(200);
        expect(html).toContain("Native shell state and independent clients");
        expect(html).toContain("网络接线表");
        expect(html).toContain("原生 shell value");
        expect(html).toContain("DO NOT IMPORT");
        expect(html).not.toContain("<script>window.UNSAFE");
        expect(html).not.toContain("<!--ipab:viewer-->");
        expect(response.headers.get("cache-control")).toBe("no-store");
        await expect(access(sentinel)).rejects.toMatchObject({
          code: "ENOENT",
        });
        if (mode === "cid") {
          expect(html).toContain(`id="${CASE_WEB_STATE_ID}"`);
          expect(mcpUrl).toBeDefined();
          const toolsRpc = await mcpPost(mcpUrl!, "tools/list", {});
          const tools = toolsRpc.result!["tools"] as Array<{ name: string }>;
          expect(tools.map((tool) => tool.name)).toEqual([
            "show_testcase",
            "read_testcase",
            "session_state",
          ]);
          const shown = await mcpPost(mcpUrl!, "tools/call", {
            name: "show_testcase",
            arguments: {},
          });
          expect(shown.result!["isError"]).not.toBe(true);
          const resource = await mcpPost(mcpUrl!, "resources/read", {
            uri: VIEWER_RESOURCE_URI,
          });
          const contents = resource.result!["contents"] as Array<
            Record<string, unknown>
          >;
          expect(contents[0]).toMatchObject({
            uri: VIEWER_RESOURCE_URI,
            mimeType: MCP_APPS_MIME_TYPE,
          });
          await post("/disconnect", session);
          // Closing the web tab keeps the read-only MCP endpoint alive.
          const stillAlive = await mcpPost(mcpUrl!, "tools/call", {
            name: "read_testcase",
            arguments: {},
          });
          expect(stillAlive.result!["isError"]).not.toBe(true);
        }
        if (mode === "folder") {
          await writeFile(
            join(folder, "assertions.mjs"),
            "// Changed assertion text, never imported.",
          );
          await vi.waitFor(
            async () => {
              expect(
                await fetch(new URL("frame/index.html", url)).then((value) =>
                  value.text(),
                ),
              ).toContain("Changed assertion text");
            },
            { timeout: 5000, interval: 300 },
          );
          const entry = await readFile(join(folder, "testcase.yaml"), "utf8");
          await writeFile(
            join(folder, "testcase.yaml"),
            entry.replace("id: retained", "id: configure"),
          );
          await vi.waitFor(
            async () => {
              expect(
                await fetch(new URL("frame/index.html", url)).then((value) =>
                  value.text(),
                ),
              ).toContain("Duplicate step ID");
            },
            { timeout: 5000, interval: 300 },
          );
          await writeFile(join(folder, "testcase.yaml"), entry);
          await post("/disconnect", session);
          expect(await closed, log).toBe(0);
        }
      } finally {
        if (
          child?.pid &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          if (process.platform === "win32")
            await promisify(execFile)("taskkill.exe", [
              "/PID",
              String(child.pid),
              "/T",
              "/F",
            ]);
          else child.kill("SIGTERM");
        }
        if (closed) await closed;
        await rm(work, { recursive: true, force: true });
      }
    },
    60000,
  );
});
