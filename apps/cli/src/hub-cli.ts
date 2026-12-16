import { existsSync } from "node:fs";
import { join } from "node:path";
import { wrapHubError } from "./daemon-hub.js";
import { HubClient } from "./hub-client.js";
import { State } from "./state.js";
import {
  normalizeHubUrl,
  parseHubPermissions,
  type HubPermission,
} from "@ipab/hub-protocol";
import {
  recordDiagnosticEvent,
  recordHubHealthObservation,
} from "./diagnostics-journal.js";
import {
  getDefaultHubSwarmAlias,
  getHubSwarm,
  resolveHubSwarm,
  saveHubSwarm,
  type HubSwarmEntry,
} from "./hub-store.js";
import { HostError, syntax } from "./host-error.js";
import { accountIdentity } from "./identity.js";

export interface HubCliIO {
  out(text: string): void;
  outBytes?(chunk: Uint8Array): void | Promise<void>;
  err(text: string, progress?: boolean): void;
  tty?: boolean;
  stdoutIsTty?: boolean;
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
}

function hubCacheDir(stateDir: string): string {
  return join(stateDir, "hub-cache");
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

async function resolveDefaultHubEntry(
  stateDir: string,
  env: NodeJS.ProcessEnv,
): Promise<HubSwarmEntry | undefined> {
  if (existsSync(join(stateDir, "state.sqlite"))) {
    const localState = new State(stateDir, [], env);
    try {
      const savedDefault = localState.config({ includeSecrets: false })[
        "swarm.default"
      ];
      if (typeof savedDefault === "string" && savedDefault.trim()) {
        const entry = await resolveHubSwarm(stateDir, savedDefault.trim());
        if (entry) return entry;
      }
    } finally {
      localState.close();
    }
  }
  const legacyAlias = await getDefaultHubSwarmAlias(stateDir);
  return legacyAlias ? await getHubSwarm(stateDir, legacyAlias) : undefined;
}

async function resolveAdminTarget(
  stateDir: string,
  parsed: HubCliParsed,
  env: NodeJS.ProcessEnv,
): Promise<{
  url: string;
  owner: string;
  entry?: HubSwarmEntry;
}> {
  const optUrl =
    typeof parsed.options["hub-url"] === "string"
      ? parsed.options["hub-url"]
      : undefined;
  const optOwner =
    typeof parsed.options["owner-key"] === "string"
      ? parsed.options["owner-key"]
      : undefined;
  if (optUrl || optOwner) {
    if (!optUrl || !optOwner) {
      syntax(
        "Specify both --hub-url and --owner-key, or select a Hub Swarm with --swarm.",
      );
    }
    if (parsed.flags.swarm !== undefined) {
      syntax("--hub-url/--owner-key cannot be combined with --swarm.");
    }
    return { url: normalizeHubUrl(optUrl), owner: optOwner };
  }
  if (parsed.flags.swarm) {
    const entry = await resolveHubSwarm(stateDir, parsed.flags.swarm);
    if (!entry) {
      throw new HostError(
        `Unknown Hub Swarm "${parsed.flags.swarm}". Connect first with ipab swarm connect <hub-url> --owner-key <owner-pubkey> --alias <alias>.`,
      );
    }
    return { url: entry.url, owner: entry.owner, entry };
  }
  const defaultEntry = await resolveDefaultHubEntry(stateDir, env);
  if (!defaultEntry) {
    syntax(
      "Select a Hub Swarm with --swarm ALIAS, set a default with ipab swarm use ALIAS, or pass --hub-url and --owner-key.",
    );
  }
  return {
    url: defaultEntry.url,
    owner: defaultEntry.owner,
    entry: defaultEntry,
  };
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
      if (!existsSync(stateDir)) return;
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
      case "swarm request list": {
        const target = await resolveAdminTarget(stateDir, parsed, env);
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

      case "swarm request approve": {
        const target = await resolveAdminTarget(stateDir, parsed, env);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const requestId = parsed.positional[0]!;
        const permissions = parsePermissionsOption(
          typeof parsed.options.permissions === "string"
            ? parsed.options.permissions
            : undefined,
        );
        const result = await client.reviewRequest(
          requestId,
          "approve",
          permissions,
        );
        emit(
          result,
          `Approved request ${requestId} (seq ${(result as { seq: number }).seq}, HEAD ${(result as { headCid: string }).headCid}).`,
        );
        return 0;
      }

      case "swarm request reject": {
        const target = await resolveAdminTarget(stateDir, parsed, env);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const requestId = parsed.positional[0]!;
        const result = await client.reviewRequest(requestId, "reject");
        emit(result, `Rejected request ${requestId}.`);
        return 0;
      }

      case "swarm member list": {
        const target = await resolveAdminTarget(stateDir, parsed, env);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const result = await client.listMembers();
        emit(
          {
            swarm: target.url,
            ...(target.entry ? { alias: target.entry.alias } : {}),
            mode: "hub",
            members: result.members,
          },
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

      case "swarm member set": {
        const target = await resolveAdminTarget(stateDir, parsed, env);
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
          `Updated member ${publicKey} [${permissions.join(",")}] (seq ${result.seq}, HEAD ${result.headCid}).`,
        );
        return 0;
      }

      case "swarm member rm": {
        const target = await resolveAdminTarget(stateDir, parsed, env);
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

      case "swarm authority update": {
        const target = await resolveAdminTarget(stateDir, parsed, env);
        const keys = parsed.positional;
        if (keys.length === 0) {
          syntax(
            "swarm authority update requires at least one Hub public key.",
          );
        }
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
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

      default:
        syntax(`Unknown Hub command "${parsed.path}".`);
    }
  } catch (cause) {
    wrapHubError(cause);
  }
}
