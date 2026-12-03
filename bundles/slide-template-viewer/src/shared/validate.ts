export interface PayloadValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return true;
  }
}

function validateNode(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  errors: string[],
): void {
  if ("const" in schema) {
    if (JSON.stringify(value) !== JSON.stringify(schema.const)) {
      errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    const serialized = JSON.stringify(value);
    const matched = schema.enum.some(
      (candidate) => JSON.stringify(candidate) === serialized,
    );
    if (!matched) {
      errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
      return;
    }
  }

  if (typeof schema.type === "string") {
    if (!matchesType(value, schema.type)) {
      errors.push(`${path}: expected ${schema.type}`);
      return;
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type.filter(
      (entry): entry is string => typeof entry === "string",
    );
    if (!allowed.some((entry) => matchesType(value, entry))) {
      errors.push(`${path}: expected one of ${allowed.join(", ")}`);
      return;
    }
  }

  if (typeof value === "string") {
    if (
      typeof schema.minLength === "number" &&
      value.length < schema.minLength
    ) {
      errors.push(`${path}: length must be >= ${String(schema.minLength)}`);
    }
    if (
      typeof schema.maxLength === "number" &&
      value.length > schema.maxLength
    ) {
      errors.push(`${path}: length must be <= ${String(schema.maxLength)}`);
    }
    if (typeof schema.pattern === "string") {
      if (!new RegExp(schema.pattern).test(value)) {
        errors.push(`${path}: must match pattern ${schema.pattern}`);
      }
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: must be >= ${String(schema.minimum)}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: must be <= ${String(schema.maximum)}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: must have >= ${String(schema.minItems)} items`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: must have <= ${String(schema.maxItems)} items`);
    }
    if (isRecord(schema.items)) {
      for (let index = 0; index < value.length; index += 1) {
        validateNode(
          schema.items,
          value[index],
          `${path}[${String(index)}]`,
          errors,
        );
      }
    }
  }

  if (isRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const field of schema.required) {
        if (typeof field === "string" && !(field in value)) {
          errors.push(`${path}: missing required property "${field}"`);
        }
      }
    }
    const properties = isRecord(schema.properties)
      ? schema.properties
      : undefined;
    for (const [key, propValue] of Object.entries(value)) {
      const propSchema = properties?.[key];
      if (isRecord(propSchema)) {
        validateNode(propSchema, propValue, `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: additional property is not allowed`);
      } else if (isRecord(schema.additionalProperties)) {
        validateNode(
          schema.additionalProperties,
          propValue,
          `${path}.${key}`,
          errors,
        );
      }
    }
  }
}

export function validateJsonPayload(
  schema: Readonly<Record<string, unknown>>,
  jsonText: string,
): PayloadValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, errors: [`Invalid JSON: ${message}`] };
  }
  const errors: string[] = [];
  validateNode(schema, parsed, "$", errors);
  return { ok: errors.length === 0, errors };
}
