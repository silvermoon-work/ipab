import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { HubClient } from "./hub-client.js";
import {
  HubError,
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
  removeHubSwarm,
  resolveHubSwarm,
  saveHubSwarm,
  setDefaultHubSwarmAlias,
  type HubSwarmEntry,
} from "./hub-store.js";
import { HostError, syntax } from "./host-error.js";
import { accountIdentity } from "./identity.js";
import { parseNameReference } from "./name-reference.js";
import {
  BINARY_SNIFF_BYTES,
  isBinaryBuffer,
  parseFsReadTarget,
} from "./swarm-fs-path.js";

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
    if (parsed.flags.swarm !== undefined) {
      syntax("--url/--owner cannot be combined with --swarm.");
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
      case "swarm request list": {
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

      case "swarm request approve": {
        const target = await resolveAdminTarget(stateDir, parsed);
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
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const requestId = parsed.positional[0]!;
        const result = await client.reviewRequest(requestId, "reject");
        emit(result, `Rejected request ${requestId}.`);
        return 0;
      }

      case "swarm member list": {
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        await client.fetchVerifiedInfo();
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
          `Updated member ${publicKey} [${permissions.join(",")}] (seq ${result.seq}, HEAD ${result.headCid}).`,
        );
        return 0;
      }

      case "swarm member rm": {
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

      case "swarm authority update": {
        const target = await resolveAdminTarget(stateDir, parsed);
        const identity = await accountIdentity(env, false);
        const client = makeHubClient(stateDir, target, identity);
        const keys = parsed.positional;
        if (keys.length === 0) {
          syntax("swarm authority update requires at least one Hub public key.");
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
            `Hub Swarm alias "${alias}" is already bound to a different Owner (${existing.owner}). Remove it first with "ipab swarm rm ${alias}" or choose a different --alias.`,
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
            `Hub Swarm alias "${alias}" is already bound to a different Owner (${existing.owner}). Remove it first with "ipab swarm rm ${alias}" or choose a different --alias.`,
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
    if (parsed.path === "swarm rm") {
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
        let meta: {
          templatePath?: string;
          registryPath?: string;
          skillPath?: string;
        } | null = null;
        try {
          const metaCat = await client.catTarget({ path: ".ipab/meta" });
          const parsedMeta: unknown = JSON.parse(
            new TextDecoder("utf-8").decode(metaCat.bytes),
          );
          if (
            typeof parsedMeta === "object" &&
            parsedMeta !== null &&
            !Array.isArray(parsedMeta)
          ) {
            const record = parsedMeta as Record<string, unknown>;
            meta = {
              ...(typeof record.templatePath === "string"
                ? { templatePath: record.templatePath }
                : {}),
              ...(typeof record.registryPath === "string"
                ? { registryPath: record.registryPath }
                : {}),
              ...(typeof record.skillPath === "string"
                ? { skillPath: record.skillPath }
                : {}),
            };
          }
        } catch {
          meta = null;
        }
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
          meta,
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
            ...(meta
              ? [
                  "",
                  "Meta",
                  ...(meta.templatePath
                    ? [`  Template Path: ${meta.templatePath}`]
                    : []),
                  ...(meta.registryPath
                    ? [`  Registry Path: ${meta.registryPath}`]
                    : []),
                  ...(meta.skillPath
                    ? [`  Skill Path: ${meta.skillPath}`]
                    : []),
                ]
              : []),
          ].join("\n"),
        );
        return 0;
      }

      case "swarm sync": {
        const previousHeadCid = entry.lastHeadCid ?? null;
        const verified = await client.fetchVerifiedInfo();
        const updated = previousHeadCid !== verified.info.headCid;
        const payload = {
          mode: "hub",
          swarm: entry.url,
          alias: entry.alias,
          previousHeadCid,
          headCid: verified.info.headCid,
          seq: verified.info.seq,
          updated,
        };
        emit(
          payload,
          updated
            ? `Synced Hub Swarm "${entry.alias}": ${previousHeadCid ?? "(none)"} -> ${verified.info.headCid} (seq ${verified.info.seq}).`
            : `Hub Swarm "${entry.alias}" is already up to date at ${verified.info.headCid} (seq ${verified.info.seq}).`,
        );
        return 0;
      }

      case "profile": {
        const nameOpt =
          typeof parsed.options.name === "string"
            ? parsed.options.name
            : undefined;
        const descriptionOpt =
          typeof parsed.options.description === "string"
            ? parsed.options.description
            : undefined;
        if (nameOpt === undefined && descriptionOpt === undefined) {
          const membersResult = await client.listMembers();
          const self = membersResult.members.find(
            (m) => m.publicKey === identity.publicKey,
          );
          const name = self?.profile?.name ?? "";
          const description = self?.profile?.description ?? "";
          emit(
            {
              scope: "swarm",
              swarm: entry.url,
              alias: entry.alias,
              publicKey: identity.publicKey,
              name,
              description,
            },
            [
              `Swarm: ${entry.alias} (${entry.url})`,
              `Name: ${name}`,
              `Description: ${description}`,
              `Public key: ${identity.publicKey}`,
            ].join("\n"),
          );
          return 0;
        }
        let resolvedName = nameOpt;
        if (!resolvedName) {
          const membersResult = await client.listMembers();
          const self = membersResult.members.find(
            (m) => m.publicKey === identity.publicKey,
          );
          resolvedName = self?.profile?.name;
        }
        if (!resolvedName) {
          syntax(
            "Hub Swarm profile update requires --name NAME when no existing member name is set.",
          );
        }
        const receipt = await client.updateProfile({
          name: resolvedName,
          ...(descriptionOpt !== undefined
            ? { description: descriptionOpt }
            : {}),
        });
        emit(
          {
            scope: "swarm",
            swarm: entry.url,
            alias: entry.alias,
            publicKey: identity.publicKey,
            name: resolvedName,
            ...(descriptionOpt !== undefined
              ? { description: descriptionOpt }
              : {}),
            seq: receipt.seq,
            headCid: receipt.headCid,
          },
          `Updated Hub profile "${resolvedName}" on ${entry.alias} (seq ${receipt.seq}, HEAD ${receipt.headCid}).`,
        );
        return 0;
      }

      case "fs ls": {
        const parsedTarget = parseFsReadTarget(first, {
          allowRoot: true,
          allowTrailingSlash: true,
          allowEmpty: true,
        });
        if (
          parsedTarget.mode === "swarm" &&
          parsedTarget.swarm !== undefined &&
          parsed.flags.swarm !== undefined
        ) {
          const flagHub = await resolveHubSwarm(stateDir, parsed.flags.swarm);
          if (!flagHub || flagHub.url !== entry.url) {
            syntax(
              `Target URI selects Swarm "${parsedTarget.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
            );
          }
        }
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
        const parsedTarget = parseFsReadTarget(first, {
          allowRoot: true,
          allowTrailingSlash: true,
        });
        if (
          parsedTarget.mode === "swarm" &&
          parsedTarget.swarm !== undefined &&
          parsed.flags.swarm !== undefined
        ) {
          const flagHub = await resolveHubSwarm(stateDir, parsed.flags.swarm);
          if (!flagHub || flagHub.url !== entry.url) {
            syntax(
              `Target URI selects Swarm "${parsedTarget.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
            );
          }
        }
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

      case "fs cat": {
        const parsedTarget = parseFsReadTarget(first, {
          allowRoot: true,
          allowTrailingSlash: false,
        });
        if (
          parsedTarget.mode === "swarm" &&
          parsedTarget.swarm !== undefined &&
          parsed.flags.swarm !== undefined
        ) {
          const flagHub = await resolveHubSwarm(stateDir, parsed.flags.swarm);
          if (!flagHub || flagHub.url !== entry.url) {
            syntax(
              `Target URI selects Swarm "${parsedTarget.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
            );
          }
        }
        const raw = Boolean(parsed.options.raw);
        const offset =
          typeof parsed.options.offset === "string"
            ? Number(parsed.options.offset)
            : undefined;
        const bytes =
          typeof parsed.options.bytes === "string"
            ? Number(parsed.options.bytes)
            : undefined;
        const catTarget =
          parsedTarget.mode === "cid"
            ? {
                cid: parsedTarget.rootCid,
                ...(parsedTarget.subpath
                  ? { subpath: parsedTarget.subpath }
                  : {}),
              }
            : { path: parsedTarget.path };
        const result = await client.catTarget(catTarget, {
          ...(offset !== undefined ? { offset } : {}),
          ...(bytes !== undefined ? { limit: bytes } : {}),
          raw,
        });

        const stdoutIsTty = io.stdoutIsTty ?? io.tty ?? false;
        if (!raw && stdoutIsTty && result.bytes.byteLength > 0) {
          const sniffLen = Math.min(
            result.bytes.byteLength,
            BINARY_SNIFF_BYTES,
          );
          const isComplete =
            !result.truncated && sniffLen === result.bytes.byteLength;
          if (isBinaryBuffer(result.bytes.subarray(0, sniffLen), isComplete)) {
            throw new HostError(
              "Refusing to write binary content to a terminal. Redirect output, pipe to another command, or pass --raw.",
              1,
              "BINARY_OUTPUT",
              "state",
            );
          }
        }
        if (result.bytes.byteLength > 0) {
          if (io.outBytes) {
            await io.outBytes(result.bytes);
          } else {
            process.stdout.write(result.bytes);
          }
        }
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

      case "fs publish": {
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

      case "fs get": {
        const destination =
          typeof parsed.options.output === "string"
            ? resolve(parsed.options.output)
            : undefined;
        let target: { path?: string; cid?: string };
        try {
          CID.parse(first!);
          target = { cid: first! };
        } catch {
          const parsedTarget = parseFsReadTarget(first, {
            allowRoot: true,
            allowTrailingSlash: true,
          });
          if (
            parsedTarget.mode === "swarm" &&
            parsedTarget.swarm !== undefined &&
            parsed.flags.swarm !== undefined
          ) {
            const flagHub = await resolveHubSwarm(stateDir, parsed.flags.swarm);
            if (!flagHub || flagHub.url !== entry.url) {
              syntax(
                `Target URI selects Swarm "${parsedTarget.swarm}" which conflicts with --swarm "${parsed.flags.swarm}".`,
              );
            }
          }
          target =
            parsedTarget.mode === "cid"
              ? {
                  cid: parsedTarget.rootCid,
                  ...(parsedTarget.subpath
                    ? { path: parsedTarget.subpath }
                    : {}),
                }
              : { path: parsedTarget.path };
        }
        const result = await client.exportTarget(target, destination, {
          raw: Boolean(parsed.options.raw),
        });
        const payload = {
          target: first!,
          swarm: entry.alias,
          targetCid: result.targetCid,
          cid: result.cid,
          kind: result.kind,
          unwrapped: result.unwrapped,
          raw: result.raw,
          destination: result.destination,
          filesWritten: result.filesWritten,
          bytesWritten: result.bytesWritten,
        };
        emit(
          payload,
          `Exported ${result.kind} (${result.filesWritten} file(s), ${result.bytesWritten} bytes) to ${result.destination}`,
        );
        return 0;
      }

      default:
        syntax(`Command "${parsed.path}" is not supported on Hub Swarms yet.`);
    }
  } catch (cause) {
    wrapHubError(cause);
  }
}
