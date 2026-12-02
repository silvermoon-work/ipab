const text = { type: "string" };
const object = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({ type: "object", additionalProperties: false, required, properties });

export const checkSpecDefinition = {
  contentType: "application/yaml" as const,
  schema: object(
    {
      name: text,
      description: text,
      implementation: object({ entry: text }),
      parameter: object({ schema: { type: "object" } }),
      checkpoints: {
        type: "array",
        items: object(
          {
            id: text,
            title: text,
            description: text,
            instructions: {
              anyOf: [text, object({ path: text })],
            },
            handler: text,
            output: object(
              {
                description: text,
                fields: {
                  type: "array",
                  items: object({ name: text, description: text }),
                },
              },
              ["description"],
            ),
            rules: {
              type: "array",
              items: object({ code: text, description: text }),
            },
          },
          ["id", "title", "description", "instructions", "output", "rules"],
        ),
      },
    },
    ["name", "description", "parameter", "checkpoints"],
  ),
};
