import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseOpenDescriptor } from "@ipab/bundle/open";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { cli, fixture } from "../../../apps/cli/test/helpers.js";
import { State } from "../../../apps/cli/src/state.js";
import * as swarm from "../../../apps/cli/src/swarm.js";

// Only remote registry discovery is replaced. CLI validation, subprocess App CAR,
// IPC host storage, HTTP and the official MCP protocol are real.
describe("real editable Open App CAR", { tags: ["release-e2e"] }, () => {
  it.each([
    { mode: "exec", file: "note.car", version: 1 },
    { mode: "open", file: "note-v2.car", version: 2 },
  ])(
    "$mode preserves format $version and unrelated files through checkpoint/finish",
    async ({ mode, file, version }) => {
      const work = await fixture();
      const config = join(work.root, "store.json");
      await writeFile(config, JSON.stringify(work.store.configuration));
      vi.stubEnv("TASK_CONTENT_CONFIG", config);
      const client = new Client({ name: "open-note-trial", version: "1" });
      let execution: ReturnType<typeof cli> | undefined;
      let webUrl: string | undefined;
      let mcpUrl: string | undefined;
      let finished = false;
      try {
        const command = async (args: string[]) => {
          const result = await cli(work.stateDir, ["--json", ...args]);
          expect(result.code, result.err).toBe(0);
          return JSON.parse(result.out) as unknown;
        };
        const importCar = async (name: string) =>
          z
            .object({ cid: z.string() })
            .parse(
              await command([
                "bundle",
                "import",
                fileURLToPath(new URL(`../dist/${name}`, import.meta.url)),
              ]),
            ).cid;
        const appCid = await importCar("app.car");
        const bundleCid = await importCar(file);
        const inspected = z
          .object({ schemaCid: z.string() })
          .parse(await command(["bundle", "inspect", bundleCid]));
        const registry =
          "https://pointer.example/v1/1111111111111111/2222222222222222";
        if (mode === "open") {
          const state = new State(work.stateDir);
          state.registerSwarm(registry, "fixture");
          state.setConfig("swarm.default", registry);
          state.close();
        }
        // Exact local CID resolution stays real, without activating remote membership.
        const resolveReference = swarm.resolveReference;
        vi.spyOn(swarm, "resolveReference").mockImplementation(
          (context, reference, _swarm, local, raw, mode) =>
            resolveReference(context, reference, undefined, local, raw, mode),
        );
        const association = vi
          .spyOn(swarm, "swarmAssociation")
          .mockResolvedValue({
            schemaCid: inspected.schemaCid,
            appCid,
            argv: ["%"],
          });
        let output = "";
        let diagnostic = "";
        let resolveReady!: (line: string) => void;
        let rejectReady!: (error: Error) => void;
        const ready = new Promise<string>((resolve, reject) => {
          resolveReady = resolve;
          rejectReady = reject;
        });
        vi.spyOn(process.stdout, "write").mockImplementation(
          (
            chunk: string | Uint8Array,
            encoding?: BufferEncoding | ((error?: Error | null) => void),
            callback?: (error?: Error | null) => void,
          ) => {
            if (typeof encoding === "function") encoding();
            else callback?.();
            output +=
              typeof chunk === "string"
                ? chunk
                : new TextDecoder().decode(chunk);
            if (output.includes("\n")) resolveReady(output.split("\n")[0]!);
            return true;
          },
        );
        vi.spyOn(process.stderr, "write").mockImplementation(
          (
            chunk: string | Uint8Array,
            encoding?: BufferEncoding | ((error?: Error | null) => void),
            callback?: (error?: Error | null) => void,
          ) => {
            if (typeof encoding === "function") encoding();
            else callback?.();
            diagnostic +=
              typeof chunk === "string"
                ? chunk
                : new TextDecoder().decode(chunk);
            return true;
          },
        );
        execution = cli(
          work.stateDir,
          mode === "exec"
            ? ["exec", "--log", appCid, bundleCid, "--no-open"]
            : ["open", "--log", bundleCid],
        );
        void execution.then((result) => {
          rejectReady(
            new Error(`App exited ${result.code}: ${result.err} ${diagnostic}`),
          );
        }, rejectReady);
        const descriptor = parseOpenDescriptor(
          JSON.parse(await ready) as unknown,
        );
        expect(descriptor.appCid).toBe(appCid);
        expect(descriptor.bundleCid).toBe(bundleCid);
        if (mode === "open") expect(association).toHaveBeenCalled();
        webUrl = descriptor.interfaces.web!.url;
        mcpUrl = descriptor.interfaces.mcp!.url;
        await client.connect(
          new StreamableHTTPClientTransport(new URL(mcpUrl)),
        );
        expect(
          (await client.listTools()).tools.map((tool) => tool.name),
        ).toEqual([
          "show_note",
          "read_entry",
          "update_note",
          "session_state",
          "checkpoint",
          "finish",
          "cancel",
        ]);
        const resources = (await client.listResources()).resources;
        expect(resources.map((resource) => resource.name)).toEqual([
          "editor",
          "metadata",
          "entry",
        ]);
        const page = await fetch(`${webUrl}frame/index.html`);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain("Hello, Open");
        expect(html).toContain(bundleCid);
        expect(html).toContain(inspected.schemaCid);
        expect(html).toContain('src="note.js"');
        const csp = page.headers.get("content-security-policy")!;
        expect(csp.match(/script-src ([^;]+)/)?.[1]).toBe(
          new URL(webUrl).origin,
        );
        expect(csp).toContain("connect-src 'none'");
        const script = await fetch(`${webUrl}frame/note.js`);
        expect(script.status).toBe(200);
        expect(await script.text()).toContain("ipab:connect");
        const hostPage = await (await fetch(webUrl)).text();
        const secret = /X-IPAB-Web":"([a-f0-9]+)"/.exec(hostPage)![1]!;
        const headers = {
          Origin: new URL(webUrl).origin,
          "Content-Type": "application/json",
          "X-IPAB-Web": secret,
        };
        const browser = z.object({ session: z.string() }).parse(
          await (
            await fetch(`${webUrl}session`, {
              method: "POST",
              headers,
              body: "{}",
            })
          ).json(),
        );
        let sequence = 0;
        const webCall = async (method: string, input: unknown) => {
          const response = await fetch(`${webUrl}call`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              ...browser,
              id: `r${++sequence}`,
              method,
              input,
            }),
          });
          expect(response.status).toBe(200);
          return (await response.json()) as unknown;
        };
        expect(
          await webCall("update_note", {
            title: "Human edit",
            text: "Via bridge",
          }),
        ).toMatchObject({ type: "result" });
        expect(
          (await client.callTool({ name: "read_entry", arguments: {} }))
            .structuredContent,
        ).toEqual({ title: "Human edit", text: "Via bridge" });
        const changed = {
          title: "Shared edit",
          text: "<script>not executable</script>",
        };
        expect(
          (await client.callTool({ name: "update_note", arguments: changed }))
            .structuredContent,
        ).toEqual({ status: "updated", model: changed, revision: 2 });
        expect(
          (await client.callTool({ name: "read_entry", arguments: {} }))
            .structuredContent,
        ).toEqual(changed);
        const checkpoint = await client.callTool({
          name: "checkpoint",
          arguments: {},
        });
        expect(checkpoint.isError).not.toBe(true);
        expect(
          await (await fetch(`${webUrl}frame/index.html`)).text(),
        ).toContain("&lt;script&gt;not executable&lt;/script&gt;");
        expect(await webCall("read_entry", null)).toMatchObject({
          type: "result",
          value: { model: changed, revision: 2 },
        });
        // Both terminal transports must receive their complete reply before teardown.
        if (version === 1) {
          const final = await client.callTool({
            name: "finish",
            arguments: {},
          });
          expect(final.isError).not.toBe(true);
          expect(final.content).not.toHaveLength(0);
        } else {
          expect(await webCall("finish", null)).toMatchObject({
            type: "result",
            value: expect.any(String) as unknown,
          });
        }
        finished = true;
        const result = await execution;
        expect(result.code, result.err + diagnostic).toBe(0);
        expect(output.trim().split("\n")).toHaveLength(1);
        expect(diagnostic).toContain("Web App URL");
        const savedState = new State(work.stateDir);
        const history = savedState.runs();
        savedState.close();
        const outputCid = history[0]!.outputCid!;
        expect(outputCid).not.toBe(bundleCid);
        const exported = join(work.root, "exported");
        await command(["get", outputCid, "--output", exported]);
        expect(
          JSON.parse(await readFile(join(exported, "note.json"), "utf8")),
        ).toEqual(
          version === 1
            ? changed
            : {
                version: 2,
                title: changed.title,
                body: { text: changed.text },
              },
        );
        expect(await readFile(join(exported, "companion.txt"), "utf8")).toBe(
          "This unrelated file must survive note checkpoints and finish unchanged.\n",
        );
        expect(
          z
            .object({ schemaCid: z.string() })
            .parse(await command(["bundle", "inspect", outputCid])).schemaCid,
        ).toBe(inspected.schemaCid);
        await expect(fetch(webUrl)).rejects.toThrow();
        await expect(fetch(mcpUrl)).rejects.toThrow();
      } finally {
        if (execution && !finished) {
          try {
            await client.callTool({ name: "cancel", arguments: {} });
          } catch {
            process.emit("SIGINT");
          }
          await execution;
        }
        await client.close();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await work.cleanup();
      }
    },
    60000,
  );
});
