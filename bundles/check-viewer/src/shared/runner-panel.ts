import {
  createElement,
  useContext,
  useMemo,
  useState,
  type ReactElement,
} from "react";
import type { CheckBundleSpec } from "@ipab/check-spec";
import { CheckRunnerContext } from "./runner-context.js";
import type { CheckRunResponse } from "./types.js";

interface SchemaField {
  readonly name: string;
  readonly type: "string" | "number" | "integer" | "boolean" | "json";
  readonly required: boolean;
  readonly description?: string;
  readonly enumValues?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function extractSchemaFields(
  schema: Record<string, unknown>,
): readonly SchemaField[] {
  if (schema.type !== "object" || !isRecord(schema.properties)) return [];
  const requiredSet = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter(
          (item): item is string => typeof item === "string",
        )
      : [],
  );
  const fields: SchemaField[] = [];
  for (const [name, raw] of Object.entries(schema.properties)) {
    const def = isRecord(raw) ? raw : {};
    const rawType = def.type;
    let type: SchemaField["type"] = "json";
    if (
      rawType === "string" ||
      rawType === "number" ||
      rawType === "integer" ||
      rawType === "boolean"
    ) {
      type = rawType;
    }
    const enumValues =
      type === "string" &&
      Array.isArray(def.enum) &&
      def.enum.every((item): item is string => typeof item === "string")
        ? def.enum
        : undefined;
    fields.push({
      name,
      type,
      required: requiredSet.has(name),
      ...(typeof def.description === "string"
        ? { description: def.description }
        : {}),
      ...(enumValues ? { enumValues } : {}),
    });
  }
  return fields;
}

export function buildInputFromForm(
  fields: readonly SchemaField[],
  values: Readonly<Record<string, string | boolean>>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = values[field.name];
    if (field.type === "boolean") {
      if (raw !== undefined || field.required)
        result[field.name] = Boolean(raw);
      continue;
    }
    const text = typeof raw === "string" ? raw : "";
    if (!text && !field.required) continue;
    if (field.type === "string") {
      result[field.name] = text;
    } else if (field.type === "number" || field.type === "integer") {
      if (!text.trim()) {
        if (field.required)
          throw new Error(`字段 "${field.name}" 需要填写数字。`);
        continue;
      }
      const parsed = Number(text);
      if (!Number.isFinite(parsed))
        throw new Error(`字段 "${field.name}" 不是有效数字。`);
      if (field.type === "integer" && !Number.isInteger(parsed))
        throw new Error(`字段 "${field.name}" 必须为整数。`);
      result[field.name] = parsed;
    } else {
      if (!text.trim()) {
        if (field.required)
          throw new Error(`字段 "${field.name}" 需要填写 JSON 值。`);
        continue;
      }
      try {
        result[field.name] = JSON.parse(text) as unknown;
      } catch (cause) {
        throw new Error(`字段 "${field.name}" 不是合法 JSON。`, { cause });
      }
    }
  }
  return result;
}

function initialFormValues(
  fields: readonly SchemaField[],
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of fields) {
    if (field.type === "boolean") values[field.name] = false;
    else if (field.enumValues && field.enumValues.length > 0 && field.required)
      values[field.name] = field.enumValues[0]!;
    else values[field.name] = "";
  }
  return values;
}

export function CheckExecutionBar({
  spec,
}: {
  readonly spec: CheckBundleSpec;
}): ReactElement {
  const bridge = useContext(CheckRunnerContext);
  const entry = spec.implementation?.entry;
  const boundCount = spec.checkpoints.filter((cp) =>
    Boolean(cp.handler && cp.handler.trim()),
  ).length;
  const totalCount = spec.checkpoints.length;
  const allBound =
    Boolean(entry) && totalCount > 0 && boundCount === totalCount;

  const fields = useMemo(
    () => extractSchemaFields(spec.parameter.schema),
    [spec.parameter.schema],
  );
  const hasSimpleForm = fields.length > 0;

  const [panelOpen, setPanelOpen] = useState(false);
  const [inputMode, setInputMode] = useState<"form" | "json">(
    hasSimpleForm ? "form" : "json",
  );
  const [formValues, setFormValues] = useState<
    Record<string, string | boolean>
  >(() => initialFormValues(fields));
  const [jsonText, setJsonText] = useState("{}");
  const [running, setRunning] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);
  const [result, setResult] = useState<CheckRunResponse | null>(null);

  const statusLabel = !entry
    ? "仅 Spec 定义（无可执行实现）"
    : allBound
      ? `可执行实现（${entry}）· ${String(boundCount)}/${String(totalCount)} 个检查点已绑定 handler`
      : `部分实现（${entry}）· ${String(boundCount)}/${String(totalCount)} 个检查点已绑定 handler（不可执行）`;

  const statusTone = !entry
    ? "cv-badge-muted"
    : allBound
      ? "cv-badge-ready"
      : "cv-badge-warn";

  const switchToJson = () => {
    try {
      const built = buildInputFromForm(fields, formValues);
      setJsonText(JSON.stringify(built, null, 2));
      setClientError(null);
    } catch {
      // Keep existing jsonText if form has incomplete/invalid values.
    }
    setInputMode("json");
  };

  const switchToForm = () => {
    try {
      const parsed: unknown = JSON.parse(jsonText);
      if (isRecord(parsed)) {
        const next = initialFormValues(fields);
        for (const field of fields) {
          if (!Object.hasOwn(parsed, field.name)) continue;
          const val = parsed[field.name];
          if (field.type === "boolean") next[field.name] = Boolean(val);
          else if (
            field.type === "string" ||
            field.type === "number" ||
            field.type === "integer"
          )
            next[field.name] =
              typeof val === "string" || typeof val === "number"
                ? String(val)
                : "";
          else next[field.name] = JSON.stringify(val);
        }
        setFormValues(next);
      }
      setClientError(null);
    } catch {
      setClientError("当前原始 JSON 无法解析，已保留上次表单内容。");
    }
    setInputMode("form");
  };

  const handleRun = async () => {
    setClientError(null);
    if (!bridge.invoke) {
      setClientError("当前环境未连接到 Check 执行引擎。");
      return;
    }
    let payload: unknown;
    try {
      if (inputMode === "form" && hasSimpleForm) {
        payload = buildInputFromForm(fields, formValues);
      } else {
        if (!jsonText.trim()) throw new Error("请输入 JSON 参数。");
        payload = JSON.parse(jsonText) as unknown;
      }
    } catch (error) {
      setClientError(error instanceof Error ? error.message : String(error));
      return;
    }
    setRunning(true);
    setResult(null);
    try {
      const response = await bridge.invoke(payload);
      setResult(response);
    } catch (error) {
      setResult({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRunning(false);
    }
  };

  const failedCheckpoint =
    result && result.ok && !result.pass
      ? spec.checkpoints.find((cp) => cp.id === result.checkpoint)
      : undefined;

  return createElement(
    "section",
    { className: "cv-exec-bar", "aria-label": "Check 实现与运行" },
    createElement(
      "div",
      { className: "cv-exec-header" },
      createElement(
        "span",
        { className: `cv-badge ${statusTone}` },
        statusLabel,
      ),
      createElement(
        "div",
        { className: "cv-exec-actions" },
        createElement(
          "details",
          { className: "cv-handlers-details" },
          createElement("summary", null, "检查点 Handler 绑定"),
          createElement(
            "ul",
            { className: "cv-handlers-list" },
            spec.checkpoints.map((cp) =>
              createElement(
                "li",
                { key: cp.id },
                createElement("code", null, cp.id),
                "（",
                cp.title,
                "）：",
                cp.handler
                  ? createElement(
                      "code",
                      { className: "cv-handler-bound" },
                      cp.handler,
                    )
                  : createElement(
                      "span",
                      { className: "cv-handler-missing" },
                      "未绑定",
                    ),
              ),
            ),
          ),
        ),
        allBound
          ? createElement(
              "button",
              {
                type: "button",
                className: "cv-btn cv-btn-primary",
                "aria-expanded": panelOpen,
                onClick: () => {
                  setPanelOpen((open) => !open);
                },
              },
              panelOpen ? "收起运行面板" : "运行检查",
            )
          : null,
      ),
    ),
    allBound && panelOpen
      ? createElement(
          "div",
          {
            className: "cv-runner-panel",
            role: "region",
            "aria-label": "运行检查面板",
          },
          createElement(
            "div",
            { className: "cv-runner-toolbar" },
            createElement("strong", null, "输入参数"),
            createElement(
              "div",
              { className: "cv-mode-tabs", role: "tablist" },
              hasSimpleForm
                ? createElement(
                    "button",
                    {
                      type: "button",
                      role: "tab",
                      "aria-selected": inputMode === "form",
                      className: `cv-tab${inputMode === "form" ? " cv-tab-active" : ""}`,
                      onClick: switchToForm,
                    },
                    "表单输入",
                  )
                : null,
              createElement(
                "button",
                {
                  type: "button",
                  role: "tab",
                  "aria-selected": inputMode === "json" || !hasSimpleForm,
                  className: `cv-tab${inputMode === "json" || !hasSimpleForm ? " cv-tab-active" : ""}`,
                  onClick: switchToJson,
                },
                "原始 JSON",
              ),
            ),
          ),
          inputMode === "form" && hasSimpleForm
            ? createElement(
                "div",
                { className: "cv-form" },
                fields.map((field) => {
                  const id = `cv-field-${field.name}`;
                  const value = formValues[field.name];
                  let control: ReactElement;
                  if (field.type === "boolean") {
                    control = createElement("input", {
                      id,
                      type: "checkbox",
                      checked: Boolean(value),
                      onChange: (
                        event: React.ChangeEvent<HTMLInputElement>,
                      ) => {
                        const checked = event.target.checked;
                        setFormValues((prev) => ({
                          ...prev,
                          [field.name]: checked,
                        }));
                      },
                    });
                  } else if (field.enumValues) {
                    control = createElement(
                      "select",
                      {
                        id,
                        value: typeof value === "string" ? value : "",
                        onChange: (
                          event: React.ChangeEvent<HTMLSelectElement>,
                        ) => {
                          const next = event.target.value;
                          setFormValues((prev) => ({
                            ...prev,
                            [field.name]: next,
                          }));
                        },
                      },
                      field.required
                        ? null
                        : createElement("option", { value: "" }, "（未指定）"),
                      field.enumValues.map((option) =>
                        createElement(
                          "option",
                          { key: option, value: option },
                          option,
                        ),
                      ),
                    );
                  } else {
                    control = createElement("input", {
                      id,
                      type:
                        field.type === "number" || field.type === "integer"
                          ? "number"
                          : "text",
                      step: field.type === "integer" ? "1" : "any",
                      value: typeof value === "string" ? value : "",
                      placeholder:
                        field.type === "json" ? "JSON 值" : undefined,
                      onChange: (
                        event: React.ChangeEvent<HTMLInputElement>,
                      ) => {
                        const next = event.target.value;
                        setFormValues((prev) => ({
                          ...prev,
                          [field.name]: next,
                        }));
                      },
                    });
                  }
                  return createElement(
                    "div",
                    { key: field.name, className: "cv-field" },
                    createElement(
                      "label",
                      { htmlFor: id, className: "cv-label" },
                      createElement("code", null, field.name),
                      field.required
                        ? createElement(
                            "span",
                            { className: "cv-required", title: "必填" },
                            " *",
                          )
                        : null,
                      createElement(
                        "span",
                        { className: "cv-field-type" },
                        ` (${field.type})`,
                      ),
                    ),
                    control,
                    field.description
                      ? createElement(
                          "p",
                          { className: "cv-field-desc" },
                          field.description,
                        )
                      : null,
                  );
                }),
              )
            : createElement("textarea", {
                className: "cv-json-input",
                "aria-label": "原始 JSON 输入",
                rows: 6,
                value: jsonText,
                onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => {
                  setJsonText(event.target.value);
                },
              }),
          createElement(
            "div",
            { className: "cv-runner-submit" },
            createElement(
              "button",
              {
                type: "button",
                className: "cv-btn cv-btn-primary",
                disabled: running,
                onClick: () => {
                  void handleRun();
                },
              },
              running ? "运行中…" : "执行检查",
            ),
          ),
          clientError
            ? createElement(
                "div",
                { className: "cv-result cv-result-error", role: "alert" },
                createElement("strong", null, "输入错误："),
                clientError,
              )
            : null,
          result && !result.ok
            ? createElement(
                "div",
                { className: "cv-result cv-result-error", role: "alert" },
                createElement("strong", null, "执行错误："),
                result.error,
              )
            : null,
          result && result.ok && result.pass
            ? createElement(
                "div",
                { className: "cv-result cv-result-pass", role: "status" },
                createElement("strong", null, "检查通过"),
                createElement(
                  "p",
                  null,
                  "完成检查点：",
                  createElement("code", null, result.checkpoint),
                  `（共通过 ${String(result.passedCheckpoints.length)} 个检查点）`,
                ),
                createElement(
                  "ol",
                  { className: "cv-steps-list" },
                  result.steps.map((step) =>
                    createElement(
                      "li",
                      { key: step.id },
                      createElement("code", null, step.id),
                      ` · ${step.title} — 通过`,
                    ),
                  ),
                ),
              )
            : null,
          result && result.ok && !result.pass
            ? createElement(
                "div",
                { className: "cv-result cv-result-fail", role: "status" },
                createElement("strong", null, "检查未通过"),
                createElement(
                  "p",
                  null,
                  "停在检查点：",
                  createElement("code", null, result.checkpoint),
                  failedCheckpoint ? `（${failedCheckpoint.title}）` : "",
                ),
                createElement(
                  "ol",
                  { className: "cv-steps-list" },
                  result.steps.map((step) =>
                    createElement(
                      "li",
                      { key: step.id },
                      createElement("code", null, step.id),
                      ` · ${step.title} — ${step.pass ? "通过" : "未通过"}`,
                    ),
                  ),
                ),
                createElement("h4", null, "发现的问题"),
                createElement(
                  "ul",
                  { className: "cv-problems-list" },
                  result.problems.map((problem, index) => {
                    const rule = failedCheckpoint?.rules.find(
                      (item) => item.code === problem.code,
                    );
                    return createElement(
                      "li",
                      { key: `${problem.code}-${String(index)}` },
                      createElement("code", null, problem.code),
                      rule ? ` — ${rule.description}` : null,
                      createElement(
                        "pre",
                        { className: "cv-problem-context" },
                        JSON.stringify(problem.context, null, 2),
                      ),
                    );
                  }),
                ),
                failedCheckpoint
                  ? createElement(
                      "details",
                      { className: "cv-guidance", open: true },
                      createElement(
                        "summary",
                        null,
                        `检查点指引（${failedCheckpoint.title}）`,
                      ),
                      createElement(
                        "pre",
                        { className: "cv-guidance-text" },
                        failedCheckpoint.instructions,
                      ),
                    )
                  : null,
              )
            : null,
        )
      : null,
  );
}
