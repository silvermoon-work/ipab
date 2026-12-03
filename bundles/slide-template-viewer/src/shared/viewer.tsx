import { createElement, useState } from "react";
import type { BundleViewer } from "@ipab/bundle-viewer/browser";
import type { TemplateViewData } from "./model.js";
import { validateJsonPayload } from "./validate.js";

export function TemplateViewer({
  manifest,
  exampleHtml,
  templateCss,
  entrySource,
  lightThemeCss,
  darkThemeCss,
}: TemplateViewData) {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const formattedExample = JSON.stringify(manifest.example, null, 2);
  const formattedSchema = JSON.stringify(manifest.schema, null, 2);
  const [draftPayload, setDraftPayload] = useState<string | null>(null);
  const payloadText = draftPayload ?? formattedExample;
  const validation = validateJsonPayload(manifest.schema, payloadText);
  const activeThemeCss = theme === "dark" ? darkThemeCss : lightThemeCss;
  const previewCss = templateCss
    ? `${activeThemeCss}\n${templateCss}`
    : activeThemeCss;
  const modules = manifest.runtime.modules ?? [];
  const styles = manifest.implementation.styles ?? [];

  return (
    <main className="template-view">
      <style>{previewCss}</style>

      <header className="template-header">
        <span className="readonly-badge">Slide Template</span>
        <h1>{manifest.title}</h1>
        <p className="template-description">{manifest.description}</p>
        <dl className="meta-list">
          <div>
            <dt>Template ID</dt>
            <dd>
              <code>{manifest.id}</code>
            </dd>
          </div>
          <div>
            <dt>Protocol</dt>
            <dd>{`v${String(manifest.version)}`}</dd>
          </div>
          <div>
            <dt>React</dt>
            <dd>
              <code>{manifest.runtime.react}</code>
            </dd>
          </div>
          <div>
            <dt>Host Modules</dt>
            <dd>
              {modules.length > 0 ? (
                <code>{modules.join(", ")}</code>
              ) : (
                <span>none</span>
              )}
            </dd>
          </div>
        </dl>
      </header>

      <section className="guidance-card" aria-labelledby="guidance-title">
        <h2 id="guidance-title">When to Use</h2>
        <p>{manifest.whenToUse}</p>
      </section>

      <section className="preview-section" aria-labelledby="preview-title">
        <div className="section-heading">
          <h2 id="preview-title">Live Slide Preview (16:9)</h2>
          <div className="theme-toggle" role="group" aria-label="Preview theme">
            <button
              type="button"
              className={theme === "light" ? "active" : ""}
              aria-pressed={theme === "light"}
              onClick={() => {
                setTheme("light");
              }}
            >
              Light
            </button>
            <button
              type="button"
              className={theme === "dark" ? "active" : ""}
              aria-pressed={theme === "dark"}
              onClick={() => {
                setTheme("dark");
              }}
            >
              Dark
            </button>
          </div>
        </div>
        <div className="slide-stage" data-theme={theme}>
          <div className="reveal">
            <div className="slides">
              <section
                className="present"
                data-slide-id="example"
                data-template={manifest.id}
              >
                <div
                  className="ipab-slide-canvas"
                  dangerouslySetInnerHTML={{ __html: exampleHtml }}
                />
              </section>
            </div>
          </div>
        </div>
      </section>

      <section className="contract-section" aria-labelledby="contract-title">
        <h2 id="contract-title">Data Contract &amp; Example</h2>
        <div className="contract-grid">
          <article className="code-card">
            <h3>JSON Schema</h3>
            <pre>
              <code>{formattedSchema}</code>
            </pre>
          </article>
          <article className="code-card">
            <h3>Example Payload</h3>
            <pre>
              <code>{formattedExample}</code>
            </pre>
          </article>
        </div>

        <div className="validator-card">
          <div className="section-heading">
            <h3>Payload Validator</h3>
            <button
              type="button"
              className="reset-button"
              onClick={() => {
                setDraftPayload(null);
              }}
            >
              Reset to Example
            </button>
          </div>
          <label className="validator-label" htmlFor="payload-editor">
            Test candidate JSON data against this template&apos;s schema
          </label>
          <textarea
            id="payload-editor"
            className="payload-editor"
            rows={10}
            spellCheck={false}
            value={payloadText}
            onChange={(event) => {
              setDraftPayload(event.target.value);
            }}
          />
          <div
            role="status"
            className={
              validation.ok
                ? "validation-status valid"
                : "validation-status invalid"
            }
          >
            {validation.ok ? (
              <p>Valid payload — matches template schema.</p>
            ) : (
              <div>
                <p>Schema validation failed:</p>
                <ul>
                  {validation.errors.map((message, index) => (
                    <li key={`${String(index)}-${message}`}>{message}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="source-section" aria-labelledby="source-title">
        <h2 id="source-title">Implementation</h2>
        <p className="source-meta">
          Entry: <code>{manifest.implementation.entry}</code>
          {styles.length > 0 && (
            <>
              {" · "}Styles: <code>{styles.join(", ")}</code>
            </>
          )}
        </p>
        <details>
          <summary>
            View template source ({manifest.implementation.entry})
          </summary>
          <pre>
            <code>{entrySource}</code>
          </pre>
        </details>
      </section>
    </main>
  );
}

export const viewer: BundleViewer = ({ data }) =>
  createElement(TemplateViewer, data as TemplateViewData);
