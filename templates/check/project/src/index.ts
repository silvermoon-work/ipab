/**
 * Example Check Bundle checkpoint handlers.
 *
 * Each exported function name must match a checkpoint's `handler` field in
 * `check.yaml`. `scripts/build.mjs` bundles this file into `impl/index.mjs`.
 */

export interface CheckInput {
  readonly text: string;
}

export interface CheckpointProblem {
  readonly code: string;
  readonly context: unknown;
}

export type CheckpointOutcome<Output = unknown> =
  | { readonly pass: true; readonly output?: Output }
  | {
      readonly pass: false;
      readonly problems: readonly [CheckpointProblem, ...CheckpointProblem[]];
    };

export interface CheckpointContext {
  readonly signal: AbortSignal;
  readonly checkpoint: { readonly id: string };
  outputOf<Output = unknown>(checkpointId: string): Output;
}

export interface NonEmptyOutput {
  readonly normalizedText: string;
}

export interface GreetingOutput {
  readonly greeting: string;
}

/**
 * Checkpoint `non-empty`: trims `input.text` and ensures it is non-empty.
 */
export function checkNonEmpty(
  input: CheckInput,
  context: CheckpointContext,
): CheckpointOutcome<NonEmptyOutput> {
  context.signal.throwIfAborted();
  const normalizedText = input.text.trim();
  if (normalizedText.length === 0) {
    return {
      pass: false,
      problems: [
        {
          code: "text-non-empty",
          context: { actual: input.text },
        },
      ],
    };
  }
  return {
    pass: true,
    output: { normalizedText },
  };
}

/**
 * Checkpoint `greeting`: reads upstream output via `context.outputOf("non-empty")`
 * and checks that it matches `"hello"`.
 */
export function checkGreeting(
  _input: CheckInput,
  context: CheckpointContext,
): CheckpointOutcome<GreetingOutput> {
  context.signal.throwIfAborted();
  const { normalizedText } = context.outputOf<NonEmptyOutput>("non-empty");
  if (normalizedText !== "hello") {
    return {
      pass: false,
      problems: [
        {
          code: "text-matches-greeting",
          context: { expected: "hello", actual: normalizedText },
        },
      ],
    };
  }
  return {
    pass: true,
    output: { greeting: normalizedText },
  };
}
