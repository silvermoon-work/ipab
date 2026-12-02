import { useEffect, useMemo, useState } from "react";
import { buildRenderCommand, type ShellKind } from "./cli-command.js";
import { buildFileTree, type FileTreeNode } from "./file-tree.js";
import {
  hasParameterDefault,
  initialParameterInputs,
  orderedParameterNames,
  resolveParameterValues,
  type TemplateBundleViewData,
  type TemplateParameter,
} from "./model.js";
import {
  renderedFileBytes,
  renderTemplateFiles,
  type RenderedTemplateFile,
} from "./render.js";
import { buildZipArchive } from "./zip.js";

type ViewMode = "rendered" | "source" | "split";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function safeDownloadName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "project";
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

async function copyText(text: string): Promise<boolean> {
  const clipboard = navigator.clipboard as Clipboard | undefined;
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function TemplateViewer({ data }: { data: TemplateBundleViewData }) {
  const paramNames = useMemo(
    () => orderedParameterNames(data.definition),
    [data.definition],
  );
  const [inputs, setInputs] = useState<Record<string, string>>(() =>
    initialParameterInputs(data.definition),
  );
  const [selectedPath, setSelectedPath] = useState<string>(
    () => data.files[0]?.outputPath ?? "",
  );
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [viewMode, setViewMode] = useState<ViewMode>("rendered");
  const [shell, setShell] = useState<ShellKind>("powershell");
  const [targetDir, setTargetDir] = useState("");
  const [commandStatus, setCommandStatus] = useState<string>("");
  const [fileStatus, setFileStatus] = useState<string>("");
  const [exportStatus, setExportStatus] = useState<string>("");

  // Preserve user edits across folder-watch reloads while adopting added/removed parameters.
  useEffect(() => {
    setInputs((previous) => {
      const defaults = initialParameterInputs(data.definition);
      const next: Record<string, string> = {};
      for (const name of orderedParameterNames(data.definition)) {
        next[name] = Object.hasOwn(previous, name)
          ? previous[name]!
          : defaults[name]!;
      }
      return next;
    });
  }, [data.definition]);

  useEffect(() => {
    if (!data.files.some((file) => file.outputPath === selectedPath)) {
      setSelectedPath(data.files[0]?.outputPath ?? "");
    }
  }, [data.files, selectedPath]);

  const resolution = useMemo(
    () => resolveParameterValues(data.definition, inputs),
    [data.definition, inputs],
  );

  const renderedFiles = useMemo<RenderedTemplateFile[]>(() => {
    if (!resolution.ok) {
      return data.files.map((file) => ({
        file,
        renderedText:
          !file.isLiquid && file.encoding === "utf8" ? file.content : null,
        error: file.isLiquid
          ? "Fix parameter validation errors to preview."
          : null,
      }));
    }
    return renderTemplateFiles(data.files, resolution.values);
  }, [data.files, resolution]);

  const selected =
    renderedFiles.find((entry) => entry.file.outputPath === selectedPath) ??
    renderedFiles[0];

  const fileTree = useMemo(() => buildFileTree(renderedFiles), [renderedFiles]);

  const cliCommand = useMemo(
    () => buildRenderCommand(data, inputs, shell, targetDir),
    [data, inputs, shell, targetDir],
  );

  const renderErrorCount = renderedFiles.filter(
    (item) => item.error !== null,
  ).length;
  const liquidCount = data.files.filter((file) => file.isLiquid).length;
  const canExportZip =
    resolution.ok &&
    renderErrorCount === 0 &&
    data.truncatedCount === 0 &&
    renderedFiles.length > 0;

  function updateInput(name: string, value: string) {
    setInputs((prev) => ({ ...prev, [name]: value }));
    setExportStatus("");
  }

  function toggleDir(dirPath: string) {
    setCollapsedDirs((previous) => {
      const next = new Set(previous);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
  }

  function renderTreeNodes(nodes: readonly FileTreeNode[], depth: number) {
    return (
      <ul
        className={depth === 0 ? "tv-file-list" : "tv-tree-children"}
        role={depth === 0 ? "tree" : "group"}
      >
        {nodes.map((node) => {
          if (node.kind === "directory") {
            const isCollapsed = collapsedDirs.has(node.path);
            return (
              <li
                key={`dir:${node.path}`}
                role="treeitem"
                aria-expanded={!isCollapsed}
              >
                <button
                  type="button"
                  className={`tv-dir-item${isCollapsed && node.hasError ? " has-error" : ""}`}
                  style={{ paddingLeft: `${8 + depth * 14}px` }}
                  aria-expanded={!isCollapsed}
                  title={node.path}
                  onClick={() => {
                    toggleDir(node.path);
                  }}
                >
                  <span className="tv-dir-label">
                    <span className="tv-tree-chevron" aria-hidden="true">
                      {isCollapsed ? "▸" : "▾"}
                    </span>
                    <span className="tv-dir-name">{node.name}/</span>
                  </span>
                  {isCollapsed && node.hasError && (
                    <span className="tv-file-tags">
                      <span className="tv-badge tv-badge-error">!</span>
                    </span>
                  )}
                </button>
                {!isCollapsed && renderTreeNodes(node.children, depth + 1)}
              </li>
            );
          }

          const { entry } = node;
          const isSelected =
            selected?.file.outputPath === entry.file.outputPath;
          return (
            <li
              key={`file:${entry.file.outputPath}`}
              role="treeitem"
              aria-selected={isSelected}
            >
              <button
                type="button"
                className={`tv-file-item${isSelected ? " is-selected" : ""}${entry.error ? " has-error" : ""}`}
                style={{ paddingLeft: `${22 + depth * 14}px` }}
                title={entry.file.outputPath}
                onClick={() => {
                  setSelectedPath(entry.file.outputPath);
                  setFileStatus("");
                }}
              >
                <span className="tv-file-path">{node.name}</span>
                <span className="tv-file-tags">
                  {entry.file.isLiquid && (
                    <span className="tv-badge tv-badge-liquid">liquid</span>
                  )}
                  {entry.file.encoding === "base64" && (
                    <span className="tv-badge">binary</span>
                  )}
                  {entry.error && (
                    <span className="tv-badge tv-badge-error">!</span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  function resetInputs() {
    setInputs(initialParameterInputs(data.definition));
    setTargetDir("");
    setExportStatus("");
  }

  async function handleCopyCommand() {
    if (!cliCommand.command) return;
    const copied = await copyText(cliCommand.command);
    setCommandStatus(
      copied
        ? "Command copied to clipboard."
        : "Clipboard blocked by browser; select and copy the command below.",
    );
  }

  async function handleCopyFile() {
    if (!selected) return;
    const text =
      viewMode === "source"
        ? selected.file.content
        : (selected.renderedText ?? selected.file.content);
    const copied = await copyText(text);
    setFileStatus(
      copied
        ? "File content copied to clipboard."
        : "Clipboard blocked by browser; select the text directly.",
    );
  }

  function handleDownloadFile() {
    if (!selected) return;
    const bytes = renderedFileBytes(selected);
    if (!bytes) {
      setFileStatus("Cannot download file while rendering has errors.");
      return;
    }
    const baseName =
      selected.file.outputPath.split("/").at(-1) ?? selected.file.outputPath;
    const blob = new Blob([new Uint8Array(bytes)], {
      type:
        selected.file.encoding === "utf8"
          ? "text/plain;charset=utf-8"
          : "application/octet-stream",
    });
    triggerBrowserDownload(blob, baseName);
    setFileStatus(
      `Triggered download for ${baseName}. If blocked by the IPAB sandbox iframe, copy the file or run the CLI render command.`,
    );
  }

  function handleDownloadZip() {
    if (!canExportZip) {
      setExportStatus(
        "Resolve parameter or template errors before downloading the archive.",
      );
      return;
    }
    const entries: { path: string; bytes: Uint8Array }[] = [];
    for (const entry of renderedFiles) {
      const bytes = renderedFileBytes(entry);
      if (!bytes) {
        setExportStatus(
          `Cannot package ${entry.file.outputPath}; file content is unavailable.`,
        );
        return;
      }
      entries.push({ path: entry.file.outputPath, bytes });
    }
    const archive = buildZipArchive(entries);
    const filename = `${safeDownloadName(inputs.name ?? "project")}.zip`;
    triggerBrowserDownload(
      new Blob([new Uint8Array(archive)], { type: "application/zip" }),
      filename,
    );
    setExportStatus(
      `Prepared ${filename} (${formatBytes(archive.byteLength)}). If blocked by the IPAB sandbox iframe, run the CLI render command above.`,
    );
  }

  function renderParameterField(name: string, parameter: TemplateParameter) {
    const value = inputs[name] ?? "";
    const error = resolution.errors[name];
    const required =
      Boolean(parameter.required) && !hasParameterDefault(parameter);
    const fieldId = `param-${name}`;

    return (
      <div className={`tv-field${error ? " tv-field-error" : ""}`} key={name}>
        <div className="tv-field-head">
          <label className="tv-field-name" htmlFor={fieldId}>
            {name}
          </label>
          <span className="tv-badges">
            <span className="tv-badge tv-badge-type">{parameter.type}</span>
            {required ? (
              <span className="tv-badge tv-badge-required">required</span>
            ) : hasParameterDefault(parameter) ? (
              <span className="tv-badge tv-badge-default">
                default: {JSON.stringify(parameter.default)}
              </span>
            ) : (
              <span className="tv-badge">optional</span>
            )}
          </span>
        </div>
        {parameter.type === "boolean" ? (
          <select
            id={fieldId}
            className="tv-input"
            value={value}
            onChange={(event) => {
              updateInput(name, event.target.value);
            }}
          >
            {!required && <option value="">(unset / null)</option>}
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        ) : parameter.type === "json" ? (
          <textarea
            id={fieldId}
            className="tv-input tv-textarea"
            rows={3}
            value={value}
            placeholder='{"key": "value"}'
            onChange={(event) => {
              updateInput(name, event.target.value);
            }}
          />
        ) : (
          <input
            id={fieldId}
            className="tv-input"
            type="text"
            value={value}
            placeholder={parameter.type === "number" ? "0" : ""}
            onChange={(event) => {
              updateInput(name, event.target.value);
            }}
          />
        )}
        {error && (
          <p className="tv-error-text" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="tv-shell">
      <header className="tv-header">
        <div className="tv-header-main">
          <div className="tv-title-row">
            <h1 className="tv-title">{data.title}</h1>
            <span
              className={`tv-pill ${data.mode === "folder" ? "tv-pill-live" : "tv-pill-cid"}`}
            >
              {data.mode === "folder" ? "Folder · Live Watch" : "Immutable CID"}
            </span>
          </div>
          {data.description && (
            <p className="tv-description">{data.description}</p>
          )}
        </div>
        <dl className="tv-meta">
          <div>
            <dt>Source</dt>
            <dd>
              <code>{data.cid ?? data.sourceLabel}</code>
            </dd>
          </div>
          <div>
            <dt>Type</dt>
            <dd>
              <code>urn:ipab:project-template.v1</code>
            </dd>
          </div>
          <div>
            <dt>Files</dt>
            <dd>
              {data.files.length} total ({liquidCount} Liquid,{" "}
              {formatBytes(data.totalBytes)})
            </dd>
          </div>
        </dl>
      </header>

      {data.truncatedCount > 0 && (
        <div className="tv-banner tv-banner-warn" role="status">
          {data.truncatedCount} file(s) exceeded the 640 KiB viewer preview
          budget and were omitted from inline preview. Use{" "}
          <code>ipab templates render</code> for full output.
        </div>
      )}

      <main className="tv-layout">
        <section className="tv-workspace" aria-label="Project preview">
          <div className="tv-tree-pane">
            <div className="tv-pane-header">
              <h2>Project Output Tree</h2>
              {renderErrorCount > 0 && (
                <span className="tv-badge tv-badge-error">
                  {renderErrorCount} error(s)
                </span>
              )}
            </div>
            {renderTreeNodes(fileTree, 0)}
          </div>

          <div className="tv-preview-pane">
            {selected ? (
              <>
                <div className="tv-pane-header tv-preview-header">
                  <div>
                    <h2 className="tv-preview-path">
                      {selected.file.outputPath}
                    </h2>
                    <p className="tv-preview-sub">
                      {selected.file.isLiquid
                        ? `Rendered from ${selected.file.sourcePath}`
                        : `Copied verbatim from ${selected.file.sourcePath}`}{" "}
                      · {formatBytes(selected.file.sizeBytes)}
                    </p>
                  </div>
                  <div className="tv-preview-controls">
                    {selected.file.isLiquid && (
                      <div
                        className="tv-segmented"
                        role="group"
                        aria-label="File view mode"
                      >
                        <button
                          type="button"
                          className={viewMode === "rendered" ? "is-active" : ""}
                          onClick={() => {
                            setViewMode("rendered");
                          }}
                        >
                          Rendered
                        </button>
                        <button
                          type="button"
                          className={viewMode === "source" ? "is-active" : ""}
                          onClick={() => {
                            setViewMode("source");
                          }}
                        >
                          Source
                        </button>
                        <button
                          type="button"
                          className={viewMode === "split" ? "is-active" : ""}
                          onClick={() => {
                            setViewMode("split");
                          }}
                        >
                          Split
                        </button>
                      </div>
                    )}
                    {selected.file.encoding === "utf8" &&
                      !selected.file.truncated && (
                        <button
                          type="button"
                          className="tv-button tv-button-ghost"
                          onClick={() => {
                            void handleCopyFile();
                          }}
                        >
                          Copy
                        </button>
                      )}
                    {!selected.file.truncated && (
                      <button
                        type="button"
                        className="tv-button tv-button-ghost"
                        disabled={Boolean(selected.error)}
                        onClick={handleDownloadFile}
                      >
                        Download
                      </button>
                    )}
                  </div>
                </div>

                {fileStatus && (
                  <p className="tv-status tv-preview-status" role="status">
                    {fileStatus}
                  </p>
                )}

                {selected.file.truncated ? (
                  <div className="tv-empty">
                    This file was omitted from inline preview to stay within the
                    viewer state budget.
                  </div>
                ) : selected.file.encoding === "base64" ? (
                  <div className="tv-empty">
                    Binary file ({formatBytes(selected.file.sizeBytes)}). Copied
                    verbatim when rendered.
                  </div>
                ) : selected.file.isLiquid && viewMode === "split" ? (
                  <div className="tv-split">
                    <div className="tv-split-col">
                      <div className="tv-split-label">
                        Source ({selected.file.sourcePath})
                      </div>
                      <pre className="tv-code">
                        <code>{selected.file.content}</code>
                      </pre>
                    </div>
                    <div className="tv-split-col">
                      <div className="tv-split-label">
                        Rendered ({selected.file.outputPath})
                      </div>
                      {selected.error ? (
                        <div className="tv-render-error" role="alert">
                          {selected.error}
                        </div>
                      ) : (
                        <pre className="tv-code">
                          <code>{selected.renderedText ?? ""}</code>
                        </pre>
                      )}
                    </div>
                  </div>
                ) : selected.file.isLiquid && viewMode === "source" ? (
                  <pre className="tv-code">
                    <code>{selected.file.content}</code>
                  </pre>
                ) : selected.error ? (
                  <div className="tv-render-error" role="alert">
                    {selected.error}
                  </div>
                ) : (
                  <pre className="tv-code">
                    <code>
                      {selected.renderedText ?? selected.file.content}
                    </code>
                  </pre>
                )}
              </>
            ) : (
              <div className="tv-empty">No project files found.</div>
            )}
          </div>
        </section>

        <aside className="tv-sidebar">
          <section className="tv-card" aria-label="Template parameters">
            <div className="tv-card-header">
              <h2>Parameters ({paramNames.length})</h2>
              <button
                type="button"
                className="tv-button tv-button-ghost"
                onClick={resetInputs}
              >
                Reset
              </button>
            </div>
            <div className="tv-fields">
              {paramNames.map((name) =>
                renderParameterField(name, data.definition.parameters[name]!),
              )}
            </div>
          </section>

          <section className="tv-card" aria-label="CLI render command">
            <div className="tv-card-header">
              <h2>CLI Command</h2>
              <div
                className="tv-segmented"
                role="group"
                aria-label="Shell syntax"
              >
                <button
                  type="button"
                  className={shell === "powershell" ? "is-active" : ""}
                  onClick={() => {
                    setShell("powershell");
                    setCommandStatus("");
                  }}
                >
                  PowerShell
                </button>
                <button
                  type="button"
                  className={shell === "posix" ? "is-active" : ""}
                  onClick={() => {
                    setShell("posix");
                    setCommandStatus("");
                  }}
                >
                  POSIX
                </button>
              </div>
            </div>
            <div className="tv-field">
              <label className="tv-field-name" htmlFor="tv-target-dir">
                Output directory (optional)
              </label>
              <input
                id="tv-target-dir"
                className="tv-input"
                type="text"
                value={targetDir}
                placeholder="./my-project"
                onChange={(event) => {
                  setTargetDir(event.target.value);
                  setCommandStatus("");
                }}
              />
            </div>
            {cliCommand.command ? (
              <>
                <pre className="tv-command">
                  <code>{cliCommand.command}</code>
                </pre>
                <div className="tv-actions">
                  <button
                    type="button"
                    className="tv-button"
                    onClick={() => {
                      void handleCopyCommand();
                    }}
                  >
                    Copy command
                  </button>
                  <button
                    type="button"
                    className="tv-button tv-button-primary"
                    disabled={!canExportZip}
                    onClick={handleDownloadZip}
                  >
                    Download ZIP
                  </button>
                </div>
              </>
            ) : (
              <p className="tv-error-text" role="alert">
                {cliCommand.error}
              </p>
            )}
            {commandStatus && (
              <p className="tv-status" role="status">
                {commandStatus}
              </p>
            )}
            {exportStatus && (
              <p className="tv-status" role="status">
                {exportStatus}
              </p>
            )}
          </section>
        </aside>
      </main>
    </div>
  );
}
