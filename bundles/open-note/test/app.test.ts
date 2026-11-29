import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseOpenDescriptor } from "@ipab/bundle/open";
import { describe, expect, it } from "vitest";
import { z } from "zod";

describe("real Open App CAR", { tags: ["release-e2e"] }, () => {
  it.each(["exec", "open"])(
    "shares exact target content through Web and official MCP using ipab %s",
    async (mode) => {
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
        await command([
          "register",
          "set",
          inspected.schemaCid,
          appCid,
          "--",
          "%",
          "--no-open",
        ]);
        await expect(command(["exec", appCid, bundleCid])).rejects.toThrow();
        const args =
          mode === "exec"
            ? ["exec", appCid, bundleCid, "--no-open"]
            : ["open", bundleCid];
        child = spawn(process.execPath, [...prefix, ...args], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
        });
        let output = "";
        let diagnostic = "";
        let readyResolve!: (line: string) => void;
        let readyReject!: (error: Error) => void;
        const ready = new Promise<string>((resolve, reject) => {
          readyResolve = resolve;
          readyReject = reject;
        });
        child.stdout!.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("\n")) readyResolve(output.split("\n")[0]!);
        });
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
    30000,
  );
});
