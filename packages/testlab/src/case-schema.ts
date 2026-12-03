const text = { type: "string", minLength: 1, maxLength: 8192 };
const client = { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$" };
const clients = {
  type: "array",
  minItems: 1,
  maxItems: 32,
  uniqueItems: true,
  items: client,
};
const common = {
  id: client,
  expected: text,
  assert: {
    type: "array",
    minItems: 1,
    maxItems: 32,
    uniqueItems: true,
    items: { type: "string", pattern: "^[A-Za-z_$][A-Za-z0-9_$]*$" },
  },
};

/** The exact Content Bundle type accepted by this version of the runner. */
export const testcaseType = {
  contentType: "application/yaml",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["version", "title", "topology", "assertions", "steps"],
    properties: {
      version: { const: 1 },
      title: text,
      topology: {
        type: "object",
        additionalProperties: false,
        required: ["clients", "networks"],
        properties: {
          clients,
          networks: {
            type: "object",
            maxProperties: 32,
            propertyNames: client,
            additionalProperties: {
              type: "object",
              additionalProperties: false,
              required: ["clients"],
              properties: { clients },
            },
          },
        },
      },
      assertions: { type: "string", minLength: 1, maxLength: 256 },
      timeout: { type: "integer", minimum: 1, maximum: 3_600_000 },
      assertionTimeout: { type: "integer", minimum: 1, maximum: 30_000 },
      maxOutput: { type: "integer", minimum: 1, maximum: 16_777_216 },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 256,
        items: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              required: ["id", "client", "run", "expected", "assert"],
              properties: {
                ...common,
                client,
                run: { type: "string", minLength: 1, maxLength: 65_536 },
                timeout: { type: "integer", minimum: 1, maximum: 3_600_000 },
                retry: {
                  type: "object",
                  additionalProperties: false,
                  required: ["timeout"],
                  properties: {
                    timeout: {
                      type: "integer",
                      minimum: 1,
                      maximum: 3_600_000,
                    },
                    interval: {
                      type: "integer",
                      minimum: 50,
                      maximum: 60_000,
                    },
                  },
                },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              required: ["id", "copy", "expected", "assert"],
              properties: {
                ...common,
                copy: {
                  type: "object",
                  additionalProperties: false,
                  required: ["fromClient", "source", "toClient", "destination"],
                  properties: {
                    fromClient: client,
                    source: text,
                    toClient: client,
                    destination: text,
                  },
                },
              },
            },
          ],
        },
      },
    },
  },
};
