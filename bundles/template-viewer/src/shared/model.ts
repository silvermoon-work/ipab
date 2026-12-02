export const canonicalTemplateSchemaCid =
  "bafyreieosvcalrhqa3brr3zmxuoryztfmqez2y5ugb37kgrsamvq6n6v5u";

export interface TemplateParameter {
  type: "string" | "number" | "boolean" | "json";
  required?: boolean;
  default?: unknown;
}

export interface TemplateDefinition {
  version: 1;
  root: "project";
  render: { suffix: ".liquid" };
  parameters: Record<string, TemplateParameter>;
}

export interface TemplateProjectFile {
  sourcePath: string;
  outputPath: string;
  isLiquid: boolean;
  encoding: "utf8" | "base64";
  content: string;
  sizeBytes: number;
  truncated: boolean;
}

export interface TemplateBundleViewData {
  mode: "cid" | "folder";
  sourceLabel: string;
  cid: string | null;
  title: string;
  description: string;
  entry: string;
  schemaCid: string;
  definition: TemplateDefinition;
  files: TemplateProjectFile[];
  totalBytes: number;
  truncatedCount: number;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

const forbiddenKeys = new Set(["constructor", "prototype", "__proto__"]);

function assertParameterName(name: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || forbiddenKeys.has(name))
    throw new Error(`Invalid template parameter name: ${name}.`);
}

function assertJsonData(value: unknown, depth = 0): void {
  if (depth > 32) throw new Error("Template parameter JSON is too deep.");
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (const item of value) assertJsonData(item, depth + 1);
    return;
  }
  const record = asRecord(value, "Template JSON parameter");
  for (const [key, child] of Object.entries(record)) {
    if (forbiddenKeys.has(key))
      throw new Error(`Unsafe template JSON key: ${key}.`);
    assertJsonData(child, depth + 1);
  }
}

function assertParameterValue(
  value: unknown,
  declaration: TemplateParameter,
  name: string,
): void {
  assertJsonData(value);
  if (declaration.type !== "json" && typeof value !== declaration.type)
    throw new Error(`Parameter "${name}" must be ${declaration.type}.`);
}

export function parseTemplateDefinition(value: unknown): TemplateDefinition {
  const root = asRecord(value, "Template definition");
  const render = asRecord(root.render, "Template render");
  if (
    root.version !== 1 ||
    root.root !== "project" ||
    render.suffix !== ".liquid" ||
    Object.keys(render).length !== 1 ||
    Object.keys(root).some(
      (key) => !["version", "root", "render", "parameters"].includes(key),
    )
  )
    throw new Error(
      "Template requires version: 1, root: project and render.suffix: .liquid.",
    );
  const parameters = asRecord(root.parameters, "Template parameters");
  const entries = Object.entries(parameters);
  if (entries.length > 64)
    throw new Error("Template supports at most 64 parameters.");
  for (const [name, item] of entries) {
    assertParameterName(name);
    const declaration = asRecord(item, `Template parameter ${name}`);
    if (
      !["string", "number", "boolean", "json"].includes(
        String(declaration.type),
      ) ||
      (declaration.required !== undefined &&
        typeof declaration.required !== "boolean") ||
      Object.keys(declaration).some(
        (key) => !["type", "required", "default"].includes(key),
      )
    )
      throw new Error(`Invalid template parameter declaration: ${name}.`);
    if (Object.hasOwn(declaration, "default"))
      assertParameterValue(
        declaration.default,
        declaration as unknown as TemplateParameter,
        name,
      );
  }
  const nameParam = asRecord(parameters.name, "Template name parameter");
  const descriptionParam = asRecord(
    parameters.description,
    "Template description parameter",
  );
  if (
    nameParam.type !== "string" ||
    nameParam.required !== true ||
    Object.keys(nameParam).length !== 2 ||
    descriptionParam.type !== "string" ||
    descriptionParam.default !== "" ||
    Object.keys(descriptionParam).length !== 2
  )
    throw new Error(
      "Template must declare required string name and string description with default ''.",
    );
  return root as unknown as TemplateDefinition;
}

export function relativeTemplatePath(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.includes("//") ||
    normalized.includes("\0")
  )
    throw new Error(`Invalid template path: ${path}.`);
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    throw new Error(`Unsafe template path: ${path}.`);
  return normalized;
}

export function templateOutputPath(sourcePath: string): {
  outputPath: string;
  isLiquid: boolean;
} {
  const safe = relativeTemplatePath(sourcePath);
  if (!safe.startsWith("project/"))
    throw new Error(`Template file must live under project/: ${sourcePath}.`);
  const original = safe.slice("project/".length);
  const isLiquid = original.endsWith(".liquid");
  const outputPath = relativeTemplatePath(
    isLiquid ? original.slice(0, -".liquid".length) : original,
  );
  if (
    outputPath
      .split("/")
      .some(
        (part) =>
          ["node_modules", ".git", "dist"].includes(part.toLowerCase()) ||
          /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
      )
  )
    throw new Error(`Unsafe template output path: ${outputPath}.`);
  return { outputPath, isLiquid };
}

export function assertUniqueOutputPaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    const key = path.toLowerCase();
    for (const existing of seen) {
      if (
        existing === key ||
        existing.startsWith(`${key}/`) ||
        key.startsWith(`${existing}/`)
      )
        throw new Error(
          `Duplicate or overlapping template output path: ${path}.`,
        );
    }
    seen.add(key);
  }
}

export function hasParameterDefault(parameter: TemplateParameter): boolean {
  return Object.hasOwn(parameter, "default");
}

export function orderedParameterNames(
  definition: TemplateDefinition,
): string[] {
  const names = Object.keys(definition.parameters).sort();
  return [
    "name",
    "description",
    ...names.filter((name) => name !== "name" && name !== "description"),
  ].filter((name) => Object.hasOwn(definition.parameters, name));
}

export function defaultInputText(
  name: string,
  parameter: TemplateParameter,
): string {
  if (name === "name") return "my-project";
  if (hasParameterDefault(parameter)) {
    return parameter.type === "string"
      ? String(parameter.default)
      : JSON.stringify(parameter.default);
  }
  if (!parameter.required) return "";
  switch (parameter.type) {
    case "string":
      return `example-${name}`;
    case "number":
      return "0";
    case "boolean":
      return "false";
    case "json":
      return "{}";
  }
}

export function initialParameterInputs(
  definition: TemplateDefinition,
): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const name of orderedParameterNames(definition)) {
    inputs[name] = defaultInputText(name, definition.parameters[name]!);
  }
  return inputs;
}

export type ParameterResolution =
  | {
      ok: true;
      values: Record<string, unknown>;
      errors: Record<string, string>;
    }
  | {
      ok: false;
      values: Record<string, unknown>;
      errors: Record<string, string>;
    };

export function resolveParameterValues(
  definition: TemplateDefinition,
  inputs: Record<string, string>,
): ParameterResolution {
  const values: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const name of orderedParameterNames(definition)) {
    const declaration = definition.parameters[name]!;
    const raw = inputs[name] ?? "";
    const required =
      Boolean(declaration.required) && !hasParameterDefault(declaration);
    if (declaration.type === "string") {
      if (required && raw.length === 0) {
        errors[name] = `Parameter "${name}" is required.`;
      } else {
        values[name] = raw;
      }
      continue;
    }
    if (raw.trim().length === 0) {
      if (hasParameterDefault(declaration)) {
        values[name] = declaration.default;
      } else if (required) {
        errors[name] = `Parameter "${name}" is required (${declaration.type}).`;
      } else {
        values[name] = null;
      }
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      assertParameterValue(parsed, declaration, name);
      values[name] = parsed;
    } catch (error) {
      errors[name] =
        error instanceof Error
          ? error.message
          : `Parameter "${name}" requires valid JSON (${declaration.type}).`;
    }
  }
  return Object.keys(errors).length === 0
    ? { ok: true, values, errors }
    : { ok: false, values, errors };
}

export function isTemplateBundleViewData(
  value: unknown,
): value is TemplateBundleViewData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record.mode === "cid" || record.mode === "folder") &&
    typeof record.sourceLabel === "string" &&
    (record.cid === null || typeof record.cid === "string") &&
    typeof record.title === "string" &&
    typeof record.description === "string" &&
    typeof record.entry === "string" &&
    typeof record.schemaCid === "string" &&
    Array.isArray(record.files) &&
    typeof record.definition === "object" &&
    record.definition !== null
  );
}
