import { mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { IpfsStore } from "@ipab/ipfs-store";
import { State } from "../src/state.js";
import type { SwarmContext } from "../src/swarm.js";

export interface LocalWorkflowEnv {
  root: string;
  home: string;
  stateDir: string;
  storeDir: string;
  env: NodeJS.ProcessEnv;
  store: IpfsStore;
  state: State;
  context: SwarmContext;
  cleanup: () => Promise<void>;
}

export async function createLocalWorkflowEnv(
  prefix = "workflow",
): Promise<LocalWorkflowEnv> {
  const root = resolve(".test-work", `${prefix}-${randomUUID()}`);
  const home = join(root, "home");
  const stateDir = join(root, "state");
  const storeDir = join(root, "store");
  await mkdir(home, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
  };
  const store = new IpfsStore({ dataDir: storeDir });
  const state = new State(stateDir, [], env);
  const context: SwarmContext = {
    store,
    state,
    stateDir,
    env,
    diagnostic: () => {},
  };
  return {
    root,
    home,
    stateDir,
    storeDir,
    env,
    store,
    state,
    context,
    cleanup: async () => {
      await context.finishRead?.();
      await store.close();
      state.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
