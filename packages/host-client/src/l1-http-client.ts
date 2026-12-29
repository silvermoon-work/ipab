import type {
  ClientRequest,
  IncomingHttpHeaders,
  IncomingMessage,
} from "node:http";
import type { Readable } from "node:stream";
import type { OpenBytes } from "./host-api.js";
import {
  HostProtocolError,
  MAX_ERROR_RESPONSE_BYTES,
  parseHostFailureEnvelope,
  parseStrictJson,
} from "./host-failure.js";
import type {
  Cursor,
  DownloadCarOptions,
  DownloadCarResult,
  DownloadFileOptions,
  DownloadFileResult,
  Receipt,
} from "./host-types.js";
import {
  buildEventsQuery,
  buildTargetQuery,
  formatRangeHeader,
  L1IpcError,
  MAX_IPC_BODY_BYTES,
  MEDIA_TYPE_CAR_V1,
  MEDIA_TYPE_JSON,
  MEDIA_TYPE_OCTET_STREAM,
  MEDIA_TYPE_SSE,
} from "./l1-ipc-wire.js";

export interface L1HttpCallOptions {
  readonly signal?: AbortSignal;
}

export interface L1HttpRequestParams {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly signal?: AbortSignal;
}

export type L1HttpRequestFactory = (
  params: L1HttpRequestParams,
  onResponse?: (res: IncomingMessage) => void,
) => ClientRequest;

export interface L1HttpClientConfig {
  readonly contentPrefix?: "/v1/local/private/content";
  readonly createRequest: L1HttpRequestFactory;
  readonly defaultHostHeader?: string;
  readonly connectionHeader?: string;
  readonly maxBodyBytes?: number;
  readonly transportLabel?: string;
}

export interface OpenEventsHttpOptions {
  readonly topics: readonly string[] | string;
  readonly sessions: readonly string[] | string;
  readonly lastEventId?: Cursor;
  readonly signal?: AbortSignal;
}

export function headerStr(
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined {
  const val = headers[name];
  return typeof val === "string" ? val : undefined;
}

export function mediaTypeBase(contentType: string | undefined): string {
  return contentType ? contentType.split(";", 1)[0]!.trim().toLowerCase() : "";
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export function readBoundedResponse(
  res: IncomingMessage,
  maxBytes: number,
  tooLargeCode = "RESPONSE_TOO_LARGE",
  label = "L1 HTTP",
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finishResolve = (buf: Buffer) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    res.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy();
        finishReject(
          new L1IpcError(
            tooLargeCode,
            `${label} response exceeded maximum size.`,
            502,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => {
      finishResolve(Buffer.concat(chunks, total));
    });
    res.on("error", (err) => {
      finishReject(toError(err));
    });
    res.on("close", () => {
      if (!settled && !res.complete) {
        finishReject(
          new L1IpcError(
            "RESPONSE_TRUNCATED",
            `${label} response closed before completion.`,
            502,
          ),
        );
      }
    });
  });
}

export function throwErrorFromResponse(
  body: Buffer,
  statusCode: number,
  headers: IncomingHttpHeaders,
  label = "L1 IPC",
): never {
  let rawParsed: unknown;
  try {
    rawParsed = parseStrictJson(body, MAX_ERROR_RESPONSE_BYTES);
  } catch (err) {
    const reason = err instanceof HostProtocolError ? `: ${err.message}` : "";
    throw new L1IpcError(
      "BAD_GATEWAY",
      `${label} returned malformed error response (${String(statusCode)})${reason}.`,
      502,
    );
  }

  const apiErr = parseHostFailureEnvelope(body, statusCode, headers);
  if (apiErr) {
    throw apiErr;
  }

  const parsed =
    rawParsed !== null &&
    typeof rawParsed === "object" &&
    !Array.isArray(rawParsed)
      ? (rawParsed as Record<string, unknown>)
      : {};
  const errObj = parsed.error as Record<string, unknown> | undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "IPC_ERROR";
  const message =
    typeof errObj?.message === "string"
      ? errObj.message
      : `${label} request failed (${String(statusCode)})`;
  const details =
    typeof errObj?.details === "object"
      ? (errObj.details as Record<string, unknown>)
      : undefined;
  throw new L1IpcError(code, message, statusCode, details);
}

export async function readClientErrorResponse(
  res: IncomingMessage,
  statusCode: number,
  label = "L1 HTTP",
): Promise<Error> {
  try {
    const buf = await readBoundedResponse(
      res,
      MAX_ERROR_RESPONSE_BYTES,
      "ERROR_RESPONSE_TOO_LARGE",
      label,
    );
    throwErrorFromResponse(buf, statusCode, res.headers, label);
  } catch (err) {
    return toError(err);
  }
}

function createClientSettler<T>(
  resolve: (value: T) => void,
  reject: (err: Error) => void,
) {
  let settled = false;
  return {
    resolve(value: T) {
      if (settled) return;
      settled = true;
      resolve(value);
    },
    reject(err: Error) {
      if (settled) return;
      settled = true;
      reject(err);
    },
  };
}

/**
 * Shared HTTP/1.1 codec for local L1 IPC and remote Gateway mTLS clients.
 * Handles bounded JSON requests, streaming file/CAR uploads, file/CAR downloads,
 * and SSE event streams.
 */
export class L1HttpClient {
  private readonly createRequest: L1HttpRequestFactory;
  private readonly defaultHostHeader: string | undefined;
  private readonly connectionHeader: string | undefined;
  private readonly maxBodyBytes: number;
  private readonly label: string;
  private readonly contentPrefix: string;

  constructor(config: L1HttpClientConfig) {
    this.createRequest = config.createRequest;
    this.defaultHostHeader = config.defaultHostHeader;
    this.connectionHeader = config.connectionHeader;
    this.maxBodyBytes = config.maxBodyBytes ?? MAX_IPC_BODY_BYTES;
    this.label = config.transportLabel ?? "L1 IPC";
    this.contentPrefix = config.contentPrefix ?? "/v1/content";
  }

  private baseHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.defaultHostHeader !== undefined) {
      headers.Host = this.defaultHostHeader;
    }
    if (this.connectionHeader !== undefined) {
      headers.Connection = this.connectionHeader;
    }
    if (extra) {
      Object.assign(headers, extra);
    }
    return headers;
  }

  async requestJson<T>(
    method: "GET" | "POST",
    routePath: string,
    body?: unknown,
    options?: L1HttpCallOptions & {
      readonly onBeforeSend?: () => void;
    },
  ): Promise<T> {
    const payload =
      method === "POST"
        ? Buffer.from(JSON.stringify(body ?? {}), "utf8")
        : undefined;

    if (payload && payload.length > this.maxBodyBytes) {
      throw new L1IpcError(
        "PAYLOAD_TOO_LARGE",
        `Request body exceeded ${String(this.maxBodyBytes)} bytes.`,
        413,
      );
    }

    const response = await new Promise<{
      statusCode: number;
      headers: IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      const headers = this.baseHeaders(
        payload
          ? {
              "Content-Type": MEDIA_TYPE_JSON,
              "Content-Length": String(payload.length),
            }
          : undefined,
      );
      const req = this.createRequest(
        {
          method,
          path: routePath,
          headers,
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        (res) => {
          const status = res.statusCode ?? 500;
          const maxBytes =
            status >= 400 ? MAX_ERROR_RESPONSE_BYTES : this.maxBodyBytes;
          void readBoundedResponse(
            res,
            maxBytes,
            "RESPONSE_TOO_LARGE",
            this.label,
          ).then(
            (buf) => {
              resolve({
                statusCode: status,
                headers: res.headers,
                body: buf,
              });
            },
            (err: unknown) => {
              reject(toError(err));
            },
          );
        },
      );
      req.on("error", reject);
      options?.onBeforeSend?.();
      if (payload) req.write(payload);
      req.end();
    });

    if (response.statusCode >= 400) {
      throwErrorFromResponse(
        response.body,
        response.statusCode,
        response.headers,
        this.label,
      );
    }

    try {
      return JSON.parse(response.body.toString("utf8")) as T;
    } catch {
      throw new L1IpcError(
        "BAD_GATEWAY",
        `${this.label} returned malformed JSON response.`,
        502,
      );
    }
  }

  uploadStream(
    routePath: string,
    contentType: string,
    source: Readable | Buffer | Uint8Array,
    options?: L1HttpCallOptions,
  ): Promise<Receipt> {
    const isBytes = Buffer.isBuffer(source) || source instanceof Uint8Array;
    const headers = this.baseHeaders({
      "Content-Type": contentType,
      ...(isBytes
        ? { "Content-Length": String(source.byteLength) }
        : { "Transfer-Encoding": "chunked" }),
    });

    return new Promise<Receipt>((resolve, reject) => {
      let responseReceived = false;
      let writeError: Error | null = null;

      const req = this.createRequest({
        method: "POST",
        path: routePath,
        headers,
        ...(options?.signal ? { signal: options.signal } : {}),
      });

      const settler = createClientSettler(resolve, reject);

      const stopSource = () => {
        if (
          !isBytes &&
          typeof (source as { destroy?: unknown }).destroy === "function" &&
          !source.destroyed
        ) {
          source.destroy();
        }
      };

      const fail = (err: unknown) => {
        stopSource();
        settler.reject(toError(err));
      };

      req.on("error", (err) => {
        if (responseReceived) return;
        stopSource();
        writeError ??= toError(err);
        if (req.closed) {
          fail(writeError);
        }
      });

      req.once("close", () => {
        if (!responseReceived) {
          fail(
            writeError ??
              new Error(
                `${this.label} upload closed before receiving a response.`,
              ),
          );
        }
      });

      req.on("response", (res) => {
        responseReceived = true;
        stopSource();
        const status = res.statusCode!;
        if (status !== 200) {
          void readClientErrorResponse(res, status, this.label).then((err) => {
            if (!req.writableEnded && !req.destroyed) {
              req.destroy();
            }
            settler.reject(err);
          });
          return;
        }
        void readBoundedResponse(
          res,
          this.maxBodyBytes,
          "RESPONSE_TOO_LARGE",
          this.label,
        ).then(
          (buf) => {
            try {
              const parsed = JSON.parse(buf.toString("utf8")) as Receipt;
              settler.resolve(parsed);
            } catch (err) {
              settler.reject(toError(err));
            }
          },
          (err: unknown) => {
            fail(err);
          },
        );
      });

      if (isBytes) {
        req.end(source);
        return;
      }

      const readable = source;
      const onSourceError = (err: Error) => {
        if (responseReceived) return;
        req.destroy(err);
        fail(err);
      };
      readable.on("error", onSourceError);

      const isStopped = () =>
        responseReceived || writeError !== null || req.destroyed;
      void (async () => {
        try {
          for await (const chunk of readable) {
            if (isStopped()) {
              stopSource();
              return;
            }
            const buf =
              chunk instanceof Uint8Array
                ? chunk
                : Buffer.from(chunk as string);
            if (buf.byteLength === 0) continue;
            if (!req.write(buf)) {
              await new Promise<void>((resolveDrain) => {
                const done = () => {
                  req.off("drain", done);
                  req.off("close", done);
                  req.off("error", done);
                  req.off("response", done);
                  resolveDrain();
                };
                req.once("drain", done);
                req.once("close", done);
                req.once("error", done);
                req.once("response", done);
              });
            }
          }
          if (!isStopped()) {
            req.end();
          }
        } catch (err) {
          if (!isStopped()) {
            req.destroy();
            fail(err);
          }
        } finally {
          readable.off("error", onSourceError);
        }
      })();
    });
  }

  uploadFile(
    source: Readable | Buffer | Uint8Array,
    options?: L1HttpCallOptions,
  ): Promise<Receipt> {
    return this.uploadStream(
      `${this.contentPrefix}/file`,
      MEDIA_TYPE_OCTET_STREAM,
      source,
      options,
    );
  }

  uploadCar(
    source: Readable | Buffer | Uint8Array,
    options?: L1HttpCallOptions,
  ): Promise<Receipt> {
    return this.uploadStream(
      `${this.contentPrefix}/car`,
      MEDIA_TYPE_CAR_V1,
      source,
      options,
    );
  }

  downloadFile(options: DownloadFileOptions): Promise<DownloadFileResult> {
    const query = buildTargetQuery(options.target);
    const headers = this.baseHeaders(
      options.range !== undefined
        ? { Range: formatRangeHeader(options.range) }
        : undefined,
    );

    return new Promise<DownloadFileResult>((resolve, reject) => {
      const settler = createClientSettler(resolve, reject);
      const req = this.createRequest({
        method: "GET",
        path: `${this.contentPrefix}/file?${query}`,
        headers,
        ...(options.signal ? { signal: options.signal } : {}),
      });

      req.on("error", (err) => {
        settler.reject(err);
      });

      req.on("response", (res) => {
        const status = res.statusCode!;
        if (status !== 200 && status !== 206) {
          void readClientErrorResponse(res, status, this.label).then((err) => {
            settler.reject(err);
          });
          return;
        }

        const rootCid = headerStr(res.headers, "ipab-root-cid");
        const nodeCid = headerStr(res.headers, "ipab-node-cid");
        const etag = headerStr(res.headers, "etag");
        const acceptRanges = headerStr(res.headers, "accept-ranges");
        const clRaw = headerStr(res.headers, "content-length");
        const contentLength = clRaw !== undefined ? Number(clRaw) : NaN;
        const contentRange = headerStr(res.headers, "content-range") ?? null;

        if (
          !rootCid ||
          !nodeCid ||
          !etag ||
          !acceptRanges ||
          !Number.isSafeInteger(contentLength) ||
          mediaTypeBase(headerStr(res.headers, "content-type")) !==
            MEDIA_TYPE_OCTET_STREAM
        ) {
          res.destroy();
          settler.reject(
            new L1IpcError(
              "BAD_GATEWAY",
              "Missing or inconsistent file download headers.",
              502,
            ),
          );
          return;
        }

        settler.resolve({
          status,
          rootCid,
          nodeCid,
          etag,
          acceptRanges,
          contentLength,
          contentRange,
          stream: res,
        });
      });

      req.end();
    });
  }

  downloadCar(options: DownloadCarOptions): Promise<DownloadCarResult> {
    const query = buildTargetQuery(options.target);
    return new Promise<DownloadCarResult>((resolve, reject) => {
      const settler = createClientSettler(resolve, reject);
      const req = this.createRequest({
        method: "GET",
        path: `${this.contentPrefix}/car?${query}`,
        headers: this.baseHeaders(),
        ...(options.signal ? { signal: options.signal } : {}),
      });

      req.on("error", (err) => {
        settler.reject(err);
      });

      req.on("response", (res) => {
        const status = res.statusCode!;
        if (status !== 200) {
          void readClientErrorResponse(res, status, this.label).then((err) => {
            settler.reject(err);
          });
          return;
        }

        const rootCid = headerStr(res.headers, "ipab-root-cid");
        const nodeCid = headerStr(res.headers, "ipab-node-cid");
        const ct = headerStr(res.headers, "content-type") ?? "";
        if (
          !rootCid ||
          !nodeCid ||
          !/^application\/vnd\.ipld\.car\s*;\s*version=1$/i.test(ct.trim())
        ) {
          res.destroy();
          settler.reject(
            new L1IpcError(
              "BAD_GATEWAY",
              "Missing required CAR download headers.",
              502,
            ),
          );
          return;
        }

        settler.resolve({
          rootCid,
          nodeCid,
          stream: res,
        });
      });

      req.end();
    });
  }

  openEvents(options: OpenEventsHttpOptions): Promise<OpenBytes> {
    const query =
      typeof options.topics === "string" || typeof options.sessions === "string"
        ? `topics=${typeof options.topics === "string" ? options.topics : options.topics.join(",")}&sessions=${typeof options.sessions === "string" ? options.sessions : options.sessions.join(",")}`
        : buildEventsQuery(options.topics, options.sessions);

    const headers = this.baseHeaders({
      Accept: MEDIA_TYPE_SSE,
      ...(options.lastEventId !== undefined
        ? { "Last-Event-ID": options.lastEventId }
        : {}),
    });

    if (options.signal?.aborted) {
      return Promise.reject(
        new L1IpcError("ABORTED", "Event subscription aborted.", 499),
      );
    }

    return new Promise<OpenBytes>((resolve, reject) => {
      const settler = createClientSettler(resolve, reject);
      const req = this.createRequest({
        method: "GET",
        path: `/v1/events?${query}`,
        headers,
      });

      const onAbortBeforeResponse = () => {
        req.destroy();
        settler.reject(
          new L1IpcError("ABORTED", "Event subscription aborted.", 499),
        );
      };
      options.signal?.addEventListener("abort", onAbortBeforeResponse, {
        once: true,
      });

      req.on("error", (err) => {
        options.signal?.removeEventListener("abort", onAbortBeforeResponse);
        settler.reject(err);
      });

      req.on("response", (res) => {
        const status = res.statusCode!;
        if (status !== 200) {
          void readClientErrorResponse(res, status, this.label).then((err) => {
            options.signal?.removeEventListener("abort", onAbortBeforeResponse);
            settler.reject(err);
          });
          return;
        }

        if (
          mediaTypeBase(headerStr(res.headers, "content-type")) !==
          MEDIA_TYPE_SSE
        ) {
          res.destroy();
          req.destroy();
          options.signal?.removeEventListener("abort", onAbortBeforeResponse);
          settler.reject(
            new L1IpcError(
              "BAD_GATEWAY",
              `${this.label} event stream returned unexpected media type.`,
              502,
            ),
          );
          return;
        }

        options.signal?.removeEventListener("abort", onAbortBeforeResponse);

        let cancelled = false;
        const cancel = () => {
          if (cancelled) return;
          cancelled = true;
          options.signal?.removeEventListener("abort", cancel);
          res.destroy();
          req.destroy();
        };
        const cleanupSignal = () => {
          options.signal?.removeEventListener("abort", cancel);
        };
        res.once("end", cleanupSignal);
        res.once("close", cleanupSignal);
        res.once("error", cleanupSignal);
        options.signal?.addEventListener("abort", cancel, { once: true });

        settler.resolve({
          bytes: res,
          cancel,
        });
      });

      req.end();
    });
  }
}
