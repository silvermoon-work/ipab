import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseOpenDescriptor } from "@ipab/bundle/open";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runCli } from "../../../apps/cli/dist/cli.js";
import * as runtime from "../../../apps/cli/dist/runtime.js";
import * as swarm from "../../../apps/cli/dist/swarm.js";

describe("real Open App CAR", { tags: ["release-e2e"] }, () => {
  it.for(["exec", "open"])(
    "shares exact target content through Web and official MCP using ipab %s",
    { timeout: 30000 },
    async (mode, { signal }) => {
      const base = join(process.cwd(), ".test-work");
      await mkdir(base, { recursive: true });
      const work = await mkdtemp(join(base, "open-note-"));
      const cli = fileURLToPath(
        new URL("../../../apps/cli/dist/main.js", import.meta.url),
      );
      const env = {
        ...process.env,
        TASK_CONTENT_CONFIG: join(work, "store.json"),
      };
      await writeFile(
        env.TASK_CONTENT_CONFIG,
        JSON.stringify({ backend: "local", dataDir: join(work, "blocks") }),
      );
      const prefix = [cli, "--state-dir", join(work, "state")];
      const command = (args: string[]) =>
        promisify(execFile)(process.execPath, [...prefix, "--json", ...args], {
          env,
        });
      let child: ReturnType<typeof spawn> | undefined;
      let closed: Promise<number | null> | undefined;
      let opened: Promise<number> | undefined;
      const controller = new AbortController();
      signal.addEventListener(
        "abort",
        () => {
          controller.abort();
        },
        {
          once: true,
        },
      );
      const client = new Client({ name: "open-note-trial", version: "1" });
      let webUrl: string | undefined;
      let mcpUrl: string | undefined;
      try {
        const importCar = async (file: string) =>
          z
            .object({ cid: z.string() })
            .parse(
              JSON.parse(
                (await command(["bundle", "import", file])).stdout,
              ) as unknown,
            ).cid;
        const appCid = await importCar(
          fileURLToPath(new URL("../dist/app.car", import.meta.url)),
        );
        const bundleCid = await importCar(
          fileURLToPath(new URL("../dist/note.car", import.meta.url)),
        );
        const inspected = z
          .object({ schemaCid: z.string() })
          .parse(
            JSON.parse(
              (await command(["bundle", "inspect", bundleCid])).stdout,
            ) as unknown,
          );
        await expect(command(["exec", appCid, bundleCid])).rejects.toThrow(
          "--json",
        );
        let output = "";
        let diagnostic = "";
        let readyResolve!: (line: string) => void;
        let readyReject!: (error: Error) => void;
        const ready = new Promise<string>((resolve, reject) => {
          readyResolve = resolve;
          readyReject = reject;
        });
        const stdout = (chunk: string | Uint8Array) => {
          output +=
            typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
          if (output.includes("\n")) readyResolve(output.split("\n")[0]!);
        };
        if (mode === "exec") {
          child = spawn(
            process.execPath,
            [...prefix, "exec", appCid, bundleCid, "--no-open"],
            {
              env,
              stdio: ["ignore", "pipe", "pipe"],
              shell: false,
            },
          );
          child.stdout!.on("data", stdout);
          child.stderr!.on("data", (chunk: Buffer) => {
            diagnostic += chunk.toString();
          });
          closed = new Promise((resolve, reject) => {
            child!.once("error", (error) => {
              readyReject(error);
              reject(error);
            });
            child!.once("close", (code) => {
              readyReject(new Error(`App exited ${code}: ${diagnostic}`));
              resolve(code);
            });
          });
        } else {
          await expect(
            promisify(execFile)(
              process.execPath,
              [...prefix, "open", bundleCid],
              { env },
            ),
          ).rejects.toThrow("selected Swarm");
          const url =
            "https://pointer.example/v1/1111111111111111/2222222222222222";
          vi.stubEnv("TASK_CONTENT_CONFIG", env.TASK_CONTENT_CONFIG);
          vi.spyOn(swarm, "resolveReference").mockImplementation(
            (_context, reference) => {
              expect(reference).toBe(bundleCid);
              return Promise.resolve({ cid: bundleCid, targetCid: bundleCid });
            },
          );
          const lookup = vi.spyOn(swarm, "swarmAssociation").mockResolvedValue({
            schemaCid: inspected.schemaCid,
            appCid,
            argv: ["%", "--no-open"],
          });
          const execute = runtime.execute;
          vi.spyOn(runtime, "execute").mockImplementation(
            (state, store, invocation, options) => {
              expect(invocation).toEqual({
                origin: "open",
                appCid,
                argv: [bundleCid, "--no-open"],
              });
              expect(lookup).toHaveBeenCalledWith(
                expect.anything(),
                url,
                inspected.schemaCid,
                "local-first",
              );
              return execute(state, store, invocation, {
                ...options,
                signal: controller.signal,
              });
            },
          );
          const capture =
            (write: (text: string) => void) =>
            (
              chunk: string | Uint8Array,
              encoding?: BufferEncoding | ((error?: Error | null) => void),
              callback?: (error?: Error | null) => void,
            ) => {
              write(
                typeof chunk === "string"
                  ? chunk
                  : Buffer.from(chunk).toString(),
              );
              if (typeof encoding === "function") encoding();
              else callback?.();
              return true;
            };
          vi.spyOn(process.stdout, "write").mockImplementation(capture(stdout));
          vi.spyOn(process.stderr, "write").mockImplementation(
            capture((text) => {
              diagnostic += text;
            }),
          );
          opened = runCli(
            [...prefix.slice(1), "--swarm", url, "open", bundleCid, "--log"],
            {
              out: stdout,
              tty: false,
              confirm: () => Promise.resolve(false),
              err: (text) => {
                diagnostic += text + "\n";
              },
            },
            env,
          );
          void opened.then((code) => {
            readyReject(new Error(`App exited ${code}: ${diagnostic}`));
          }, readyReject);
        }
        const descriptor = parseOpenDescriptor(
          JSON.parse(await ready) as unknown,
        );
        expect(descriptor.appCid).toBe(appCid);
        expect(descriptor.bundleCid).toBe(bundleCid);
        webUrl = descriptor.interfaces.web!.url;
        mcpUrl = descriptor.interfaces.mcp!.url;
        await client.connect(
          new StreamableHTTPClientTransport(new URL(mcpUrl)),
        );
        const resources = (await client.listResources()).resources;
        const entry = resources.find((resource) => resource.name === "entry")!;
        expect(entry.uri).toContain(bundleCid);
        const original = (await client.readResource({ uri: entry.uri }))
          .contents[0]!;
        expect("text" in original ? original.text : "").toContain(
          "Hello, Open",
        );
        expect(
          (await client.listTools()).tools.map((tool) => tool.name),
        ).toEqual(["read_entry"]);
        expect(
          (await client.callTool({ name: "read_entry", arguments: {} }))
            .structuredContent,
        ).toMatchObject({ title: "Hello, Open" });
        const page = await fetch(`${webUrl}frame/index.html`);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain("Hello, Open");
        expect(html).toContain(bundleCid);
        expect(html).toContain(inspected.schemaCid);
        expect(output.trim().split("\n")).toHaveLength(1);
        expect(diagnostic).toContain("Web App URL");
        const reader = await promisify(execFile)(
          process.execPath,
          [
            fileURLToPath(new URL("../scripts/read-mcp.mjs", import.meta.url)),
            mcpUrl,
          ],
          { env },
        );
        expect(
          z
            .object({
              note: z.object({
                structuredContent: z.object({ title: z.string() }),
              }),
            })
            .parse(JSON.parse(reader.stdout) as unknown).note.structuredContent
            .title,
        ).toBe("Hello, Open");
      } finally {
        await client.close();
        controller.abort();
        await opened;
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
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
          await closed;
        }
        await rm(work, { recursive: true, force: true });
      }
      if (webUrl) await expect(fetch(webUrl)).rejects.toThrow();
      if (mcpUrl) await expect(fetch(mcpUrl)).rejects.toThrow();
    },
  );
});
