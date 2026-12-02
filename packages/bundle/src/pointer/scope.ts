import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { create as digest } from "multiformats/hashes/digest";
import {
  canonicalService,
  isCanonicalPublicKey,
  ServiceError,
} from "./protocol.js";
import { scopeRequest } from "./scope-transport.js";
export {
  boundedText,
  MAX_WIRE_BYTES,
  ScopeApiError,
} from "./scope-transport.js";
import {
  fromBase64Url,
  importPrivateKeyPkcs8,
  importPublicKeyRaw,
  randomBytes,
  sha256Hex,
  sha256,
  signEd25519,
  toBase64Url,
  utf8,
  verifyEd25519,
} from "./crypto.js";

export const MAX_VALUE_BYTES = 64 * 1024;
export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export interface Variable {
  value: Json;
  cid: string;
  update?: VariableUpdate;
}
export interface VariableUpdate {
  v: 1;
  scopeId: string;
  variableId: string;
  cid: string;
  subject: string;
  updatedAt: string;
}
export const VARIABLE_UPDATE_HEADER = "x-ipab-update";
export function parseVariableUpdate(
  input: unknown,
  binding: Pick<VariableUpdate, "scopeId" | "variableId" | "cid">,
): VariableUpdate {
  const data = input as Partial<VariableUpdate> | null;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    Object.keys(data).sort().join() !==
      "cid,scopeId,subject,updatedAt,v,variableId" ||
    data.v !== 1 ||
    data.scopeId !== binding.scopeId ||
    data.variableId !== binding.variableId ||
    data.cid !== binding.cid ||
    !isCanonicalPublicKey(data.subject) ||
    typeof data.updatedAt !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(data.updatedAt) ||
    !Number.isFinite(Date.parse(data.updatedAt)) ||
    new Date(data.updatedAt).toISOString() !== data.updatedAt
  )
    throw new ServiceError(
      502,
      "invalid_response",
      "Invalid Variable update metadata or value/resource binding",
    );
  return data as VariableUpdate;
}
export interface ScopeCertificate {
  body: {
    v: 1;
    service: string;
    scopeId: string;
    subject: string;
    write: string[];
  };
  sig: string;
}
export interface ScopeWriteReceipt {
  body: {
    v: 1;
    service: string;
    scopeId: string;
    variableId: string;
    subject: string;
    valueCid: string;
    issuer: string;
    issuedAt: number;
    expiresAt: number;
  };
  sig: string;
  certificate?: ScopeCertificate;
}
export const WRITE_RECEIPT_HEADER = "x-ipab-write-receipt";
export const MAX_WRITE_RECEIPT_TTL_SECONDS = 600;
export interface ScopeProof {
  service: string;
  scopeId: string;
  variableId: string;
  method: string;
  path: string;
  bodySha256: string;
  ifMatch: string;
  idempotencyKey: string;
  timestamp: number;
  nonce: string;
  subject: string;
}
export const uniqueId = (): string => toBase64Url(randomBytes(32));
export const RESOURCE_ID_PATTERN = /^[a-f0-9]{16}$/;
export const uniqueResourceId = (): string =>
  Array.from(randomBytes(8), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
export function scopeSigningMessage(proof: ScopeProof): string {
  return JSON.stringify([
    "IPAB-SCOPE/1",
    proof.service,
    proof.scopeId,
    proof.variableId,
    proof.method.toUpperCase(),
    proof.path,
    proof.bodySha256,
    proof.ifMatch,
    proof.idempotencyKey,
    proof.timestamp,
    proof.nonce,
    proof.subject,
  ]);
}
export function scopeCertificateMessage(
  body: ScopeCertificate["body"],
): string {
  return JSON.stringify([
    "IPAB-SCOPE-CERT/1",
    body.service,
    body.scopeId,
    body.subject,
    body.write,
  ]);
}
export async function issueScopeCertificate(
  body: ScopeCertificate["body"],
  key: CryptoKey,
): Promise<ScopeCertificate> {
  return { body, sig: await signEd25519(key, scopeCertificateMessage(body)) };
}
export async function verifyScopeCertificate(
  certificate: unknown,
  owner: string,
  service: string,
  scopeId: string,
  variableId: string,
  subject: string,
): Promise<void> {
  const cert = parseScopeCertificate(certificate);
  const b = cert.body;
  if (
    b.service !== service ||
    b.scopeId !== scopeId ||
    b.subject !== subject ||
    !b.write.includes(variableId) ||
    !(await verifyEd25519(
      await importPublicKeyRaw(owner),
      cert.sig,
      scopeCertificateMessage(b),
    ))
  )
    throw new ServiceError(
      403,
      "cert_invalid",
      "invalid exact-ID owner certificate",
    );
}
export function parseScopeCertificate(certificate: unknown): ScopeCertificate {
  const invalid = () =>
    new ServiceError(403, "cert_invalid", "invalid exact-ID owner certificate");
  if (
    !certificate ||
    typeof certificate !== "object" ||
    Array.isArray(certificate)
  )
    throw invalid();
  const cert = certificate as Record<string, unknown>;
  if (!cert.body || typeof cert.body !== "object" || Array.isArray(cert.body))
    throw invalid();
  const b = cert.body as Record<string, unknown>;
  if (
    Object.keys(cert).sort().join() !== "body,sig" ||
    Object.keys(b).sort().join() !== "scopeId,service,subject,v,write" ||
    b.v !== 1 ||
    typeof b.service !== "string" ||
    typeof b.scopeId !== "string" ||
    !RESOURCE_ID_PATTERN.test(b.scopeId) ||
    !isCanonicalPublicKey(b.subject) ||
    !Array.isArray(b.write) ||
    b.write.length < 1 ||
    b.write.length > 32 ||
    typeof cert.sig !== "string" ||
    !/^[A-Za-z0-9_-]{86}$/.test(cert.sig)
  )
    throw invalid();
  const write: string[] = [];
  for (const id of b.write) {
    if (
      typeof id !== "string" ||
      !RESOURCE_ID_PATTERN.test(id) ||
      write.includes(id)
    )
      throw invalid();
    write.push(id);
  }
  return {
    body: {
      v: 1,
      service: b.service,
      scopeId: b.scopeId,
      subject: b.subject,
      write,
    },
    sig: cert.sig,
  };
}
export function scopeWriteReceiptMessage(
  body: ScopeWriteReceipt["body"],
): string {
  return JSON.stringify([
    "IPAB-SCOPE-RECEIPT/1",
    body.service,
    body.scopeId,
    body.variableId,
    body.subject,
    body.valueCid,
    body.issuer,
    body.issuedAt,
    body.expiresAt,
  ]);
}
export async function issueScopeWriteReceipt(
  body: ScopeWriteReceipt["body"],
  key: CryptoKey,
  certificate?: ScopeCertificate,
): Promise<ScopeWriteReceipt> {
  return {
    body,
    sig: await signEd25519(key, scopeWriteReceiptMessage(body)),
    ...(certificate ? { certificate } : {}),
  };
}
export function parseScopeWriteReceipt(receipt: unknown): ScopeWriteReceipt {
  const invalid = () =>
    new ServiceError(
      403,
      "receipt_invalid",
      "invalid Pivot scope write receipt",
    );
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt))
    throw invalid();
  const data = receipt as Record<string, unknown>;
  const keys = Object.keys(data).sort().join();
  if (keys !== "body,sig" && keys !== "body,certificate,sig") throw invalid();
  if (!data.body || typeof data.body !== "object" || Array.isArray(data.body))
    throw invalid();
  const b = data.body as Record<string, unknown>;
  if (
    Object.keys(b).sort().join() !==
      "expiresAt,issuedAt,issuer,scopeId,service,subject,v,valueCid,variableId" ||
    b.v !== 1 ||
    typeof b.service !== "string" ||
    typeof b.scopeId !== "string" ||
    !RESOURCE_ID_PATTERN.test(b.scopeId) ||
    typeof b.variableId !== "string" ||
    !RESOURCE_ID_PATTERN.test(b.variableId) ||
    !isCanonicalPublicKey(b.subject) ||
    !isCanonicalPublicKey(b.issuer) ||
    typeof b.valueCid !== "string" ||
    b.valueCid.length === 0 ||
    b.valueCid.length > 128 ||
    typeof b.issuedAt !== "number" ||
    !Number.isSafeInteger(b.issuedAt) ||
    b.issuedAt < 0 ||
    typeof b.expiresAt !== "number" ||
    !Number.isSafeInteger(b.expiresAt) ||
    b.expiresAt <= b.issuedAt ||
    b.expiresAt - b.issuedAt > MAX_WRITE_RECEIPT_TTL_SECONDS ||
    typeof data.sig !== "string" ||
    !/^[A-Za-z0-9_-]{86}$/.test(data.sig)
  )
    throw invalid();
  try {
    if (CID.parse(b.valueCid).toV1().toString() !== b.valueCid) throw invalid();
  } catch {
    throw invalid();
  }
  const certificate =
    data.certificate === undefined
      ? undefined
      : parseScopeCertificate(data.certificate);
  return {
    body: {
      v: 1,
      service: b.service,
      scopeId: b.scopeId,
      variableId: b.variableId,
      subject: b.subject,
      valueCid: b.valueCid,
      issuer: b.issuer,
      issuedAt: b.issuedAt,
      expiresAt: b.expiresAt,
    },
    sig: data.sig,
    ...(certificate ? { certificate } : {}),
  };
}
export function decodeScopeWriteReceipt(encoded: string): ScopeWriteReceipt {
  if (!encoded || encoded.length > 8192)
    throw new ServiceError(
      403,
      "receipt_invalid",
      "invalid Pivot scope write receipt",
    );
  try {
    return parseScopeWriteReceipt(
      JSON.parse(new TextDecoder().decode(fromBase64Url(encoded))),
    );
  } catch (cause) {
    if (cause instanceof ServiceError) throw cause;
    throw new ServiceError(
      403,
      "receipt_invalid",
      "invalid Pivot scope write receipt",
    );
  }
}
export async function verifyScopeWriteReceipt(
  receipt: unknown,
  owner: string,
  service: string,
  scopeId: string,
  variableId: string,
  subject: string,
  expectedValueCid: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<void> {
  const parsed = parseScopeWriteReceipt(receipt);
  const b = parsed.body;
  if (
    b.service !== service ||
    b.scopeId !== scopeId ||
    b.variableId !== variableId ||
    b.subject !== subject ||
    b.valueCid !== expectedValueCid ||
    nowSec > b.expiresAt ||
    b.issuedAt > nowSec + 60
  )
    throw new ServiceError(
      403,
      "receipt_invalid",
      "invalid or expired Pivot scope write receipt",
    );
  if (b.issuer !== owner) {
    if (!parsed.certificate)
      throw new ServiceError(
        403,
        "receipt_invalid",
        "Pivot write receipt requires an Owner-signed Pivot certificate",
      );
    await verifyScopeCertificate(
      parsed.certificate,
      owner,
      service,
      scopeId,
      variableId,
      b.issuer,
    );
  }
  if (
    !(await verifyEd25519(
      await importPublicKeyRaw(b.issuer),
      parsed.sig,
      scopeWriteReceiptMessage(b),
    ))
  )
    throw new ServiceError(
      403,
      "receipt_invalid",
      "invalid Pivot scope write receipt signature",
    );
}
export async function valueCid(value: unknown): Promise<string> {
  let entries = 0;
  const visit = (v: unknown, depth: number): void => {
    if (++entries > 8192 || depth > 32)
      throw new Error("JSON complexity limit exceeded");
    if (v === null || typeof v === "boolean") return;
    if (typeof v === "number") {
      if (
        !Number.isFinite(v) ||
        (Number.isInteger(v) && !Number.isSafeInteger(v))
      )
        throw new Error("JSON numbers must be finite; integers must be safe");
      return;
    }
    if (typeof v === "string") {
      for (let i = 0; i < v.length; i++) {
        const c = v.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = v.charCodeAt(++i);
          if (!(next >= 0xdc00 && next <= 0xdfff))
            throw new Error("unpaired surrogate");
        } else if (c >= 0xdc00 && c <= 0xdfff)
          throw new Error("unpaired surrogate");
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
      return;
    }
    if (
      !v ||
      typeof v !== "object" ||
      Object.getPrototypeOf(v) !== Object.prototype
    )
      throw new Error("value must be JSON-compatible");
    for (const [key, item] of Object.entries(v)) {
      visit(key, depth + 1);
      visit(item, depth + 1);
    }
  };
  try {
    visit(value, 0);
    const bytes = dagCbor.encode(value);
    if (
      bytes.length > MAX_VALUE_BYTES ||
      utf8(JSON.stringify(value)).length > MAX_VALUE_BYTES
    )
      throw new Error(
        "value exceeds 64 KiB canonical DAG-CBOR or compact JSON",
      );
    return CID.createV1(
      dagCbor.code,
      digest(0x12, await sha256(bytes)),
    ).toString();
  } catch (cause) {
    throw new ServiceError(
      400,
      "invalid_value",
      cause instanceof Error ? cause.message : "invalid JSON value",
    );
  }
}
export interface ScopeSigner {
  publicKey: string;
  privateKey: string;
  certificate?: ScopeCertificate;
}
export class ScopeClient {
  readonly service: string;
  constructor(
    readonly options: {
      service: string;
      signer?: ScopeSigner;
      apiKey?: string;
      fetch?: typeof fetch;
      now?: () => number;
      nonce?: () => string;
    },
  ) {
    this.service = canonicalService(options.service);
  }
  async send<T>(
    method: string,
    scopeId = "",
    variableId = "",
    value?: unknown,
    options: {
      action?: "freeze";
      ifCid?: string;
      idempotencyKey?: string;
      receipt?: ScopeWriteReceipt;
      signal?: AbortSignal;
      decode?: (value: unknown, response: Response) => Promise<T>;
    } = {},
  ): Promise<T> {
    for (const id of [scopeId, variableId])
      if (id && !RESOURCE_ID_PATTERN.test(id))
        throw new Error("invalid Unique ID");
    const path = scopeId
      ? `/v1/${scopeId}${variableId ? `/${variableId}` : ""}${options.action ? `/${options.action}` : ""}`
      : "/v1/scopes";
    const body = value === undefined ? "" : JSON.stringify(value);
    const headers = new Headers({ accept: "application/json" });
    if (body) headers.set("content-type", "application/json");
    if (method !== "GET") {
      const signer = this.options.signer;
      if (!signer) throw new Error("write requires signer");
      const proof: ScopeProof = {
        service: this.service,
        scopeId,
        variableId,
        path,
        method,
        bodySha256: await sha256Hex(body),
        ifMatch: options.ifCid ? `"${options.ifCid}"` : "",
        idempotencyKey: options.idempotencyKey ?? "",
        timestamp: this.options.now?.() ?? Math.floor(Date.now() / 1000),
        nonce: this.options.nonce?.() ?? toBase64Url(randomBytes(24)),
        subject: signer.publicKey,
      };
      headers.set(
        "authorization",
        `Ed25519 ${await signEd25519(await importPrivateKeyPkcs8(signer.privateKey), scopeSigningMessage(proof))}`,
      );
      headers.set("x-ipab-subject", proof.subject);
      headers.set("x-ipab-timestamp", String(proof.timestamp));
      headers.set("x-ipab-nonce", proof.nonce);
      if (proof.ifMatch) headers.set("if-match", proof.ifMatch);
      if (proof.idempotencyKey)
        headers.set("idempotency-key", proof.idempotencyKey);
      if (signer.certificate)
        headers.set(
          "x-ipab-certificate",
          toBase64Url(utf8(JSON.stringify(signer.certificate))),
        );
      if (options.receipt)
        headers.set(
          WRITE_RECEIPT_HEADER,
          toBase64Url(utf8(JSON.stringify(options.receipt))),
        );
      if (!scopeId && this.options.apiKey)
        headers.set("x-api-key", this.options.apiKey);
    }
    return scopeRequest<T>(
      this.service,
      path,
      {
        method,
        headers,
        redirect: "error",
        cache: "no-store",
        ...(body ? { body } : {}),
      },
      this.options.fetch ?? fetch,
      options.signal,
      options.decode,
    );
  }
  createScope(key: string): Promise<{ id: string; owner: string }> {
    return this.send(
      "POST",
      "",
      "",
      { owner: this.options.signer?.publicKey },
      { idempotencyKey: key },
    );
  }
  async create(
    scope: string,
    value: unknown,
    key: string,
  ): Promise<Variable & { id: string }> {
    await valueCid(value);
    return this.send(
      "POST",
      scope,
      "",
      { value },
      {
        idempotencyKey: key,
        decode: async (value, response) => {
          const location = response.headers.get("location");
          const match = new RegExp(`^/v1/${scope}/([a-f0-9]{16})$`).exec(
            location ?? "",
          );
          if (!match)
            throw new ServiceError(
              502,
              "invalid_response",
              "Variable allocation requires its Location header",
            );
          return {
            ...(await this.variable(value, response, scope, match[1]!)),
            id: match[1]!,
          };
        },
      },
    );
  }
  read(
    scope: string,
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<Variable> {
    return this.send("GET", scope, id, undefined, {
      ...options,
      decode: (value, response) => this.variable(value, response, scope, id),
    });
  }
  async write(
    scope: string,
    id: string,
    value: unknown,
    cid: string,
    key: string,
    options: { signal?: AbortSignal; receipt?: ScopeWriteReceipt } = {},
  ): Promise<Variable> {
    await valueCid(value);
    return this.send(
      "PUT",
      scope,
      id,
      { value },
      {
        ifCid: cid,
        idempotencyKey: key,
        ...(options.receipt ? { receipt: options.receipt } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        decode: (value, response) => this.variable(value, response, scope, id),
      },
    );
  }
  freeze(scope: string, id: string, key: string): Promise<Variable> {
    return this.send("POST", scope, id, undefined, {
      action: "freeze",
      idempotencyKey: key,
      decode: (value, response) => this.variable(value, response, scope, id),
    });
  }
  delete(scope: string, id: string, key: string): Promise<void> {
    return this.send("DELETE", scope, id, undefined, {
      idempotencyKey: key,
      decode: (_value, response) => {
        if (response.status !== 204)
          throw new ServiceError(
            502,
            "invalid_response",
            "Variable deletion requires HTTP 204",
          );
        return Promise.resolve();
      },
    });
  }
  private async variable(
    value: unknown,
    response: Response,
    scopeId: string,
    variableId: string,
  ): Promise<Variable> {
    const cid = await valueCid(value);
    if (response.headers.get("etag") !== `"${cid}"`)
      throw new ServiceError(
        502,
        "invalid_response",
        "Variable ETag is missing or does not match its value",
      );
    const encoded = response.headers.get(VARIABLE_UPDATE_HEADER);
    if (encoded === null) return { value: value as Json, cid };
    let update: unknown;
    try {
      if (encoded.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(encoded))
        throw new Error("invalid encoding");
      const bytes = fromBase64Url(encoded);
      if (toBase64Url(bytes) !== encoded) throw new Error("invalid encoding");
      update = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      ) as unknown;
    } catch {
      throw new ServiceError(
        502,
        "invalid_response",
        "Invalid Variable update header",
      );
    }
    return {
      value: value as Json,
      cid,
      update: parseVariableUpdate(update, { scopeId, variableId, cid }),
    };
  }
}
export function decodeScopeCertificate(encoded: string): ScopeCertificate {
  if (encoded.length > 8192)
    throw new ServiceError(413, "too_large", "certificate too large");
  return parseScopeCertificate(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(encoded)),
    ) as unknown,
  );
}
