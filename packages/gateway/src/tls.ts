import type { ServerOptions } from "node:https";
import type { SecureContextOptions, TLSSocket } from "node:tls";
import { computeCertSha256, type DirectoryMemberEntry } from "./directory.js";

import type { GatewayTlsIdentity } from "./tls-client.js";
export type { GatewayTlsIdentity } from "./tls-client.js";
export { createGatewayClientAgent } from "./tls-client.js";

/**
 * Build strict TLS 1.3 mTLS server options:
 * - TLS 1.3 only, ALPN http/1.1 only
 * - Client certificate mandatory (`requestCert: true`, `rejectUnauthorized: true`)
 * - Trust store contains ONLY the leaf PEMs of currently authorized (`L0 ∩ Directory`) members
 * - Session resumption disabled (`sessionTimeout: 0`, no session cache)
 */
export function buildGatewayServerSecureContext(
  identity: GatewayTlsIdentity,
  authorizedLeafPems: readonly string[],
): SecureContextOptions {
  return {
    key: identity.keyPem,
    cert: identity.certPem,
    // When no peers are authorized, pass a dummy impossible CA? No — pass [] so OpenSSL rejects all clients!
    ca: [...authorizedLeafPems],
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    sessionTimeout: 0,
  };
}

export function buildGatewayServerTlsOptions(
  identity: GatewayTlsIdentity,
  authorizedLeafPems: readonly string[],
): ServerOptions {
  return {
    ...buildGatewayServerSecureContext(identity, authorizedLeafPems),
    ALPNProtocols: ["http/1.1"],
    requestCert: true,
    rejectUnauthorized: true,
  };
}

/**
 * Authenticate an incoming TLS socket against the live authorized member map (`L0 ∩ Directory`).
 * Requires exact SHA-256 match of the presented leaf DER bytes and ALPN === "http/1.1" (when negotiated).
 */
export function authenticatePeerSocket(
  socket: TLSSocket,
  authorizedByCertSha256: ReadonlyMap<string, DirectoryMemberEntry>,
): DirectoryMemberEntry | null {
  if (!socket.authorized) {
    return null;
  }
  const protocol = socket.getProtocol();
  if (protocol !== "TLSv1.3") {
    return null;
  }
  const alpn = socket.alpnProtocol;
  if (alpn && alpn !== "http/1.1") {
    return null;
  }
  const peer = socket.getPeerCertificate(false);
  if (!Buffer.isBuffer(peer.raw) || peer.raw.byteLength === 0) {
    return null;
  }
  const sha256 = computeCertSha256(peer.raw);
  return authorizedByCertSha256.get(sha256) ?? null;
}
