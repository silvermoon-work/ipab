import type {
  WorkbenchClient,
  WorkbenchConnectionOptions,
  WorkbenchMode,
  WorkbenchTarget,
} from "../workbench-client.js";
import type { IO } from "./format.js";
import type { LocalTrustStoreDeps } from "./local-trust-store.js";
import type { Parsed } from "./parse.js";

export interface CliCommandContext {
  readonly parsed: Parsed;
  readonly io: IO;
  readonly env: NodeJS.ProcessEnv;
  readonly target: WorkbenchTarget;
  readonly resolveLocalStateDir: () => string;
  readonly emit: (result: unknown, human: string) => void;
  readonly withWorkbench: <T>(
    mode: WorkbenchMode,
    fn: (client: WorkbenchClient) => Promise<T>,
  ) => Promise<T>;
  readonly workbenchOptions: WorkbenchConnectionOptions;
  readonly localTrustStoreDeps?: LocalTrustStoreDeps;
  readonly first: string | undefined;
  readonly second: string | undefined;
}
