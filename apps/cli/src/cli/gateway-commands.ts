import { readFile } from "node:fs/promises";
import { HostError, syntax } from "@ipab/host-client";
import {
  loadGatewayClient,
  loadGatewayIdentity,
} from "../gateway-entrypoints.js";
import type { CliCommandContext } from "./context.js";

function optString(
  options: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const v = options[key];
  return typeof v === "string" ? v : undefined;
}

function requiredOptString(
  options: Record<string, string | boolean>,
  key: string,
): string {
  const v = optString(options, key);
  if (!v || !v.trim()) {
    syntax(`Option --${key} is required.`);
  }
  return v;
}

function readDerOrPemCert(raw: Buffer): Buffer {
  const text = raw.toString("utf8");
  if (text.includes("-----BEGIN CERTIFICATE-----")) {
    const match =
      /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(
        text,
      );
    if (!match?.[1]) {
      throw new HostError(
        "Certificate file contains invalid PEM framing.",
        1,
        "REMOTE_CERT_INVALID",
      );
    }
    return Buffer.from(match[1].replace(/\s+/g, ""), "base64");
  }
  return raw;
}

export async function runGatewayCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const { parsed, env, emit, first, second, withWorkbench } = ctx;

  if (parsed.path === "gateway status") {
    const status = await withWorkbench((client) => client.hostStatus());
    const gw = status.gateway;
    const lines = [
      `Gateway State: ${gw.state}`,
      `  Enabled:   ${String(gw.enabled)}`,
      `  Listening: ${String(gw.listening)}`,
      ...(gw.endpoint ? [`  Endpoint:  ${gw.endpoint}`] : []),
      ...(gw.reason ? [`  Reason:    ${gw.reason}`] : []),
    ];
    emit(gw, lines.join("\n"));
    return 0;
  }

  if (parsed.path === "gateway identity init") {
    const alias = first!;
    const deviceId = requiredOptString(parsed.options, "device-id");
    const credentialsDir = optString(parsed.options, "credentials-dir");
    const opensslBin = optString(parsed.options, "openssl");

    const { initGatewayIdentity } = await loadGatewayIdentity();
    const summary = await initGatewayIdentity({
      alias,
      deviceId,
      env,
      ...(credentialsDir !== undefined ? { credentialsDir } : {}),
      ...(opensslBin !== undefined ? { opensslBin } : {}),
    });
    emit(
      summary,
      [
        `Initialized Gateway identity "${summary.alias}" (${summary.version})`,
        `  Device ID:   ${summary.deviceId}`,
        `  SAN DNS:     ${summary.sanDns}`,
        `  Cert SHA256: ${summary.certSha256}`,
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.path === "gateway identity import") {
    const alias = first!;
    const deviceId = requiredOptString(parsed.options, "device-id");
    const certPath = requiredOptString(parsed.options, "cert");
    const keyPath = requiredOptString(parsed.options, "key");
    const directoryPath = optString(parsed.options, "directory");
    const directoryKeyPath = optString(parsed.options, "directory-key");
    const expectedRoot = optString(parsed.options, "root");
    const rootKeyPath = optString(parsed.options, "root-key");
    const localProjectionPath = optString(parsed.options, "local-projection");
    const expectedDirFp = optString(
      parsed.options,
      "directory-key-fingerprint",
    );
    const credentialsDir = optString(parsed.options, "credentials-dir");

    const {
      importGatewayIdentity,
      sanitizeEd25519PublicJwk,
      validateLocalVerifiedProjection,
    } = await loadGatewayIdentity();
    const [certRaw, keyPem] = await Promise.all([
      readFile(certPath),
      readFile(keyPath, "utf8"),
    ]);
    const leafDer = readDerOrPemCert(certRaw);
    const directoryJson = directoryPath
      ? await readFile(directoryPath)
      : undefined;
    const directoryPublicKeyPem = directoryKeyPath
      ? await readFile(directoryKeyPath, "utf8")
      : undefined;
    const rootPublicJwk = rootKeyPath
      ? sanitizeEd25519PublicJwk(
          JSON.parse(await readFile(rootKeyPath, "utf8")),
        )
      : undefined;
    const localVerifiedProjection = localProjectionPath
      ? validateLocalVerifiedProjection(
          JSON.parse(await readFile(localProjectionPath, "utf8")),
        )
      : undefined;

    const summary = await importGatewayIdentity({
      alias,
      deviceId,
      keyPem,
      leafDer,
      env,
      ...(directoryJson !== undefined ? { directoryJson } : {}),
      ...(directoryPublicKeyPem !== undefined ? { directoryPublicKeyPem } : {}),
      ...(expectedRoot !== undefined ? { expectedRoot } : {}),
      ...(rootPublicJwk !== undefined ? { rootPublicJwk } : {}),
      ...(localVerifiedProjection !== undefined
        ? { localVerifiedProjection }
        : {}),
      ...(expectedDirFp !== undefined
        ? { expectedDirectoryKeyFingerprint: expectedDirFp }
        : {}),
      ...(credentialsDir !== undefined ? { credentialsDir } : {}),
    });
    emit(
      summary,
      [
        `Imported Gateway identity "${summary.alias}" (${summary.version})`,
        `  Device ID:   ${summary.deviceId}`,
        `  SAN DNS:     ${summary.sanDns}`,
        `  Cert SHA256: ${summary.certSha256}`,
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.path === "gateway identity rotate") {
    const alias = first!;
    const deviceId = requiredOptString(parsed.options, "device-id");
    const credentialsDir = optString(parsed.options, "credentials-dir");
    const opensslBin = optString(parsed.options, "openssl");

    const { rotateGatewayIdentity } = await loadGatewayIdentity();
    const summary = await rotateGatewayIdentity({
      alias,
      deviceId,
      env,
      ...(credentialsDir !== undefined ? { credentialsDir } : {}),
      ...(opensslBin !== undefined ? { opensslBin } : {}),
    });
    emit(
      summary,
      [
        `Rotated Gateway identity "${summary.alias}" -> ${summary.version}`,
        `  Device ID:   ${summary.deviceId}`,
        `  SAN DNS:     ${summary.sanDns}`,
        `  Cert SHA256: ${summary.certSha256}`,
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.path === "gateway identity show") {
    const alias = first!;
    const credentialsDir = optString(parsed.options, "credentials-dir");
    const { showGatewayIdentity } = await loadGatewayIdentity();
    const summary = await showGatewayIdentity({
      alias,
      env,
      ...(credentialsDir !== undefined ? { credentialsDir } : {}),
    });
    emit(
      summary,
      [
        `Gateway Identity: ${summary.alias}`,
        `  Version:     ${summary.version}`,
        `  Device ID:   ${summary.deviceId}`,
        `  SAN DNS:     ${summary.sanDns}`,
        `  Cert SHA256: ${summary.certSha256}`,
        `  Directory:   ${summary.hasDirectory ? "configured" : "none"}`,
      ].join("\n"),
    );
    return 0;
  }

  if (parsed.path === "remote add") {
    const alias = first!;
    const origin = second!;
    const deviceId = requiredOptString(parsed.options, "device-id");
    const identityRef = requiredOptString(parsed.options, "identity-ref");
    const { addRemote } = await loadGatewayClient();
    const entry = await addRemote(
      { alias, origin, deviceId, identityRef },
      { env },
    );
    emit(
      entry,
      `Added remote "${entry.alias}" -> ${entry.origin} (device ${entry.deviceId}, identity ${entry.identityRef})`,
    );
    return 0;
  }

  if (parsed.path === "remote list") {
    const { listRemotes } = await loadGatewayClient();
    const remotes = await listRemotes({ env });
    emit(
      { remotes },
      remotes.length === 0
        ? "No remote workbenches configured."
        : remotes
            .map(
              (r) =>
                `${r.alias}\t${r.origin}\tdevice=${r.deviceId}\tidentity=${r.identityRef}`,
            )
            .join("\n"),
    );
    return 0;
  }

  if (parsed.path === "remote remove") {
    const alias = first!;
    const confirm = requiredOptString(parsed.options, "confirm");
    if (confirm !== alias) {
      syntax(
        `Confirmation mismatch: pass --confirm ${alias} to remove remote "${alias}".`,
      );
    }
    const { removeRemote } = await loadGatewayClient();
    const removed = await removeRemote(alias, { env });
    if (!removed) {
      throw new HostError(
        `Remote workbench "${alias}" is not configured.`,
        1,
        "REMOTE_UNKNOWN",
      );
    }
    emit({ alias, removed: true }, `Removed remote "${alias}".`);
    return 0;
  }

  if (parsed.path === "remote test") {
    const alias = first!;
    const { probeRemoteHost } = await loadGatewayClient();
    const result = await probeRemoteHost({
      descriptor: { name: alias },
      env,
    });
    emit(
      result,
      [
        `Remote "${alias}" is reachable (${result.origin})`,
        `  Device ID: ${result.targetDeviceId}`,
        ...(result.status.kernel
          ? [
              `  Kernel:    ${result.status.kernel.implementation.version} (abi ${result.status.kernel.abiVersion})`,
            ]
          : []),
      ].join("\n"),
    );
    return 0;
  }

  return undefined;
}
