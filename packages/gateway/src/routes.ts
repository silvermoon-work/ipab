import type { IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import {
  MEDIA_TYPE_CAR_V1,
  MEDIA_TYPE_OCTET_STREAM,
  MEDIA_TYPE_SSE,
  L1IpcError,
  parseActivitiesAttachBody,
  parseActivitiesHeartbeatBody,
  parseActivitiesLogsBody,
  parseActivitiesNotifyBody,
  parseActivitiesOpenBody,
  parseActivitiesRequestBody,
  parseActivitiesWaitBody,
  parseContentCommitBody,
  parseContentInspectBody,
  parseContentListBody,
  parseContentProbeBody,
  parseContentTargetQuery,
  assertNoContentQuery,
  parseNotesSetBody,
  parseRawEventFilter,
  parseServicesRegisterBody,
  parseServicesUpdateBody,
  parseTrustApplyBody,
  parseTrustEvaluateBody,
  parseTrustListBody,
  reqStr,
  rejectContentSelectors,
  rejectRootSelectorEnvelope,
  rejectRootSelectorHeaders,
  rejectRootSelectorQuery,
  assertAllowedContentFields,
  type HostApi,
  type HostCallContext,
  type RemotePrincipal,
} from "@ipab/host-client";
import type {
  GatewayConnectionManager,
  TrackedRequest,
} from "./connections.js";
import { GatewayHttpError, sendGatewayError } from "./errors.js";
import {
  assertGatewayMediaType,
  gateUploadStream,
  parseRawOriginTarget,
  pumpGatewayStream,
  readGatewayJsonBody,
  sendGatewayJson,
  validateGatewayRequestHeaders,
} from "./http-stream.js";

const LOCAL_ONLY_ROUTES = new Set<string>([
  "POST /v1/host/shutdown",
  "POST /v1/trust/install",
]);

function isStreamRoute(
  method: string,
  path: string,
): { isStream: boolean; isSse: boolean } {
  if (method === "GET" && path === "/v1/events") {
    return { isStream: true, isSse: true };
  }
  if (
    (method === "GET" || method === "POST") &&
    (path === "/v1/content/file" || path === "/v1/content/car")
  ) {
    return { isStream: true, isSse: false };
  }
  return { isStream: false, isSse: false };
}

function wrapInputParse<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof GatewayHttpError) throw err;
    if (err instanceof L1IpcError && err.code.startsWith("PRIVATE_")) {
      throw new GatewayHttpError(
        "PRIVATE_LOCAL_ONLY",
        "Private content operations require local IPC.",
        403,
      );
    }
    throw new GatewayHttpError(
      "INVALID_INPUT",
      err instanceof Error ? err.message : String(err),
      400,
    );
  }
}

function makeRemoteContext(
  principal: RemotePrincipal,
  signal: AbortSignal,
): HostCallContext {
  return {
    source: "remote",
    principal,
    signal,
  };
}

type GatewayRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  rawSearch: string,
  hostApi: HostApi,
  ctx: HostCallContext,
  tracked: TrackedRequest,
) => Promise<void>;

function jsonPost(
  fn: (
    body: Record<string, unknown>,
    hostApi: HostApi,
    ctx: HostCallContext,
  ) => Promise<unknown>,
): GatewayRouteHandler {
  return async (req, res, _rawSearch, hostApi, ctx, tracked) => {
    assertGatewayMediaType(req, "json");
    const body = await readGatewayJsonBody(req);
    if (tracked.gateStreamStep && !(await tracked.gateStreamStep())) {
      throw new GatewayHttpError(
        "MEMBERSHIP_REVOKED",
        "Gateway membership fence rejected request after body read.",
        403,
      );
    }
    wrapInputParse(() => {
      if (req.url?.startsWith("/v1/content/")) rejectContentSelectors(body);
      else rejectRootSelectorEnvelope(body);
    });
    const result = await fn(body, hostApi, ctx);
    sendGatewayJson(res, 200, result);
  };
}

const GATEWAY_ROUTES: Readonly<Record<string, GatewayRouteHandler>> = {
  // ── Host ──
  "GET /v1/host/status": async (_req, res, _rawSearch, hostApi, ctx) => {
    const result = await hostApi.host.status(ctx);
    // Remote projection: blank local filesystem stateDir and local IPC endpoint
    // while preserving gateway.endpoint (the actual HTTPS address).
    const raw = result as unknown as Record<string, unknown>;
    const projected: Record<string, unknown> = {
      ...raw,
      stateDir: "",
      endpoint: "",
    };
    const rawWatchdog = raw.watchdog;
    if (rawWatchdog !== null && typeof rawWatchdog === "object") {
      projected.watchdog = {
        ...(rawWatchdog as Record<string, unknown>),
        stateDir: "",
        endpoint: null,
      };
    }
    const rawGateway = raw.gateway;
    if (rawGateway !== null && typeof rawGateway === "object") {
      const gwRec = rawGateway as Record<string, unknown>;
      const gwEndpoint =
        typeof gwRec.endpoint === "string" &&
        gwRec.endpoint.startsWith("https://")
          ? gwRec.endpoint
          : null;
      projected.gateway = {
        ...gwRec,
        endpoint: gwEndpoint,
      };
    }
    sendGatewayJson(res, 200, projected);
  },

  // ── Services ──
  "POST /v1/services/register": jsonPost((body, hostApi, ctx) =>
    hostApi.services.register(
      wrapInputParse(() => parseServicesRegisterBody(body)),
      ctx,
    ),
  ),
  "POST /v1/services/list": jsonPost((_body, hostApi, ctx) =>
    hostApi.services.list(ctx),
  ),
  "POST /v1/services/inspect": jsonPost((body, hostApi, ctx) =>
    hostApi.services.inspect(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),
  "POST /v1/services/enable": jsonPost((body, hostApi, ctx) =>
    hostApi.services.enable(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),
  "POST /v1/services/authorize": jsonPost((body, hostApi, ctx) =>
    hostApi.services.authorize(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),
  "POST /v1/services/disable": jsonPost((body, hostApi, ctx) =>
    hostApi.services.disable(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),
  "POST /v1/services/start": jsonPost((body, hostApi, ctx) =>
    hostApi.services.start(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),
  "POST /v1/services/stop": jsonPost((body, hostApi, ctx) =>
    hostApi.services.stop(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),
  "POST /v1/services/restart": jsonPost((body, hostApi, ctx) =>
    hostApi.services.restart(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),
  "POST /v1/services/update": jsonPost((body, hostApi, ctx) => {
    const { serviceId, patch } = wrapInputParse(() =>
      parseServicesUpdateBody(body),
    );
    return hostApi.services.update(serviceId, patch, ctx);
  }),
  "POST /v1/services/remove": jsonPost((body, hostApi, ctx) =>
    hostApi.services.remove(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),
  "POST /v1/services/reset-failed": jsonPost((body, hostApi, ctx) =>
    hostApi.services.resetFailed(
      wrapInputParse(() => reqStr(body, "serviceId")),
      ctx,
    ),
  ),

  // ── Activities ──
  "POST /v1/activities/open": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.open(
      wrapInputParse(() => parseActivitiesOpenBody(body)),
      ctx,
    ),
  ),
  "POST /v1/activities/list": jsonPost((_body, hostApi, ctx) =>
    hostApi.activities.list(ctx),
  ),
  "POST /v1/activities/inspect": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.inspect(
      wrapInputParse(() => reqStr(body, "activityId")),
      ctx,
    ),
  ),
  "POST /v1/activities/attach": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.attach(
      wrapInputParse(() => parseActivitiesAttachBody(body)),
      ctx,
    ),
  ),
  "POST /v1/activities/heartbeat": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.heartbeat(
      wrapInputParse(() => parseActivitiesHeartbeatBody(body)),
      ctx,
    ),
  ),
  "POST /v1/activities/detach": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.detach(
      wrapInputParse(() => reqStr(body, "attachmentId")),
      ctx,
    ),
  ),
  "POST /v1/activities/suspend": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.suspend(
      wrapInputParse(() => reqStr(body, "activityId")),
      ctx,
    ),
  ),
  "POST /v1/activities/kill": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.kill(
      wrapInputParse(() => reqStr(body, "activityId")),
      ctx,
    ),
  ),
  "POST /v1/activities/request": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.request(
      wrapInputParse(() => parseActivitiesRequestBody(body)),
      ctx,
    ),
  ),
  "POST /v1/activities/notify": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.notify(
      wrapInputParse(() => parseActivitiesNotifyBody(body)),
      ctx,
    ),
  ),
  "POST /v1/activities/logs": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.logs(
      wrapInputParse(() => parseActivitiesLogsBody(body)),
      ctx,
    ),
  ),
  "POST /v1/activities/wait": jsonPost((body, hostApi, ctx) =>
    hostApi.activities.wait(
      wrapInputParse(() => parseActivitiesWaitBody(body)),
      ctx,
    ),
  ),

  // ── Notes ──
  "POST /v1/notes/get": jsonPost((body, hostApi, ctx) =>
    hostApi.notes.get(
      wrapInputParse(() => reqStr(body, "activityId")),
      ctx,
    ),
  ),
  "POST /v1/notes/set": jsonPost((body, hostApi, ctx) =>
    hostApi.notes.set(
      wrapInputParse(() => parseNotesSetBody(body)),
      ctx,
    ),
  ),
  "POST /v1/notes/history": jsonPost((body, hostApi, ctx) =>
    hostApi.notes.history(
      wrapInputParse(() => reqStr(body, "activityId")),
      ctx,
    ),
  ),

  // ── Trust (remote allows inspect, evaluate, list, apply[decision|roster]; install is local-only) ──
  "POST /v1/trust/inspect": jsonPost((_body, hostApi, ctx) =>
    hostApi.trust.inspect(ctx),
  ),
  "POST /v1/trust/evaluate": jsonPost((body, hostApi, ctx) =>
    hostApi.trust.evaluate(
      wrapInputParse(() => parseTrustEvaluateBody(body)),
      ctx,
    ),
  ),
  "POST /v1/trust/list": jsonPost((body, hostApi, ctx) =>
    hostApi.trust.list(
      wrapInputParse(() => parseTrustListBody(body)),
      ctx,
    ),
  ),
  "POST /v1/trust/apply": jsonPost((body, hostApi, ctx) =>
    hostApi.trust.apply(
      wrapInputParse(() => parseTrustApplyBody(body, true)),
      ctx,
    ),
  ),

  // ── Content Control ──
  "POST /v1/content/snapshot": jsonPost((body, hostApi, ctx) => {
    wrapInputParse(() => {
      assertAllowedContentFields(body, []);
    });
    return hostApi.content.snapshot(ctx);
  }),
  "POST /v1/content/inspect": jsonPost((body, hostApi, ctx) =>
    hostApi.content.inspect(
      wrapInputParse(() => parseContentInspectBody(body)),
      ctx,
    ),
  ),
  "POST /v1/content/list": jsonPost((body, hostApi, ctx) =>
    hostApi.content.list(
      wrapInputParse(() => parseContentListBody(body)),
      ctx,
    ),
  ),
  "POST /v1/content/probe": jsonPost((body, hostApi, ctx) =>
    hostApi.content.probe(
      wrapInputParse(() => parseContentProbeBody(body)),
      ctx,
    ),
  ),
  "POST /v1/content/commit": jsonPost((body, hostApi, ctx) =>
    hostApi.content.commit(
      wrapInputParse(() => parseContentCommitBody(body)),
      ctx,
    ),
  ),

  // ── Content Byte Streams ──
  "POST /v1/content/file": async (
    req,
    res,
    _rawSearch,
    hostApi,
    ctx,
    tracked,
  ) => {
    assertGatewayMediaType(req, "octet-stream");
    const receipt = await hostApi.content.putFile(
      gateUploadStream(req, ctx.signal, tracked.gateStreamStep),
      ctx,
    );
    sendGatewayJson(res, 200, receipt);
  },
  "GET /v1/content/file": async (
    req,
    res,
    rawSearch,
    hostApi,
    ctx,
    tracked,
  ) => {
    const target = wrapInputParse(() => parseContentTargetQuery(rawSearch));
    const range = req.headers.range;
    const fileRead = await hostApi.content.getFile(target, range, ctx);
    tracked.cancel = () => {
      fileRead.cancel();
    };
    if (ctx.signal.aborted || res.destroyed) {
      fileRead.cancel();
      return;
    }
    const headers: Record<string, string> = {
      "Content-Type": MEDIA_TYPE_OCTET_STREAM,
      "IPAB-Root-Cid": fileRead.rootCid,
      "IPAB-Node-Cid": fileRead.nodeCid,
      ETag: fileRead.etag,
      "Accept-Ranges": fileRead.acceptRanges,
      "Content-Length": String(fileRead.contentLength),
      "Cache-Control": "no-store",
    };
    if (fileRead.contentRange !== null) {
      headers["Content-Range"] = fileRead.contentRange;
    }
    res.writeHead(fileRead.status, headers);
    await pumpGatewayStream(fileRead, res, ctx.signal, tracked.gateStreamStep);
  },
  "POST /v1/content/car": async (
    req,
    res,
    _rawSearch,
    hostApi,
    ctx,
    tracked,
  ) => {
    assertGatewayMediaType(req, "car");
    const receipt = await hostApi.content.putCar(
      gateUploadStream(req, ctx.signal, tracked.gateStreamStep),
      ctx,
    );
    sendGatewayJson(res, 200, receipt);
  },
  "GET /v1/content/car": async (req, res, rawSearch, hostApi, ctx, tracked) => {
    const target = wrapInputParse(() => parseContentTargetQuery(rawSearch));
    const range = req.headers.range;
    const carRead = await hostApi.content.getCar(target, ctx, range);
    tracked.cancel = () => {
      carRead.cancel();
    };
    if (ctx.signal.aborted || res.destroyed) {
      carRead.cancel();
      return;
    }
    res.writeHead(200, {
      "Content-Type": MEDIA_TYPE_CAR_V1,
      "IPAB-Root-Cid": carRead.rootCid,
      "IPAB-Node-Cid": carRead.nodeCid,
      "Cache-Control": "no-store",
    });
    await pumpGatewayStream(carRead, res, ctx.signal, tracked.gateStreamStep);
  },

  // ── Independent SSE Event Plane ──
  "GET /v1/events": async (req, res, rawSearch, hostApi, ctx, tracked) => {
    const filter = wrapInputParse(() =>
      parseRawEventFilter(rawSearch, req.headers["last-event-id"]),
    );
    const stream = await hostApi.openEvents(filter, ctx);
    tracked.cancel = () => {
      stream.cancel();
    };
    if (ctx.signal.aborted || res.destroyed) {
      stream.cancel();
      return;
    }
    res.writeHead(200, {
      "Content-Type": MEDIA_TYPE_SSE,
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    await pumpGatewayStream(stream, res, ctx.signal, tracked.gateStreamStep);
  },
};

export interface GatewayRouterOptions {
  readonly hostApi: HostApi;
  readonly connections: GatewayConnectionManager;
}

export function createGatewayRequestHandler(
  options: GatewayRouterOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req: IncomingMessage, res: ServerResponse) => {
    void handleGatewayRequest(req, res, options).catch((err) => {
      sendGatewayError(res, err);
    });
  };
}

async function handleGatewayRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: GatewayRouterOptions,
): Promise<void> {
  const method = (req.method ?? "").toUpperCase();
  const { rawPath, rawSearch } = parseRawOriginTarget(req.url, req.method);
  validateGatewayRequestHeaders(req);

  const routeKey = `${method} ${rawPath}`;
  const streamFlags = isStreamRoute(method, rawPath);
  const tlsSocket = req.socket as TLSSocket;

  const { principal, tracked, release } =
    await options.connections.beginRequest(tlsSocket, streamFlags);

  const onResClose = () => {
    if (!res.writableEnded) {
      tracked.controller.abort(new Error("Client disconnected"));
    }
  };
  res.once("close", onResClose);

  try {
    wrapInputParse(() => {
      rejectRootSelectorHeaders(req.headers);
    });
    if (req.headers["ipab-temporary-root"] !== undefined) {
      throw new GatewayHttpError(
        "INVALID_INPUT",
        "Unexpected temporary root handle.",
        400,
      );
    }
    if (rawPath.startsWith("/v1/local/")) {
      throw new GatewayHttpError(
        "PRIVATE_LOCAL_ONLY",
        "Private content operations require local IPC.",
        403,
      );
    }
    if (LOCAL_ONLY_ROUTES.has(routeKey)) {
      throw new GatewayHttpError(
        "LOCAL_ONLY_OPERATION",
        `Route ${routeKey} is restricted to local IPC callers.`,
        403,
      );
    }

    const handler = GATEWAY_ROUTES[routeKey];
    if (!handler) {
      throw new GatewayHttpError("NOT_FOUND", "Unknown Gateway route.", 404);
    }
    wrapInputParse(() => {
      rejectRootSelectorQuery(rawSearch);
      if (method === "POST" && rawPath.startsWith("/v1/content/")) {
        assertNoContentQuery(rawSearch);
      }
    });

    const ctx = makeRemoteContext(principal, tracked.controller.signal);
    await handler(req, res, rawSearch, options.hostApi, ctx, tracked);
    if (!tracked.controller.signal.aborted && res.statusCode < 400) {
      options.connections.recordMemberSuccess(principal.deviceId);
    }
  } finally {
    res.off("close", onResClose);
    release();
  }
}
