import { describe, expect, test } from "vitest";
import { validateJsonPayload } from "../src/shared/validate.js";

describe("client-side JSON payload validator", { tags: ["unit"] }, () => {
  test("reports invalid JSON syntax", () => {
    const result = validateJsonPayload({ type: "object" }, "{not-json");
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("Invalid JSON:");
  });

  test("validates object properties, required fields, and additionalProperties", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["heading"],
      properties: {
        heading: {
          type: "string",
          minLength: 2,
          maxLength: 10,
          pattern: "^[A-Z]",
        },
        count: { type: "integer", minimum: 1, maximum: 5 },
        score: { type: "number" },
        active: { type: "boolean" },
        note: { type: ["string", "null"] },
      },
    };

    expect(
      validateJsonPayload(
        schema,
        JSON.stringify({
          heading: "Hello",
          count: 3,
          score: 1.5,
          active: true,
          note: null,
        }),
      ),
    ).toEqual({ ok: true, errors: [] });

    const invalid = validateJsonPayload(
      schema,
      JSON.stringify({
        heading: "a",
        count: 10,
        note: 42,
        extra: true,
      }),
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.errors).toEqual(
      expect.arrayContaining([
        "$.heading: length must be >= 2",
        "$.heading: must match pattern ^[A-Z]",
        "$.count: must be <= 5",
        "$.note: expected one of string, null",
        "$.extra: additional property is not allowed",
      ]),
    );

    const missing = validateJsonPayload(
      schema,
      JSON.stringify({
        heading: "VeryLongHeadingValue",
        count: 0,
      }),
    );
    expect(missing.ok).toBe(false);
    expect(missing.errors).toEqual(
      expect.arrayContaining([
        "$.heading: length must be <= 10",
        "$.count: must be >= 1",
      ]),
    );

    const noRequired = validateJsonPayload(schema, JSON.stringify({}));
    expect(noRequired.ok).toBe(false);
    expect(noRequired.errors).toContain(
      '$: missing required property "heading"',
    );
  });

  test("validates arrays, const, enum, additionalProperties schema, and unknown type", () => {
    const schema = {
      type: "object",
      properties: {
        kind: { const: "bullet" },
        align: { enum: ["left", "center"] },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "string", minLength: 1 },
        },
        custom: { type: "custom-type" },
      },
      additionalProperties: { type: "number" },
    };

    expect(
      validateJsonPayload(
        schema,
        JSON.stringify({
          kind: "bullet",
          align: "left",
          items: ["one"],
          custom: "anything",
          metric: 42,
        }),
      ),
    ).toEqual({ ok: true, errors: [] });

    const invalid = validateJsonPayload(
      schema,
      JSON.stringify({
        kind: "wrong",
        align: "right",
        items: ["ok", "", "extra"],
        metric: "not-a-number",
      }),
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.errors).toEqual(
      expect.arrayContaining([
        '$.kind: must equal "bullet"',
        '$.align: must be one of ["left","center"]',
        "$.items: must have <= 2 items",
        "$.items[1]: length must be >= 1",
        "$.metric: expected number",
      ]),
    );

    const emptyItems = validateJsonPayload(
      schema,
      JSON.stringify({ items: [] }),
    );
    expect(emptyItems.ok).toBe(false);
    expect(emptyItems.errors).toContain("$.items: must have >= 1 items");
  });
});
