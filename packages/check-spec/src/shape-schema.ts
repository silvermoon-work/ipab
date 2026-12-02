const text = { type: "string", minLength: 1, pattern: "\\S" };
const safeMjsPath = {
  type: "string",
  minLength: 5,
  maxLength: 1024,
  pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:/[a-zA-Z0-9][a-zA-Z0-9._-]*)*\\.mjs$",
};
const jsIdentifier = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z_$][A-Za-z0-9_$]*$",
};
const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({ type: "object", properties, required, additionalProperties: false });

export const checkBundleSpecSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  ...object(
    {
      name: text,
      description: text,
      implementation: object({ entry: safeMjsPath }),
      parameter: object({
        schema: {
          type: "object",
          required: ["type"],
          properties: { type: { const: "object" } },
        },
      }),
      checkpoints: {
        type: "array",
        minItems: 1,
        items: object(
          {
            id: {
              type: "string",
              pattern: "^[a-z0-9]+(?:[._-][a-z0-9]+)*$",
              not: {
                pattern: "^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\\.|$)",
              },
            },
            title: text,
            description: text,
            instructions: text,
            handler: jsIdentifier,
            output: object(
              {
                description: text,
                fields: {
                  type: "array",
                  minItems: 1,
                  items: object({ name: text, description: text }),
                },
              },
              ["description"],
            ),
            rules: {
              type: "array",
              minItems: 1,
              items: object({ code: text, description: text }),
            },
          },
          ["id", "title", "description", "instructions", "output", "rules"],
        ),
      },
    },
    ["name", "description", "parameter", "checkpoints"],
  ),
} as const;
