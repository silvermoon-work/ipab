import type { KernelClient } from "@ipab/kernel-client";
import type { L1IpcClient } from "../l1-ipc.js";
import type { IO } from "./format.js";
import type { Parsed } from "./parse.js";

export interface CliCommandContext {
  readonly parsed: Parsed;
  readonly io: IO;
  readonly env: NodeJS.ProcessEnv;
  readonly stateDir: string;
  readonly emit: (result: unknown, human: string) => void;
  readonly withKernel: <T>(
    fn: (client: KernelClient) => Promise<T>,
  ) => Promise<T>;
  readonly withL1: <T>(fn: (client: L1IpcClient) => Promise<T>) => Promise<T>;
  readonly withDirectL1: <T>(
    fn: (client: L1IpcClient) => Promise<T>,
  ) => Promise<T>;
  readonly first: string | undefined;
  readonly second: string | undefined;
}
