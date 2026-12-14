import type { OpenOperationOptions } from "./declarations.js";
import type { OpenSession } from "./session.js";

export type OpenSessionShutdownPrepareResult =
  | {
      readonly status: "ready";
      readonly draftSuspended: boolean;
    }
  | {
      readonly status: "rejected";
      readonly code: "UNSAVED_CHANGES" | "DRAFT_SAVE_FAILED" | "ABORTED";
      readonly reason: string;
    };

export type PrepareOpenSessionShutdownFn = (
  options?: OpenOperationOptions,
) => Promise<OpenSessionShutdownPrepareResult>;

const prepareRegistry = new WeakMap<object, PrepareOpenSessionShutdownFn>();

export function registerPrepareOpenSessionShutdown<Model>(
  session: OpenSession<Model>,
  prepare: PrepareOpenSessionShutdownFn,
): void {
  prepareRegistry.set(session, prepare);
}

export function prepareOpenSessionShutdown<Model>(
  session: OpenSession<Model>,
  options?: OpenOperationOptions,
): Promise<OpenSessionShutdownPrepareResult> {
  return prepareRegistry.get(session)!(options);
}
