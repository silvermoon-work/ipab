import type { ConfigKey, visibleConfig } from "../config.js";
import type { DaemonClient } from "../daemon-client.js";
import type { IO } from "./format.js";
import type { Parsed } from "./parse.js";

export interface SwarmSelectionSnapshot {
  savedCurrent: string | null;
  effectiveCurrent: string | null;
  source: string;
}

export type RegisteredSwarmItem = Awaited<
  ReturnType<DaemonClient["swarms"]["list"]>
>["swarms"][number];

export interface CliCommandContext {
  parsed: Parsed;
  io: IO;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  client: DaemonClient;
  closeCliHandle: () => Promise<void>;
  emit: (result: unknown, human: string) => void;
  registeredSwarms: RegisteredSwarmItem[];
  resolveSwarm: (reference: string) => string;
  savedConfig: Partial<Record<ConfigKey, string | number | boolean | null>>;
  items: ReturnType<typeof visibleConfig>[];
  value: (key: ConfigKey) => string | number | boolean | null;
  selection: (savedOverride?: string | null) => SwarmSelectionSnapshot;
  selectedSwarm: string | undefined;
  requireSwarm: () => string;
  explicitRefresh: boolean | undefined;
  first: string | undefined;
  second: string | undefined;
}
