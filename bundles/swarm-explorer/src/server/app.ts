import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
  createHostStorage,
  createOpenSession,
  defineAction,
  defineEditor,
  defineFormat,
  defineModel,
  defineOpenApp,
  startOpenApp,
  type OpenHostContext,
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
import { Explorer } from "../shared/Explorer.js";
import { explorerMethods, loadSnapshot, readText } from "./explorer.js";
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

export async function startExplorer(
  context: OpenHostContext & ExplorerHostContext,
  cid: string,
  openBrowser: boolean,
) {
  const lifetime = new AbortController();
  try {
    await serveExplorer(context, cid, openBrowser, lifetime.signal);
  } finally {
    lifetime.abort();
  }
}
async function serveExplorer(
  context: OpenHostContext & ExplorerHostContext,
  cid: string,
  openBrowser: boolean,
  lifetimeSignal: AbortSignal,
) {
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
  const storage = createHostStorage({
    ...context,
    inspectBundle: local.inspectBundle.bind(local),
    readFile: local.readFile.bind(local),
  });
  const session = await createOpenSession({ app, bundleCid: cid, storage });
  const readAsset = createAppAssetReader(context);
  const requests = new Map<string | symbol, AbortController>();
  let webUrl: string | undefined;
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
                text: `Swarm Explorer\nFixed filesystem root: ${snapshot.cid}\nState v${String(snapshot.state.v)}\n${webUrl ? `Web UI: ${webUrl}\n` : ""}Read-only; use explorer_action list/inspect to browse in text. HEAD checks, fetching and switching are separate explicit actions.`,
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
  try {
    const service = await startOpenApp({
      context,
      bundleCid: cid,
      mcp: () => createMcpAppServer(mcp, session),
      web: {
        frontendRoot: "resources/web",
        openBrowser,
        handlers: methods,
        async renderFrontend({ signal }) {
          const [template, state] = await Promise.all([
            readText(
              await context.readFile(
                context.appCid,
                "resources/web/index.html",
                { signal },
              ),
              signal,
              512 * 1024,
            ),
            methods.state.invoke(null, { signal, emit() {} }),
          ]);
          if (
            !template.includes("<!--ipab:explorer-->") ||
            !template.includes("<!--ipab:state-->")
          )
            throw new Error("Explorer frontend markers are missing");
          const snapshot = parseSnapshot(JSON.parse(z.string().parse(state)));
          const serialized = JSON.stringify(snapshot)
            .replace(/</gu, "\\u003c")
            .replace(/\u2028/gu, "\\u2028")
            .replace(/\u2029/gu, "\\u2029");
          return template
            .replace("<!--ipab:explorer-->", () =>
              renderToString(
                createElement(Explorer, { initialSnapshot: snapshot }),
              ),
            )
            .replace(
              "<!--ipab:state-->",
              () =>
                `<script id="explorer-state" type="application/json">${serialized}</script>`,
            );
        },
      },
    });
    webUrl = service.descriptor.interfaces.web?.url;
    await service.closed;
  } finally {
    await session.close();
  }
}
