import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import {
  daemonClientEndpoint,
  ensureDaemon,
  type DaemonClientEndpointInfo,
} from "./daemon.js";
import { REQUEST_ID_HEADER } from "./daemon-telemetry.js";
import {
  decodeIpcValue,
  encodeIpcValue,
  type DaemonErrorPayload,
  type DaemonNdjsonFrame,
} from "./daemon-protocol.js";
import { HostError } from "./host-error.js";
import type { ConfigItem, ConfigKey, ConfigValue } from "./config.js";
import type { RegisteredSwarm, RunRecord } from "./state.js";
import type { FsExportKind } from "./fs-export.js";
import type {
  RemoveSwarmFsPathResult,
  SetSwarmFsPathResult,
  SwarmFsListResult,
  SwarmFsStatResult,
} from "./swarm-fs-core.js";
import type { Association } from "./state.js";
import type { setSwarmSkill, setSwarmTemplate } from "./swarm.js";
import type {
  AppCompactSummary,
  AppInspectResult,
  AppsDirectoryListResult,
  BindingInspectResult,
  BindingsDirectoryListResult,
  SchemaSummary,
  TypeSkillSummary,
} from "./swarm-directory.js";
import type {
  SessionNoteHistoryParams,
  SessionNoteHistoryResponse,
  SessionNoteResponse,
  SessionNoteSnapshot,
  SetSessionNoteResult,
} from "./session-note.js";
import type {
  AppToolSpec,
  AppViewSpec,
  HeartbeatCliSessionParams,
  ReclaimCandidateExplanation,
  ReclaimEventRecord,
  RegisterCliSessionParams,
  SessionBackgroundRetention,
  SessionCloseRequestSignal,
  SessionCloseResult,
  SessionDetail,
  SessionKillResult,
  SessionLifecycleTier,
  SessionPressureMemorySummary,
  SessionPressureSnapshot,
  SessionStatus,
  SessionSummary,
  SessionTierCounts,
  SessionViewResult,
  SessionWaitResult,
  UnregisterCliSessionParams,
} from "./daemon-session-registry.js";

type FsBinding = {
  kind?: "fs";
  swarm: string;
  path: string;
  expect?: string | undefined;
  replace?: boolean | undefined;
} & (
  | { cid: string; source?: never; validator?: "template" | "app" | "bundle" }
  | { source: string; cid?: never; validator?: never }
);
export type BindingRequest =
  | FsBinding
  | {
      kind: "template";
      swarm: string;
      name: string;
      source: string;
      expect?: string | undefined;
    }
  | ({
      kind: "register";
      swarm: string;
      schema: string;
      app: string;
      appLocalFallbackPath?: string | undefined;
      argv?: string[];
      replace?: boolean;
    } & ({ swarms?: never } | { swarms: [string, ...string[]] }))
  | {
      kind: "skill";
      swarm: string;
      skill: string;
      global?: boolean;
      types?: string[];
      replace?: boolean;
    };

export type BindingResult<T extends BindingRequest> = T extends {
  kind: "template";
}
  ? Awaited<ReturnType<typeof setSwarmTemplate>>
  : T extends { kind: "register"; swarms: string[] }
    ? { associations: Association[] }
    : T extends { kind: "register" }
      ? Association
      : T extends { kind: "skill" }
        ? Awaited<ReturnType<typeof setSwarmSkill>>
        : SetSwarmFsPathResult;

export const DEFAULT_MAX_NDJSON_LINE_BYTES = 16 * 1024 * 1024;

export interface DaemonClientOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  endpoint?: DaemonClientEndpointInfo;
  autoStart?: boolean;
  maxNdjsonLineBytes?: number;
  onDiagnostic?: (text: string, progress?: boolean) => void;
  onAbortRequest?: (reason: Error) => void;
  fetch?: typeof fetch;
  probeEndpoint?: typeof daemonClientEndpoint;
  ensureDaemon?: typeof ensureDaemon;
}

export interface DaemonRequestOptions {
  signal?: AbortSignal;
  ndjson?: boolean;
  requestId?: string;
  onDiagnostic?: (text: string, progress?: boolean) => void;
}

export interface PreparedOpenTargetInfo {
  readonly uri: string;
  readonly swarmUrl: string;
  readonly path: string;
  readonly writable: boolean;
  readonly initialCid: string;
}

export interface PreparedRun {
  runId: string;
  origin: "open" | "exec";
  appCid: string;
  entryPath: string;
  argv: string[];
  localInput?: boolean;
  targetCid?: string;
  inputSchema?: string;
  openTarget?: PreparedOpenTargetInfo | null;
  supportedSchemas: string[];
  logConfig:
    { enabled: false } | { enabled: true; stateDir: string; runId: string };
}

function toHostError(payload: unknown, fallbackStatus: number): HostError {
  if (payload && typeof payload === "object") {
    const record = payload as Partial<DaemonErrorPayload>;
    if (typeof record.message === "string") {
      const details =
        record.details &&
        typeof record.details === "object" &&
        !Array.isArray(record.details)
          ? record.details
          : undefined;
      return new HostError(
        record.message,
        typeof record.exitCode === "number"
          ? record.exitCode
          : fallbackStatus === 409
            ? 3
            : 1,
        typeof record.code === "string" ? record.code : "DAEMON_ERROR",
        typeof record.phase === "string" ? record.phase : "daemon",
        details,
      );
    }
  }
  return new HostError(
    `Daemon request failed with HTTP ${fallbackStatus}.`,
    1,
    "DAEMON_ERROR",
    "daemon",
  );
}

export class DaemonClient {
  private readonly stateDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly autoStart: boolean;
  private readonly maxNdjsonLineBytes: number;
  private readonly onDiagnostic:
    ((text: string, progress?: boolean) => void) | undefined;
  private readonly onAbortRequest: ((reason: Error) => void) | undefined;
  private readonly customFetcher: typeof fetch | undefined;
  private readonly probeEndpoint: typeof daemonClientEndpoint;
  private readonly ensureDaemonFn: typeof ensureDaemon;
  private cachedEndpoint: DaemonClientEndpointInfo | undefined;
  private endpointResolution: Promise<DaemonClientEndpointInfo> | undefined;
  private endpointEpoch = 0;

  constructor(options: DaemonClientOptions) {
    this.stateDir = options.stateDir;
    this.env = options.env ?? process.env;
    this.autoStart = options.autoStart ?? true;
    const rawLimit =
      options.maxNdjsonLineBytes ?? DEFAULT_MAX_NDJSON_LINE_BYTES;
    this.maxNdjsonLineBytes =
      Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.floor(rawLimit)
        : DEFAULT_MAX_NDJSON_LINE_BYTES;
    this.onDiagnostic = options.onDiagnostic;
    this.onAbortRequest = options.onAbortRequest;
    this.customFetcher = options.fetch;
    this.probeEndpoint = options.probeEndpoint ?? daemonClientEndpoint;
    this.ensureDaemonFn = options.ensureDaemon ?? ensureDaemon;
    this.cachedEndpoint = options.endpoint;
  }

  async resolveEndpoint(): Promise<DaemonClientEndpointInfo> {
    if (this.cachedEndpoint) return this.cachedEndpoint;
    if (this.endpointResolution) return this.endpointResolution;
    const epoch = this.endpointEpoch;
    const resolution = (async (): Promise<DaemonClientEndpointInfo> => {
      let endpoint = await this.probeEndpoint(this.stateDir);
      if (!endpoint && this.autoStart) {
        await this.ensureDaemonFn(this.stateDir, this.env, (text) => {
          this.onDiagnostic?.(text);
        });
        endpoint = await this.probeEndpoint(this.stateDir);
      }
      if (!endpoint) {
        throw new HostError(
          "IPAB daemon is not running and could not be reached.",
          1,
          "DAEMON_UNAVAILABLE",
          "daemon",
        );
      }
      if (this.endpointEpoch === epoch) {
        this.cachedEndpoint = endpoint;
      }
      return endpoint;
    })();
    this.endpointResolution = resolution;
    try {
      return await resolution;
    } finally {
      if (this.endpointResolution === resolution) {
        this.endpointResolution = undefined;
      }
    }
  }

  invalidateEndpoint(): void {
    this.endpointEpoch += 1;
    this.cachedEndpoint = undefined;
    this.endpointResolution = undefined;
  }

  async request<T = unknown>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    options: DaemonRequestOptions = {},
  ): Promise<T> {
    const endpoint = await this.resolveEndpoint();
    const requestId = options.requestId ?? randomUUID();
    const headers: Record<string, string> = {
      host: `127.0.0.1:${endpoint.port}`,
      authorization: `Bearer ${endpoint.token}`,
      [REQUEST_ID_HEADER]: requestId,
      accept: options.ndjson
        ? "application/x-ndjson, application/json"
        : "application/json",
    };
    let serializedBody: string | undefined;
    if (body !== undefined && method !== "GET" && method !== "DELETE") {
      headers["content-type"] = "application/json";
      serializedBody = JSON.stringify(body);
    }

    if (this.customFetcher) {
      const url = `http://127.0.0.1:${endpoint.port}${path}`;
      const init: RequestInit = {
        method,
        headers,
        redirect: "error",
        cache: "no-store",
        ...(options.signal ? { signal: options.signal } : {}),
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      };
      const response = await this.customFetcher(url, init);
      const contentType = (
        response.headers.get("content-type") ?? ""
      ).toLowerCase();

      if (contentType.includes("application/x-ndjson")) {
        return this.readNdjsonResponse<T>(
          response,
          options.onDiagnostic ?? this.onDiagnostic,
        );
      }

      const text = await response.text();
      return this.parseJsonResponse<T>(text, response.ok, response.status);
    }

    return this.requestLoopbackHttp<T>(
      endpoint,
      method,
      path,
      headers,
      serializedBody,
      options,
    );
  }

  async requestStream(
    path: string,
    body?: unknown,
    options: DaemonRequestOptions = {},
  ): Promise<{
    cid: string;
    kind: string;
    size: number;
    path: string;
    swarm: string | null;
    stream: AsyncIterable<Uint8Array>;
    abort: () => void;
  }> {
    const endpoint = await this.resolveEndpoint();
    const requestId = options.requestId ?? randomUUID();
    const headers: Record<string, string> = {
      host: `127.0.0.1:${endpoint.port}`,
      authorization: `Bearer ${endpoint.token}`,
      [REQUEST_ID_HEADER]: requestId,
      accept: "application/octet-stream, application/json",
    };
    let serializedBody: string | undefined;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      serializedBody = JSON.stringify(body);
    }

    const extractMeta = (getHeader: (name: string) => string | undefined) => {
      const rawPath = getHeader("x-ipab-path") ?? "";
      const rawSwarm = getHeader("x-ipab-swarm") ?? "";
      let decodedPath = rawPath;
      let decodedSwarm: string | null = rawSwarm || null;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        // fallback to raw header
      }
      if (rawSwarm) {
        try {
          decodedSwarm = decodeURIComponent(rawSwarm);
        } catch {
          decodedSwarm = rawSwarm;
        }
      }
      return {
        cid: getHeader("x-ipab-cid") ?? "",
        kind: getHeader("x-ipab-kind") ?? "other",
        size: Number(getHeader("x-ipab-size") ?? "0"),
        path: decodedPath,
        swarm: decodedSwarm,
      };
    };

    if (this.customFetcher) {
      const controller = new AbortController();
      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      const url = `http://127.0.0.1:${endpoint.port}${path}`;
      const response = await this.customFetcher(url, {
        method: "POST",
        headers,
        redirect: "error",
        cache: "no-store",
        signal,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      });
      if (!response.ok) {
        const text = await response.text();
        this.parseJsonResponse(text, false, response.status);
      }
      const meta = extractMeta(
        (name) => response.headers.get(name) ?? undefined,
      );
      const stream: AsyncIterable<Uint8Array> = {
        async *[Symbol.asyncIterator]() {
          if (!response.body) return;
          const reader =
            response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
          try {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              yield chunk.value;
            }
          } finally {
            reader.releaseLock();
          }
        },
      };
      return {
        ...meta,
        stream,
        abort: () => {
          controller.abort();
        },
      };
    }

    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new HostError("Request cancelled.", 130, "CANCELLED", "daemon");
    }
    if (serializedBody !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(serializedBody));
    }

    return new Promise((accept, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: endpoint.port,
          path,
          method: "POST",
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const ok = status >= 200 && status < 300;
          if (!ok) {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              options.signal?.removeEventListener("abort", onAbort);
              try {
                const text = Buffer.concat(chunks).toString("utf8");
                this.parseJsonResponse(text, false, status);
              } catch (cause) {
                done(() => {
                  reject(
                    cause instanceof Error ? cause : new Error(String(cause)),
                  );
                });
              }
            });
            res.on("error", (cause) => {
              options.signal?.removeEventListener("abort", onAbort);
              done(() => {
                reject(cause);
              });
            });
            return;
          }

          const meta = extractMeta((name) => {
            const val = res.headers[name];
            return Array.isArray(val) ? val[0] : val;
          });
          res.once("close", () => {
            options.signal?.removeEventListener("abort", onAbort);
          });
          const stream: AsyncIterable<Uint8Array> = {
            async *[Symbol.asyncIterator]() {
              for await (const chunk of res) {
                yield chunk instanceof Uint8Array
                  ? chunk
                  : Buffer.from(chunk as string);
              }
            },
          };
          done(() => {
            accept({
              ...meta,
              stream,
              abort: () => {
                res.destroy();
                req.destroy();
              },
            });
          });
        },
      );

      const onAbort = () => {
        const reason =
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new HostError("Request cancelled.", 130, "CANCELLED", "daemon");
        this.onAbortRequest?.(reason);
        req.destroy(reason);
        done(() => {
          reject(reason);
        });
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      req.on("error", (cause) => {
        options.signal?.removeEventListener("abort", onAbort);
        done(() => {
          reject(cause);
        });
      });
      if (serializedBody !== undefined) {
        req.write(serializedBody);
      }
      req.end();
    });
  }

  private parseJsonResponse<T>(text: string, ok: boolean, status: number): T {
    let parsed: unknown;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        if (!ok) {
          throw new HostError(
            text || `Daemon request failed with HTTP ${status}.`,
            1,
            "DAEMON_ERROR",
            "daemon",
          );
        }
        throw new HostError(
          "Daemon returned invalid JSON.",
          1,
          "DAEMON_PROTOCOL_ERROR",
          "daemon",
        );
      }
    }
    if (!ok) {
      throw toHostError(parsed, status);
    }
    return parsed as T;
  }

  private requestLoopbackHttp<T>(
    endpoint: DaemonClientEndpointInfo,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    headers: Record<string, string>,
    serializedBody: string | undefined,
    options: DaemonRequestOptions,
  ): Promise<T> {
    if (options.signal?.aborted) {
      return Promise.reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : new HostError("Request cancelled.", 130, "CANCELLED", "daemon"),
      );
    }
    const onDiagnostic = options.onDiagnostic ?? this.onDiagnostic;
    if (serializedBody !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(serializedBody));
    }
    return new Promise<T>((accept, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        fn();
      };

      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: endpoint.port,
          path,
          method,
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const ok = status >= 200 && status < 300;
          const contentType = String(
            res.headers["content-type"] ?? "",
          ).toLowerCase();

          if (contentType.includes("application/x-ndjson")) {
            const decoder = new TextDecoder("utf-8");
            let buffer = "";
            const outcome: { hasResult: boolean; data: unknown } = {
              hasResult: false,
              data: undefined,
            };
            const processLine = (line: string) => {
              const trimmed = line.trim();
              if (!trimmed) return;
              let frame: DaemonNdjsonFrame;
              try {
                frame = JSON.parse(trimmed) as DaemonNdjsonFrame;
              } catch {
                throw new HostError(
                  "Daemon emitted invalid NDJSON frame.",
                  1,
                  "DAEMON_PROTOCOL_ERROR",
                  "daemon",
                );
              }
              if (frame.type === "diagnostic") {
                onDiagnostic?.(frame.text, frame.progress);
              } else if (frame.type === "result") {
                outcome.hasResult = true;
                outcome.data = frame.data;
              } else {
                throw toHostError(frame, status);
              }
            };
            res.on("data", (chunk: Buffer) => {
              if (settled) return;
              try {
                buffer += decoder.decode(chunk, { stream: true });
                for (;;) {
                  const newlineIndex = buffer.indexOf("\n");
                  if (newlineIndex === -1) {
                    if (
                      Buffer.byteLength(buffer, "utf8") >
                      this.maxNdjsonLineBytes
                    ) {
                      throw new HostError(
                        `Daemon NDJSON line exceeded maximum size of ${this.maxNdjsonLineBytes} bytes.`,
                        1,
                        "DAEMON_PROTOCOL_ERROR",
                        "daemon",
                      );
                    }
                    break;
                  }
                  const line = buffer.slice(0, newlineIndex);
                  buffer = buffer.slice(newlineIndex + 1);
                  if (
                    Buffer.byteLength(line, "utf8") > this.maxNdjsonLineBytes
                  ) {
                    throw new HostError(
                      `Daemon NDJSON line exceeded maximum size of ${this.maxNdjsonLineBytes} bytes.`,
                      1,
                      "DAEMON_PROTOCOL_ERROR",
                      "daemon",
                    );
                  }
                  processLine(line);
                }
              } catch (cause) {
                res.destroy();
                done(() => {
                  reject(
                    cause instanceof Error ? cause : new Error(String(cause)),
                  );
                });
              }
            });
            res.on("end", () => {
              if (settled) return;
              try {
                buffer += decoder.decode();
                if (
                  Buffer.byteLength(buffer, "utf8") > this.maxNdjsonLineBytes
                ) {
                  throw new HostError(
                    `Daemon NDJSON line exceeded maximum size of ${this.maxNdjsonLineBytes} bytes.`,
                    1,
                    "DAEMON_PROTOCOL_ERROR",
                    "daemon",
                  );
                }
                if (buffer.trim()) processLine(buffer);
                if (!outcome.hasResult) {
                  throw new HostError(
                    "Daemon NDJSON stream ended without a result.",
                    1,
                    "DAEMON_PROTOCOL_ERROR",
                    "daemon",
                  );
                }
                done(() => {
                  accept(outcome.data as T);
                });
              } catch (cause) {
                done(() => {
                  reject(
                    cause instanceof Error ? cause : new Error(String(cause)),
                  );
                });
              }
            });
            res.once("close", () => {
              if (settled) return;
              done(() => {
                reject(
                  new HostError(
                    "Daemon NDJSON stream closed unexpectedly.",
                    1,
                    "DAEMON_STREAM_CLOSED",
                    "daemon",
                  ),
                );
              });
            });
            res.on("error", (cause) => {
              done(() => {
                reject(cause);
              });
            });
            return;
          }

          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            if (settled) return;
            try {
              const text = Buffer.concat(chunks).toString("utf8");
              const parsed = this.parseJsonResponse<T>(text, ok, status);
              done(() => {
                accept(parsed);
              });
            } catch (cause) {
              done(() => {
                reject(
                  cause instanceof Error ? cause : new Error(String(cause)),
                );
              });
            }
          });
          res.once("close", () => {
            if (settled) return;
            done(() => {
              reject(
                new HostError(
                  "Daemon response closed unexpectedly.",
                  1,
                  "DAEMON_STREAM_CLOSED",
                  "daemon",
                ),
              );
            });
          });
          res.on("error", (cause) => {
            done(() => {
              reject(cause);
            });
          });
        },
      );

      const onAbort = () => {
        const reason =
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new HostError("Request cancelled.", 130, "CANCELLED", "daemon");
        this.onAbortRequest?.(reason);
        req.destroy(reason);
        done(() => {
          reject(reason);
        });
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      req.on("error", (cause) => {
        done(() => {
          reject(cause);
        });
      });
      if (serializedBody !== undefined) {
        req.write(serializedBody);
      }
      req.end();
    });
  }

  private async readNdjsonResponse<T>(
    response: Response,
    onDiagnostic?: (text: string, progress?: boolean) => void,
  ): Promise<T> {
    if (!response.body) {
      throw new HostError(
        "Daemon NDJSON response had no body.",
        1,
        "DAEMON_PROTOCOL_ERROR",
        "daemon",
      );
    }
    const reader =
      response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    const outcome: { hasResult: boolean; data: unknown } = {
      hasResult: false,
      data: undefined,
    };

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let frame: DaemonNdjsonFrame;
      try {
        frame = JSON.parse(trimmed) as DaemonNdjsonFrame;
      } catch {
        throw new HostError(
          "Daemon emitted invalid NDJSON frame.",
          1,
          "DAEMON_PROTOCOL_ERROR",
          "daemon",
        );
      }
      if (frame.type === "diagnostic") {
        onDiagnostic?.(frame.text, frame.progress);
      } else if (frame.type === "result") {
        outcome.hasResult = true;
        outcome.data = frame.data;
      } else {
        throw toHostError(frame, response.status);
      }
    };

    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (;;) {
          const newlineIndex = buffer.indexOf("\n");
          if (newlineIndex === -1) break;
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          processLine(line);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) processLine(buffer);
    } finally {
      reader.releaseLock();
    }

    if (!outcome.hasResult) {
      throw new HostError(
        "Daemon NDJSON stream ended without a result.",
        1,
        "DAEMON_PROTOCOL_ERROR",
        "daemon",
      );
    }
    return outcome.data as T;
  }

  // ---- 1. /v1/store/* ----

  readonly store = {
    inspect: (
      params: { ref: string; swarm?: string | undefined },
      options?: DaemonRequestOptions,
    ) => this.request("POST", "/v1/store/inspect", params, options),

    import: (
      params: {
        path?: string | undefined;
        mode?: "car" | "snapshot" | "build" | "assemble";
        schemaOnly?: boolean | undefined;
        output?: string | undefined;
        outputDir?: string | undefined;
        replace?: boolean | undefined;
        autoImport?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) => this.request("POST", "/v1/store/import", params, options),

    export: (
      params: {
        mode?: "get" | "render-template";
        target?: string | undefined;
        ref?: string | undefined;
        destination?: string | undefined;
        swarm?: string | undefined;
        raw?: boolean | undefined;
        refresh?: boolean | undefined;
        template?: string | undefined;
        name?: string | undefined;
        parameters?: string[] | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        target?: string;
        swarm?: string;
        targetCid?: string;
        cid: string;
        kind?: FsExportKind;
        raw?: boolean;
        destination: string;
        directory?: string;
        filesWritten?: number;
        bytesWritten?: number;
        entryFile?: string;
        title?: string;
      }>("POST", "/v1/store/export", params, options),

    usage: (options?: DaemonRequestOptions) =>
      this.request<{ cachedBytes: number; pinnedBytes: number }>(
        "GET",
        "/v1/store/usage",
        undefined,
        options,
      ),

    gc: (options?: DaemonRequestOptions) =>
      this.request<{ removedBlocks: number; reclaimedBytes: number }>(
        "POST",
        "/v1/store/gc",
        {},
        options,
      ),
  };

  // ---- 2. /v1/swarms/* ----

  readonly swarms = {
    list: (options?: DaemonRequestOptions) =>
      this.request<{
        swarms: (RegisteredSwarm & {
          kind?: "local" | "hub" | "legacy";
          url?: string;
          hub?: boolean;
          owner?: string;
          swarmId?: string;
          knownAuthorityEpoch?: number;
          lastSeq?: number;
          lastHeadCid?: string;
        })[];
      }>("GET", "/v1/swarms", undefined, options),

    hubJoin: (
      params: {
        url: string;
        owner: string;
        name?: string | undefined;
        note?: string | undefined;
        joinCode?: string | undefined;
        alias?: string | undefined;
        swarmId?: string | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        alias: string;
        url: string;
        owner: string;
        publicKey: string;
        requestId: string;
        expiresAt: string;
      }>("POST", "/v1/swarms/hub/join", params, options),

    hubConnect: (
      params: {
        url: string;
        owner: string;
        alias?: string | undefined;
        swarmId?: string | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        alias: string;
        url: string;
        owner: string;
        swarmId: string;
        name: string;
        seq: number;
        headCid: string;
        authorityEpoch: number;
      }>("POST", "/v1/swarms/hub/connect", params, options),

    hubProfile: (
      params: {
        swarm: string;
        name?: string | undefined;
        displayName?: string | undefined;
        description?: string | undefined;
        bio?: string | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        mode: "hub";
        alias: string;
        url: string;
        name: string;
        description?: string;
        seq: number;
        headCid: string;
      }>("POST", "/v1/swarms/hub/profile", params, options),

    identity: (options?: DaemonRequestOptions) =>
      this.request("GET", "/v1/swarms/identity", undefined, options),

    meta: (
      ref: string,
      params: { refresh?: boolean } = {},
      options?: DaemonRequestOptions,
    ) =>
      this.request(
        "GET",
        `/v1/swarms/${encodeURIComponent(ref)}/meta${params.refresh ? "?refresh=true" : ""}`,
        undefined,
        options,
      ),

    remove: (params: { swarm: string }, options?: DaemonRequestOptions) =>
      this.request<{ removed: string; savedCurrent: string | null }>(
        "POST",
        "/v1/swarms/remove",
        params,
        options,
      ),

    fsLs: (
      params: {
        swarm?: string | undefined;
        target?: string | undefined;
        kind?: "fs" | "templates" | "register" | "skills";
        path?: string | undefined;
        recursive?: boolean | undefined;
        all?: boolean | undefined;
        refresh?: boolean | undefined;
        names?: string[] | undefined;
        agents?: string[] | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<SwarmFsListResult>(
        "POST",
        "/v1/swarms/fs/ls",
        params,
        options,
      ),

    fsStat: (
      params: {
        swarm?: string | undefined;
        target?: string | undefined;
        kind?: "fs" | "template" | "skill";
        path?: string | undefined;
        name?: string | undefined;
        ref?: string | undefined;
        refresh?: boolean | undefined;
        includeTree?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<SwarmFsStatResult>(
        "POST",
        "/v1/swarms/fs/stat",
        params,
        options,
      ),

    fsCat: (
      params: {
        target?: string | undefined;
        swarm?: string | undefined;
        path?: string | undefined;
        offset?: number | undefined;
        limit?: number | undefined;
        entry?: boolean | undefined;
        raw?: boolean | undefined;
        refresh?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) => this.requestStream("/v1/swarms/fs/cat", params, options),

    fsSet: <T extends BindingRequest>(
      params: T,
      options?: DaemonRequestOptions,
    ) =>
      this.request<BindingResult<T>>(
        "POST",
        "/v1/swarms/fs/set",
        params,
        options,
      ),

    fsRm: (
      params: {
        swarm: string;
        kind?: "fs" | "template" | "register" | "skill";
        path?: string | undefined;
        name?: string | undefined;
        expect?: string | undefined;
        schema?: string | undefined;
        globalName?: string | undefined;
        types?: string[] | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<RemoveSwarmFsPathResult>(
        "POST",
        "/v1/swarms/fs/rm",
        params,
        options,
      ),

    search: (
      params: {
        swarm?: string | undefined;
        swarms?: string[] | undefined;
        q: string;
        prefix?: string | undefined;
        kind?: "all" | "bundle" | "dir" | "file" | undefined;
        schemaCid?: string | undefined;
        limit?: number | string | undefined;
        offset?: number | string | undefined;
        refresh?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) => this.request("POST", "/v1/swarms/search", params, options),

    members: (
      params: { swarm: string; refresh?: boolean | undefined },
      options?: DaemonRequestOptions,
    ) => this.request("POST", "/v1/swarms/members", params, options),

    status: (
      params: { swarm: string; refresh?: boolean | undefined },
      options?: DaemonRequestOptions,
    ) => this.request("POST", "/v1/swarms/status", params, options),

    sync: (
      params: { swarm?: string | undefined } = {},
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        swarm: string;
        previousHeadCid: string | null;
        headCid: string;
        updated: boolean;
      }>("POST", "/v1/swarms/sync", params, options),

    appsList: (
      params: {
        swarm: string;
        query?: string | undefined;
        refresh?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<AppsDirectoryListResult>(
        "POST",
        "/v1/swarms/apps/list",
        params,
        options,
      ),

    appsInspect: (
      params: {
        swarm: string;
        app: string;
        appLocalFallbackPath?: string | undefined;
        refresh?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<AppInspectResult>(
        "POST",
        "/v1/swarms/apps/inspect",
        params,
        options,
      ),

    appsSet: (
      params: {
        swarm: string;
        name: string;
        source?: string | undefined;
        cid?: string | undefined;
        appRef?: string | undefined;
        replace?: boolean | undefined;
        expect?: string | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        swarm: string;
        name: string;
        path: string;
        cid: string;
        updated: boolean;
        app: AppCompactSummary;
      }>("POST", "/v1/swarms/apps/set", params, options),

    appsRm: (
      params: {
        swarm: string;
        name: string;
        expect?: string | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        swarm: string;
        name: string;
        path: string;
        removedCid: string;
        referencedByBindings: readonly string[];
        warning: string | null;
      }>("POST", "/v1/swarms/apps/rm", params, options),

    bindingsList: (
      params: {
        swarm: string;
        query?: string | undefined;
        onlyBound?: boolean | undefined;
        refresh?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<BindingsDirectoryListResult>(
        "POST",
        "/v1/swarms/bindings/list",
        params,
        options,
      ),

    bindingsInspect: (
      params: {
        swarm: string;
        schemaCid?: string | undefined;
        target?: string | undefined;
        targetOrSchema?: string | undefined;
        refresh?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<BindingInspectResult>(
        "POST",
        "/v1/swarms/bindings/inspect",
        params,
        options,
      ),

    resolveBinding: (
      params: {
        targetOrSchema: string;
        swarm?: string | undefined;
        refresh?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        target: string | null;
        schemaCid: string;
        appCid: string;
        appName?: string;
        appTitle?: string | null;
        appDescription?: string | null;
        source: string;
        schema?: SchemaSummary;
        defaultApp?: AppCompactSummary | null;
        candidateApps?: readonly AppCompactSummary[];
        skill?: TypeSkillSummary | null;
        metadataAvailable?: boolean;
      }>("POST", "/v1/swarms/bindings/resolve", params, options),

    governance: (
      action: "profile",
      params: Record<string, unknown>,
      options?: DaemonRequestOptions,
    ) =>
      this.request(
        "POST",
        `/v1/swarms/governance/${encodeURIComponent(action)}`,
        params,
        options,
      ),
  };

  // ---- 3. /v1/runs/* ----

  readonly runs = {
    prepare: (
      params: {
        origin: "open" | "exec";
        target?: string | undefined;
        appCid?: string | undefined;
        argv?: string[] | undefined;
        swarm?: string | undefined;
        history?: boolean | undefined;
        retain?: boolean | undefined;
        log?: boolean | undefined;
        raw?: boolean | undefined;
        refresh?: boolean | undefined;
        inputSchema?: string | undefined;
        enableChannels?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) => this.request<PreparedRun>("POST", "/v1/runs/prepare", params, options),

    ipc: async (
      runId: string,
      operation: string,
      args?: unknown,
      options?: DaemonRequestOptions,
    ): Promise<unknown> => {
      const response = await this.request<{ result: unknown }>(
        "POST",
        `/v1/runs/${encodeURIComponent(runId)}/ipc`,
        { operation, args: encodeIpcValue(args) },
        options,
      );
      return decodeIpcValue(response.result);
    },

    channelOpen: (
      runId: string,
      params: {
        name: string;
        metadata?: Record<string, unknown> | undefined;
        target?: string | null | undefined;
        pid?: number | null | undefined;
        readOnly?: boolean | undefined;
        capabilities?: readonly string[] | undefined;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        channelId: string;
        maxFrameBytes: number;
        sessionId: string;
        browserHostPath: string | null;
      }>(
        "POST",
        `/v1/runs/${encodeURIComponent(runId)}/channels/open`,
        params,
        options,
      ),

    channelMessage: (
      runId: string,
      channelId: string,
      payload: unknown,
      options?: DaemonRequestOptions,
    ) =>
      this.request<{ ok: true }>(
        "POST",
        `/v1/runs/${encodeURIComponent(runId)}/channels/${encodeURIComponent(channelId)}/message`,
        { payload },
        options,
      ),

    channelClose: (
      runId: string,
      channelId: string,
      reason?: string,
      options?: DaemonRequestOptions,
    ) =>
      this.request<{ ok: true }>(
        "POST",
        `/v1/runs/${encodeURIComponent(runId)}/channels/${encodeURIComponent(channelId)}/close`,
        reason !== undefined ? { reason } : {},
        options,
      ),

    channelStream: async (
      runId: string,
      channelId: string,
      options: {
        onFrame: (frame: unknown) => void;
        onClose?: () => void;
        signal?: AbortSignal;
      },
    ): Promise<{ close(): void; done: Promise<void> }> => {
      const endpoint = await this.resolveEndpoint();
      const path = `/v1/runs/${encodeURIComponent(runId)}/channels/${encodeURIComponent(channelId)}/stream`;
      const headers: Record<string, string> = {
        authorization: `Bearer ${endpoint.token}`,
        accept: "application/x-ndjson",
      };
      return new Promise((accept, reject) => {
        let headerSettled = false;
        let resolveDone!: () => void;
        const done = new Promise<void>((res) => {
          resolveDone = res;
        });
        let closed = false;

        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: endpoint.port,
            path,
            method: "GET",
            headers,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf8");
                let parsed: unknown;
                try {
                  parsed = text ? (JSON.parse(text) as unknown) : undefined;
                } catch {
                  parsed = undefined;
                }
                if (!headerSettled) {
                  headerSettled = true;
                  reject(toHostError(parsed, status));
                }
                resolveDone();
              });
              res.once("close", () => {
                if (!headerSettled) {
                  headerSettled = true;
                  reject(
                    new HostError(
                      "Daemon channel stream error response closed unexpectedly.",
                      1,
                      "DAEMON_STREAM_CLOSED",
                      "daemon",
                    ),
                  );
                }
                resolveDone();
              });
              return;
            }

            if (!headerSettled) {
              headerSettled = true;
              accept({
                close: () => {
                  if (closed) return;
                  closed = true;
                  req.destroy();
                },
                done,
              });
            }

            const finishStream = () => {
              if (!closed) {
                closed = true;
                options.onClose?.();
              }
              resolveDone();
            };

            const decoder = new TextDecoder("utf-8");
            let buffer = "";
            const processLine = (line: string) => {
              const trimmed = line.trim();
              if (!trimmed) return;
              try {
                const parsed: unknown = JSON.parse(trimmed);
                options.onFrame(parsed);
              } catch {
                // Ignore malformed frame.
              }
            };
            res.on("data", (chunk: Buffer) => {
              if (closed) return;
              buffer += decoder.decode(chunk, { stream: true });
              for (;;) {
                const nl = buffer.indexOf("\n");
                if (nl === -1) {
                  if (
                    Buffer.byteLength(buffer, "utf8") > this.maxNdjsonLineBytes
                  ) {
                    res.destroy();
                    finishStream();
                  }
                  break;
                }
                const line = buffer.slice(0, nl);
                buffer = buffer.slice(nl + 1);
                if (Buffer.byteLength(line, "utf8") > this.maxNdjsonLineBytes) {
                  res.destroy();
                  finishStream();
                  return;
                }
                processLine(line);
              }
            });
            res.on("end", () => {
              if (!closed) {
                buffer += decoder.decode();
                if (
                  buffer.trim() &&
                  Buffer.byteLength(buffer, "utf8") <= this.maxNdjsonLineBytes
                ) {
                  processLine(buffer);
                }
              }
              finishStream();
            });
            res.once("close", finishStream);
            res.on("error", finishStream);
          },
        );

        const onAbort = () => {
          if (closed) return;
          closed = true;
          req.destroy();
          if (!headerSettled) {
            headerSettled = true;
            reject(
              new HostError(
                "Channel stream cancelled.",
                130,
                "CANCELLED",
                "daemon",
              ),
            );
          }
          resolveDone();
        };
        req.on("error", (cause) => {
          options.signal?.removeEventListener("abort", onAbort);
          if (!headerSettled) {
            headerSettled = true;
            reject(
              new HostError(
                `Failed to open channel stream: ${cause.message}`,
                1,
                "DAEMON_UNAVAILABLE",
                "daemon",
              ),
            );
          } else if (!closed) {
            closed = true;
            options.onClose?.();
          }
          resolveDone();
        });
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        options.signal?.addEventListener("abort", onAbort, { once: true });
        req.end();
      });
    },

    finish: (
      runId: string,
      params: {
        code: number | null;
        signal?: NodeJS.Signals | null;
        logComplete?: boolean;
        logFailure?: string | null;
        fatalError?: string | null;
        cancellation?: number;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{ exitCode: number; record: RunRecord }>(
        "POST",
        `/v1/runs/${encodeURIComponent(runId)}/finish`,
        params,
        options,
      ),

    cancel: (
      runId: string,
      params: { exitCode?: number; reason?: string } = {},
      options?: DaemonRequestOptions,
    ) =>
      this.request<{ exitCode: number; record: RunRecord }>(
        "POST",
        `/v1/runs/${encodeURIComponent(runId)}/cancel`,
        params,
        options,
      ),

    list: (
      params: {
        app?: string;
        status?: RunRecord["status"];
        since?: string;
        until?: string;
        limit?: number;
        before?: string;
      } = {},
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        items: Omit<
          RunRecord,
          "origin" | "appExitCode" | "error" | "retention"
        >[];
        nextBefore: string | null;
        shortNextBefore?: string | null;
        pinNames?: Record<string, string>;
      }>("POST", "/v1/runs/list", params, options),

    show: (runId: string, options?: DaemonRequestOptions) =>
      this.request<
        RunRecord & { logs?: { stdout: string | null; stderr: string | null } }
      >("GET", `/v1/runs/${encodeURIComponent(runId)}`, undefined, options),

    remove: (
      params: {
        ids?: string[];
        app?: string;
        status?: RunRecord["status"];
        since?: string;
        until?: string;
        dryRun?: boolean;
        deleteOutput?: boolean;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        ids?: string[];
        mountablePaths?: string[];
        removed?: string[];
        retentionClaimsReleased?: true;
        garbageCollectionGuaranteed?: false;
        unmountedPaths?: string[];
        skippedMountPaths?: Array<{
          path: string;
          reason: "missing" | "modified";
        }>;
      }>("POST", "/v1/runs/remove", params, options),
  };

  // ---- 4. /v1/host/* ----

  readonly host = {
    getConfig: ((
      key?: ConfigKey,
      options?: DaemonRequestOptions & { includeSecrets?: boolean },
    ) => {
      const qs = new URLSearchParams();
      if (key) qs.set("key", key);
      if (options?.includeSecrets === false) qs.set("includeSecrets", "false");
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return this.request(
        "GET",
        `/v1/host/config${suffix}`,
        undefined,
        options,
      );
    }) as {
      (
        key: ConfigKey,
        options?: DaemonRequestOptions & { includeSecrets?: boolean },
      ): Promise<ConfigItem>;
      (
        key?: undefined,
        options?: DaemonRequestOptions & { includeSecrets?: boolean },
      ): Promise<{
        items: ConfigItem[];
        saved?: Partial<Record<ConfigKey, ConfigValue>>;
        stateDir?: string;
      }>;
    },

    setConfig: (
      key: ConfigKey,
      value: ConfigValue,
      options?: DaemonRequestOptions & { fromString?: boolean },
    ) =>
      this.request<
        ConfigItem & {
          effectiveSource?: ConfigItem["source"];
          effectiveValue?: ConfigValue;
        }
      >(
        "PUT",
        `/v1/host/config/${encodeURIComponent(key)}`,
        {
          value,
          ...(options?.fromString !== undefined
            ? { fromString: options.fromString }
            : {}),
        },
        options,
      ),

    resetConfig: (key: ConfigKey, options?: DaemonRequestOptions) =>
      this.request<ConfigItem & { legacyReset?: boolean }>(
        "DELETE",
        `/v1/host/config/${encodeURIComponent(key)}`,
        undefined,
        options,
      ),

    syncSkills: (
      params: {
        swarm: string;
        names?: string[] | undefined;
        agents?: string[] | undefined;
        overrideExisting?: boolean | undefined;
        dryRun?: boolean | undefined;
        yes?: boolean | undefined;
        refresh?: boolean | undefined;
        quietPreview?: boolean | undefined;
        daemonSync?: boolean | undefined;
      },
      options?: DaemonRequestOptions,
    ) => this.request("POST", "/v1/host/skills/sync", params, options),
  };

  // ---- 5. /v1/sessions/* ----

  readonly sessions = {
    list: (
      params: {
        all?: boolean;
        includeArchived?: boolean;
        includeCrashed?: boolean;
        status?: SessionStatus;
        app?: string;
        since?: string;
        until?: string;
        limit?: number;
        before?: string;
      } = {},
      options?: DaemonRequestOptions,
    ) => {
      const qs = new URLSearchParams();
      if (params.all) qs.set("all", "true");
      if (params.includeArchived) qs.set("includeArchived", "true");
      if (params.includeCrashed === false) {
        qs.set("includeCrashed", "false");
      }
      if (params.status !== undefined) qs.set("status", params.status);
      if (params.app !== undefined) qs.set("app", params.app);
      if (params.since !== undefined) qs.set("since", params.since);
      if (params.until !== undefined) qs.set("until", params.until);
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      if (params.before !== undefined) qs.set("before", params.before);
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return this.request<{
        sessionStatusVersion: 2;
        sessions: Array<SessionSummary & Record<string, unknown>>;
        nextBefore: string | null;
      }>("GET", `/v1/sessions${suffix}`, undefined, options);
    },

    inspect: (sessionId: string, options?: DaemonRequestOptions) =>
      this.request<{
        session: SessionDetail & Partial<SessionNoteSnapshot>;
        tools: AppToolSpec[];
        views: AppViewSpec[];
        run?: RunRecord;
      }>(
        "GET",
        `/v1/sessions/${encodeURIComponent(sessionId)}`,
        undefined,
        options,
      ),

    noteGet: (sessionId: string, options?: DaemonRequestOptions) =>
      this.request<SessionNoteResponse>(
        "GET",
        `/v1/sessions/${encodeURIComponent(sessionId)}/note`,
        undefined,
        options,
      ),

    noteSet: (
      sessionId: string,
      params: { note: string | null; expectedNoteVersion: number },
      options?: DaemonRequestOptions,
    ) =>
      this.request<SetSessionNoteResult>(
        "PUT",
        `/v1/sessions/${encodeURIComponent(sessionId)}/note`,
        params,
        options,
      ),

    noteHistory: (
      sessionId: string,
      params: SessionNoteHistoryParams = {},
      options?: DaemonRequestOptions,
    ) => {
      const qs = new URLSearchParams();
      if (params.limit !== undefined) qs.set("limit", String(params.limit));
      if (params.order !== undefined) qs.set("order", params.order);
      if (params.beforeSeq !== undefined)
        qs.set("beforeSeq", String(params.beforeSeq));
      if (params.afterSeq !== undefined)
        qs.set("afterSeq", String(params.afterSeq));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return this.request<SessionNoteHistoryResponse>(
        "GET",
        `/v1/sessions/${encodeURIComponent(sessionId)}/note/history${suffix}`,
        undefined,
        options,
      );
    },

    open: (
      params: {
        target: string;
        swarm?: string;
        swarmExplicit?: boolean;
        app?: string;
        appLocalFallbackPath?: string;
        openBrowser?: boolean;
        refresh?: boolean;
        newSession?: boolean;
        raw?: boolean;
        log?: boolean;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        session: SessionSummary;
        tools: Array<{ name: string; description: string }>;
        views: AppViewSpec[];
        reused: boolean;
        browserHostPath: string | null;
      }>("POST", "/v1/sessions/open", params, options),

    exec: (
      params: {
        app: string;
        appLocalFallbackPath?: string;
        argv?: readonly string[];
        swarm?: string;
        swarmExplicit?: boolean;
        openBrowser?: boolean;
        refresh?: boolean;
        log?: boolean;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        session: SessionSummary;
        tools: Array<{ name: string; description: string }>;
        views: AppViewSpec[];
        reused: boolean;
        browserHostPath: string | null;
      }>("POST", "/v1/sessions/exec", params, options),

    wait: (sessionId: string, options?: DaemonRequestOptions) =>
      this.request<SessionWaitResult>(
        "GET",
        `/v1/sessions/${encodeURIComponent(sessionId)}/wait`,
        undefined,
        options,
      ),

    uiUrl: (sessionId: string, options?: DaemonRequestOptions) =>
      this.request<{ sessionId: string; path: string | null }>(
        "GET",
        `/v1/sessions/${encodeURIComponent(sessionId)}/ui-url`,
        undefined,
        options,
      ),

    register: (
      params: RegisterCliSessionParams,
      options?: DaemonRequestOptions,
    ) =>
      this.request<SessionSummary>(
        "POST",
        "/v1/sessions/register",
        params,
        options,
      ),

    heartbeat: (
      sessionId: string,
      params: HeartbeatCliSessionParams = {},
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        ok: true;
        status: SessionStatus;
        closeRequest: SessionCloseRequestSignal | null;
        cancelRequestId?: string | null;
      }>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
        params,
        options,
      ),

    unregister: (
      sessionId: string,
      params: UnregisterCliSessionParams = {},
      options?: DaemonRequestOptions,
    ) =>
      this.request<SessionSummary>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/unregister`,
        params,
        options,
      ),

    close: (
      sessionId: string,
      params: { save?: boolean; publishTarget?: string } = {},
      options?: DaemonRequestOptions,
    ) =>
      this.request<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/close`,
        params,
        options,
      ),

    kill: (sessionId: string, options?: DaemonRequestOptions) =>
      this.request<SessionKillResult>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/kill`,
        {},
        options,
      ),

    view: (
      sessionId: string,
      params: { viewUri?: string } = {},
      options?: DaemonRequestOptions,
    ) =>
      this.request<
        SessionViewResult & {
          browserHostPath: string | null;
          views: AppViewSpec[];
        }
      >(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/view`,
        params,
        options,
      ),

    call: (
      sessionId: string,
      params: { tool: string; arguments?: Record<string, unknown> },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        sessionId: string;
        tool: string;
        isError: boolean;
        content: unknown[];
        structuredContent?: Record<string, unknown>;
      }>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/call`,
        params,
        options,
      ),

    rm: (
      params: {
        ids?: string[];
        filters?: {
          app?: string;
          status?: SessionStatus;
          since?: string;
          until?: string;
        };
        deleteOutput?: boolean;
      },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        removedSessions: string[];
        removedRuns: string[];
        deletedOutputs: string[];
        failed: Array<{ id: string; error: string }>;
      }>("POST", "/v1/sessions/rm", params, options),

    setRetention: (
      sessionId: string,
      params: { reason: string; ttlSeconds?: number },
      options?: DaemonRequestOptions,
    ) =>
      this.request<{
        sessionId: string;
        retention: SessionBackgroundRetention;
        lifecycleTier: SessionLifecycleTier | null;
      }>(
        "PUT",
        `/v1/sessions/${encodeURIComponent(sessionId)}/retention`,
        params,
        options,
      ),

    releaseRetention: (sessionId: string, options?: DaemonRequestOptions) =>
      this.request<{
        sessionId: string;
        released: boolean;
        lifecycleTier: SessionLifecycleTier | null;
      }>(
        "DELETE",
        `/v1/sessions/${encodeURIComponent(sessionId)}/retention`,
        undefined,
        options,
      ),

    pressure: (
      params: { refresh?: boolean; bypassCache?: boolean } = {},
      options?: DaemonRequestOptions,
    ) => {
      const qs = new URLSearchParams();
      if (params.refresh) qs.set("refresh", "true");
      if (params.bypassCache) qs.set("bypassCache", "true");
      const suffix = qs.size ? `?${qs.toString()}` : "";
      return this.request<
        SessionPressureSnapshot & {
          managementSlotInUse: boolean;
          memory: SessionPressureMemorySummary;
          candidates: {
            quota: readonly ReclaimCandidateExplanation[];
            memory: readonly ReclaimCandidateExplanation[];
          };
        }
      >("GET", `/v1/sessions/pressure${suffix}`, undefined, options);
    },
  };

  setSessionRetention(
    sessionId: string,
    params: { reason: string; ttlSeconds?: number },
    options?: DaemonRequestOptions,
  ) {
    return this.sessions.setRetention(sessionId, params, options);
  }

  releaseSessionRetention(sessionId: string, options?: DaemonRequestOptions) {
    return this.sessions.releaseRetention(sessionId, options);
  }

  getSessionPressure(
    options?: DaemonRequestOptions & {
      refresh?: boolean;
      bypassCache?: boolean;
    },
  ) {
    const { refresh, bypassCache, ...reqOpts } = options ?? {};
    return this.sessions.pressure(
      {
        ...(refresh !== undefined ? { refresh } : {}),
        ...(bypassCache !== undefined ? { bypassCache } : {}),
      },
      reqOpts,
    );
  }

  // ---- 6. /v1/daemon/* ----

  readonly daemon = {
    status: (options?: DaemonRequestOptions) =>
      this.request<{
        running: true;
        pid: number;
        port: number;
        stateDir: string;
        startedAt: string;
        uptimeMs: number;
        activeSessions: number;
        totalSessions: number;
        swarmsCount: number;
        maxSessions?: number;
        activeSlots?: number;
        normalActiveSlots?: number;
        managementSlotInUse?: boolean;
        consoleReservedActive?: boolean;
        tierCounts?: SessionTierCounts;
        memoryPressure?: SessionPressureMemorySummary;
        recentReclaimsCount?: number;
        recentReclaims?: readonly ReclaimEventRecord[];
      }>("GET", "/v1/daemon/status", undefined, options),

    shutdown: async (
      options?: DaemonRequestOptions & { readonly force?: boolean },
    ): Promise<{ ok: true }> => {
      const body = options?.force === true ? { force: true } : {};
      const result = await this.request<{ ok: true }>(
        "POST",
        "/v1/daemon/shutdown",
        body,
        options,
      );
      this.invalidateEndpoint();
      return result;
    },
  };
}
