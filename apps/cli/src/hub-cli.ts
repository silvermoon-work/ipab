import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { openLoopbackUrl } from "./daemon.js";
import { HubClient } from "./hub-client.js";
import {
  HubError,
  normalizeHubUrl,
  parseHubPermissions,
  type HubPermission,
} from "./hub-protocol.js";
import { initHub, startHubServer } from "./hub-server.js";
import {
  recordDiagnosticEvent,
  recordHubHealthObservation,
} from "./diagnostics-journal.js";
import {
  getDefaultHubSwarmAlias,
  getHubSwarm,
  removeHubSwarm,
  resolveHubSwarm,
  saveHubSwarm,
  setDefaultHubSwarmAlias,
  type HubSwarmEntry,
} from "./hub-store.js";
import {
  readLocalHubDirMetadata,
  startHubOwnerUiServer,
  type HubOwnerUiSnapshot,
} from "./hub-ui.js";
import { HostError, syntax } from "./host-error.js";
import { accountIdentity } from "./identity.js";
import { parseNameReference } from "./name-reference.js";

export interface HubCliIO {
  out(text: string): void;
  err(text: string, progress?: boolean): void;
}

export interface HubCliParsed {
  flags: {
    swarm?: string;
    stateDir?: string;
    json: boolean;
  };
  path: string;
  positional: string[];
  options: Record<string, string | boolean>;
  hubKeys?: string[];
}

function hubCacheDir(stateDir: string): string {
  return join(stateDir, "hub-cache");
}

function parseListenAddress(raw: string): { host: string; port: number } {
  const trimmed = raw.trim();
  let host: string;
  let portStr: string;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]:");
    if (end === -1) {
      syntax(`Invalid --listen address "${raw}". Expected host:port.`);
    }
    host = trimmed.slice(1, end);
    portStr = trimmed.slice(end + 2);
  } else {
    const colon = trimmed.lastIndexOf(":");
    if (colon <= 0) {
      syntax(`Invalid --listen address "${raw}". Expected host:port.`);
    }
    host = trimmed.slice(0, colon);
    portStr = trimmed.slice(colon + 1);
  }
  if (!/^\d+$/.test(portStr)) {
    syntax(`Invalid port in --listen "${raw}".`);
  }
  const port = Number(portStr);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    syntax(`Port in --listen "${raw}" must be between 0 and 65535.`);
  }
  return { host, port };
}

function parsePermissionsOption(raw: string | undefined): HubPermission[] {
  if (raw === undefined) return ["read", "write"];
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  try {
    return parseHubPermissions(parts);
  } catch (cause) {
    syntax(cause instanceof Error ? cause.message : String(cause));
  }
}

function deriveDefaultAlias(url: string): string {
  try {
    const parsed = new URL(url);
    const cleaned = parsed.hostname
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return cleaned || "hub";
  } catch {
    return "hub";
  }
}

function wrapHubError(cause: unknown): never {
  if (cause instanceof HubError) {
    if (cause.status === 409 && cause.code === "PATH_CONFLICT") {
      const details = cause.details ?? {};
      const conflicts = Array.isArray(details.conflicts)
        ? (details.conflicts as Array<{
            path: string;
            expectedCid: string | null;
            actualCid: string | null;
          }>)
        : [];
      const summary = conflicts
        .map(
          (c) =>
            `${c.path} (expected=${c.expectedCid ?? "null"}, actual=${c.actualCid ?? "null"})`,
        )
        .join("; ");
      const seqText =
        typeof details.seq === "number" || typeof details.seq === "string"
          ? String(details.seq)
          : "?";
      const headInfo =
        typeof details.headCid === "string"
          ? ` Latest headCid=${details.headCid} (seq=${seqText}).`
          : "";
      throw new HostError(
        `PATH_CONFLICT: ${cause.message}${summary ? ` [${summary}]` : ""}${headInfo}`,
        3,
        "PATH_CONFLICT",
      );
    }
    throw new HostError(`${cause.code}: ${cause.message}`, 1, cause.code);
  }
  throw cause;
}

async function resolveAdminTarget(
  stateDir: string,
  parsed: HubCliParsed,
): Promise<{
  url: string;
  owner: string;
  entry?: HubSwarmEntry;
}> {
  const optUrl =
    typeof parsed.options.url === "string" ? parsed.options.url : undefined;
  const optOwner =
    typeof parsed.options.owner === "string" ? parsed.options.owner : undefined;
  if (optUrl || optOwner) {
    if (!optUrl || !optOwner) {
      syntax(
        "Specify both --url and --owner, or select a Hub Swarm with --swarm.",
      );
    }
    return { url: normalizeHubUrl(optUrl), owner: optOwner };
  }
  const ref = parsed.flags.swarm ?? (await getDefaultHubSwarmAlias(stateDir));
  if (!ref) {
    syntax(
      "Select a Hub Swarm with --swarm ALIAS, set a default with ipab swarm use ALIAS, or pass --url and --owner.",
    );
  }
  const entry = await resolveHubSwarm(stateDir, ref);
  if (!entry) {
    throw new HostError(
      `Unknown Hub Swarm "${ref}". Connect first with ipab swarm connect <hub-url> --owner <owner-pubkey> --alias <alias>.`,
    );
  }
  return { url: entry.url, owner: entry.owner, entry };
}

function makeHubClient(
  stateDir: string,
  target: { url: string; owner: string; entry?: HubSwarmEntry },
  identity: { publicKey: string; privateKey: string },
): HubClient {
  const healthKey = `${target.url}\n${target.owner}`;
  return new HubClient({
    url: target.url,
    owner: target.owner,
    identity,
    cacheDir: hubCacheDir(stateDir),
    ...(target.entry?.swarmId ? { swarmId: target.entry.swarmId } : {}),
    knownAuthorityEpoch: target.entry?.knownAuthorityEpoch ?? 1,
    onObservation: (obs) => {
      const now = new Date().toISOString();
      recordDiagnosticEvent(stateDir, {
        observedAt: now,
        source: "cli-hub",
        swarm: {
          alias: target.entry?.alias ?? null,
          url: obs.url,
          owner: obs.owner,
          swarmId: obs.swarmId ?? target.entry?.swarmId ?? null,
        },
        operation: obs.operation,
        status: obs.status,
        path: obs.path,
        expectedCid: obs.expectedCid,
        actualCid: obs.actualCid,
        seq: obs.seq,
        headCid: obs.headCid,
        code: obs.code,
        message: obs.message,
        mergeEvidence: "unknown",
      });
      const isAuthDenied =
        obs.httpStatus === 401 ||
        obs.httpStatus === 403 ||
        obs.code === "FORBIDDEN" ||
        obs.code === "UNAUTHORIZED";
      const isUnavailable = obs.code === "HUB_UNAVAILABLE";
      recordHubHealthObservation(stateDir, {
        key: healthKey,
        url: obs.url,
        owner: obs.owner,
        swarmId: obs.swarmId ?? target.entry?.swarmId ?? null,
        observedAt: now,
        reachability: isUnavailable ? "error" : "ok",
        trust: isUnavailable ? "unknown" : "ok",
        read: isUnavailable ? "unknown" : "ok",
        write:
          obs.status === "succeeded"
            ? "ok"
            : isAuthDenied
              ? "denied"
              : obs.status === "conflict"
                ? "ok"
                : "error",
        lastSeq: obs.seq ?? target.entry?.lastSeq ?? null,
        lastHeadCid: obs.headCid ?? target.entry?.lastHeadCid ?? null,
        lastSuccessAt: obs.status === "succeeded" ? now : null,
        lastFailureAt: obs.status === "succeeded" ? null : now,
        errorCode: obs.code,
        errorMessage: obs.message,
      });
    },
    ...(target.entry
      ? {
          onVerifiedHead: async (verified) => {
            const now = new Date().toISOString();
            recordHubHealthObservation(stateDir, {
              key: healthKey,
              url: target.url,
              owner: target.owner,
              swarmId: verified.swarmId,
              observedAt: now,
              reachability: "ok",
              trust: "ok",
              read: "ok",
              write: "unknown",
              lastSeq: verified.seq,
              lastHeadCid: verified.headCid,
              lastSuccessAt: now,
              lastFailureAt: null,
              errorCode: null,
              errorMessage: null,
            });
            await saveHubSwarm(stateDir, {
              ...target.entry!,
              swarmId: verified.swarmId,
              knownAuthorityEpoch: Math.max(
                target.entry!.knownAuthorityEpoch,
                verified.authorityEpoch,
              ),
              lastSeq: verified.seq,
              lastHeadCid: verified.headCid,
            });
          },
        }
      : {}),
  });
}

export async function runHubCommand(
  parsed: HubCliParsed,
  stateDir: string,
  io: HubCliIO,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const emit = (result: unknown, human: string) => {
    io.out(parsed.flags.json ? JSON.stringify(result) : human);
  };

  try {
    switch (parsed.path) {
      case "hub init": {
        const hubDir =
          typeof parsed.options.dir === "string"
            ? resolve(parsed.options.dir)
            : join(stateDir, "hub");
        const name =
          typeof parsed.options.name === "string"
            ? parsed.options.name
            : "ipab-hub";
        let maxHistory: number | undefined;
        if (typeof parsed.options["max-history"] === "string") {
          const num = Number(parsed.options["max-history"]);
          if (!Number.isSafeInteger(num) || num < 1) {
            syntax("--max-history must be a positive integer.");
          }
          maxHistory = num;
        }
        const ownerIdentity = await accountIdentity(env, true);
        const result = await initHub({
          hubDir,
          name,
          ownerIdentity,
          ...(maxHistory !== undefined ? { maxHistory } : {}),
        });
        emit(
          result,
          [
            `Initialized Hub Swarm "${result.name}"`,
            `  Directory: ${result.hubDir}`,
            `  Swarm ID: ${result.swarmId}`,
            `  Owner: ${result.owner}`,
            `  Hub Public Key: ${result.hubPublicKey}`,
            `  HEAD (seq ${result.seq}): ${result.headCid}`,
          ].join("\n"),
        );
        return 0;
      }

      case "hub serve": {
        const hubDir =
          typeof parsed.options.dir === "string"
            ? resolve(parsed.options.dir)
            : join(stateDir, "hub");
        const listen = parseListenAddress(
          typeof parsed.options.listen === "string"
            ? parsed.options.listen
            : "127.0.0.1:8787",
        );
        const server = await startHubServer({
          hubDir,
          host: listen.host,
          port: listen.port,
          trustProxy: Boolean(parsed.options["trust-proxy"]),
          allowJoinRequests: !parsed.options["no-join-requests"],
          ...(typeof parsed.options["join-code"] === "string"
            ? { joinCode: parsed.options["join-code"] }
            : {}),
        });
        emit(
          {
            url: server.url,
            host: server.host,
            port: server.port,
            swarmId: server.engine.swarmId,
            owner: server.engine.owner,
            seq: server.engine.seq,
            headCid: server.engine.headCid,
          },
          `Hub listening on ${server.url} (swarm ${server.engine.swarmId}, owner ${server.engine.owner})`,
        );

        await new Promise<void>((resolveStop) => {
          const stop = () => {
            process.removeListener("SIGINT", stop);
            process.removeListener("SIGTERM", stop);
            resolveStop();
          };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        await server.close();
        return 0;
      }

      case "hub ui": {
        const portRaw =
          typeof parsed.options.port === "string"
            ? parsed.options.port.trim()
            : "0";
        if (!/^\d+$/.test(portRaw)) {
          syntax(`Invalid --port "${portRaw}". Expected integer 0..65535.`);
        }
        const port = Number(portRaw);
        if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
          syntax(`--port must be between 0 and 65535 (got ${portRaw}).`);
        }

        const openBrowser = Boolean(parsed.options.open);
        const readOnly = Boolean(parsed.options["read-only"]);
        const hubDirOpt =
          typeof parsed.options["hub-dir"] === "string"
            ? resolve(parsed.options["hub-dir"])
            : undefined;
        const optOwner =
          typeof parsed.options.owner === "string"
            ? parsed.options.owner.trim()
            : undefined;

        const positionalUrl = parsed.positional[0];
        const flagUrl =
          typeof parsed.options["hub-url"] === "string"
            ? parsed.options["hub-url"]
            : undefined;
        if (positionalUrl && flagUrl && positionalUrl !== flagUrl) {
          syntax(
            "Pass Hub URL either as a positional argument or via --hub-url, not both with different values.",
          );
        }
        const explicitUrl = positionalUrl ?? flagUrl;

        const optSwarm =
          typeof parsed.options.swarm === "string"
            ? parsed.options.swarm
            : undefined;
        if (optSwarm && parsed.flags.swarm && optSwarm !== parsed.flags.swarm) {
          syntax("Conflicting --swarm options specified.");
        }
        const swarmRef = optSwarm ?? parsed.flags.swarm;

        const hubDirMeta = hubDirOpt
          ? await readLocalHubDirMetadata(hubDirOpt)
          : undefined;

        const identity = await accountIdentity(env, false);

        let targetHubUrl: string;
        let expectedOwner: string;
        let targetSource: "static" | "swarm-config" = "static";
        let alias: string | undefined;
        let swarmId: string | undefined = hubDirMeta?.swarmId;
        let knownAuthorityEpoch: number | undefined;

        if (explicitUrl) {
          targetHubUrl = normalizeHubUrl(explicitUrl);
          expectedOwner = optOwner ?? hubDirMeta?.owner ?? identity.publicKey;
          targetSource = "static";
        } else if (swarmRef) {
          const entry = await resolveHubSwarm(stateDir, swarmRef);
          if (!entry) {
            throw new HostError(
              `Unknown Hub Swarm "${swarmRef}". Connect first with ipab swarm connect <hub-url> --owner <owner-pubkey> --alias <alias>.`,
            );
          }
          targetHubUrl = entry.url;
          expectedOwner = optOwner ?? entry.owner;
          targetSource = "swarm-config";
          alias = entry.alias;
          swarmId = entry.swarmId ?? swarmId;
          knownAuthorityEpoch = entry.knownAuthorityEpoch;
        } else if (hubDirOpt) {
          throw new HostError(
            `--hub-dir requires an explicit Hub URL for the running local Hub (e.g. ipab hub ui --hub-dir ${hubDirOpt} --hub-url http://127.0.0.1:8787).`,
            2,
            "INVALID_ARGUMENT",
          );
        } else {
          const defaultAlias = await getDefaultHubSwarmAlias(stateDir);
          const defaultEntry = defaultAlias
            ? await getHubSwarm(stateDir, defaultAlias)
            : undefined;
          if (defaultEntry && defaultEntry.owner === identity.publicKey) {
            targetHubUrl = defaultEntry.url;
            expectedOwner = optOwner ?? defaultEntry.owner;
            targetSource = "swarm-config";
            alias = defaultEntry.alias;
            swarmId = defaultEntry.swarmId;
            knownAuthorityEpoch = defaultEntry.knownAuthorityEpoch;
          } else {
            throw new HostError(
              [
                "Unable to resolve target Hub for ipab hub ui.",
                "Examples:",
                "  ipab hub ui https://hub.example.com --owner <owner-pubkey>",
                "  ipab hub ui --swarm <alias>",
                "  ipab hub ui --hub-dir ./hub-data --hub-url http://127.0.0.1:8787",
              ].join("\n"),
              2,
              "INVALID_ARGUMENT",
            );
          }
        }

        const server = await startHubOwnerUiServer({
          identity,
          hubUrl: targetHubUrl,
          expectedOwner,
          targetSource,
          ...(alias ? { alias } : {}),
          ...(swarmId ? { swarmId } : {}),
          ...(knownAuthorityEpoch !== undefined ? { knownAuthorityEpoch } : {}),
          ...(hubDirOpt ? { hubDir: hubDirOpt } : {}),
          port,
          readOnly,
        });

        try {
          let initialSnapshot: HubOwnerUiSnapshot | undefined;
          try {
            const res = await fetch(`${server.url}api/snapshot`, {
              headers: { host: `127.0.0.1:${server.port}` },
            });
            if (res.ok) {
              initialSnapshot = (await res.json()) as HubOwnerUiSnapshot;
            }
          } catch {
            // Non-fatal: startup summary still works if remote Hub is momentarily unreachable.
          }

          const effectiveSwarmId =
            initialSnapshot?.info?.swarmId ?? swarmId ?? null;
          const effectiveName =
            initialSnapshot?.info?.name ?? hubDirMeta?.name ?? alias ?? null;
          const effectiveWritable =
            initialSnapshot?.session.writable ??
            (!readOnly && identity.publicKey === expectedOwner);

          if (openBrowser) {
            openLoopbackUrl(server.url);
          }

          const swarmLabel =
            effectiveSwarmId && effectiveName
              ? ` (swarm ${effectiveSwarmId} · ${effectiveName})`
              : effectiveSwarmId
                ? ` (swarm ${effectiveSwarmId})`
                : "";
          const idPrefix = `${identity.publicKey.slice(0, 12)}…`;

          emit(
            {
              url: server.url,
              hubUrl: targetHubUrl,
              swarmId: effectiveSwarmId,
              mode: server.mode,
              writable: effectiveWritable,
            },
            [
              `IPAB Hub Owner UI listening on ${server.url}`,
              `Target Hub: ${targetHubUrl}${swarmLabel}`,
              `Owner Identity: ${idPrefix} (${effectiveWritable ? "writable" : "read-only"})`,
              "Press Ctrl+C to stop.",
            ].join("\n"),
          );

          await new Promise<void>((resolveStop) => {
            const stop = () => {
              process.removeListener("SIGINT", stop);
              process.removeListener("SIGTERM", stop);
              resolveStop();
            };
            process.once("SIGINT", stop);
            process.once("SIGTERM", stop);
          });
        } finally {
          await server.close();
        }
        return 0;
      }

      case "hub request list": {
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const result = await client.listRequests();
        emit(
          result,
          result.requests.length === 0
            ? "No pending join requests."
            : result.requests
                .map(
                  (r) =>
                    `${r.requestId}\t${r.name}\t${r.publicKey}${r.note ? `\t${r.note}` : ""}`,
                )
                .join("\n"),
        );
        return 0;
      }

      case "hub request review": {
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const requestId = parsed.positional[0]!;
        const decision = parsed.options.approve ? "approve" : "reject";
        const permissions =
          decision === "approve"
            ? parsePermissionsOption(
                typeof parsed.options.permissions === "string"
                  ? parsed.options.permissions
                  : undefined,
              )
            : undefined;
        const result = await client.reviewRequest(
          requestId,
          decision,
          permissions,
        );
        emit(
          result,
          decision === "approve"
            ? `Approved request ${requestId} (seq ${(result as { seq: number }).seq}, HEAD ${(result as { headCid: string }).headCid}).`
            : `Rejected request ${requestId}.`,
        );
        return 0;
      }

      case "hub member list": {
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const result = await client.listMembers();
        emit(
          result,
          result.members.length === 0
            ? "No members."
            : result.members
                .map(
                  (m) =>
                    `${m.publicKey}\t${m.permissions.join(",")}\t${m.profile?.name ?? "-"}`,
                )
                .join("\n"),
        );
        return 0;
      }

      case "hub member add": {
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const publicKey = parsed.positional[0]!;
        const permissions = parsePermissionsOption(
          typeof parsed.options.permissions === "string"
            ? parsed.options.permissions
            : undefined,
        );
        const result = await client.mutateMember({
          op: "set",
          publicKey,
          permissions,
        });
        emit(
          result,
          `Added/updated member ${publicKey} [${permissions.join(",")}] (seq ${result.seq}, HEAD ${result.headCid}).`,
        );
        return 0;
      }

      case "hub member remove": {
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const publicKey = parsed.positional[0]!;
        const result = await client.mutateMember({ op: "remove", publicKey });
        emit(
          result,
          `Removed member ${publicKey} (seq ${result.seq}, HEAD ${result.headCid}).`,
        );
        return 0;
      }

      case "hub authority update": {
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const keys = [...(parsed.hubKeys ?? []), ...parsed.positional];
        if (keys.length === 0) {
          syntax("hub authority update requires at least one Hub public key.");
        }
        const result = await client.updateAuthority(keys);
        if (target.entry) {
          await saveHubSwarm(stateDir, {
            ...target.entry,
            knownAuthorityEpoch: client.knownAuthorityEpoch,
            lastSeq: result.seq,
            lastHeadCid: result.headCid,
          });
        }
        emit(
          result,
          `Updated HubAuthority to epoch ${client.knownAuthorityEpoch} (seq ${result.seq}, HEAD ${result.headCid}).`,
        );
        return 0;
      }

      case "swarm join": {
        const url = normalizeHubUrl(parsed.positional[0]!);
        const owner = String(parsed.options.owner);
        const name =
          typeof parsed.options.name === "string"
            ? parsed.options.name
            : "member";
        const note =
          typeof parsed.options.note === "string"
            ? parsed.options.note
            : undefined;
        const joinCode =
          typeof parsed.options.code === "string"
            ? parsed.options.code
            : undefined;
        const swarmIdOpt =
          typeof parsed.options["swarm-id"] === "string"
            ? parsed.options["swarm-id"].trim()
            : undefined;
        if (swarmIdOpt !== undefined && !/^[a-f0-9]{16}$/u.test(swarmIdOpt)) {
          syntax("--swarm-id must be 16 lowercase hexadecimal characters.");
        }
        const alias =
          typeof parsed.options.alias === "string"
            ? parsed.options.alias
            : deriveDefaultAlias(url);

        const existing = await getHubSwarm(stateDir, alias);
        if (existing && existing.owner !== owner) {
          throw new HostError(
            `Hub Swarm alias "${alias}" is already bound to a different Owner (${existing.owner}). Remove it first with "ipab swarm remove ${alias}" or choose a different --alias.`,
            1,
            "ALIAS_CONFLICT",
          );
        }

        const identity = await accountIdentity(env, true);
        const client = new HubClient({
          url,
          owner,
          identity,
          cacheDir: hubCacheDir(stateDir),
          ...(swarmIdOpt ? { swarmId: swarmIdOpt } : {}),
        });
        const receipt = await client.join({
          name,
          ...(note !== undefined ? { note } : {}),
          ...(joinCode !== undefined ? { joinCode } : {}),
        });
        const saved = await saveHubSwarm(stateDir, {
          alias,
          url,
          owner,
          ...(swarmIdOpt ? { swarmId: swarmIdOpt } : {}),
          knownAuthorityEpoch: 1,
        });
        emit(
          {
            alias: saved.alias,
            url: saved.url,
            owner: saved.owner,
            publicKey: identity.publicKey,
            requestId: receipt.requestId,
            expiresAt: receipt.expiresAt,
          },
          [
            `Submitted join request ${receipt.requestId} to ${saved.url}`,
            `  Alias: ${saved.alias}`,
            `  Public Key: ${identity.publicKey}`,
            `  Expires At: ${receipt.expiresAt}`,
          ].join("\n"),
        );
        return 0;
      }

      case "swarm connect": {
        const url = normalizeHubUrl(parsed.positional[0]!);
        const owner = String(parsed.options.owner);
        const swarmIdOpt =
          typeof parsed.options["swarm-id"] === "string"
            ? parsed.options["swarm-id"].trim()
            : undefined;
        if (swarmIdOpt !== undefined && !/^[a-f0-9]{16}$/u.test(swarmIdOpt)) {
          syntax("--swarm-id must be 16 lowercase hexadecimal characters.");
        }
        const alias =
          typeof parsed.options.alias === "string"
            ? parsed.options.alias
            : deriveDefaultAlias(url);
        const existing = await getHubSwarm(stateDir, alias);
        if (existing && existing.owner !== owner) {
          throw new HostError(
            `Hub Swarm alias "${alias}" is already bound to a different Owner (${existing.owner}). Remove it first with "ipab swarm remove ${alias}" or choose a different --alias.`,
            1,
            "ALIAS_CONFLICT",
          );
        }
        const identity = await accountIdentity(env, true);
        const pinnedSwarmId = swarmIdOpt ?? existing?.swarmId;
        const client = new HubClient({
          url,
          owner,
          identity,
          cacheDir: hubCacheDir(stateDir),
          ...(pinnedSwarmId ? { swarmId: pinnedSwarmId } : {}),
          knownAuthorityEpoch: existing?.knownAuthorityEpoch ?? 1,
        });
        const verified = await client.fetchVerifiedInfo();
        const saved = await saveHubSwarm(stateDir, {
          alias,
          url,
          owner,
          swarmId: verified.info.swarmId,
          knownAuthorityEpoch: verified.authority.authorityEpoch,
          lastSeq: verified.info.seq,
          lastHeadCid: verified.info.headCid,
        });
        emit(
          {
            alias: saved.alias,
            url: saved.url,
            owner: saved.owner,
            swarmId: verified.info.swarmId,
            name: verified.info.name,
            seq: verified.info.seq,
            headCid: verified.info.headCid,
            authorityEpoch: verified.authority.authorityEpoch,
          },
          [
            `Connected to Hub Swarm "${verified.info.name}" (${saved.alias})`,
            `  URL: ${saved.url}`,
            `  Swarm ID: ${verified.info.swarmId}`,
            `  Authority Epoch: ${verified.authority.authorityEpoch}`,
            `  HEAD (seq ${verified.info.seq}): ${verified.info.headCid}`,
          ].join("\n"),
        );
        return 0;
      }

      default:
        syntax(`Unknown Hub command "${parsed.path}".`);
    }
  } catch (cause) {
    wrapHubError(cause);
  }
}

export async function runHubSwarmOperation(
  parsed: HubCliParsed,
  entry: HubSwarmEntry,
  stateDir: string,
  io: HubCliIO,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const emit = (result: unknown, human: string) => {
    io.out(parsed.flags.json ? JSON.stringify(result) : human);
  };

  try {
    if (parsed.path === "swarm remove") {
      const removed = await removeHubSwarm(stateDir, entry.alias);
      emit(
        { removed: removed?.alias ?? entry.alias, hub: true },
        `Removed Hub Swarm registration ${removed?.alias ?? entry.alias}.`,
      );
      return 0;
    }

    if (parsed.path === "swarm use") {
      await setDefaultHubSwarmAlias(stateDir, entry.alias);
      emit(
        {
          savedCurrent: entry.url,
          effectiveCurrent: entry.url,
          alias: entry.alias,
          hub: true,
        },
        `Saved current Hub swarm: ${entry.alias} (${entry.url})`,
      );
      return 0;
    }

    const identity = await accountIdentity(env, false);
    const client = makeHubClient(
      stateDir,
      { url: entry.url, owner: entry.owner, entry },
      identity,
    );
    const [first, second] = parsed.positional;

    switch (parsed.path) {
      case "swarm status": {
        const verified = await client.fetchVerifiedInfo();
        const payload = {
          mode: "hub",
          alias: entry.alias,
          url: entry.url,
          swarmId: verified.info.swarmId,
          name: verified.info.name,
          owner: verified.info.owner,
          hubPublicKey: verified.info.hubPublicKey,
          authorityEpoch: verified.authority.authorityEpoch,
          seq: verified.info.seq,
          headCid: verified.info.headCid,
          fsRootCid: verified.snapshot.fsRootCid.toV1().toString(),
          limits: verified.info.limits,
        };
        emit(
          payload,
          [
            "Swarm",
            "  Mode: hub (zero-Kubo HTTP client)",
            `  Alias: ${entry.alias}`,
            `  Name: ${verified.info.name}`,
            `  URL: ${entry.url}`,
            `  Swarm ID: ${verified.info.swarmId}`,
            `  Owner: ${verified.info.owner}`,
            `  Hub Public Key: ${verified.info.hubPublicKey}`,
            `  Authority Epoch: ${verified.authority.authorityEpoch}`,
            `  HEAD (seq ${verified.info.seq}): ${verified.info.headCid}`,
            `  FS Root: ${payload.fsRootCid}`,
          ].join("\n"),
        );
        return 0;
      }

      case "swarm members": {
        await client.fetchVerifiedInfo();
        const result = await client.listMembers();
        emit(
          { mode: "hub", alias: entry.alias, url: entry.url, ...result },
          result.members.length === 0
            ? "No members."
            : result.members
                .map(
                  (m) =>
                    `${m.profile?.name ?? "-"}\t${m.permissions.join(",")}\t${m.publicKey}`,
                )
                .join("\n"),
        );
        return 0;
      }

      case "swarm profile": {
        const name =
          typeof parsed.options.name === "string"
            ? parsed.options.name
            : undefined;
        const description =
          typeof parsed.options.description === "string"
            ? parsed.options.description
            : undefined;
        if (!name) {
          syntax(
            "Hub Swarm profile update requires --name NAME (and optional --description TEXT).",
          );
        }
        const receipt = await client.updateProfile({
          name,
          ...(description !== undefined ? { description } : {}),
        });
        emit(
          {
            mode: "hub",
            alias: entry.alias,
            url: entry.url,
            name,
            ...(description !== undefined ? { description } : {}),
            seq: receipt.seq,
            headCid: receipt.headCid,
          },
          `Updated Hub profile "${name}" (seq ${receipt.seq}, HEAD ${receipt.headCid}).`,
        );
        return 0;
      }

      case "fs ls": {
        const result = await client.ls(first, {
          all: Boolean(parsed.options.all),
          recursive: Boolean(parsed.options.recursive),
        });
        const text = result.entries.length
          ? result.entries
              .map(
                (item) =>
                  `${result.recursive ? item.path : item.name}\t${item.cid}\t${item.size !== null ? String(item.size) : item.kind}`,
              )
              .join("\n")
          : "No entries.";
        emit(result, text);
        return 0;
      }

      case "fs stat": {
        const result = await client.stat(first!);
        const lines = [
          `Path: ${result.path || "/"}`,
          `CID: ${result.cid}`,
          `Kind: ${result.kind}`,
          `Size: ${result.size !== null ? String(result.size) : "unavailable"}`,
          ...(result.kind === "directory" && result.isBundle !== undefined
            ? [`Bundle: ${result.isBundle ? "yes" : "no"}`]
            : []),
          ...(result.kind === "directory" && result.entryCount !== undefined
            ? [`Entries: ${result.entryCount}`]
            : []),
          `Swarm: ${entry.alias} (${entry.url})`,
          `HEAD: ${result.headCid} (seq ${result.seq})`,
        ];
        emit(result, lines.join("\n"));
        return 0;
      }

      case "fs set": {
        const target =
          typeof parsed.options.source === "string"
            ? { source: resolve(parsed.options.source) }
            : { cid: second! };
        const result = await client.setPathCid(first!, target, {
          ...(typeof parsed.options.expect === "string"
            ? { expect: parsed.options.expect }
            : {}),
          ...(parsed.options.replace ? { replace: true } : {}),
        });
        emit(
          result,
          result.changed
            ? `Set ${result.path} -> ${result.cid} (HEAD ${result.headCid})`
            : `Unchanged ${result.path} -> ${result.cid} (HEAD ${result.headCid})`,
        );
        return 0;
      }

      case "fs rm": {
        const result = await client.removePath(first!, {
          ...(typeof parsed.options.expect === "string"
            ? { expect: parsed.options.expect }
            : {}),
        });
        emit(
          result,
          `Removed ${result.path} (was ${result.removedCid}, HEAD ${result.headCid})`,
        );
        return 0;
      }

      case "publish": {
        const named = parseNameReference(first!);
        const targetPath = named ? named.name : first!;
        const sourcePath = (() => {
          try {
            CID.parse(second!);
            return second!;
          } catch {
            return resolve(second!);
          }
        })();
        const result = await client.publishSource(targetPath, sourcePath, {
          ...(typeof parsed.options.expect === "string"
            ? { expect: parsed.options.expect }
            : {}),
        });
        emit(result, result.cid);
        return 0;
      }

      case "get": {
        const destination =
          typeof parsed.options.output === "string"
            ? resolve(parsed.options.output)
            : undefined;
        const named = parseNameReference(first!);
        let target: { path?: string; cid?: string };
        if (named) {
          target = { path: named.name };
        } else {
          try {
            CID.parse(first!);
            target = { cid: first! };
          } catch {
            target = { path: first! };
          }
        }
        const result = await client.exportTarget(target, destination);
        emit(result, result.directory);
        return 0;
      }

      default:
        syntax(`Command "${parsed.path}" is not supported on Hub Swarms yet.`);
    }
  } catch (cause) {
    wrapHubError(cause);
  }
}
