export const name = "notes/onboarding";
export const manifest = {
  title: "LAN onboarding receipt note",
  description:
    "Published by an approved ordinary member through the owner Pivot.",
  entry: "note.json",
  type: ".bundle-type.yaml",
};
export const type = {
  contentType: "application/json",
  schema: {
    type: "object",
    properties: {
      message: { type: "string", const: "Hello from the LAN member — v7" },
      version: { type: "integer", const: 7 },
    },
    required: ["message", "version"],
    additionalProperties: false,
  },
};
export const content =
  '{"message":"Hello from the LAN member — v7","version":7}\n';
