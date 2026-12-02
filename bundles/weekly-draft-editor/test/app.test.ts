import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseOpenDescriptor } from "@ipab/bundle/open";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { cli, fixture } from "../../../apps/cli/test/helpers.js";

describe("Weekly editor CAR", { tags: ["release-e2e"] }, () => {
  it("serves Web, shares edits with MCP and saves a reusable exact-type Bundle", async () => {
    const work = await fixture();
    const client = new Client({ name: "weekly-car-test", version: "1" });
    const config = join(work.root, "store.json");
    await writeFile(config, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
    let execution: ReturnType<typeof cli> | undefined;
    let finished = false;
    try {
      const command = async (args: string[]) => {
        const result = await cli(work.stateDir, ["--json", ...args]);
        expect(result.code, result.err).toBe(0);
        return JSON.parse(result.out) as unknown;
      };
      const importCar = async (file: string) =>
        z
          .object({ cid: z.string() })
          .parse(
            await command([
              "bundle",
              "import",
              fileURLToPath(new URL(`../dist/${file}`, import.meta.url)),
            ]),
          ).cid;
      const app = await importCar("app.car");
      const draft = await importCar("draft.car");
      let output = "";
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
            typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
          if (output.includes("\n")) resolveReady(output.split("\n")[0]!);
          return true;
        },
      );
      execution = cli(work.stateDir, [
        "exec",
        "--log",
        app,
        draft,
        "--no-open",
      ]);
      void execution.then((result) => {
        rejectReady(new Error(`App exited: ${result.code} ${result.err}`));
      }, rejectReady);
      const descriptor = parseOpenDescriptor(
        JSON.parse(await ready) as unknown,
      );
      const webUrl = descriptor.interfaces.web!.url;
      const mcpUrl = descriptor.interfaces.mcp!.url;
      const page = await fetch(`${webUrl}frame/index.html`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Weekly Draft Studio");
      const script = await fetch(`${webUrl}frame/draft.js`);
      expect(script.status).toBe(200);
      expect(await script.text()).toContain("ipab:connect");
      await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
      const textResult = (result: unknown) =>
        z
          .object({
            content: z.array(
              z.object({ type: z.literal("text"), text: z.string() }),
            ),
          })
          .parse(result).content[0]!.text;
      const read = z
        .object({
          hash: z.string(),
          draft: z.object({
            kind: z.literal("weekly-contribution"),
            version: z.literal(1),
            title: z.string(),
            body: z.string(),
          }),
        })
        .parse(
          JSON.parse(
            textResult(
              await client.callTool({ name: "read_draft", arguments: {} }),
            ),
          ) as unknown,
        );
      const changed = {
        ...read.draft,
        title: "Shared progress",
        body: "Edited through the real MCP transport.",
        authors: ["Confirmed author"],
      };
      expect(
        (
          await client.callTool({
            name: "update_draft",
            arguments: { expectedModelHash: read.hash, draft: changed },
          })
        ).isError,
      ).not.toBe(true);
      const checkpoint = z
        .object({ bundleCid: z.string(), revision: z.number() })
        .parse(
          JSON.parse(
            textResult(
              await client.callTool({ name: "checkpoint", arguments: {} }),
            ),
          ) as unknown,
        );
      expect(checkpoint.revision).toBe(1);
      const exported = join(work.root, "exported");
      await command(["get", checkpoint.bundleCid, "--output", exported]);
      expect(
        JSON.parse(await readFile(join(exported, "draft.json"), "utf8")),
      ).toEqual(changed);
      const before = z
        .object({ schemaCid: z.string() })
        .parse(await command(["bundle", "inspect", draft]));
      expect(
        z
          .object({ schemaCid: z.string() })
          .parse(await command(["bundle", "inspect", checkpoint.bundleCid]))
          .schemaCid,
      ).toBe(before.schemaCid);
      expect(
        (await client.callTool({ name: "prepare_contribution", arguments: {} }))
          .isError,
      ).not.toBe(true);
      expect(
        (await client.callTool({ name: "finish", arguments: {} })).isError,
      ).not.toBe(true);
      finished = true;
      const result = await execution;
      expect(result.code, result.err).toBe(0);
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
  }, 60000);
});
