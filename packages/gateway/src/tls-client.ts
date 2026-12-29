import https from "node:https";
import { computeCertSha256, deriveGatewaySanDns } from "./directory.js";

export interface GatewayTlsIdentity {
  readonly keyPem: string;
  readonly certPem: string;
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
