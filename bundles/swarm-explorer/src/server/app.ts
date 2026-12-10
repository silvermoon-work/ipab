import { IpabAbiError, type IpabAppContext } from "@ipab/app-sdk";
import {
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
} from "@ipab/bundle/data";
import {
  createIpabChannelTransport,
  IPAB_MCP_CHANNEL_NAME,
} from "@ipab/mcp-apps-sdk";
import {
  createOpenSession,
  defineAction,
  defineEditor,
  defineFormat,
  defineModel,
  defineOpenApp,
  readOpenFile,
  type OpenStorage,
} from "@ipab/open-sdk";
import {
  createAppAssetReader,
  createMcpAppServer,
  defineMcpApp,
} from "@ipab/open-sdk/mcp-apps";
import {
  legacySwarmStateType,
  previousSwarmStateType,
  swarmRootType,
  swarmStateType,
} from "@ipab/bundle/swarm-state/contract";
import { z } from "zod";
import { parseSnapshot, type Snapshot } from "../shared/model.js";
import { explorerMethods, loadSnapshot } from "./explorer.js";
import { localExplorerContext, type ExplorerHostContext } from "./host.js";

export const EXPLORER_VIEW = "ui://ipab-swarm-explorer/viewer";
const model = defineModel<Snapshot>({ parse: parseSnapshot });
const request = z
  .object({
    method: z.enum(["state", "list", "inspect", "check", "view", "hub"]),
    input: z.unknown(),
    requestId: z.string().min(1).max(128).optional(),
  })
  .strict();

export type ExplorerRuntimeContext = IpabAppContext & ExplorerHostContext;

export async function startExplorer(
  context: ExplorerRuntimeContext,
  cid: string,
  options?: { readonly signal?: AbortSignal },
) {
  const lifetime = new AbortController();
  const onAbort = () => {
    lifetime.abort(options?.signal?.reason);
  };
  if (options?.signal?.aborted) {
    lifetime.abort(options.signal.reason);
  } else {
    options?.signal?.addEventListener("abort", onAbort, { once: true });
  }
  try {
    await serveExplorer(context, cid, lifetime.signal);
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
    lifetime.abort();
  }
}

async function serveExplorer(
  context: ExplorerRuntimeContext,
  cid: string,
  lifetimeSignal: AbortSignal,
) {
  if (context.abiVersion < 1) {
    throw new IpabAbiError(
      "ABI_UNSUPPORTED",
      `IPAB ABI version ${String(context.abiVersion)} is below required minimum version 1 for Swarm Explorer.`,
    );
  }
  if (!context.capabilities.has("channels")) {
    throw new IpabAbiError(
      "CHANNEL_UNSUPPORTED",
      'IPAB runtime does not support the "channels" capability required for Swarm Explorer.',
    );
  }

  const local = localExplorerContext(context);
  const initial = await loadSnapshot(local, cid, lifetimeSignal);
  const methods = explorerMethods(local, initial, context);
  const explore = defineAction({
    kind: "read",
    model,
    input: request,
    output: z.unknown(),
    run: ({ input, signal }) =>
      methods[input.method].invoke(input.input, {
        signal: signal ?? lifetimeSignal,
        emit() {},
      }),
  });
  const formats = [
    swarmRootType,
    swarmStateType,
    previousSwarmStateType,
    legacySwarmStateType,
  ].map((type) => defineFormat({ type, model, load: () => initial }));
  const editor = defineEditor({
    id: "swarm-explorer",
    model,
    formats,
    actions: { explore },
  });
  const app = defineOpenApp({ editors: [editor] });
  const rejectReadOnly = () =>
    Promise.reject(new Error("Swarm Explorer session is strictly read-only."));
  const storage: OpenStorage = {
    async open(targetCid, openOptions = {}) {
      const bundle = await local.inspectBundle(targetCid, openOptions);
      const readFile = (
        path: string,
        readOptions: { signal?: AbortSignal } = {},
      ) => local.readFile(targetCid, path, readOptions);
      const manifest = parseBundleManifest(
        await readOpenFile(
          await readFile(".bundle.yaml", openOptions),
          64 * 1024,
          openOptions.signal,
        ),
      );
      const type = parseBundleType(
        await readOpenFile(
          await readFile(manifest.type, openOptions),
          1024 * 1024,
          openOptions.signal,
        ),
      );
      const typeCid = (await encodeSchema(type)).cid.toString();
      return {
        cid: targetCid,
        manifest,
        type,
        typeCid,
        files: bundle.files,
        readFile,
      };
    },
    save: rejectReadOnly,
    checkpoint: rejectReadOnly,
    submit: rejectReadOnly,
  };
  const session = await createOpenSession({
    app,
    bundleCid: cid,
    storage,
    readOnly: true,
    signal: lifetimeSignal,
  });
  const readAsset = createAppAssetReader(context);
  const requests = new Map<string | symbol, AbortController>();
  const cancelled = new Map<string, number>();
  function pruneCancelled() {
    for (const [id, expires] of cancelled)
      if (expires <= Date.now()) cancelled.delete(id);
  }
  const mcp = defineMcpApp<Snapshot, { readonly explore: typeof explore }>({
    serverInfo: { name: "ipab-swarm-explorer", version: "0.0.0" },
    views: [
      {
        resourceUri: EXPLORER_VIEW,
        name: "explorer",
        description: "Read-only fixed Swarm snapshot browser",
        prefersBorder: true,
        async renderHtml(_session, { signal }) {
          return new TextDecoder("utf-8", { fatal: true }).decode(
            await readAsset(
              "resources/mcp/viewer.html",
              signal ? { signal } : undefined,
            ),
          );
        },
      },
    ],
    tools: [
      {
        name: "show_explorer",
        description: "Show the fixed local Swarm snapshot. No network access.",
        inputSchema: z.object({}).strict(),
        viewUri: EXPLORER_VIEW,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        async handler(_input, { session: active, signal }) {
          const result = await active.invoke(
            "explore",
            { method: "state", input: null },
            signal,
          );
          const snapshot = parseSnapshot(JSON.parse(z.string().parse(result)));
          return {
            content: [
              {
                type: "text",
                text: `Swarm Explorer\nFixed filesystem root: ${snapshot.cid}\nState v${String(snapshot.state.v)}\nRead-only; use explorer_action list/inspect to browse in text. HEAD checks, fetching and switching are separate explicit actions.`,
              },
            ],
            structuredContent: { snapshot },
          };
        },
      },
      {
        name: "explorer_action",
        description:
          "Browse the shared Explorer session. method list takes a relative path; inspect takes a listed binding path; state takes null. hub takes a JSON string: operation sources/state/select(source)/check(allowNetwork:true)/fetch(allowNetwork:true, optional known cid)/view(cid)/status(cid)/previous(binding). Select never connects. Check only observes verified HEAD; fetch only caches; view switches only to the exact observed fsRootCid. scope check requires explicit true; view takes its verified CID. Local browsing never fetches remotely.",
        inputSchema: request,
        viewUri: EXPLORER_VIEW,
        visibility: ["model", "app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        async handler(input, { session: active, signal }) {
          const parsed = request.parse(input);
          pruneCancelled();
          if (parsed.requestId && cancelled.delete(parsed.requestId))
            throw new Error("Explorer request cancelled before it started");
          if (
            requests.size >= 32 ||
            (parsed.requestId && requests.has(parsed.requestId))
          )
            throw new Error(
              "Explorer request capacity exceeded or duplicate request ID",
            );
          const controller = new AbortController();
          const key = parsed.requestId ?? Symbol();
          requests.set(key, controller);
          let result: unknown;
          try {
            result = await active.invoke(
              "explore",
              parsed,
              signal
                ? AbortSignal.any([signal, controller.signal])
                : controller.signal,
            );
          } finally {
            requests.delete(key);
          }
          const state = await active.invoke(
            "explore",
            { method: "state", input: null },
            signal,
          );
          const snapshot = parseSnapshot(JSON.parse(z.string().parse(state)));
          return {
            content: [
              {
                type: "text",
                text:
                  typeof result === "string" ? result : JSON.stringify(result),
              },
            ],
            structuredContent: { result, snapshot },
          };
        },
      },
      {
        name: "explorer_cancel",
        description:
          "Cancel one in-flight Explorer view request without closing the session.",
        inputSchema: z
          .object({ requestId: z.string().min(1).max(128) })
          .strict(),
        visibility: ["app"],
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        handler(input) {
          const { requestId } = z
            .object({ requestId: z.string() })
            .parse(input);
          const pending = requests.get(requestId);
          pending?.abort(new Error("Explorer request cancelled"));
          if (!pending) {
            pruneCancelled();
            if (cancelled.size >= 128 && !cancelled.has(requestId))
              throw new Error("Explorer cancellation capacity exceeded");
            cancelled.set(requestId, Date.now() + 60_000);
          }
          return {
            content: [
              {
                type: "text",
                text: pending
                  ? "Cancellation requested"
                  : "Cancellation recorded for this request ID",
              },
            ],
          };
        },
      },
    ],
    lifecycleTools: { exposeWriteLifecycle: false },
  });

  const server = createMcpAppServer(mcp, session, { readAppAsset: readAsset });
  let channel: Awaited<ReturnType<IpabAppContext["openChannel"]>> | undefined;
  let unsubClose: (() => void) | undefined;
  let onStop: (() => void) | undefined;

  try {
    channel = await context.openChannel(IPAB_MCP_CHANNEL_NAME, {
      signal: lifetimeSignal,
    });
    const transport = createIpabChannelTransport(channel);
    await server.connect(transport);

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      onStop = finish;
      unsubClose = channel!.onClose(finish);
      process.on("SIGINT", finish);
      process.on("SIGTERM", finish);
      lifetimeSignal.addEventListener("abort", finish, { once: true });
      if (channel!.closed || lifetimeSignal.aborted) {
        finish();
      }
    });
  } finally {
    if (onStop) {
      process.removeListener("SIGINT", onStop);
      process.removeListener("SIGTERM", onStop);
      lifetimeSignal.removeEventListener("abort", onStop);
    }
    unsubClose?.();
    await Promise.allSettled([
      server.close(),
      channel && !channel.closed ? channel.close("closed") : Promise.resolve(),
      session.close(),
    ]);
  }
}
