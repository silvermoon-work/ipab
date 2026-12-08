import type { WebAppContext } from "@ipab/web-app-sdk";

export interface SystemConsoleHostPort {
  query(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  refresh(
    this: void,
    request?: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  closePreview(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  closeCommit(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface SystemConsoleHostContext extends WebAppContext {
  readFile(
    this: void,
    rootCid: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
  systemConsole?: SystemConsoleHostPort;
}

export function requireSystemConsolePort(
  context: SystemConsoleHostContext,
): SystemConsoleHostPort {
  const port = context.systemConsole;
  if (
    !port ||
    typeof port.query !== "function" ||
    typeof port.refresh !== "function" ||
    typeof port.closePreview !== "function" ||
    typeof port.closeCommit !== "function"
  ) {
    throw new Error(
      "System Console requires trusted host context.systemConsole capability.",
    );
  }
  return port;
}
