import { useEffect, useRef, useState } from "react";
import type { RenderPreviewResult, TemplateViewData } from "./model.js";
import { validateJsonPayload } from "./validate.js";

export interface TemplateViewerProps extends TemplateViewData {
  readonly onRenderPayload?: (
    payloadText: string,
  ) => Promise<RenderPreviewResult>;
  readonly debounceMs?: number;
}

export function TemplateViewer({
  manifest,
  exampleHtml,
  templateCss,
  entrySource,
  lightThemeCss,
  darkThemeCss,
  formattedSchema,
  formattedExample,
  onRenderPayload,
  debounceMs = 150,
}: TemplateViewerProps) {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [draftPayload, setDraftPayload] = useState<string | null>(null);
  const [renderedHtml, setRenderedHtml] = useState<string>(exampleHtml);
  const [renderErrors, setRenderErrors] = useState<readonly string[]>([]);
  const [isRendering, setIsRendering] = useState<boolean>(false);
  const requestIdRef = useRef<number>(0);

  const payloadText = draftPayload ?? formattedExample;
  const validation = validateJsonPayload(manifest.schema, payloadText);
  const activeErrors = validation.ok ? renderErrors : validation.errors;
  const hasErrors = activeErrors.length > 0;
  const isCustomPayload =
    draftPayload !== null && payloadText !== formattedExample;

  useEffect(() => {
    requestIdRef.current += 1;
    const currentRequestId = requestIdRef.current;

    if (!validation.ok) {
      setIsRendering(false);
      setRenderErrors(validation.errors);
      return;
    }

    setRenderErrors([]);
    if (draftPayload === null || payloadText === formattedExample) {
      setIsRendering(false);
      setRenderedHtml(exampleHtml);
      return;
    }

    if (!onRenderPayload) {
      setIsRendering(false);
      return;
    }

    setIsRendering(true);
    const timer = setTimeout(() => {
      void onRenderPayload(payloadText)
        .then((result) => {
          if (requestIdRef.current !== currentRequestId) return;
          setIsRendering(false);
          if (result.ok) {
            setRenderedHtml(result.html);
            setRenderErrors([]);
          } else {
            setRenderErrors(result.errors);
          }
        })
        .catch((error: unknown) => {
          if (requestIdRef.current !== currentRequestId) return;
          setIsRendering(false);
          const message =
            error instanceof Error ? error.message : String(error);
          setRenderErrors([message]);
        });
    }, debounceMs);

    return () => {
      clearTimeout(timer);
    };
  }, [
    draftPayload,
    payloadText,
    validation.ok,
    formattedExample,
    exampleHtml,
    onRenderPayload,
    debounceMs,
  ]);

  const activeThemeCss = theme === "dark" ? darkThemeCss : lightThemeCss;
  const previewCss = templateCss
    ? `${activeThemeCss}\n${templateCss}`
    : activeThemeCss;
  const modules = manifest.runtime.modules ?? [];
  const styles = manifest.implementation.styles ?? [];

  const handleReset = () => {
    requestIdRef.current += 1;
    setDraftPayload(null);
    setRenderedHtml(exampleHtml);
    setRenderErrors([]);
    setIsRendering(false);
  };

  return (
    <main className="template-view">
      <style dangerouslySetInnerHTML={{ __html: previewCss }} />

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
          <div className="preview-heading-group">
            <h2 id="preview-title">Live Slide Preview (16:9)</h2>
            {hasErrors ? (
              <span className="preview-status preview-status-error">
                Validation Error
              </span>
            ) : isRendering ? (
              <span className="preview-status preview-status-rendering">
                Rendering…
              </span>
            ) : isCustomPayload ? (
              <span className="preview-status preview-status-live">
                Custom Payload
              </span>
            ) : null}
          </div>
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

        {hasErrors ? (
          <div className="preview-error-banner" role="alert">
            <strong>Preview paused due to validation error:</strong> Fix the
            JSON payload below to re-render the slide.
          </div>
        ) : null}

        <div
          className="slide-stage"
          data-theme={theme}
          data-invalid={hasErrors ? "true" : "false"}
        >
          <div className="reveal">
            <div className="slides">
              <section
                className="present"
                data-slide-id={isCustomPayload ? "preview" : "example"}
                data-template={manifest.id}
              >
                <div
                  className="ipab-slide-canvas"
                  dangerouslySetInnerHTML={{ __html: renderedHtml }}
                />
              </section>
            </div>
          </div>
        </div>
      </section>

      <section
        className="playground-section"
        aria-labelledby="playground-title"
      >
        <div className="validator-card">
          <div className="section-heading">
            <h2 id="playground-title">Interactive Payload Playground</h2>
            <button
              type="button"
              className="reset-button"
              onClick={handleReset}
            >
              Reset to Example
            </button>
          </div>
          <label className="validator-label" htmlFor="payload-editor">
            Edit candidate JSON data to validate and dynamically re-render the
            live slide preview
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
              hasErrors
                ? "validation-status invalid"
                : "validation-status valid"
            }
          >
            {hasErrors ? (
              <div>
                <p>Schema validation failed:</p>
                <ul>
                  {activeErrors.map((message, index) => (
                    <li key={`${String(index)}-${message}`}>{message}</li>
                  ))}
                </ul>
              </div>
            ) : isRendering ? (
              <p>Valid payload — rendering live preview…</p>
            ) : (
              <p>Valid payload — matches template schema.</p>
            )}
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
