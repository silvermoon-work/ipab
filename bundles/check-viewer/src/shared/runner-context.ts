import { createContext } from "react";
import type { CheckRunResponse } from "./types.js";

export type RunCheckInvoker = (
  input: unknown,
  options?: { signal?: AbortSignal },
) => Promise<CheckRunResponse>;

export interface CheckRunnerBridge {
  invoke: RunCheckInvoker | null;
}

export const CheckRunnerContext = createContext<CheckRunnerBridge>({
  invoke: null,
});
