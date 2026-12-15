import type { IpabAppContext } from "@ipab/app-sdk";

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
  setSessionNote(
    this: void,
    request: {
      readonly sessionId: string;
      readonly note: string | null;
      readonly expectedNoteVersion: number;
    },
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  embedOpen(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  embedDetach(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  embedRpc(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  embedEvents(
    this: void,
    request: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface SystemConsoleHostContext extends IpabAppContext {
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
    typeof port.closeCommit !== "function" ||
    typeof port.setSessionNote !== "function" ||
    typeof port.embedOpen !== "function" ||
    typeof port.embedDetach !== "function" ||
    typeof port.embedRpc !== "function" ||
    typeof port.embedEvents !== "function"
  ) {
    throw new Error(
      "System Console requires trusted host context.systemConsole capability.",
    );
  }
  return port;
}
