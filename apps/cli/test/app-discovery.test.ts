import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { CarBlockIterator } from "@ipld/car/iterator";
import { encodeSchema, openBundle } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import {
  buildDiscoveryDeclaration,
  discoveryResourcePath,
  readDiscoveryDeclaration,
} from "../src/app-discovery.js";
import { buildApp } from "../src/app-authoring.js";
import { appSchema, appSchemaCid } from "../src/app-definition.js";
import { appData } from "./app-authoring-helpers.js";

const BASELINE_NODE_APP_V1_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

describe(
  "App static discovery sidecar (UT-DISC-01..04)",
  { tags: ["unit"] },
  () => {
    it("UT-DISC-01: keeps node-app.v1 Schema CID unchanged and rejects discovery inside app.json", async () => {
      const encoded = await encodeSchema(appSchema);
      expect(appSchemaCid.toString()).toBe(BASELINE_NODE_APP_V1_CID);
      expect(encoded.cid.toString()).toBe(BASELINE_NODE_APP_V1_CID);

      const blocks = new Map<string, Uint8Array>();
      const discoveryJson = buildDiscoveryDeclaration({
        mode: "editor",
        capabilities: ["edit", "read"],
        tags: ["notes"],
        summary: "Markdown editor",
      })!;

      const encodedBundle = await encodeBundleCar(
        memoryTree(
          new Map([
            [
              ".bundle.yaml",
              new TextEncoder().encode(
                JSON.stringify({
                  title: "App",
                  entry: "app.json",
                  type: ".bundle-type.yaml",
                }),
              ),
            ],
            [
              ".bundle-type.yaml",
              new TextEncoder().encode(JSON.stringify(appSchema)),
            ],
            ["app.json", new TextEncoder().encode(JSON.stringify(appData))],
            [
              "resources/app.cjs",
              new TextEncoder().encode("module.exports = {};"),
            ],
            [discoveryResourcePath, new TextEncoder().encode(discoveryJson)],
          ]),
        ),
      );
      try {
        const iter = await CarBlockIterator.fromIterable(
          streamChunks(encodedBundle.stream),
        );
        for await (const block of iter) {
          blocks.set(block.cid.toV1().toString(), block.bytes);
        }
      } finally {
        await encodedBundle.close();
      }

      const bundle = await openBundle(CID.parse(encodedBundle.cid.toString()), {
        resolveCid: (cid) => {
          const bytes = blocks.get(cid.toV1().toString());
          return bytes
            ? Promise.resolve(bytes)
            : Promise.reject(new Error("missing"));
        },
      });
      expect(bundle.schemaKey).toBe(BASELINE_NODE_APP_V1_CID);
      expect(bundle.validation.status).toBe("validated");
      const rawAppJson = JSON.parse(
        await new Response(await bundle.readFile("app.json")).text(),
      ) as Record<string, unknown>;
      expect(rawAppJson).not.toHaveProperty("discovery");

      // Injecting discovery directly into app.json must fail node-app.v1 additionalProperties: false
      await expect(
        encodeBundleCar(
          memoryTree(
            new Map([
              [
                ".bundle.yaml",
                new TextEncoder().encode(
                  JSON.stringify({
                    title: "App",
                    entry: "app.json",
                    type: ".bundle-type.yaml",
                  }),
                ),
              ],
              [
                ".bundle-type.yaml",
                new TextEncoder().encode(JSON.stringify(appSchema)),
              ],
              [
                "app.json",
                new TextEncoder().encode(
                  JSON.stringify({ ...appData, discovery: { mode: "editor" } }),
                ),
              ],
              [
                "resources/app.cjs",
                new TextEncoder().encode("module.exports = {};"),
              ],
            ]),
          ),
        ),
      ).rejects.toThrow();
    });

    it("UT-DISC-02: validates and normalizes discovery declarations deterministically", () => {
      expect(buildDiscoveryDeclaration(undefined)).toBeUndefined();

      const first = buildDiscoveryDeclaration({
        mode: "editor",
        capabilities: ["collaborate", "read", "edit", "read"],
        tags: ["team", "markdown", "notes", "markdown"],
        summary: "  Collaborative Markdown editor  ",
      });
      const second = buildDiscoveryDeclaration({
        summary: "Collaborative Markdown editor",
        tags: ["notes", "team", "markdown"],
        capabilities: ["edit", "collaborate", "read"],
        mode: "editor",
      });
      expect(first).toBe(second);
      expect(first).toBe(
        '{"version":1,"mode":"editor","capabilities":["collaborate","edit","read"],"tags":["markdown","notes","team"],"summary":"Collaborative Markdown editor"}\n',
      );

      const invalidInputs: unknown[] = [
        null,
        "editor",
        [],
        { mode: "runner" },
        { capabilities: ["read", "delete"] },
        { capabilities: "read" },
        { tags: ["BadUpper"] },
        { tags: ["-leading-dash"] },
        { tags: ["a".repeat(33)] },
        { tags: Array.from({ length: 17 }, (_, i) => `tag-${String(i)}`) },
        { summary: "   " },
        { summary: "x".repeat(281) },
        { summary: 42 },
        { mode: "viewer", unknownKey: true },
      ];
      for (const invalid of invalidInputs) {
        expect(() => buildDiscoveryDeclaration(invalid)).toThrow();
      }
    });

    it("UT-DISC-03: detects resources/ipab-discovery.v1.json collision when discovery is declared", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-disc-collision-"));
      try {
        await mkdir(join(dir, "src"), { recursive: true });
        await writeFile(join(dir, "src", "index.ts"), "export {};\n");
        await writeFile(
          join(dir, "package.json"),
          JSON.stringify({ name: "demo-app", version: "1.0.0" }),
        );
        await writeFile(
          join(dir, "ipab.yaml"),
          [
            "entry: app.cjs",
            "build:",
            "  strategy: ipab-prebuild",
            "  typecheck:",
            "    - config: tsconfig.json",
            "      entry: src/index.ts",
            "resources:",
            "  - ipab-discovery.v1.json",
            "discovery:",
            "  mode: viewer",
          ].join("\n"),
        );
        await expect(buildApp(dir, { includeSource: false })).rejects.toThrow(
          "conflicts with generated resources/ipab-discovery.v1.json",
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("UT-DISC-04: parses valid, missing, and invalid discovery sidecars safely", async () => {
      const validBytes = buildDiscoveryDeclaration({
        mode: "tool",
        capabilities: ["create", "export"],
        tags: ["cli", "batch"],
        summary: "Batch tool",
      })!;

      const makeBundle = (
        files: string[],
        payload?:
          string | Uint8Array | (() => Promise<ReadableStream<Uint8Array>>),
      ) => ({
        files,
        readFile: (path: string) => {
          if (typeof payload === "function") return payload();
          if (path !== discoveryResourcePath || payload === undefined) {
            return Promise.reject(new Error("missing"));
          }
          const bytes =
            typeof payload === "string"
              ? new TextEncoder().encode(payload)
              : payload;
          return Promise.resolve(new Response(bytes).body!);
        },
      });

      // Valid
      expect(
        await readDiscoveryDeclaration(
          makeBundle([discoveryResourcePath], validBytes),
        ),
      ).toEqual({
        status: "declared",
        discovery: {
          version: 1,
          mode: "tool",
          capabilities: ["create", "export"],
          tags: ["batch", "cli"],
          summary: "Batch tool",
        },
      });

      // Missing
      expect(
        await readDiscoveryDeclaration(makeBundle(["resources/app.cjs"])),
      ).toEqual({
        status: "missing",
        discovery: null,
      });

      // Directory prefix collision
      const dirCollision = await readDiscoveryDeclaration(
        makeBundle([`${discoveryResourcePath}/child.json`]),
      );
      expect(dirCollision.status).toBe("invalid");
      expect(dirCollision.discovery).toBeNull();
      expect(dirCollision.error).toContain("must be a file, not a directory");

      // Invalid payloads: corrupt JSON, wrong version, unknown field, > 8 KiB, invalid UTF-8
      const badPayloads: Array<{
        readonly input: string | Uint8Array;
        readonly expectedError: RegExp;
      }> = [
        { input: "{not-json", expectedError: /JSON|Expected property name/i },
        {
          input: JSON.stringify({ version: 2, mode: "viewer" }),
          expectedError: /discovery\.version must be 1/,
        },
        {
          input: JSON.stringify({ version: 1, mode: "viewer", extra: true }),
          expectedError: /unsupported field\(s\): extra/,
        },
        {
          input: JSON.stringify({ version: 1, mode: "unknown" }),
          expectedError: /discovery\.mode must be one of/,
        },
        {
          input: " ".repeat(8 * 1024 + 1),
          expectedError: /exceeds maximum size/,
        },
        {
          input: new Uint8Array([0xff, 0xfe, 0xfd]),
          expectedError: /encoded data|UTF-8|decode/i,
        },
      ];
      for (const { input, expectedError } of badPayloads) {
        const res = await readDiscoveryDeclaration(
          makeBundle([discoveryResourcePath], input),
        );
        expect(res.status).toBe("invalid");
        expect(res.discovery).toBeNull();
        expect(res.error).toMatch(expectedError);
      }
    });
  },
);
