import {
  CallToolResultSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

const MAX_BYTES = 786_432;
const encoder = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function validateData(value: unknown): void {
  const ancestors = new Set<object>();
  let minimumBytes = 0;
  const visit = (item: unknown): void => {
    if (typeof item === "string") minimumBytes += item.length;
    else minimumBytes++;
    if (minimumBytes > MAX_BYTES) throw new Error("Tool data exceeds 768 KiB");
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item))
    )
      return;
    if (
      typeof item !== "object" ||
      (!Array.isArray(item) && !isPlainObject(item)) ||
      (Array.isArray(item) &&
        Object.getPrototypeOf(item) !== Array.prototype) ||
      ancestors.has(item)
    )
      throw new Error("Tool data must contain only acyclic plain JSON data");
    ancestors.add(item);
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (Object.getOwnPropertySymbols(item).length > 0) {
      throw new Error("Tool data must not contain symbol keys");
    }
    if (
      Array.isArray(item) &&
      (Object.keys(item).length !== item.length ||
        Object.keys(item).some((key, index) => key !== String(index)))
    )
      throw new Error("Tool data requires dense JSON arrays");
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (Array.isArray(item) && key === "length") continue;
      if (!descriptor.enumerable || !("value" in descriptor)) {
        throw new Error(
          "Tool data must contain enumerable data properties only",
        );
      }
      if (!Array.isArray(item)) minimumBytes += key.length;
      visit(descriptor.value);
    }
    ancestors.delete(item);
  };
  visit(value);
  if (encoder.encode(JSON.stringify(value)).byteLength > MAX_BYTES) {
    throw new Error("Tool data exceeds 768 KiB");
  }
}

export function cloneToolArguments(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value))
    throw new Error("Tool arguments must be a plain JSON object");
  validateData(value);
  return structuredClone(value);
}

export function cloneToolResult(value: unknown): CallToolResult {
  if (!isPlainObject(value))
    throw new Error("Tool result must be a plain JSON object");
  validateData(value);
  if (!Object.hasOwn(value, "content") || !Array.isArray(value["content"])) {
    throw new Error("Tool result requires an explicit content array");
  }
  if (!CallToolResultSchema.safeParse(value).success) {
    throw new Error(
      "Tool result does not match the native CallToolResult schema",
    );
  }
  const meta = value["_meta"];
  if (
    isPlainObject(meta) &&
    ["io.ipab/session-call", "io.ipab/session-view"].some((key) =>
      Object.hasOwn(meta, key),
    )
  ) {
    throw new Error("Tool result uses reserved session routing metadata");
  }
  // Keep the original standard/extension fields, not the schema's projection.
  return structuredClone(value) as CallToolResult;
}

export function operatorEnvelope(value: unknown): {
  readonly model: unknown;
  readonly result?: unknown;
} {
  if (!isPlainObject(value))
    throw new Error("Operator must return { model, result? }");
  const model = Object.getOwnPropertyDescriptor(value, "model");
  const result = Object.getOwnPropertyDescriptor(value, "result");
  if (!model || !("value" in model) || (result && !("value" in result))) {
    throw new Error("Operator must return data properties { model, result? }");
  }
  return { model: model.value, ...(result ? { result: result.value } : {}) };
}
