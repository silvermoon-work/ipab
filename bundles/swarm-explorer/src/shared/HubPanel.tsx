import { useEffect, useRef, useState } from "react";
import {
  parseHubObservation,
  parseHubSource,
  parseSnapshot,
  record,
  type Actions,
  type HubObservation,
  type HubSource,
  type Snapshot,
} from "./model.js";

export function HubPanel({
  actions,
  snapshot,
  onView,
}: {
  actions?: Actions;
  snapshot: Snapshot;
  onView: (snapshot: Snapshot) => void;
}) {
  const [url, setUrl] = useState("");
  const [owner, setOwner] = useState("");
  const [sources, setSources] = useState<HubSource[]>([]);
  const [selected, setSelected] = useState<HubSource>();
  const [observed, setObserved] = useState<HubObservation>();
  const [checkConsent, setCheckConsent] = useState(false);
  const [fetchConsent, setFetchConsent] = useState(false);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const active = useRef<AbortController | null>(null);
  const hub = actions?.hub;
  useEffect(() => {
    if (!hub) return;
    const controller = new AbortController();
    let running = false;
    const refresh = async () => {
      if (running) return;
      running = true;
      try {
        const state = record(
          JSON.parse(await hub({ operation: "state" }, controller.signal)),
        );
        if (!controller.signal.aborted) {
          setSelected(
            state.source === null ? undefined : parseHubSource(state.source),
          );
          setObserved(
            state.observation === null
              ? undefined
              : parseHubObservation(state.observation),
          );
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(
            cause instanceof Error ? cause.message : "Hub state request failed",
          );
      } finally {
        running = false;
      }
    };
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 2000);
    return () => {
      controller.abort();
      active.current?.abort();
      clearInterval(timer);
    };
  }, [hub]);
  async function perform(
    label: string,
    operation: (signal: AbortSignal) => Promise<void>,
  ) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setPending(label);
    setError("");
    setMessage("");
    try {
      await operation(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error ? cause.message : "Hub operation failed",
        );
    } finally {
      if (active.current === controller) setPending("");
    }
  }
  return (
    <section className="hub-panel" aria-labelledby="hub-heading">
      <h3 id="hub-heading">Self-hosted Hub</h3>
      <p>
        Source discovery is local. The embedded Config URL is not used to
        discover a Hub.
      </p>
      <button
        type="button"
        className="quiet"
        disabled={!hub || !!pending}
        onClick={() => {
          if (!hub) return;
          void perform("Reading local sources", async (signal) => {
            const result: unknown = JSON.parse(
              await hub({ operation: "sources" }, signal),
            );
            if (!Array.isArray(result))
              throw new Error("Invalid Hub source list");
            const next = result.map((entry: unknown) => parseHubSource(entry));
            if (!signal.aborted) {
              setSources(next);
              setMessage(
                next.length
                  ? "Choose a source below."
                  : "No local Hub sources. Enter a trusted URL and Owner.",
              );
            }
          });
        }}
      >
        Discover local Hub registrations
      </button>
      {sources.map((source) => (
        <button
          key={`${source.url}:${source.owner}`}
          type="button"
          className="quiet"
          onClick={() => {
            setUrl(source.url);
            setOwner(source.owner);
            setCheckConsent(false);
            setFetchConsent(false);
          }}
        >
          {source.url}
        </button>
      ))}
      <label>
        Hub URL
        <input
          type="url"
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setCheckConsent(false);
            setFetchConsent(false);
          }}
          placeholder="https://hub.example.org"
        />
      </label>
      <label>
        Trusted Owner public key
        <input
          value={owner}
          onChange={(event) => {
            setOwner(event.target.value);
            setCheckConsent(false);
            setFetchConsent(false);
          }}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <button
        type="button"
        className="quiet"
        disabled={!hub || !url || !owner || !!pending}
        onClick={() => {
          if (!hub) return;
          void perform("Selecting source", async (signal) => {
            const source = parseHubSource({ url, owner });
            await hub({ operation: "select", source }, signal);
            if (!signal.aborted) {
              setSelected(source);
              setObserved(undefined);
              setCheckConsent(false);
              setFetchConsent(false);
              setMessage(
                "Source selected locally. No connection has been made.",
              );
            }
          });
        }}
      >
        Confirm source without connecting
      </button>
      <p>Selected source: {selected ? selected.url : "Unknown"}</p>
      {selected && (
        <p className="hint">
          Owner: <code>{selected.owner}</code>
        </p>
      )}
      <label className="consent">
        <input
          type="checkbox"
          checked={checkConsent}
          onChange={(event) => {
            setCheckConsent(event.target.checked);
          }}
        />
        Authorize one signed HEAD check at the selected source, including
        identity verification blocks.
      </label>
      <button
        type="button"
        disabled={!hub || !selected || !checkConsent || !!pending}
        onClick={() => {
          if (!hub) return;
          setCheckConsent(false);
          void perform("Checking Hub HEAD", async (signal) => {
            const next = parseHubObservation(
              JSON.parse(
                await hub({ operation: "check", allowNetwork: true }, signal),
              ),
            );
            if (!signal.aborted) {
              setObserved(next);
              setFetchConsent(false);
              setMessage("HEAD verified. Displayed filesystem root unchanged.");
            }
          });
        }}
      >
        Check Hub HEAD
      </button>
      {observed && (
        <>
          <p role="status">
            {observed.fsRootCid === snapshot.cid
              ? "Same filesystem tree at last check; Hub metadata may have changed."
              : "Different filesystem tree at last check. This alone does not establish version order."}
          </p>
          <dl>
            <dt>Swarm ID</dt>
            <dd>
              <code>{observed.swarmId}</code>
            </dd>
            <dt>HEAD CID</dt>
            <dd>
              <code>{observed.headCid}</code>
            </dd>
            <dt>Snapshot CID</dt>
            <dd>
              <code>{observed.snapshotCid}</code>
            </dd>
            <dt>Filesystem root CID</dt>
            <dd>
              <code>{observed.fsRootCid}</code>
            </dd>
            <dt>Sequence / Authority epoch</dt>
            <dd>
              {observed.seq} / {observed.authorityEpoch}
            </dd>
            <dt>Checked at</dt>
            <dd>{observed.checkedAt}</dd>
          </dl>
          <label className="consent">
            <input
              type="checkbox"
              checked={fetchConsent}
              onChange={(event) => {
                setFetchConsent(event.target.checked);
              }}
            />
            Authorize one bounded fetch of this exact root's directory metadata.
            No persistent pin.
          </label>
          <button
            type="button"
            disabled={!hub || !fetchConsent || !!pending}
            onClick={() => {
              if (!hub) return;
              setFetchConsent(false);
              void perform(
                "Fetching observed directory metadata",
                async (signal) => {
                  await hub({ operation: "fetch", allowNetwork: true }, signal);
                  if (!signal.aborted)
                    setMessage(
                      "Directory metadata cached. No view switch or persistent pin.",
                    );
                },
              );
            }}
          >
            Fetch observed root metadata
          </button>
          <button
            type="button"
            className="quiet"
            disabled={!hub || !!pending}
            onClick={() => {
              if (!hub) return;
              void perform("Switching to verified root", async (signal) => {
                const next = parseSnapshot(
                  JSON.parse(
                    await hub(
                      { operation: "view", cid: observed.fsRootCid },
                      signal,
                    ),
                  ),
                );
                if (!signal.aborted) {
                  onView(next);
                  setMessage(
                    "Viewing the exact verified root. HEAD was not checked again.",
                  );
                }
              });
            }}
          >
            View verified filesystem root
          </button>
        </>
      )}
      {pending && (
        <p role="status">
          {pending}{" "}
          <button
            type="button"
            className="quiet"
            onClick={() => {
              active.current?.abort();
              active.current = null;
              setPending("");
              setMessage("Request cancelled; displayed root unchanged.");
            }}
          >
            Cancel request
          </button>
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {error && (
        <p role="alert" className="error">
          {error}. No view switch was inferred.
        </p>
      )}
    </section>
  );
}
