import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseOpenDescriptor } from "@ipab/bundle/open";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { cli, fixture } from "../../../apps/cli/test/helpers.js";
import { bugSchema } from "../src/model.js";

describe("real Bug App CAR", { tags: ["release-e2e"] }, () => {
  it(
    "renders a new Bug template and persists uploaded evidence through real IPC and HTTP",
    { timeout: 30_000 },
    async () => {
      const work = await fixture();
      const config = join(work.root, "store.json");
      await writeFile(config, JSON.stringify(work.store.configuration));
      vi.stubEnv("TASK_CONTENT_CONFIG", config);
      let execution: ReturnType<typeof cli> | undefined;
      let cancel: (() => Promise<unknown>) | undefined;
      let finished = false;
      try {
        async function command(args: string[]) {
          const result = await cli(work.stateDir, ["--json", ...args]);
          expect(result.code, result.err).toBe(0);
          return JSON.parse(result.out) as unknown;
        }
        const car = (name: string) =>
          fileURLToPath(new URL(`../dist/${name}.car`, import.meta.url));
        const app = z
          .object({ cid: z.string() })
          .parse(await command(["bundle", "import", car("app")]));
        const input = z
          .object({ cid: z.string() })
          .parse(await command(["bundle", "import", car("bug-example")]));
        const rendered = join(work.root, "new-bug");
        await command([
          "templates",
          "render",
          car("bug-template"),
          'Report with "quotes"',
          rendered,
        ]);
        expect(
          bugSchema.parse(
            JSON.parse(await readFile(join(rendered, "bug.json"), "utf8")),
          ).title,
        ).toBe('Report with "quotes"');
        const built = z
          .object({ schemaCid: z.string() })
          .parse(
            await command([
              "bundle",
              "build",
              rendered,
              "--output",
              join(work.root, "new-bug.car"),
              "--no-import",
            ]),
          );
        const inspected = z
          .object({ schemaCid: z.string() })
          .parse(await command(["bundle", "inspect", input.cid]));
        expect(built.schemaCid).toBe(inspected.schemaCid);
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
              typeof chunk === "string"
                ? chunk
                : new TextDecoder().decode(chunk);
            if (output.includes("\n")) resolveReady(output.split("\n")[0]!);
            return true;
          },
        );
        execution = cli(work.stateDir, [
          "exec",
          "--log",
          app.cid,
          input.cid,
          "--no-open",
        ]);
        void execution.then((result) => {
          rejectReady(
            new Error(
              `App exited before readiness: ${result.code}, ${result.err}`,
            ),
          );
        }, rejectReady);
        const descriptor = parseOpenDescriptor(
          JSON.parse(await ready) as unknown,
        );
        const url = descriptor.interfaces.web!.url;
        const page = await (await fetch(url)).text();
        const secret = /X-IPAB-Web":"([a-f0-9]+)"/.exec(page)![1]!;
        const frame = await fetch(`${url}frame/index.html`);
        expect(await frame.text()).toContain("Example: a draft");
        expect(frame.headers.get("content-security-policy")).toContain(
          `media-src ${new URL(url).origin} blob:`,
        );
        expect(frame.headers.get("content-security-policy")).toContain(
          "connect-src 'none'",
        );
        for (const asset of ["bug.js", "bug.css"]) {
          const response = await fetch(`${url}frame/${asset}`);
          expect(response.status).toBe(200);
          expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
        }
        const headers = {
          Origin: new URL(url).origin,
          "Content-Type": "application/json",
          "X-IPAB-Web": secret,
        };
        const browser = z.object({ session: z.string() }).parse(
          await (
            await fetch(`${url}session`, {
              method: "POST",
              headers,
              body: "{}",
            })
          ).json(),
        );
        let sequence = 0;
        const call = async (method: string, value: unknown) => {
          const response = await fetch(`${url}call`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              ...browser,
              id: `r${++sequence}`,
              method,
              input: value,
            }),
          });
          const result = z
            .object({
              type: z.literal("result"),
              value: z.object({ ok: z.literal(true), value: z.unknown() }),
            })
            .parse(await response.json());
          return result.value.value;
        };
        cancel = () => call("cancel", null);
        const initial = z
          .object({ bug: bugSchema })
          .parse(await call("read_bug", null)).bug;
        const upload = z.object({ id: z.string() }).parse(
          await call("upload_start", {
            previous: initial,
            section: initial.reproSteps.length + 1,
            media: {
              contentType: "image/png",
              alt: "Screenshot of the actual result",
            },
            size: 3,
          }),
        );
        await call("upload_chunk", { id: upload.id, offset: 0, data: "AQID" });
        await call("upload_finish", upload.id);
        const current = z
          .object({ bug: bugSchema })
          .parse(await call("read_bug", null)).bug;
        const path = current.actual.media[0]!.path;
        expect(await call("read_media", { path, offset: 0 })).toEqual({
          data: "AQID",
          size: 3,
        });
        const saved = z
          .object({ bundleCid: z.string() })
          .parse(await call("checkpoint", null));
        const result = z
          .object({ bundleCid: z.string(), status: z.literal("finished") })
          .parse(await call("finish", null));
        finished = true;
        expect(result.bundleCid).toBe(saved.bundleCid);
        const completed = await execution;
        expect(completed.code, completed.err).toBe(0);
        const directory = join(work.root, "saved");
        await command(["get", result.bundleCid, "--output", directory]);
        expect(await readFile(join(directory, path))).toEqual(
          Buffer.from([1, 2, 3]),
        );
        expect(
          bugSchema.parse(
            JSON.parse(await readFile(join(directory, "bug.json"), "utf8")),
          ),
        ).toEqual(current);
        expect(
          await readFile(join(directory, "bug-type.json"), "utf8"),
        ).toContain("IPAB Bug v1");
      } finally {
        try {
          if (!finished && cancel) await cancel();
          await execution;
        } finally {
          vi.restoreAllMocks();
          vi.unstubAllEnvs();
          await work.cleanup();
        }
      }
    },
  );
});
