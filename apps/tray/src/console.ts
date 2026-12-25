import {
  createOpenActivityRequest,
  isHostFailureError,
  type L1IpcCallOptions,
  L1IpcError,
  type L1IpcClient,
  type OpenActivityInput,
  type OpenActivityResult,
} from "@ipab/host-client";
import {
  hostHealth,
  isSameWorkbench,
  type StatusReader,
  type WorkbenchIdentity,
} from "./observe.js";

const consolePath = "/ipab/apps/system-console";

type ConsoleFailure =
  | "HOST_CHANGED"
  | "CONSOLE_NOT_INSTALLED"
  | "CONSOLE_INVALID"
  | "CONSOLE_CHANGED"
  | "TRUST_DENIED"
  | "NO_WEB_URL"
  | "INVALID_WEB_URL"
  | "TIMEOUT"
  | "OPEN_FAILED";

export type ConsoleResult =
  { kind: "browser"; url: string } | { kind: "failed"; code: ConsoleFailure };

function failure(code: ConsoleFailure): ConsoleResult {
  return { kind: "failed", code };
}

function isActivityUrl(value: unknown, activityId: unknown): boolean {
  if (typeof value !== "string" || typeof activityId !== "string") return false;
  const match =
    /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/a\/([^#/?]+)#v1\.[a-zA-Z0-9_-]{43}$/u.exec(
      value,
    );
  return (
    match !== null &&
    match[0] === value &&
    Number(match[1]) <= 65535 &&
    activityId !== "" &&
    activityId !== "." &&
    activityId !== ".." &&
    match[2] === encodeURIComponent(activityId)
  );
}

/** Open the registered Console using the existing activity/Trust path, without dispatching a browser. */
export async function openSystemConsole(
  client: StatusReader & {
    readonly content: Pick<L1IpcClient["content"], "inspect">;
    activityOpen(
      request: Omit<OpenActivityInput, "signal">,
      options?: L1IpcCallOptions,
    ): Promise<Pick<OpenActivityResult, "activityId" | "webUrl">>;
  },
  expected: WorkbenchIdentity & { readonly workbenchRunId: string },
  participantId: string,
  signal: AbortSignal,
): Promise<ConsoleResult> {
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]),
  };
  const target = { root: null, path: consolePath };
  async function checkHost() {
    options.signal.throwIfAborted();
    const status = await client.hostStatus(options);
    options.signal.throwIfAborted();
    return (
      isSameWorkbench(status, expected) &&
      expected.workbenchRunId === status.workbenchRunId &&
      hostHealth(status).host === "online"
    );
  }
  let inspecting = false;
  try {
    if (!(await checkHost())) return failure("HOST_CHANGED");
    inspecting = true;
    const app = await client.content.inspect({ target }, options);
    options.signal.throwIfAborted();
    if (app.node.kind !== "bundle" || typeof app.cid !== "string" || !app.cid) {
      return failure("CONSOLE_INVALID");
    }
    const registered = await client.content.inspect({ target }, options);
    if (registered.node.kind !== "bundle" || registered.cid !== app.cid) {
      return failure("CONSOLE_CHANGED");
    }
    inspecting = false;
    if (!(await checkHost())) return failure("HOST_CHANGED");
    options.signal.throwIfAborted();
    const result = await client.activityOpen(
      createOpenActivityRequest({
        appCid: app.cid,
        targetId: consolePath,
        argv: ["--app-cid", app.cid, app.cid],
        singleton: true,
        forceNew: false,
        participantId,
      }),
      options,
    );
    if (!(await checkHost())) return failure("HOST_CHANGED");
    if (!result.webUrl) return failure("NO_WEB_URL");
    if (!isActivityUrl(result.webUrl, result.activityId)) {
      return failure("INVALID_WEB_URL");
    }
    return { kind: "browser", url: result.webUrl };
  } catch (error) {
    signal.throwIfAborted();
    if (options.signal.aborted) return failure("TIMEOUT");
    if (
      inspecting &&
      isHostFailureError(error) &&
      error.code === "content.notFound"
    ) {
      return failure("CONSOLE_NOT_INSTALLED");
    }
    if (error instanceof L1IpcError && error.code === "TRUST_DENIED") {
      return failure("TRUST_DENIED");
    }
    return failure("OPEN_FAILED");
  }
}
