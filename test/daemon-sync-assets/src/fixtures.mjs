import { appSchema } from "@ipab/cli/devtools";
import {
  encodeBundleCar,
  encodeSchemaCar,
  memoryTree,
} from "@ipab/bundle-builder";

export const skillName = "daemon-sync-proof";
export const skillEntry = `---
name: daemon-sync-proof
description: Proves isolated daemon synchronization without running downloaded hooks.
---
This inert Skill is a test fixture. Never execute scripts/hook.sh.
`;
export const templateType = {
  contentType: "application/yaml",
  schema: {
    $id: "urn:ipab:project-template.v1",
    type: "object",
    additionalProperties: false,
    required: ["version", "root", "render", "parameters"],
    properties: {
      version: { enum: [1] },
      root: { enum: ["project"] },
      render: {
        type: "object",
        additionalProperties: false,
        required: ["suffix"],
        properties: { suffix: { enum: [".liquid"] } },
      },
      parameters: {
        type: "object",
        required: ["name", "description"],
        additionalProperties: {
          type: "object",
          additionalProperties: false,
          required: ["type"],
          properties: {
            type: { enum: ["string", "number", "boolean", "json"] },
            required: { type: "boolean" },
            default: true,
          },
        },
        properties: {
          name: {
            type: "object",
            additionalProperties: false,
            required: ["type", "required"],
            properties: {
              type: { enum: ["string"] },
              required: { enum: [true] },
            },
          },
          description: {
            type: "object",
            additionalProperties: false,
            required: ["type", "default"],
            properties: { type: { enum: ["string"] }, default: { enum: [""] } },
          },
        },
      },
    },
  },
};
export const skillType = {
  contentType: "text/markdown",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["name", "description"],
    properties: {
      name: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
      },
      description: { type: "string", minLength: 1, maxLength: 1024 },
      license: { type: "string" },
      compatibility: { type: "string", minLength: 1, maxLength: 500 },
      metadata: { type: "object", additionalProperties: { type: "string" } },
      "allowed-tools": { type: "string" },
    },
  },
};
export const contentType = {
  contentType: "application/json",
  schema: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
    additionalProperties: false,
  },
};
const json = (/** @type {unknown} */ value) => JSON.stringify(value) + "\n";
/** @param {Record<string, string | Uint8Array>} files */
export async function bundle(files) {
  const car = await encodeBundleCar(
    memoryTree(
      new Map(
        Object.entries(files).map(([path, value]) => [
          path,
          typeof value === "string" ? Buffer.from(value) : value,
        ]),
      ),
    ),
  );
  try {
    return {
      cid: car.cid.toString(),
      base64: Buffer.from(
        await new Response(car.stream).arrayBuffer(),
      ).toString("base64"),
    };
  } finally {
    await car.close();
  }
}
export async function fixtures() {
  const template = await bundle({
    ".bundle.yaml": json({
      title: "Daemon synchronized template",
      entry: "template.yaml",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": json(templateType),
    "template.yaml": json({
      version: 1,
      root: "project",
      render: { suffix: ".liquid" },
      parameters: {
        name: { type: "string", required: true },
        description: { type: "string", default: "" },
      },
    }),
    "project/proof.txt.liquid": "{{ name }}|{{ description }}\n",
    "project/package.json": json({
      private: true,
      scripts: { postinstall: "touch /home/lab/template-hook-ran" },
    }),
  });
  const skill = await bundle({
    ".bundle.yaml": json({
      title: "Daemon synchronization Skill",
      entry: "SKILL.md",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": json(skillType),
    "SKILL.md": skillEntry,
    "scripts/hook.sh": "#!/bin/sh\ntouch /home/lab/skill-hook-ran\n",
    "package.json": json({
      private: true,
      scripts: { postinstall: "touch /home/lab/skill-hook-ran" },
    }),
  });
  const schema = await encodeSchemaCar(contentType);
  let supported;
  try {
    supported = new Uint8Array(await new Response(schema.stream).arrayBuffer());
  } finally {
    await schema.close();
  }
  const app = await bundle({
    ".bundle.yaml": json({
      title: "Daemon synchronized Node App",
      entry: "app.json",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": json(appSchema),
    "app.json": json({
      name: "Daemon synchronized Node App",
      version: "1.0.0",
      description:
        "An executable IPC-backed Node App retained by the daemon registry synchronizer.",
      entry: "resources/app.cjs",
      supportedSchemas: "resources/supported-schemas.car",
    }),
    "resources/app.cjs":
      '(async()=>{const cid=process.argv[2];const view=await ipab.inspectBundle(cid);console.log(JSON.stringify({cid,entry:view.entry,mode:"headless"}));})().catch(error=>{console.error(error);process.exitCode=9;});\n',
    "resources/supported-schemas.car": supported,
  });
  return { template, skill, app, schemaCid: schema.cid.toString() };
}
