import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runCli } from "@ipab/cli";
import { eventSchemaCid, legacyEventSchemaCid } from "../src/index.js";

const bundleRoot = fileURLToPath(new URL("../", import.meta.url));

interface RawCheckSpec {
  name: string;
  description: string;
  implementation?: { entry: string };
  parameter: { schema: Record<string, unknown> };
  checkpoints: {
    id: string;
    handler?: string;
    instructions: string | { path: string };
    rules: { code: string; description: string }[];
  }[];
}

describe(
  "silvermoon-commit-check bundle contract and build output",
  { tags: ["unit"] },
  () => {
    it("binds every checkpoint in check.yaml to an exported handler in impl/index.mjs", async () => {
      const raw = await readFile(join(bundleRoot, "check.yaml"), "utf8");
      const spec = parse(raw) as RawCheckSpec;

      expect(spec.implementation).toEqual({ entry: "impl/index.mjs" });
      expect(spec.parameter.schema).toMatchObject({
        additionalProperties: false,
        required: ["repoRoot", "snapshot"],
      });
      const properties = spec.parameter.schema.properties as Record<
        string,
        unknown
      >;
      expect(properties.userHome).toBeUndefined();
      expect(properties.allowDelete).toBeDefined();

      expect(spec.checkpoints).toHaveLength(2);
      expect(spec.checkpoints.map((item) => item.id)).toEqual([
        "commit-snapshot",
        "commit-history",
      ]);

      const implUrl = new URL("../impl/index.mjs", import.meta.url).href;
      const impl = (await import(implUrl)) as Record<string, unknown>;

      for (const checkpoint of spec.checkpoints) {
        expect(checkpoint.handler).toBeTruthy();
        expect(typeof impl[checkpoint.handler!]).toBe("function");
        if (typeof checkpoint.instructions === "object") {
          const info = await stat(
            join(bundleRoot, checkpoint.instructions.path),
          );
          expect(info.isFile()).toBe(true);
        }
      }
    });

    it("computes the immutable trusted Silvermoon v1/v2 eventSchemaCid and matches template-idea default (TC-07.9, TC-07.10)", async () => {
      expect(legacyEventSchemaCid).toBe(
        "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4",
      );
      expect(eventSchemaCid).toBe(
        "bafkreigevpzjuqsea7flnod4thcpkazyq26uzjurq6dxpj6jsotxpgw46e",
      );
      expect(eventSchemaCid).not.toBe(legacyEventSchemaCid);

      const templateRaw = await readFile(
        join(bundleRoot, "..", "template-idea", "template.yaml"),
        "utf8",
      );
      const templateSpec = parse(templateRaw) as {
        parameters?: { eventSchemaCid?: { default?: string } };
      };
      expect(templateSpec.parameters?.eventSchemaCid?.default).toBe(
        eventSchemaCid,
      );
    });

    it("produces a valid dist/bundle.car containing impl/index.mjs and excluding dev files", async () => {
      const carPath = join(bundleRoot, "dist", "bundle.car");
      const carBytes = await readFile(carPath);
      expect(carBytes.byteLength).toBeGreaterThan(0);

      const out: string[] = [];
      const err: string[] = [];
      const tempStateDir = await mkdtemp(join(bundleRoot, ".test-state-"));
      let code: number;
      try {
        code = await runCli(
          ["--state-dir", tempStateDir, "--json", "bundle", "inspect", carPath],
          {
            out: (text) => {
              out.push(text);
            },
            err: (text) => {
              err.push(text);
            },
            tty: false,
            confirm: () => Promise.resolve(false),
          },
        );
      } finally {
        await rm(tempStateDir, { recursive: true, force: true });
      }
      expect(code, err.join("\n")).toBe(0);
      const inspected = JSON.parse(out.join("\n")) as {
        kind: string;
        manifest: { entry: string; type: string };
        validation: {
          definition: string;
          storage: string;
          entry: { status: string; contentType: string };
        };
      };

      expect(inspected.kind).toBe("content-bundle");
      expect(inspected.manifest.entry).toBe("check.yaml");
      expect(inspected.manifest.type).toBe(".bundle-type.yaml");
      expect(inspected.validation).toEqual({
        definition: "valid",
        storage: "verified",
        entry: { status: "validated", contentType: "application/yaml" },
      });

      const carText = carBytes.toString("latin1");
      expect(carText).toContain("check.yaml");
      expect(carText).toContain("index.mjs");
      expect(carText).toContain("commit-snapshot.md");
      expect(carText).toContain("commit-history.md");
      expect(carText).not.toContain("@silvermoon-work/check.silvermoon-commit");
      expect(carText).not.toContain("tsconfig.json");
    });
  },
);
