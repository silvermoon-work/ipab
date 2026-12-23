import https, { type ServerOptions } from "node:https";
import type { SecureContextOptions, TLSSocket } from "node:tls";
import {
  computeCertSha256,
  deriveGatewaySanDns,
  type DirectoryMemberEntry,
} from "./directory.js";

export interface GatewayTlsIdentity {
  readonly keyPem: string;
  readonly certPem: string;
}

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
 * Build strict TLS 1.3 mTLS client Agent pinned to ONE target leaf certificate.
 */
export function createGatewayClientAgent(options: {
  readonly clientIdentity: GatewayTlsIdentity;
  readonly targetDeviceId: string;
  readonly targetLeafPem: string;
  readonly targetLeafSha256: string;
}): https.Agent {
  const expectedSan = deriveGatewaySanDns(options.targetDeviceId);
  return new https.Agent({
    key: options.clientIdentity.keyPem,
    cert: options.clientIdentity.certPem,
    ca: [options.targetLeafPem],
    servername: expectedSan,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ALPNProtocols: ["http/1.1"],
    rejectUnauthorized: true,
    maxCachedSessions: 0,
    keepAlive: true,
    checkServerIdentity: (_host, cert) => {
      const raw = cert.raw as Buffer | undefined;
      if (!raw || computeCertSha256(raw) !== options.targetLeafSha256) {
        return new Error(
          `Server leaf certificate fingerprint mismatch for target device "${options.targetDeviceId}".`,
        );
      }
      const sanEntries = (cert.subjectaltname ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!sanEntries.includes(`DNS:${expectedSan}`)) {
        return new Error(
          `Server certificate SAN does not match expected ${expectedSan}.`,
        );
      }
      return undefined;
    },
  });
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
