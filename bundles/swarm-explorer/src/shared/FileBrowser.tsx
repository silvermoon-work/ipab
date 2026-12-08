import { useEffect, useRef, useState } from "react";
import type { Actions, Directory, FileEntry, Snapshot } from "./model.js";

export function FileIcon({ kind }: { kind: FileEntry["kind"] }) {
  return (
    <svg
      className={`file-icon ${kind}`}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      {kind === "file" ? (
        <path d="M5 2h9l5 5v15H5V2Zm9 0v6h5M8 12h8M8 16h6" />
      ) : (
        <>
          <path d="M2 5h8l2 3h10v13H2V5Z" />
          {kind === "bundle" && (
            <path className="bundle-mark" d="m9 13 3-2 3 2v4l-3 2-3-2v-4Z" />
          )}
        </>
      )}
    </svg>
  );
}

export function FileBrowser({
  snapshot,
  actions,
  onSelect,
  onDirectoryChange,
}: {
  snapshot: Snapshot;
  actions?: Actions;
  onSelect: (path: string, entry?: FileEntry) => void;
  onDirectoryChange?: (directory: Directory | undefined) => void;
}) {
  const [directory, setDirectory] = useState(snapshot.directory);
  const [history, setHistory] = useState([""]);
  const [position, setPosition] = useState(0);
  const [query, setQuery] = useState("");
  const [hidden, setHidden] = useState(false);
  const [sort, setSort] = useState("name");
  const [selected, setSelected] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    setConnected(!!actions?.list);
  }, [actions]);
  const path = directory?.path ?? "";
  const segments = path ? path.split("/") : [];
  const entries = (directory?.entries ?? [])
    .filter(
      (entry) =>
        (hidden || !entry.name.startsWith(".")) &&
        entry.name.toLowerCase().includes(query.toLowerCase()),
    )
    .sort((a, b) => {
      const folders = Number(a.kind === "file") - Number(b.kind === "file");
      if (folders) return folders;
      if (sort === "kind" && a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  async function navigate(nextPath: string, nextPosition?: number) {
    if (!actions?.list) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError("");
    try {
      const next = await actions.list(nextPath, controller.signal);
      if (controller.signal.aborted) return;
      if (next.path !== nextPath)
        throw new Error("Host returned a different directory");
      setDirectory(next);
      setSelected("");
      setQuery("");
      onDirectoryChange?.(next);
      onSelect("");
      if (nextPosition === undefined) {
        setHistory([...history.slice(0, position + 1), nextPath]);
        setPosition(position + 1);
      } else setPosition(nextPosition);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error ? cause.message : "Could not open folder",
        );
    } finally {
      if (request.current === controller) setPending(false);
    }
  }
  function open(nextPath: string) {
    void navigate(nextPath);
  }
  const disabled = !connected || pending;
  return (
    <section className="file-browser" aria-label="File browser">
      <div className="file-toolbar">
        <div className="history-buttons">
          <button
            type="button"
            className="quiet"
            aria-label="Back"
            disabled={disabled || position === 0}
            onClick={() => {
              void navigate(history[position - 1]!, position - 1);
            }}
          >
            &#8592;
          </button>
          <button
            type="button"
            className="quiet"
            aria-label="Forward"
            disabled={disabled || position === history.length - 1}
            onClick={() => {
              void navigate(history[position + 1]!, position + 1);
            }}
          >
            &#8594;
          </button>
          <button
            type="button"
            className="quiet"
            aria-label="Up one level"
            disabled={disabled || !path}
            onClick={() => {
              open(segments.slice(0, -1).join("/"));
            }}
          >
            &#8593;
          </button>
        </div>
        <nav className="breadcrumbs" aria-label="Folder path">
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              open("");
            }}
            aria-current={!path ? "location" : undefined}
          >
            Swarm
          </button>
          {segments.map((segment, index) => (
            <span key={index}>
              <span aria-hidden="true">/</span>
              <button
                type="button"
                disabled={disabled}
                aria-current={
                  index === segments.length - 1 ? "location" : undefined
                }
                onClick={() => {
                  open(segments.slice(0, index + 1).join("/"));
                }}
              >
                {segment}
              </button>
            </span>
          ))}
        </nav>
        <input
          type="search"
          aria-label="Search this folder"
          placeholder="Search this folder"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
      </div>
      <aside className="folder-sidebar" aria-label="Folder shortcuts">
        <h2>Folders</h2>
        <button
          type="button"
          disabled={disabled}
          aria-current={!path ? "location" : undefined}
          onClick={() => {
            open("");
          }}
        >
          <FileIcon kind="directory" />
          Swarm
        </button>
        {(
          [
            ["Templates", snapshot.state.templatePath],
            ["Apps registry", snapshot.state.registryPath],
            ["Skills", snapshot.state.skillPath],
          ] as const
        ).map(
          ([label, prefix]) =>
            prefix && (
              <button
                key={label}
                type="button"
                disabled={disabled}
                title={prefix}
                aria-current={path === prefix ? "location" : undefined}
                onClick={() => {
                  open(prefix);
                }}
              >
                <FileIcon kind="directory" />
                {label}
              </button>
            ),
        )}
        <p>
          UnixFS v7
          <br />
          Read-only snapshot
        </p>
      </aside>
      <div className="folder-content" aria-busy={pending}>
        <div className="folder-options">
          <h2>{segments.at(-1) ?? "Swarm"}</h2>
          <label>
            <input
              type="checkbox"
              checked={hidden}
              onChange={(event) => {
                setHidden(event.target.checked);
              }}
            />
            Hidden files
          </label>
          <label>
            Sort by{" "}
            <select
              value={sort}
              onChange={(event) => {
                setSort(event.target.value);
              }}
            >
              <option value="name">Name</option>
              <option value="kind">Type</option>
            </select>
          </label>
        </div>
        <div className="file-columns" aria-hidden="true">
          <span>Name</span>
          <span>Type</span>
          <span>CID</span>
        </div>
        <ul className="file-list" aria-label="Files and folders">
          {entries.map((entry) => {
            const fullPath = path ? `${path}/${entry.name}` : entry.name;
            return (
              <li key={entry.name}>
                <button
                  type="button"
                  className="file-row"
                  aria-pressed={selected === entry.name}
                  onClick={() => {
                    if (selected === entry.name) {
                      setSelected("");
                      onSelect("");
                      return;
                    }
                    setSelected(entry.name);
                    onSelect(fullPath, entry);
                  }}
                  onDoubleClick={() => {
                    if (entry.kind !== "file") open(fullPath);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && entry.kind !== "file") {
                      event.preventDefault();
                      open(fullPath);
                    }
                  }}
                >
                  <span className="file-name">
                    <FileIcon kind={entry.kind} />
                    <span>{entry.name}</span>
                  </span>
                  <span className="file-kind">
                    {entry.kind === "bundle"
                      ? "Bundle folder"
                      : entry.kind === "directory"
                        ? "Folder"
                        : "File"}
                  </span>
                  <code className="file-cid" title={entry.cid}>
                    {entry.cid}
                  </code>
                </button>
                {entry.kind !== "file" && (
                  <button
                    type="button"
                    className="open-folder quiet"
                    aria-label={`Open ${entry.name}`}
                    disabled={disabled}
                    onClick={() => {
                      open(fullPath);
                    }}
                  >
                    &#8250;
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {!entries.length && (
          <p className="empty">
            {query
              ? "No items match. Clear the search to see this folder."
              : directory?.entries.length
                ? "Only hidden files are in this folder. Enable Hidden files to show them."
                : "This folder is empty."}
          </p>
        )}
        {pending && (
          <div className="folder-activity" role="status">
            Opening folder…
            <button
              type="button"
              className="quiet"
              onClick={() => {
                request.current?.abort();
                setPending(false);
              }}
            >
              Cancel
            </button>
          </div>
        )}
        {error && (
          <p role="alert" className="error">
            {error}. The current folder has not changed. Try opening the folder
            again.
          </p>
        )}
        {!connected && (
          <p className="hint">
            Folder navigation is unavailable until the host connects.
          </p>
        )}
        <div className="folder-status">
          {entries.length} {entries.length === 1 ? "item" : "items"}
          <span>Double-click a folder to open it, or press Enter.</span>
        </div>
      </div>
    </section>
  );
}
