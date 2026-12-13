import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ConsoleClientPort,
  DefaultSwarmResolution,
  SwarmCatalogEntry,
  SwarmsResponse,
} from "./model.js";

export type SelectionState =
  | "loading"
  | "ready"
  | "unset-default"
  | "invalid-default"
  | "removed"
  | "identity-changed"
  | "catalog-error";

export interface SwarmSelectionContextValue {
  readonly catalog: readonly SwarmCatalogEntry[];
  readonly catalogState: "loading" | "ready" | "error";
  readonly catalogError: string | null;
  readonly selectedIdentityKey: string | null;
  readonly selectedSwarm: SwarmCatalogEntry | null;
  readonly selectionState: SelectionState;
  readonly selectionNotice: string | null;
  readonly noticeDismissed: boolean;
  readonly dismissNotice: () => void;
  readonly defaultResolution: DefaultSwarmResolution | null;
  readonly busy: boolean;
  readonly actionError: string | null;
  readonly selectSwarm: (identityKey: string) => Promise<void>;
  readonly retrySelectedSwarm: () => Promise<void>;
  readonly reloadCatalog: () => Promise<void>;
}

interface SelectedSwarmMeta {
  readonly identityKey: string;
  readonly displayName: string;
  readonly alias: string | null;
  readonly url: string | null;
}

const SwarmSelectionContext = createContext<SwarmSelectionContextValue | null>(
  null,
);

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface SwarmSelectionProviderProps {
  readonly client?: ConsoleClientPort;
  readonly initialSwarms?: SwarmsResponse | null;
  readonly pollIntervalMs?: number;
  readonly children: ReactNode;
}

const DEFAULT_SWARM_POLL_INTERVAL_MS = 3_000;

export function SwarmSelectionProvider({
  client,
  initialSwarms = null,
  pollIntervalMs = DEFAULT_SWARM_POLL_INTERVAL_MS,
  children,
}: SwarmSelectionProviderProps) {
  const [catalog, setCatalog] = useState<readonly SwarmCatalogEntry[]>(
    initialSwarms?.items ?? [],
  );
  const [catalogState, setCatalogState] = useState<
    "loading" | "ready" | "error"
  >(initialSwarms ? "ready" : "loading");
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedIdentityKey, setSelectedIdentityKey] = useState<string | null>(
    null,
  );
  const [selectionState, setSelectionState] =
    useState<SelectionState>("loading");
  const [selectionNotice, setSelectionNotice] = useState<string | null>(null);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const [defaultResolution, setDefaultResolution] =
    useState<DefaultSwarmResolution | null>(
      initialSwarms?.defaultResolution ?? null,
    );
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const initializedRef = useRef(false);
  const selectionGenRef = useRef(0);
  const selectedKeyRef = useRef<string | null>(null);
  const selectedMetaRef = useRef<SelectedSwarmMeta | null>(null);
  const catalogRef = useRef<readonly SwarmCatalogEntry[]>(
    initialSwarms?.items ?? [],
  );
  const selectionStateRef = useRef<SelectionState>("loading");

  const updateSelectionState = useCallback((next: SelectionState) => {
    selectionStateRef.current = next;
    setSelectionState(next);
  }, []);

  const applyMissingTarget = useCallback(
    (
      items: readonly SwarmCatalogEntry[],
      prev: SelectedSwarmMeta | null,
      missingKey: string,
    ) => {
      const label = prev?.displayName ?? missingKey;
      const identityChanged = items.some(
        (item) =>
          (prev?.alias !== null &&
            prev?.alias !== undefined &&
            item.alias === prev.alias) ||
          (prev?.url !== null &&
            prev?.url !== undefined &&
            item.url === prev.url),
      );
      selectedKeyRef.current = null;
      setSelectedIdentityKey(null);
      setNoticeDismissed(false);
      if (identityChanged) {
        updateSelectionState("identity-changed");
        setSelectionNotice(
          `空间 "${label}" 的登记身份已变更，为避免误操作请手动重新选择。`,
        );
      } else {
        updateSelectionState("removed");
        setSelectionNotice(
          `此前选中的空间 "${label}" 已从本机登记中移除，请重新选择空间。`,
        );
      }
    },
    [updateSelectionState],
  );

  const applyCatalogSnapshot = useCallback(
    (
      response: SwarmsResponse,
      mode: "init-or-reconcile" | "explicit-select",
      explicitTargetKey?: string,
    ) => {
      catalogRef.current = response.items;
      setCatalog(response.items);
      setCatalogState("ready");
      setCatalogError(null);
      setDefaultResolution(response.defaultResolution);

      if (mode === "explicit-select" && explicitTargetKey) {
        initializedRef.current = true;
        const matched = response.items.find(
          (item) => item.identityKey === explicitTargetKey,
        );
        if (matched) {
          selectedKeyRef.current = matched.identityKey;
          selectedMetaRef.current = {
            identityKey: matched.identityKey,
            displayName: matched.displayName,
            alias: matched.alias,
            url: matched.url,
          };
          setSelectedIdentityKey(matched.identityKey);
          updateSelectionState("ready");
          setSelectionNotice(null);
          setNoticeDismissed(false);
          setActionError(null);
        } else {
          applyMissingTarget(
            response.items,
            selectedMetaRef.current,
            explicitTargetKey,
          );
        }
        return;
      }

      if (!initializedRef.current) {
        initializedRef.current = true;
        const resolution = response.defaultResolution;
        if (resolution.status === "resolved") {
          const matched = response.items.find(
            (item) => item.identityKey === resolution.identityKey,
          );
          if (matched) {
            selectedKeyRef.current = matched.identityKey;
            selectedMetaRef.current = {
              identityKey: matched.identityKey,
              displayName: matched.displayName,
              alias: matched.alias,
              url: matched.url,
            };
            setSelectedIdentityKey(matched.identityKey);
            updateSelectionState("ready");
            setSelectionNotice(null);
            setNoticeDismissed(false);
          } else {
            selectedKeyRef.current = null;
            selectedMetaRef.current = null;
            setSelectedIdentityKey(null);
            updateSelectionState("invalid-default");
            setSelectionNotice(
              `CLI 默认 Swarm "${resolution.rawValue}" 未命中已登记空间，请手动选择。`,
            );
            setNoticeDismissed(false);
          }
          return;
        }
        if (resolution.status === "unset") {
          const localEntry = response.items.find(
            (item) => item.identityKey === resolution.identityKey,
          );
          const key = localEntry?.identityKey ?? resolution.identityKey;
          selectedKeyRef.current = key;
          selectedMetaRef.current = localEntry
            ? {
                identityKey: localEntry.identityKey,
                displayName: localEntry.displayName,
                alias: localEntry.alias,
                url: localEntry.url,
              }
            : {
                identityKey: key,
                displayName: "local",
                alias: "local",
                url: null,
              };
          setSelectedIdentityKey(key);
          updateSelectionState("unset-default");
          setSelectionNotice(resolution.reason);
          setNoticeDismissed(false);
          return;
        }
        // resolution.status === "invalid"
        selectedKeyRef.current = null;
        selectedMetaRef.current = null;
        setSelectedIdentityKey(null);
        updateSelectionState("invalid-default");
        setSelectionNotice(resolution.reason);
        setNoticeDismissed(false);
        return;
      }

      // Already initialized: reconcile strictly by selectedIdentityKey.
      const currentKey = selectedKeyRef.current;
      if (currentKey === null) {
        return;
      }
      const matched = response.items.find(
        (item) => item.identityKey === currentKey,
      );
      if (matched) {
        const prev = selectedMetaRef.current;
        if (
          prev &&
          prev.identityKey === matched.identityKey &&
          prev.alias !== matched.alias
        ) {
          setSelectionNotice(`空间别名已更新为 ${matched.displayName}`);
          setNoticeDismissed(false);
        }
        selectedMetaRef.current = {
          identityKey: matched.identityKey,
          displayName: matched.displayName,
          alias: matched.alias,
          url: matched.url,
        };
        if (
          selectionStateRef.current !== "unset-default" &&
          selectionStateRef.current !== "ready"
        ) {
          updateSelectionState("ready");
        }
      } else {
        applyMissingTarget(response.items, selectedMetaRef.current, currentKey);
      }
    },
    [applyMissingTarget, updateSelectionState],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialSwarms && !initializedRef.current) {
      applyCatalogSnapshot(initialSwarms, "init-or-reconcile");
    }
  }, [initialSwarms, applyCatalogSnapshot]);

  const reloadCatalog = useCallback(async () => {
    if (!client) return;
    const gen = ++selectionGenRef.current;
    setBusy(true);
    setActionError(null);
    try {
      const response = await client.swarms();
      if (!mountedRef.current || gen !== selectionGenRef.current) return;
      applyCatalogSnapshot(response, "init-or-reconcile");
    } catch (cause) {
      if (!mountedRef.current || gen !== selectionGenRef.current) return;
      const msg = errorText(cause);
      setCatalogError(msg);
      setCatalogState("error");
      if (!initializedRef.current) {
        selectedKeyRef.current = null;
        setSelectedIdentityKey(null);
        updateSelectionState("catalog-error");
        setSelectionNotice(msg);
        setNoticeDismissed(false);
      } else {
        setActionError(msg);
      }
    } finally {
      if (mountedRef.current && gen === selectionGenRef.current) {
        setBusy(false);
      }
    }
  }, [client, applyCatalogSnapshot, updateSelectionState]);

  const selectSwarm = useCallback(
    async (targetKey: string) => {
      const gen = ++selectionGenRef.current;
      selectedKeyRef.current = targetKey;
      const known = catalogRef.current.find(
        (item) => item.identityKey === targetKey,
      );
      selectedMetaRef.current = known
        ? {
            identityKey: known.identityKey,
            displayName: known.displayName,
            alias: known.alias,
            url: known.url,
          }
        : {
            identityKey: targetKey,
            displayName: targetKey,
            alias: null,
            url: null,
          };
      setSelectedIdentityKey(targetKey);
      updateSelectionState("loading");
      setActionError(null);
      setSelectionNotice(null);
      setNoticeDismissed(false);
      setBusy(true);

      if (!client) {
        if (mountedRef.current && gen === selectionGenRef.current) {
          updateSelectionState("ready");
          setBusy(false);
        }
        return;
      }

      try {
        const response = await client.swarms();
        if (!mountedRef.current || gen !== selectionGenRef.current) return;
        applyCatalogSnapshot(response, "explicit-select", targetKey);

        const matched = response.items.find(
          (item) => item.identityKey === targetKey,
        );
        if (matched?.transport === "hub") {
          const isStale = () =>
            !mountedRef.current || gen !== selectionGenRef.current;
          void (async () => {
            try {
              await client.refresh({ identityKeys: [targetKey] });
              if (isStale()) return;
              const refreshed = await client.swarms();
              if (isStale()) return;
              applyCatalogSnapshot(refreshed, "explicit-select", targetKey);
            } catch (cause) {
              if (isStale()) return;
              setActionError(errorText(cause));
            }
          })();
        }
      } catch (cause) {
        if (!mountedRef.current || gen !== selectionGenRef.current) return;
        setActionError(errorText(cause));
        updateSelectionState("ready");
      } finally {
        if (mountedRef.current && gen === selectionGenRef.current) {
          setBusy(false);
        }
      }
    },
    [client, applyCatalogSnapshot, updateSelectionState],
  );

  const retrySelectedSwarm = useCallback(async () => {
    if (!client) return;
    const currentKey = selectedKeyRef.current;
    if (!currentKey) {
      await reloadCatalog();
      return;
    }
    const gen = ++selectionGenRef.current;
    setBusy(true);
    setActionError(null);
    const currentEntry = catalogRef.current.find(
      (item) => item.identityKey === currentKey,
    );
    try {
      if (currentEntry?.transport === "hub" || currentKey.startsWith("hub:")) {
        await client.refresh({ identityKeys: [currentKey] });
        if (!mountedRef.current || gen !== selectionGenRef.current) return;
      }
      const response = await client.swarms();
      if (!mountedRef.current || gen !== selectionGenRef.current) return;
      applyCatalogSnapshot(response, "init-or-reconcile");
    } catch (cause) {
      if (!mountedRef.current || gen !== selectionGenRef.current) return;
      setActionError(errorText(cause));
    } finally {
      if (mountedRef.current && gen === selectionGenRef.current) {
        setBusy(false);
      }
    }
  }, [client, reloadCatalog, applyCatalogSnapshot]);

  useEffect(() => {
    if (!client) return;
    if (!initializedRef.current) {
      void reloadCatalog();
    }

    const intervalMs = Math.max(DEFAULT_SWARM_POLL_INTERVAL_MS, pollIntervalMs);
    const runBackgroundPoll = async () => {
      if (document.visibilityState === "hidden") return;
      const capturedGen = selectionGenRef.current;
      try {
        const response = await client.swarms();
        if (!mountedRef.current || capturedGen !== selectionGenRef.current) {
          return;
        }
        applyCatalogSnapshot(response, "init-or-reconcile");
      } catch (cause) {
        if (!mountedRef.current || capturedGen !== selectionGenRef.current) {
          return;
        }
        if (!initializedRef.current) {
          const msg = errorText(cause);
          setCatalogError(msg);
          setCatalogState("error");
          updateSelectionState("catalog-error");
          setSelectionNotice(msg);
        }
      }
    };

    const timer = setInterval(() => {
      void runBackgroundPoll();
    }, intervalMs);

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void runBackgroundPoll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [
    client,
    pollIntervalMs,
    reloadCatalog,
    applyCatalogSnapshot,
    updateSelectionState,
  ]);

  const dismissNotice = useCallback(() => {
    setNoticeDismissed(true);
  }, []);

  const selectedSwarm = useMemo(() => {
    if (!selectedIdentityKey) return null;
    return (
      catalog.find((item) => item.identityKey === selectedIdentityKey) ?? null
    );
  }, [catalog, selectedIdentityKey]);

  const value = useMemo<SwarmSelectionContextValue>(
    () => ({
      catalog,
      catalogState,
      catalogError,
      selectedIdentityKey,
      selectedSwarm,
      selectionState,
      selectionNotice,
      noticeDismissed,
      dismissNotice,
      defaultResolution,
      busy,
      actionError,
      selectSwarm,
      retrySelectedSwarm,
      reloadCatalog,
    }),
    [
      catalog,
      catalogState,
      catalogError,
      selectedIdentityKey,
      selectedSwarm,
      selectionState,
      selectionNotice,
      noticeDismissed,
      dismissNotice,
      defaultResolution,
      busy,
      actionError,
      selectSwarm,
      retrySelectedSwarm,
      reloadCatalog,
    ],
  );

  return (
    <SwarmSelectionContext.Provider value={value}>
      {children}
    </SwarmSelectionContext.Provider>
  );
}

export function useSelectedSwarm(): SwarmSelectionContextValue {
  const ctx = useContext(SwarmSelectionContext);
  if (!ctx) {
    throw new Error(
      "useSelectedSwarm must be used within a SwarmSelectionProvider.",
    );
  }
  return ctx;
}
