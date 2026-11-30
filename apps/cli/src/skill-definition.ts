import type { openBundle } from "@ipab/bundle";
import { encodeSchema, parseData, type BundleType } from "@ipab/bundle";
import { bytes } from "./space.js";
import { HostError, object } from "./errors.js";

export const skillType: BundleType = {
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
export const skillSchema = await encodeSchema(skillType);
export async function skillIdentity(
  bundle: Awaited<ReturnType<typeof openBundle>>,
): Promise<string> {
  if (
    bundle.schemaKey !== skillSchema.cid.toString() ||
    bundle.manifest.entry !== "SKILL.md" ||
    bundle.validation.status !== "validated"
  )
    throw new HostError(
      "Skill must use the exact Skill type and a validated root SKILL.md entry.",
    );
  const metadata = object(
    parseData(
      await bytes(await bundle.readFile("SKILL.md"), 8 * 1024 * 1024),
      "text/markdown",
    ),
    "Skill frontmatter",
  );
  if (
    typeof metadata.name !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(metadata.name) ||
    metadata.name.length > 64
  )
    throw new HostError("Invalid Skill frontmatter name.");
  return metadata.name;
}
