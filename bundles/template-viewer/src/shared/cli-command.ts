import {
  hasParameterDefault,
  orderedParameterNames,
  type TemplateBundleViewData,
} from "./model.js";

export type ShellKind = "powershell" | "posix";

function quoteShell(value: string, shell: ShellKind): string {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) {
      throw new Error(
        "Cannot format a single-line CLI command containing control characters.",
      );
    }
  }
  return shell === "powershell"
    ? `'${value.replaceAll("'", "''")}'`
    : `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildRenderCommand(
  data: TemplateBundleViewData,
  inputs: Record<string, string>,
  shell: ShellKind,
  targetDir = "",
): { command: string | null; error: string | null } {
  try {
    const templateSelector = data.cid ?? data.sourceLabel;
    const projectName = inputs.name?.trim() || "my-project";
    const args = [
      "ipab",
      "templates",
      "render",
      quoteShell(templateSelector, shell),
      quoteShell(projectName, shell),
    ];
    if (targetDir.trim().length > 0) {
      args.push(quoteShell(targetDir.trim(), shell));
    }
    const description = inputs.description ?? "";
    if (description.length > 0) {
      args.push("--description", quoteShell(description, shell));
    }
    for (const name of orderedParameterNames(data.definition)) {
      if (name === "name" || name === "description") continue;
      const declaration = data.definition.parameters[name]!;
      const raw = inputs[name] ?? "";
      if (raw.length === 0) continue;
      if (hasParameterDefault(declaration)) {
        const defaultText =
          declaration.type === "string"
            ? String(declaration.default)
            : JSON.stringify(declaration.default);
        if (raw === defaultText) continue;
      }
      args.push("--param", quoteShell(`${name}=${raw}`, shell));
    }
    return { command: args.join(" "), error: null };
  } catch (cause) {
    return {
      command: null,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
