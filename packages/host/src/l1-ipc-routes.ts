import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  TrustApplyRequest,
  TrustInstallRequest,
  TrustListRequest,
} from "@ipab/kernel-client";
import {
  HostFailureError,
  parseActivitiesNotifyBody,
  parseActivitiesRequestBody,
  parseActivitiesWaitBody,
  assertContentPath,
  assertAllowedContentFields,
  assertNoContentQuery,
  parseContentCommitBody,
  parseContentInspectBody,
  parseContentListBody,
  parseContentProbeBody,
  parseRawEventFilter,
  parseTargetField,
  rejectContentSelectors,
  rejectRootSelectorEnvelope,
  rejectRootSelectorHeaders,
  rejectRootSelectorQuery,
  type Change,
  type Condition,
  type ContentAddress,
  type ContentSpace,
  type ContentTransfer,
  type HostApi,
  type HostCallContext,
} from "@ipab/host-client";
import type { OpenActivityInput } from "./l1-activity-manager.js";
import type { LocalContentApi } from "./l1-private-content.js";
import { fail } from "./temporary-root-errors.js";
import type { TemporaryRoots } from "./temporary-roots.js";
import {
  assertMediaType,
  attachDisconnectAbort,
  createCallController,
  L1IpcError,
  MEDIA_TYPE_CAR_V1,
  MEDIA_TYPE_OCTET_STREAM,
  MEDIA_TYPE_SSE,
  parseContentTargetQuery,
  pumpBytesToResponse,
  readBoundedJsonBody,
  sendHostError,
  sendJson,
  type ActiveStreamRegistry,
} from "./l1-ipc-stream.js";
import type {
  RegisterServiceInput,
  UpdateServiceInput,
} from "./l1-service-manager.js";

function reqStr(body: Record<string, unknown>, field: string): string {
  const val = body[field];
  if (typeof val !== "string" || !val.trim()) {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a nonempty string.`,
      400,
    );
  }
  return val;
}

function optStr(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const val = body[field];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a string.`,
      400,
    );
  }
  return val;
}

function optStrArray(
  body: Record<string, unknown>,
  field: string,
): string[] | undefined {
  const val = body[field];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || !val.every((v) => typeof v === "string")) {
    throw new L1IpcError(
      "INVALID_INPUT",
      `Field "${field}" must be a string array.`,
      400,
    );
  }
  return val;
}

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<T>;
}

type RouteExecutor = (
  req: IncomingMessage,
  res: ServerResponse,
  rawSearch: string,
  hostApi: HostApi,
  ctx: HostCallContext,
  localContent?: LocalContentApi,
  temporary?: TemporaryRoots,
  space?: ContentSpace,
) => Promise<void>;

interface RouteEntry {
  readonly isStreamingBody?: boolean;
  readonly isStreamingResponse?: boolean;
  readonly run: RouteExecutor;
}

function jsonPostRoute(
  strict: boolean,
  fn: (
    body: Record<string, unknown>,
    hostApi: HostApi,
    ctx: HostCallContext,
    space?: ContentSpace,
  ) => Promise<unknown>,
  content = false,
): RouteEntry {
  return {
    run: async (
      req,
      res,
      rawSearch,
      hostApi,
      ctx,
      _localContent,
      _temporary,
      space,
    ) => {
      if (content) assertNoContentQuery(rawSearch);
      assertMediaType(req, "json");
      const body = await readBoundedJsonBody(req, strict);
      if (content) rejectContentSelectors(body);
      else rejectRootSelectorEnvelope(body);
      const result = await fn(body, hostApi, ctx, space);
      sendJson(res, 200, result);
    },
  };
}

function contentPost(fn: Parameters<typeof jsonPostRoute>[1]): RouteEntry {
  return jsonPostRoute(true, fn, true);
}

function objectFields(
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new L1IpcError("INVALID_INPUT", "Expected a request object.", 400);
  }
  const record = value as Record<string, unknown>;
  const extras = Object.fromEntries(
    Object.entries(record).filter(([key]) => !fields.includes(key)),
  );
  rejectContentSelectors(extras);
  if (Object.keys(extras).length)
    throw new L1IpcError(
      "INVALID_INPUT",
      "Unexpected content request field.",
      400,
    );
  return record;
}

function parseAddress(body: Record<string, unknown>): ContentAddress {
  const { space } = body;
  const path = reqStr(body, "path");
  assertContentPath(path);
  if (space !== "shared" && space !== "private") {
    throw new L1IpcError(
      "INVALID_INPUT",
      'Content space must be "shared" or "private".',
      400,
    );
  }
  return { space, path };
}

function temporaryChange(value: unknown): Change {
  const {
    kind,
    path,
    cid,
    expect: rawExpect,
  } = objectFields(value, ["kind", "path", "cid", "expect"]);
  const condition = objectFields(rawExpect, ["kind", "cid"]);
  let expect: Condition;
  if (condition.kind === "equal") {
    expect = { kind: "equal", cid: reqStr(condition, "cid") };
  } else if (
    (condition.kind === "any" || condition.kind === "absent") &&
    !Object.hasOwn(condition, "cid")
  ) {
    expect = { kind: condition.kind };
  } else {
    return fail(
      "protocol.invalidRequest",
      "Invalid temporary path condition.",
      400,
    );
  }
  if (typeof path === "string") {
    assertContentPath(path);
    if (kind === "bind" && typeof cid === "string")
      return { kind, path, cid, expect };
    if (kind === "remove" && cid === undefined) return { kind, path, expect };
  }
  return fail(
    "protocol.invalidRequest",
    "Invalid temporary content change.",
    400,
  );
}

function parseTransfer(raw: Record<string, unknown>): ContentTransfer {
  const body = objectFields(raw, [
    "from",
    "to",
    "expect",
    "expectedHead",
    "expose",
  ]);
  const from = objectFields(body.from, ["space", "path", "root"]);
  const condition = objectFields(body.expect, ["kind", "cid"]);
  let expect: Condition;
  if (condition.kind === "equal") {
    expect = { kind: "equal", cid: reqStr(condition, "cid") };
  } else if (
    (condition.kind === "absent" || condition.kind === "any") &&
    !Object.hasOwn(condition, "cid")
  ) {
    expect = { kind: condition.kind };
  } else {
    throw new L1IpcError("INVALID_INPUT", "Invalid target condition.", 400);
  }
  const expectedHead = body.expectedHead;
  if (
    (expectedHead !== null && typeof expectedHead !== "string") ||
    (body.expose !== undefined && body.expose !== true)
  ) {
    throw new L1IpcError(
      "INVALID_INPUT",
      "Invalid expectedHead or expose field.",
      400,
    );
  }
  return {
    from: {
      ...parseTargetField({ root: from.root, path: from.path }),
      ...parseAddress(from),
    },
    to: parseAddress(objectFields(body.to, ["space", "path"])),
    expect,
    expectedHead,
    ...(body.expose === true ? { expose: true } : {}),
  };
}

function localPost(
  operation: (
    api: LocalContentApi,
    body: Record<string, unknown>,
    ctx: HostCallContext,
  ) => unknown,
): RouteEntry {
  return {
    run: async (req, res, rawSearch, _hostApi, ctx, localContent) => {
      if (!localContent)
        throw new L1IpcError(
          "NOT_FOUND",
          "Local content is not supported by this host.",
          404,
        );
      assertMediaType(req, "json");
      if (rawSearch)
        throw new L1IpcError(
          "INVALID_INPUT",
          "Local control operations do not accept query parameters.",
          400,
        );
      const body = await readBoundedJsonBody(req, true);
      sendJson(res, 200, await operation(localContent, body, ctx));
    },
  };
}

const temporaryPrefix = "/v1/temporary-roots/";
const privateTemporaryPrefix = "/v1/local/private/temporary-roots/";
const temporaryHeader = "ipab-temporary-root";

function temporaryHandle(req: IncomingMessage): string {
  const values = req.headersDistinct[temporaryHeader];
  if (
    values?.length !== 1 ||
    !/^(?:private\.)?[A-Za-z0-9_-]{43}$/.test(values[0]!)
  ) {
    fail("protocol.invalidRequest", "Expected one temporary root handle.", 400);
  }
  return values[0]!;
}

function lifecycle(
  operation: "create" | "derive" | "renew" | "release",
): RouteEntry {
  return {
    run: async (
      req,
      res,
      rawSearch,
      _api,
      ctx,
      _localContent,
      temporary,
      space,
    ) => {
      if (!temporary || !space)
        fail("protocol.unknownRoute", "Temporary roots are unavailable.", 404);
      if (rawSearch)
        fail(
          "protocol.invalidRequest",
          "Temporary lifecycle does not accept a query.",
          400,
        );
      assertMediaType(req, "json");
      const body = objectFields(
        await readBoundedJsonBody(req, true),
        operation === "renew"
          ? ["ttlMs"]
          : operation === "release"
            ? []
            : ["cid", "ttlMs"],
      );
      if (operation === "create") {
        if (req.headers[temporaryHeader] !== undefined)
          fail(
            "protocol.invalidRequest",
            "Unexpected temporary root handle.",
            400,
          );
        sendJson(
          res,
          200,
          await temporary.create(space, body.cid, body.ttlMs, ctx),
        );
        return;
      }
      const handle = temporaryHandle(req);
      if (operation === "derive") {
        sendJson(
          res,
          200,
          await temporary.create(space, body.cid, body.ttlMs, ctx, handle),
        );
      } else if (operation === "renew") {
        sendJson(
          res,
          200,
          await temporary.renew(space, handle, body.ttlMs, ctx),
        );
      } else {
        await temporary.release(space, handle, ctx);
        sendJson(res, 200, {});
      }
    },
  };
}

const ROUTE_TABLE: Readonly<
  Record<string, Readonly<Record<string, RouteEntry>>>
> = {
  // ── Host ──
  "/v1/host/status": {
    GET: {
      run: async (_req, res, _rawSearch, hostApi, ctx) => {
        const result = await hostApi.host.status(ctx);
        sendJson(res, 200, result);
      },
    },
  },
  "/v1/host/shutdown": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.host.shutdown(
        ctx,
        Object.hasOwn(body, "expectedWorkbenchRunId")
          ? reqStr(body, "expectedWorkbenchRunId")
          : undefined,
      ),
    ),
  },

  // ── Services ──
  "/v1/services/register": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.register(
        {
          serviceId: reqStr(body, "serviceId"),
          appCid: reqStr(body, "appCid"),
          ...compact({
            argvTemplate: optStrArray(body, "argvTemplate"),
            restartPolicy: optStr(body, "restartPolicy"),
            contractVersion: optStr(body, "contractVersion"),
          }),
        } as RegisterServiceInput,
        ctx,
      ),
    ),
  },
  "/v1/services/list": {
    POST: jsonPostRoute(false, (_body, hostApi, ctx) =>
      hostApi.services.list(ctx),
    ),
  },
  "/v1/services/inspect": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.inspect(reqStr(body, "serviceId"), ctx),
    ),
  },
  "/v1/services/enable": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.enable(reqStr(body, "serviceId"), ctx),
    ),
  },
  "/v1/services/authorize": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.authorize(reqStr(body, "serviceId"), ctx),
    ),
  },
  "/v1/services/disable": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.disable(reqStr(body, "serviceId"), ctx),
    ),
  },
  "/v1/services/start": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.start(reqStr(body, "serviceId"), ctx),
    ),
  },
  "/v1/services/stop": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.stop(reqStr(body, "serviceId"), ctx),
    ),
  },
  "/v1/services/restart": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.restart(reqStr(body, "serviceId"), ctx),
    ),
  },
  "/v1/services/update": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.update(
        reqStr(body, "serviceId"),
        compact({
          appCid: optStr(body, "appCid"),
          argvTemplate: optStrArray(body, "argvTemplate"),
          restartPolicy: optStr(body, "restartPolicy"),
          contractVersion: optStr(body, "contractVersion"),
        }) as UpdateServiceInput,
        ctx,
      ),
    ),
  },
  "/v1/services/remove": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.remove(reqStr(body, "serviceId"), ctx),
    ),
  },
  "/v1/services/reset-failed": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.services.resetFailed(reqStr(body, "serviceId"), ctx),
    ),
  },

  // ── Activities ──
  "/v1/activities/open": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.open(
        {
          appCid: reqStr(body, "appCid"),
          stableAppIdentity: optStr(body, "stableAppIdentity"),
          targetId: typeof body.targetId === "string" ? body.targetId : null,
          canonicalTargetIdentity:
            typeof body.canonicalTargetIdentity === "string"
              ? body.canonicalTargetIdentity
              : null,
          argv: optStrArray(body, "argv"),
          contractVersion: optStr(body, "contractVersion"),
          singleton: Boolean(body.singleton),
          forceNew: Boolean(body.forceNew),
          participantId: optStr(body, "participantId"),
          leaseTtlMs:
            typeof body.leaseTtlMs === "number" ? body.leaseTtlMs : undefined,
        } as Omit<OpenActivityInput, "signal">,
        ctx,
      ),
    ),
  },
  "/v1/activities/list": {
    POST: jsonPostRoute(false, (_body, hostApi, ctx) =>
      hostApi.activities.list(ctx),
    ),
  },
  "/v1/activities/inspect": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.inspect(reqStr(body, "activityId"), ctx),
    ),
  },
  "/v1/activities/attach": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.attach(
        {
          activityId: reqStr(body, "activityId"),
          participantId: reqStr(body, "participantId"),
          ...(typeof body.leaseTtlMs === "number"
            ? { leaseTtlMs: body.leaseTtlMs }
            : {}),
        },
        ctx,
      ),
    ),
  },
  "/v1/activities/heartbeat": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.heartbeat(
        {
          attachmentId: reqStr(body, "attachmentId"),
          ...(typeof body.leaseTtlMs === "number"
            ? { leaseTtlMs: body.leaseTtlMs }
            : {}),
        },
        ctx,
      ),
    ),
  },
  "/v1/activities/detach": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.detach(reqStr(body, "attachmentId"), ctx),
    ),
  },
  "/v1/activities/suspend": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.suspend(reqStr(body, "activityId"), ctx),
    ),
  },
  "/v1/activities/kill": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.kill(reqStr(body, "activityId"), ctx),
    ),
  },
  "/v1/activities/request": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.request(parseActivitiesRequestBody(body), ctx),
    ),
  },
  "/v1/activities/notify": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.notify(parseActivitiesNotifyBody(body), ctx),
    ),
  },
  "/v1/activities/logs": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.logs(
        {
          activityId: reqStr(body, "activityId"),
          offset: typeof body.offset === "string" ? body.offset : null,
          ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
        },
        ctx,
      ),
    ),
  },
  "/v1/activities/wait": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.activities.wait(parseActivitiesWaitBody(body), ctx),
    ),
  },

  // ── Notes ──
  "/v1/notes/get": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.notes.get(reqStr(body, "activityId"), ctx),
    ),
  },
  "/v1/notes/set": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) => {
      const activityId = reqStr(body, "activityId");
      const operationId = reqStr(body, "operationId");
      const expectedVersion =
        typeof body.expectedVersion === "number" ? body.expectedVersion : -1;
      const text =
        body.text === null
          ? null
          : typeof body.text === "string"
            ? body.text
            : (() => {
                throw new L1IpcError(
                  "INVALID_INPUT",
                  'Field "text" must be a string or null.',
                  400,
                );
              })();
      const author = optStr(body, "author");
      return hostApi.notes.set(
        {
          activityId,
          expectedVersion,
          text,
          operationId,
          ...(author !== undefined ? { author } : {}),
        },
        ctx,
      );
    }),
  },
  "/v1/notes/history": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.notes.history(reqStr(body, "activityId"), ctx),
    ),
  },

  // ── Trust ──
  "/v1/trust/inspect": {
    POST: jsonPostRoute(false, (_body, hostApi, ctx) =>
      hostApi.trust.inspect(ctx),
    ),
  },
  "/v1/trust/evaluate": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) => {
      const appCid = reqStr(body, "appCid");
      const deviceId = optStr(body, "deviceId");
      return hostApi.trust.evaluate(
        { appCid, ...(deviceId !== undefined ? { deviceId } : {}) },
        ctx,
      );
    }),
  },
  "/v1/trust/list": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.trust.list(body as unknown as TrustListRequest, ctx),
    ),
  },
  "/v1/trust/install": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.trust.install(body as unknown as TrustInstallRequest, ctx),
    ),
  },
  "/v1/trust/apply": {
    POST: jsonPostRoute(false, (body, hostApi, ctx) =>
      hostApi.trust.apply(body as unknown as TrustApplyRequest, ctx),
    ),
  },

  // ── Content Control (strict JSON) ──
  "/v1/temporary-roots/create": { POST: lifecycle("create") },
  "/v1/temporary-roots/derive": { POST: lifecycle("derive") },
  "/v1/temporary-roots/renew": { POST: lifecycle("renew") },
  "/v1/temporary-roots/release": { POST: lifecycle("release") },
  "/v1/local/content/scope": {
    POST: localPost((api, body, ctx) =>
      api.scope(parseAddress(objectFields(body, ["space", "path"])), ctx),
    ),
  },
  "/v1/local/content/copy": {
    POST: localPost((api, body, ctx) => api.copy(parseTransfer(body), ctx)),
  },
  "/v1/local/content/move": {
    POST: localPost((api, body, ctx) => api.move(parseTransfer(body), ctx)),
  },
  "/v1/content/snapshot": {
    POST: contentPost((body, hostApi, ctx) => {
      assertAllowedContentFields(body, []);
      return hostApi.content.snapshot(ctx);
    }),
  },
  "/v1/content/inspect": {
    POST: contentPost((body, hostApi, ctx) =>
      hostApi.content.inspect(parseContentInspectBody(body), ctx),
    ),
  },
  "/v1/content/list": {
    POST: contentPost((body, hostApi, ctx) =>
      hostApi.content.list(parseContentListBody(body), ctx),
    ),
  },
  "/v1/content/probe": {
    POST: contentPost((body, hostApi, ctx) =>
      hostApi.content.probe(parseContentProbeBody(body), ctx),
    ),
  },
  "/v1/content/commit": {
    POST: contentPost((body, hostApi, ctx, space) => {
      const { expectedHead, changes } = parseContentCommitBody(body);
      return hostApi.content.commit(
        {
          expectedHead,
          changes: space === undefined ? changes : changes.map(temporaryChange),
        },
        ctx,
      );
    }),
  },

  // ── Content Byte Streams ──
  "/v1/content/file": {
    POST: {
      isStreamingBody: true,
      run: async (req, res, rawSearch, hostApi, ctx) => {
        assertNoContentQuery(rawSearch);
        assertMediaType(req, "octet-stream");
        const receipt = await hostApi.content.putFile(req, ctx);
        sendJson(res, 200, receipt);
      },
    },
    GET: {
      isStreamingResponse: true,
      run: async (req, res, rawSearch, hostApi, ctx) => {
        const target = parseContentTargetQuery(rawSearch);
        const range = req.headers.range;
        const fileRead = await hostApi.content.getFile(target, range, ctx);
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
          Connection: "close",
        };
        if (fileRead.contentRange !== null) {
          headers["Content-Range"] = fileRead.contentRange;
        }
        res.writeHead(fileRead.status, headers);
        await pumpBytesToResponse(fileRead, res, ctx.signal);
      },
    },
  },
  "/v1/content/car": {
    POST: {
      isStreamingBody: true,
      run: async (req, res, rawSearch, hostApi, ctx) => {
        assertNoContentQuery(rawSearch);
        assertMediaType(req, "car");
        const receipt = await hostApi.content.putCar(req, ctx);
        sendJson(res, 200, receipt);
      },
    },
    GET: {
      isStreamingResponse: true,
      run: async (req, res, rawSearch, hostApi, ctx) => {
        const target = parseContentTargetQuery(rawSearch);
        const range = req.headers.range;
        const carRead = await hostApi.content.getCar(target, ctx, range);
        if (ctx.signal.aborted || res.destroyed) {
          carRead.cancel();
          return;
        }
        res.writeHead(200, {
          "Content-Type": MEDIA_TYPE_CAR_V1,
          "IPAB-Root-Cid": carRead.rootCid,
          "IPAB-Node-Cid": carRead.nodeCid,
          Connection: "close",
        });
        await pumpBytesToResponse(carRead, res, ctx.signal);
      },
    },
  },

  // ── Independent SSE Event Plane ──
  "/v1/events": {
    GET: {
      isStreamingResponse: true,
      run: async (req, res, rawSearch, hostApi, ctx) => {
        const filter = parseRawEventFilter(
          rawSearch,
          req.headers["last-event-id"],
        );
        const stream = await hostApi.openEvents(filter, ctx);
        if (ctx.signal.aborted || res.destroyed) {
          stream.cancel();
          return;
        }
        res.writeHead(200, {
          "Content-Type": MEDIA_TYPE_SSE,
          "Cache-Control": "no-cache",
          Connection: "close",
        });
        res.flushHeaders();
        await pumpBytesToResponse(stream, res, ctx.signal);
      },
    },
  },
};

function parseRequestTarget(rawUrl: string): {
  readonly pathname: string;
  readonly rawSearch: string;
} {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) {
    return { pathname: rawUrl, rawSearch: "" };
  }
  return {
    pathname: rawUrl.slice(0, qIdx),
    rawSearch: rawUrl.slice(qIdx),
  };
}

/**
 * Route-first HTTP/1.1 local IPC dispatcher over `HostApi`.
 * Matches exact method + pathname BEFORE reading any body.
 */
export async function dispatchHostApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  hostApi: HostApi,
  registry: ActiveStreamRegistry,
  shutdownSignal: AbortSignal,
  localContent?: LocalContentApi,
  temporary?: TemporaryRoots,
): Promise<void> {
  const method = String(req.method ?? "GET").toUpperCase();
  const { pathname, rawSearch } = parseRequestTarget(String(req.url ?? "/"));

  const privateContent = pathname.startsWith("/v1/local/private/content/")
    ? localContent?.private
    : undefined;
  const isPrivateTemporary = pathname.startsWith(privateTemporaryPrefix);
  const temporaryPath = isPrivateTemporary
    ? `${temporaryPrefix}${pathname.slice(privateTemporaryPrefix.length)}`
    : pathname;
  const space = isPrivateTemporary ? "private" : "shared";
  const isTemporary = temporaryPath.startsWith(temporaryPrefix);
  const scoped = temporaryPath.startsWith(`${temporaryPrefix}content/`);
  const routePath = scoped
    ? `/v1/${temporaryPath.slice(temporaryPrefix.length)}`
    : privateContent
      ? pathname.replace("/v1/local/private/", "/v1/")
      : temporaryPath;
  const methodMap = Object.hasOwn(ROUTE_TABLE, routePath)
    ? ROUTE_TABLE[routePath]
    : undefined;
  if (!methodMap) {
    sendJson(res, 404, {
      error: {
        code: "NOT_FOUND",
        message: "Unknown L1 IPC route.",
      },
    });
    return;
  }

  const route = methodMap[method];
  if (!route) {
    const allow = Object.keys(methodMap).join(", ");
    sendJson(
      res,
      405,
      {
        error: {
          code: "METHOD_NOT_ALLOWED",
          message: "Unsupported method for this route.",
        },
      },
      { Allow: allow },
    );
    return;
  }

  const isShutdownRoute = pathname === "/v1/host/shutdown";
  const callCtrl = createCallController(
    isShutdownRoute ? [] : [shutdownSignal],
  );
  const detachDisconnect = attachDisconnectAbort(
    req,
    res,
    callCtrl.controller,
    {
      isStreamingBody: Boolean(route.isStreamingBody),
    },
  );
  const releaseRegistry = registry.register(
    callCtrl.controller,
    isShutdownRoute
      ? undefined
      : () => {
          if (!res.writableEnded && !res.destroyed) {
            res.destroy();
          }
        },
  );
  if (isShutdownRoute) {
    // The pause monitor can start teardown before the response is queued.
    // Keep this request in the bounded drain until HTTP closes its socket
    // after flushing Connection: close (or the peer disconnects).
    req.socket.once("close", releaseRegistry);
  }

  const ctx: HostCallContext = {
    source: "local",
    signal: callCtrl.controller.signal,
  };

  try {
    rejectRootSelectorHeaders(req.headers);
    rejectRootSelectorQuery(rawSearch);
    if (scoped) {
      if (!temporary)
        fail("protocol.unknownRoute", "Temporary roots are unavailable.", 404);
      const content = temporary.content(space, temporaryHandle(req), ctx);
      await route.run(
        req,
        res,
        rawSearch,
        { ...hostApi, content },
        ctx,
        undefined,
        undefined,
        space,
      );
    } else {
      if (!isTemporary && req.headers[temporaryHeader] !== undefined) {
        fail(
          "protocol.invalidRequest",
          "Unexpected temporary root handle.",
          400,
        );
      }
      await route.run(
        req,
        res,
        rawSearch,
        privateContent ? { ...hostApi, content: privateContent } : hostApi,
        ctx,
        localContent,
        temporary,
        isTemporary ? space : undefined,
      );
    }
  } catch (err) {
    sendHostError(
      res,
      isTemporary &&
        err instanceof L1IpcError &&
        [
          "INVALID_INPUT",
          "PRIVATE_SCOPE_OVERRIDE",
          "PRIVATE_BIND_FORBIDDEN",
        ].includes(err.code)
        ? new HostFailureError({
            code: "protocol.invalidRequest",
            httpStatus: 400,
            message: err.message,
            detail: null,
          })
        : err,
    );
  } finally {
    detachDisconnect();
    callCtrl.dispose();
    if (!isShutdownRoute) releaseRegistry();
  }
}
