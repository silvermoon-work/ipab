/**
 * Leak-free AbortSignal composition helpers.
 *
 * Node.js's built-in `AbortSignal.any()` retains internal `WeakCell` /
 * `WeakRef` (`composedSignalRef` / `sourceSignalRef`) entries on long-lived
 * source signals across GCs (~275 B per call in Node 24/26). On high-frequency
 * paths like `IpfsStore` / `SharedContent` where a long-lived `lifetime.signal`
 * is combined on every block read/write, calling `AbortSignal.any()` causes
 * unbounded heap growth and eventual V8 OOM.
 *
 * `composeSignals()` avoids `AbortSignal.any()` completely:
 * - Single unique signal: returns it directly with a no-op `dispose`.
 * - Any already-aborted signal: returns it directly with a no-op `dispose`.
 * - Multiple active signals: links them via `{ once: true }` listeners on a
 *   lightweight `AbortController` and explicitly removes all listeners on
 *   `dispose()` (and on first abort).
 */

const NOOP = () => {};

export interface ComposedSignal {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

export function composeSignals(
  ...inputs: readonly (AbortSignal | undefined)[]
): ComposedSignal {
  const unique: AbortSignal[] = [];
  for (const candidate of inputs) {
    if (!candidate) continue;
    if (candidate.aborted) {
      return { signal: candidate, dispose: NOOP };
    }
    if (!unique.includes(candidate)) {
      unique.push(candidate);
    }
  }
  if (unique.length === 0) {
    return { signal: new AbortController().signal, dispose: NOOP };
  }
  if (unique.length === 1) {
    return { signal: unique[0]!, dispose: NOOP };
  }

  const controller = new AbortController();
  let disposed = false;
  const cleanups: Array<() => void> = [];

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
  };

  for (const source of unique) {
    const onAbort = () => {
      dispose();
      if (!controller.signal.aborted) {
        controller.abort(source.reason);
      }
    };
    source.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => {
      source.removeEventListener("abort", onAbort);
    });
  }

  return { signal: controller.signal, dispose };
}

export async function withComposedSignal<T>(
  signals: readonly (AbortSignal | undefined)[],
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const { signal, dispose } = composeSignals(...signals);
  try {
    return await fn(signal);
  } finally {
    dispose();
  }
}
