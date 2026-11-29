import {
  Children,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  followLink,
  headingId,
  markdownFile,
  record,
  targetFromReference,
  type LoadPage,
  type ReaderPage,
  type ReaderTarget,
} from "./model.js";

function textOf(children: ReactNode): string {
  return Children.toArray(children)
    .map((child) =>
      isValidElement<{ children?: ReactNode }>(child)
        ? textOf(child.props.children)
        : typeof child === "string" || typeof child === "number"
          ? String(child)
          : "",
    )
    .join("");
}
function Heading({ level, children }: { level: number; children?: ReactNode }) {
  const id = headingId(textOf(children));
  switch (level) {
    case 1:
      return <h1 id={id}>{children}</h1>;
    case 2:
      return <h2 id={id}>{children}</h2>;
    case 3:
      return <h3 id={id}>{children}</h3>;
    case 4:
      return <h4 id={id}>{children}</h4>;
    case 5:
      return <h5 id={id}>{children}</h5>;
    default:
      return <h6 id={id}>{children}</h6>;
  }
}
export function Markdown({
  text,
  follow,
}: {
  text: string;
  follow: (href: string) => void;
}) {
  const frontmatter = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(
    text,
  );
  return (
    <>
      {frontmatter && (
        <details>
          <summary>Metadata</summary>
          <pre>{frontmatter[1]}</pre>
        </details>
      )}
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={(url) => url}
        components={{
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(event) => {
                event.preventDefault();
                if (href) follow(href);
              }}
            >
              {children}
            </a>
          ),
          img: ({ alt }) => (
            <span className="image-placeholder">[Image: {alt ?? ""}]</span>
          ),
          h1: ({ children }) => <Heading level={1}>{children}</Heading>,
          h2: ({ children }) => <Heading level={2}>{children}</Heading>,
          h3: ({ children }) => <Heading level={3}>{children}</Heading>,
          h4: ({ children }) => <Heading level={4}>{children}</Heading>,
          h5: ({ children }) => <Heading level={5}>{children}</Heading>,
          h6: ({ children }) => <Heading level={6}>{children}</Heading>,
        }}
      >
        {frontmatter ? text.slice(frontmatter[0].length) : text}
      </ReactMarkdown>
    </>
  );
}
export function Reader({
  initialPage,
  load,
}: {
  initialPage: ReaderPage;
  load?: LoadPage;
}) {
  const [page, setPage] = useState(initialPage);
  const [input, setInput] = useState(initialPage.reference);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [position, setPosition] = useState(0);
  const [count, setCount] = useState(1);
  const history = useRef<ReaderTarget[]>([
    {
      reference: initialPage.cid,
      path: initialPage.path,
      fragment: "",
      swarm: initialPage.swarm,
    },
  ]);
  const current = useRef<AbortController | null>(null);
  const navigate = useRef<(target: ReaderTarget, index?: number) => void>(
    () => {},
  );

  function scroll(fragment: string) {
    if (fragment) document.getElementById(fragment)?.scrollIntoView();
    else window.scrollTo(0, 0);
  }
  navigate.current = (target, index) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setLoading(true);
    setError("");
    void (async () => {
      if (!load) throw new Error("Reader is not connected yet");
      const next = await load(target, controller.signal);
      if (controller.signal.aborted) return;
      let nextIndex = index;
      if (nextIndex === undefined) {
        const entries = history.current.slice(0, position + 1);
        if (entries.length >= 100)
          throw new Error(
            "Reader history limit reached; reload the browser tab",
          );
        nextIndex = entries.length;
        entries.push({
          reference: next.cid,
          path: next.path,
          fragment: target.fragment,
          swarm: next.swarm,
        });
        window.history.pushState({ reader: nextIndex }, "");
        history.current = entries;
        setCount(entries.length);
      }
      setPosition(nextIndex);
      setPage(next);
      setInput(next.reference);
      requestAnimationFrame(() => {
        scroll(target.fragment);
      });
    })()
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          console.error(cause);
          setError(
            cause instanceof Error ? cause.message : "Navigation failed",
          );
        }
      })
      .finally(() => {
        if (current.current === controller) setLoading(false);
      });
  };
  useEffect(() => {
    window.history.replaceState({ reader: 0 }, "");
    const pop = (event: PopStateEvent) => {
      const state: unknown = event.state;
      if (!state) return;
      const index = record(state).reader;
      if (!Number.isSafeInteger(index)) return;
      const target = history.current[Number(index)];
      if (!target) {
        setError("This history entry is unavailable; reload the browser tab");
        return;
      }
      navigate.current(target, Number(index));
    };
    window.addEventListener("popstate", pop);
    return () => {
      current.current?.abort();
      window.removeEventListener("popstate", pop);
    };
  }, []);
  function follow(href: string) {
    try {
      const target = followLink(href, page);
      if (
        target.reference === page.cid &&
        target.path === page.path &&
        target.fragment
      ) {
        scroll(target.fragment);
      } else navigate.current(target);
    } catch (cause) {
      console.error(cause);
      setError(cause instanceof Error ? cause.message : "Invalid link");
    }
  }
  return (
    <div className="reader">
      <header className="toolbar">
        <strong>IPAB Reader</strong>
        <button
          type="button"
          disabled={position === 0 || loading}
          onClick={() => {
            window.history.back();
          }}
        >
          Back
        </button>
        <button
          type="button"
          disabled={position + 1 >= count || loading}
          onClick={() => {
            window.history.forward();
          }}
        >
          Forward
        </button>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            try {
              navigate.current(targetFromReference(input, page.swarm));
            } catch (cause) {
              console.error(cause);
              setError(
                cause instanceof Error ? cause.message : "Invalid reference",
              );
            }
          }}
        >
          <input
            aria-label="Bundle reference"
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
            }}
            placeholder="ipab:///issues/index or ipfs://CID/path.md"
          />
          <button disabled={loading}>Open</button>
        </form>
        <button
          type="button"
          disabled={loading}
          onClick={() => {
            navigate.current(
              {
                reference: page.reference,
                path: page.path,
                fragment: "",
                swarm: page.swarm,
              },
              position,
            );
          }}
        >
          Refresh
        </button>
      </header>
      {loading && <p role="status">Loading Bundle...</p>}
      {error && <p role="alert">{error}</p>}
      <div className="layout" hidden={Boolean(error)} aria-busy={loading}>
        <aside>
          <h2>{page.title}</h2>
          <p>{page.description}</p>
          <dl>
            <dt>Content type</dt>
            <dd>{page.contentType}</dd>
            <dt>Content CID</dt>
            <dd>{page.cid}</dd>
            <dt>Target CID</dt>
            <dd>{page.targetCid}</dd>
          </dl>
          <h3>Bundle files</h3>
          <ul>
            {page.files.map((path) => (
              <li key={path}>
                {markdownFile(path) ||
                (path === page.entry &&
                  page.contentType.toLowerCase() === "text/markdown") ? (
                  <button
                    type="button"
                    aria-current={path === page.path ? "page" : undefined}
                    onClick={() => {
                      navigate.current({
                        reference: page.cid,
                        path,
                        fragment: "",
                        swarm: page.swarm,
                      });
                    }}
                  >
                    {path}
                  </button>
                ) : (
                  <span>{path}</span>
                )}
              </li>
            ))}
          </ul>
        </aside>
        <main>
          {page.path ? (
            <>
              <p className="document-path">{page.path}</p>
              <article>
                <Markdown text={page.text} follow={follow} />
              </article>
            </>
          ) : (
            <p>
              This Bundle has no Markdown entry. Select a Markdown file from the
              list. App Bundles are never executed.
            </p>
          )}
        </main>
      </div>
    </div>
  );
}
