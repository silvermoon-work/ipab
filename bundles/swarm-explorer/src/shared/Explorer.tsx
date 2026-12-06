import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { FileBrowser } from "./FileBrowser.js";
import {
  categories,
  categoryFor,
  isLocalSwarmUrl,
  type Actions,
  type Category,
  type Current,
  type Inspection,
  type Snapshot,
  type FileEntry,
} from "./model.js";

function failure(cause: unknown): string {
  return cause instanceof Error ? cause.message : "The request failed";
}
function StateAndOrigin({
  fileBrowser,
  dialogRef,
  children,
}: {
  fileBrowser: boolean;
  dialogRef: RefObject<HTMLDialogElement | null>;
  children: ReactNode;
}) {
  if (!fileBrowser)
    return (
      <details className="state-disclosure" open>
        <summary>State and origin</summary>
        {children}
      </details>
    );
  return (
    <dialog
      ref={dialogRef}
      className="state-dialog"
      aria-labelledby="state-heading"
    >
      <button
        type="button"
        className="quiet dialog-close"
        onClick={() => dialogRef.current?.close()}
      >
        Close
      </button>
      {children}
    </dialog>
  );
}
function CopyValue({ label, value }: { label: string; value: string }) {
  const [message, setMessage] = useState("");
  return (
    <div className="value-field">
      <dt>{label}</dt>
      <dd>
        <code>{value}</code>
        <button
          type="button"
          className="quiet copy"
          aria-label={`Copy ${label}`}
          onClick={() => {
            void (async () => {
              try {
                const clipboard = navigator.clipboard as Clipboard | undefined;
                if (!clipboard) throw new Error("Clipboard unavailable");
                await clipboard.writeText(value);
                setMessage("Copied");
              } catch {
                setMessage("Copy unavailable; select the value above");
              }
            })();
          }}
        >
          Copy
        </button>
      </dd>
      <span role="status" className="copy-status">
        {message}
      </span>
    </div>
  );
}
export function Explorer({
  initialSnapshot,
  actions,
}: {
  initialSnapshot: Snapshot;
  actions?: Actions;
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [category, setCategory] = useState<Category>("All");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string>();
  const [selectedEntry, setSelectedEntry] = useState<FileEntry>();
  const [inspection, setInspection] = useState<Inspection>();
  const [current, setCurrent] = useState<Current>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState("");
  const [stateRequest, setStateRequest] = useState(false);
  const [consent, setConsent] = useState(false);
  const request = useRef<AbortController | null>(null);
  const stateDialog = useRef<HTMLDialogElement | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const names = Object.keys(snapshot.state.names).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const matching = names.filter(
    (name) =>
      (category === "All" || categoryFor(name, snapshot.state) === category) &&
      name.toLowerCase().includes(query.toLowerCase()),
  );
  const isFileBrowser = snapshot.state.v === 7;
  const target =
    selectedEntry?.cid ??
    (selected ? snapshot.state.names[selected] : undefined);
  async function perform(
    label: string,
    operation: (signal: AbortSignal) => Promise<void>,
    origin = false,
  ) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(label);
    setStateRequest(origin);
    setError("");
    try {
      await operation(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(failure(cause));
    } finally {
      if (request.current === controller) setPending("");
    }
  }
  const feedback = (
    <>
      {pending && (
        <div className="activity">
          <p role="status">{pending}…</p>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              request.current?.abort();
              request.current = null;
              setPending("");
            }}
          >
            Cancel request
          </button>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}. The displayed State is unchanged; current status is not
          established by this failure.
        </p>
      )}
    </>
  );
  return (
    <div className={`workspace${isFileBrowser ? " file-workspace" : ""}`}>
      <header className="app-header">
        <h1>Swarm Explorer</h1>
        <span className="readonly">Read-only</span>
        <p>
          {isFileBrowser
            ? "Files at a fixed State CID"
            : "Names at a fixed State CID"}
        </p>
        {isFileBrowser && (
          <button
            type="button"
            className="quiet"
            aria-haspopup="dialog"
            onClick={() => stateDialog.current?.showModal()}
          >
            State and origin
          </button>
        )}
      </header>
      <div className="browser">
        {!isFileBrowser && (
          <aside className="sidebar" aria-label="State navigation">
            <nav aria-label="Name categories">
              {categories.map((item) => {
                const count =
                  item === "All"
                    ? names.length
                    : names.filter(
                        (name) => categoryFor(name, snapshot.state) === item,
                      ).length;
                return (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={category === item}
                    onClick={() => {
                      setCategory(item);
                    }}
                  >
                    <span>{item}</span>
                    <span className="count">{count}</span>
                  </button>
                );
              })}
            </nav>
            <section className="prefixes" aria-labelledby="prefix-heading">
              <h2 id="prefix-heading">Configured prefixes</h2>
              <dl>
                <dt>Templates</dt>
                <dd>
                  <code>{snapshot.state.templatePath}</code>
                </dd>
                <dt>Apps registry</dt>
                <dd>
                  <code>{snapshot.state.registryPath}</code>
                </dd>
                <dt>Skills</dt>
                <dd>
                  {snapshot.state.skillPath ? (
                    <code>{snapshot.state.skillPath}</code>
                  ) : (
                    "Not configured in this v5 State"
                  )}
                </dd>
              </dl>
              <p>
                {snapshot.state.v === 7
                  ? "Names are UnixFS paths under the v7 Swarm root."
                  : "Names are flat paths."}{" "}
                Groups use the longest matching prefix; ties prefer Templates,
                then Apps registry, then Skills.
              </p>
              <p>
                Groups describe naming conventions, not validated target types.
              </p>
            </section>
          </aside>
        )}
        <main className="reading-surface">
          {isFileBrowser ? (
            <FileBrowser
              key={snapshot.cid}
              snapshot={snapshot}
              {...(actions ? { actions } : {})}
              onSelect={(path, entry) => {
                request.current?.abort();
                setPending("");
                setError("");
                setSelected(path);
                setSelectedEntry(entry);
                setInspection(undefined);
              }}
            />
          ) : (
            <section className="names-section" aria-labelledby="names-heading">
              <div className="section-heading">
                <h2 id="names-heading">{category}</h2>
                <span>
                  {matching.length} {matching.length === 1 ? "Name" : "Names"}
                </span>
              </div>
              <label className="search-label" htmlFor="name-search">
                Search Names
              </label>
              <input
                id="name-search"
                type="search"
                autoComplete="off"
                value={query}
                placeholder="Filter by any part of a Name"
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
              />
              {matching.length ? (
                <ul className="names-list" aria-label="Names">
                  {matching.map((name) => (
                    <li key={name}>
                      <button
                        type="button"
                        aria-pressed={selected === name}
                        onClick={() => {
                          request.current?.abort();
                          setPending("");
                          setError("");
                          setSelected(name);
                          setInspection(undefined);
                        }}
                      >
                        <code className="name-path">{name}</code>
                        <span className="name-group">
                          {categoryFor(name, snapshot.state)}
                        </span>
                        <code className="target-preview">
                          {snapshot.state.names[name]}
                        </code>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="empty">
                  {names.length
                    ? "No Names match this group and search. Try another group or clear the search."
                    : "This State has no Names. Open another State CID to browse its Names."}
                </p>
              )}
            </section>
          )}
          <section className="inspector" aria-labelledby="inspector-heading">
            <h2 id="inspector-heading">
              {isFileBrowser ? "Details" : "Selection inspector"}
            </h2>
            {selected && target ? (
              <>
                <dl>
                  <CopyValue
                    key={selected}
                    label={isFileBrowser ? "Path" : "Name"}
                    value={selected}
                  />
                  <CopyValue
                    key={target}
                    label={isFileBrowser ? "CID" : "Name target CID"}
                    value={target}
                  />
                </dl>
                {isFileBrowser && (
                  <p className="hint">
                    {selectedEntry?.kind === "bundle"
                      ? "Bundle folder. Open it to browse its files, or inspect its metadata below."
                      : selectedEntry?.kind === "directory"
                        ? "Folder. Double-click it to browse its contents."
                        : "File. Its exact content CID is shown above. No application is executed."}
                  </p>
                )}
                {(!isFileBrowser || selectedEntry?.kind === "bundle") && (
                  <>
                    <p className="hint">
                      A Name target may be an Artifact or a direct Bundle.
                      Selection does not load or execute it.
                    </p>
                    <button
                      type="button"
                      disabled={!actions || !snapshot.canInspect || !!pending}
                      onClick={() => {
                        if (!actions) return;
                        setInspection(undefined);
                        void perform(
                          "Inspecting selected target",
                          async (signal) => {
                            const result = await actions.inspect(
                              selected,
                              signal,
                            );
                            if (!signal.aborted) setInspection(result);
                          },
                        );
                      }}
                    >
                      Inspect selected target
                    </button>
                    {!snapshot.canInspect && (
                      <p>Target inspection is unavailable in this host.</p>
                    )}
                  </>
                )}
                {inspection && (
                  <div className="inspection-result">
                    <h3>{inspection.title || "Untitled Bundle"}</h3>
                    <p>
                      {inspection.cid !== inspection.targetCid
                        ? "Artifact resolved by the host. Payload shown below."
                        : "Direct Bundle target; no Artifact wrapper reported."}
                    </p>
                    <dl>
                      <CopyValue
                        label={
                          inspection.cid !== inspection.targetCid
                            ? "Artifact payload CID"
                            : "Bundle CID"
                        }
                        value={inspection.cid}
                      />
                      <dt>Content type</dt>
                      <dd>{inspection.contentType}</dd>
                      <dt>Entry</dt>
                      <dd>
                        <code>{inspection.entry}</code>
                      </dd>
                      <CopyValue
                        label="Exact type CID"
                        value={inspection.schemaCid}
                      />
                    </dl>
                    <p>No target application was executed.</p>
                  </div>
                )}
              </>
            ) : (
              <p className="empty">
                {isFileBrowser
                  ? "Select a file or folder to see its path and full CID."
                  : "Select a Name to read its full target CID. Inspect its Bundle only when you choose."}
              </p>
            )}
          </section>
          <StateAndOrigin fileBrowser={isFileBrowser} dialogRef={stateDialog}>
            <section className="state-section" aria-labelledby="state-heading">
              <h2 id="state-heading">State and origin</h2>
              <dl>
                <CopyValue label="State CID" value={snapshot.cid} />
              </dl>
              {snapshot.state.configUrl ? (
                isLocalSwarmUrl(snapshot.state.configUrl) ? (
                  <p>
                    Built-in local Swarm. This single-machine snapshot has no
                    remote Variable service, so remote current-State checks do
                    not apply.
                  </p>
                ) : (
                  <>
                    <dl>
                      <CopyValue
                        label="Config URL"
                        value={snapshot.state.configUrl}
                      />
                    </dl>
                    <p className="origin-warning">
                      Origin unverified. The embedded URL is a locator, not
                      proof of who published this State. Confirm it through a
                      trusted channel.
                    </p>
                    <label className="consent">
                      <input
                        type="checkbox"
                        checked={consent}
                        onChange={(event) => {
                          setConsent(event.target.checked);
                        }}
                      />
                      I recognize this Config URL and want to contact its
                      service.
                    </label>
                    <div className="state-actions">
                      <button
                        type="button"
                        disabled={
                          !actions ||
                          !snapshot.canCheck ||
                          !consent ||
                          !!pending
                        }
                        onClick={() => {
                          if (!actions) return;
                          setCurrent(undefined);
                          void perform(
                            "Checking current State",
                            async (signal) => {
                              const result = await actions.check(signal);
                              if (!signal.aborted) setCurrent(result);
                            },
                            true,
                          );
                        }}
                      >
                        Check current State
                      </button>
                      {current && current.stateCid !== snapshot.cid && (
                        <button
                          type="button"
                          className="quiet"
                          disabled={
                            !actions || !snapshot.canInspect || !!pending
                          }
                          onClick={() => {
                            if (!actions) return;
                            void perform(
                              "Loading current State",
                              async (signal) => {
                                const next = await actions.view(
                                  current.stateCid,
                                  signal,
                                );
                                if (signal.aborted) return;
                                setSnapshot(next);
                                setSelected(undefined);
                                setSelectedEntry(undefined);
                                setInspection(undefined);
                                setQuery("");
                                setCategory("All");
                              },
                              true,
                            );
                          }}
                        >
                          View current State
                        </button>
                      )}
                    </div>
                    {!snapshot.canCheck && (
                      <p>
                        Current-state checking is unavailable: this host needs
                        bounded block-read support. The saved State remains
                        readable.
                      </p>
                    )}
                    {current ? (
                      <div className="current-result">
                        <p role="status">
                          {current.stateCid === snapshot.cid
                            ? "Current at last check."
                            : "Different from current at last check. This does not establish version order."}{" "}
                          Origin remains unverified.
                        </p>
                        <dl>
                          <CopyValue
                            label="Current State CID"
                            value={current.stateCid}
                          />
                          {current.publicationCid && (
                            <CopyValue
                              label="Publication CID"
                              value={current.publicationCid}
                            />
                          )}
                        </dl>
                        <p>
                          {current.publicationCid
                            ? "Config and HEAD were read through the public Scope service; the Publication and State were validated. No membership credentials were used."
                            : "Config and HEAD were read through the public Scope service; the v7 UnixFS root State was validated directly. No membership credentials were used."}
                        </p>
                      </div>
                    ) : (
                      <p className="hint">
                        Not checked. Opening this State does not contact its
                        Config URL.
                      </p>
                    )}
                  </>
                )
              ) : (
                <p>
                  Origin unavailable. This v5 State has no Config URL, so its
                  current State cannot be checked here.
                </p>
              )}
            </section>
            {isFileBrowser && stateRequest && feedback}
          </StateAndOrigin>
          {(!isFileBrowser || !stateRequest) && feedback}
        </main>
      </div>
      <footer>No writes, registration, publication or target execution.</footer>
    </div>
  );
}
