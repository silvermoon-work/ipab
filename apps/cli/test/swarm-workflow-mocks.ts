import { vi } from "vitest";
import type { CID } from "multiformats/cid";
import type { KeyPair } from "@ipab/bundle/pointer/crypto";
import type * as KuboModule from "../src/kubo.js";
import type * as ProviderModule from "../src/content-provider.js";
import type * as StateModule from "../src/state.js";
import type { Identity } from "../src/identity.js";
import type { KuboNode } from "../src/kubo.js";
import type { Association, SwarmProjection } from "../src/state.js";

export interface WorkflowPorts {
  resetStates: () => void;
  identities: Map<string, Identity>;
  nodes: Map<string, { node: KuboNode; key: KeyPair }>;
  provide: ReturnType<typeof vi.fn<typeof ProviderModule.provideContent>>;
  prepare: ReturnType<typeof vi.fn<(state: string) => Promise<KuboNode>>>;
  start: ReturnType<typeof vi.fn<typeof KuboModule.startNode>>;
  probe: ReturnType<typeof vi.fn<typeof KuboModule.probePeer>>;
  connections: ReturnType<typeof vi.fn<typeof KuboModule.nodeConnections>>;
}

export function createWorkflowPorts(): WorkflowPorts {
  return {
    resetStates: () => {},
    identities: new Map<string, Identity>(),
    nodes: new Map<string, { node: KuboNode; key: KeyPair }>(),
    provide: vi.fn<typeof ProviderModule.provideContent>(),
    prepare: vi.fn<(state: string) => Promise<KuboNode>>(),
    start: vi.fn<typeof KuboModule.startNode>(),
    probe: vi.fn<typeof KuboModule.probePeer>(),
    connections: vi.fn<typeof KuboModule.nodeConnections>(),
  };
}

export function createMockStateClass(ports: WorkflowPorts) {
  return class MockState {
    static stores = new Map<string, MockState>();
    static {
      ports.resetStates = () => {
        this.stores.clear();
      };
    }
    aliases = new Map<string, string>();
    headers = new Map<string, unknown>();
    projections = new Map<
      string,
      {
        binding: SwarmProjection;
        names: Record<string, CID>;
        registrations: readonly Association[];
      }
    >();
    searchState = new Map<string, StateModule.SearchIndexState>();
    searchEntries = new Map<string, Map<string, StateModule.SearchIndexRow>>();
    identity = "workflow-mock";
    held = new Map<string, StateModule.Hold>();
    constructor(directory: string) {
      const previous = MockState.stores.get(directory);
      if (previous) {
        this.aliases = previous.aliases;
        this.headers = previous.headers;
        this.projections = previous.projections;
        this.searchState = previous.searchState;
        this.searchEntries = previous.searchEntries;
        this.held = previous.held;
      } else MockState.stores.set(directory, this);
    }
    close() {}
    saveHold(hold: StateModule.Hold) {
      this.held.set(hold.owner, hold);
    }
    hold(owner: string) {
      return this.held.get(owner);
    }
    deleteHold(owner: string) {
      this.held.delete(owner);
    }
    contentPins() {
      return [];
    }
    config() {
      return {};
    }
    setSwarm(alias: string, url: string) {
      this.aliases.set(alias, url);
      return { alias, cid: url };
    }
    removeSwarm(reference: string) {
      const target = this.resolveSwarm(reference);
      for (const [alias, cid] of [...this.aliases]) {
        if (alias === reference || cid === target) this.aliases.delete(alias);
      }
      return { alias: reference, cid: target };
    }
    checkSwarmAlias(alias: string, url?: string) {
      if (this.aliases.has(alias) && this.aliases.get(alias) !== url)
        throw new Error("alias conflict");
    }
    registerSwarm(url: string, alias?: string) {
      if (alias) {
        this.checkSwarmAlias(alias, url);
        this.aliases.set(alias, url);
      }
    }
    resolveSwarm(value: string) {
      return this.aliases.get(value) ?? value;
    }
    swarms() {
      return [...this.aliases].map(([alias, cid]) => ({ alias, cid }));
    }
    swarmHeader(account: string, url: string) {
      return this.headers.get(`${account}:${url}`);
    }
    saveSwarmHeader(account: string, url: string, value: unknown) {
      this.headers.set(`${account}:${url}`, value);
    }
    invalidateSwarmHeader(url: string) {
      for (const key of this.headers.keys())
        if (key.endsWith(url)) this.headers.delete(key);
      for (const key of this.projections.keys())
        if (key.endsWith(url)) this.projections.delete(key);
    }
    projectSwarm(
      binding: SwarmProjection,
      names: Record<string, CID>,
      registrations: () => readonly Association[],
    ) {
      const key = `${binding.account}:${binding.swarm}`;
      const cached = this.headers.get(key) as Record<string, unknown>;
      if (cached.stateCid === undefined)
        this.headers.set(key, { ...cached, stateCid: binding.stateCid });
      const previous = this.projections.get(key);
      this.projections.set(
        key,
        previous?.binding.stateCid === binding.stateCid
          ? { ...previous, binding }
          : { binding, names, registrations: registrations() },
      );
    }
    searchSwarmNames(binding: SwarmProjection, query: string) {
      return Object.entries(
        this.projections.get(`${binding.account}:${binding.swarm}`)!.names,
      )
        .filter(([name]) => name.toLowerCase().includes(query.toLowerCase()))
        .map(([name, cid]) => ({ name, targetCid: cid.toString() }))
        .sort((left, right) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
        );
    }
    projectedSwarmRegistrations(binding: SwarmProjection, schemaCid?: string) {
      return this.projections
        .get(`${binding.account}:${binding.swarm}`)!
        .registrations.filter(
          (item) => schemaCid === undefined || schemaCid === item.schemaCid,
        );
    }
    searchIndexState(swarm: string): StateModule.SearchIndexState | null {
      return this.searchState.get(swarm) ?? null;
    }
    applySearchIndexDelta(
      swarm: string,
      delta: StateModule.SearchIndexDelta,
    ): void {
      const map = delta.fullReset
        ? new Map<string, StateModule.SearchIndexRow>()
        : new Map(this.searchEntries.get(swarm) ?? []);
      if (!delta.fullReset) {
        for (const prefix of delta.deleteSubtrees) {
          for (const key of map.keys()) {
            if (key === prefix || key.startsWith(`${prefix}/`)) map.delete(key);
          }
        }
        for (const prefix of delta.deleteChildrenOnly) {
          for (const key of map.keys()) {
            if (key.startsWith(`${prefix}/`)) map.delete(key);
          }
        }
      }
      for (const entry of delta.upserts) map.set(entry.path, entry);
      this.searchEntries.set(swarm, map);
      this.searchState.set(swarm, {
        headCid: delta.headCid,
        indexedAt: delta.indexedAt,
      });
    }
    querySearchIndex(
      swarm: string,
      params: StateModule.SearchIndexQuery,
    ): StateModule.SearchIndexQueryResult | null {
      const st = this.searchState.get(swarm);
      if (!st) return null;
      const needle = params.q.toLowerCase();
      const rows = [...(this.searchEntries.get(swarm)?.values() ?? [])]
        .filter((row) => {
          if (
            params.prefix !== undefined &&
            row.path !== params.prefix &&
            !row.path.startsWith(`${params.prefix}/`)
          )
            return false;
          if (params.kind !== "all" && row.kind !== params.kind) return false;
          if (
            params.schemaCid !== undefined &&
            row.schemaCid !== params.schemaCid
          )
            return false;
          return (
            row.path.toLowerCase().includes(needle) ||
            (row.title?.toLowerCase().includes(needle) ?? false) ||
            (row.description?.toLowerCase().includes(needle) ?? false)
          );
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const slice = rows.slice(params.offset, params.offset + params.limit);
      return {
        headCid: st.headCid,
        indexedAt: st.indexedAt,
        total: rows.length,
        matches: slice.map((row) => ({
          path: row.path,
          cid: row.cid,
          kind: row.kind,
          ...(row.kind === "bundle" &&
          row.title !== null &&
          row.description !== null &&
          row.schemaCid !== null
            ? {
                bundle: {
                  title: row.title,
                  description: row.description,
                  schemaCid: row.schemaCid,
                },
              }
            : {}),
        })),
      };
    }
  };
}
