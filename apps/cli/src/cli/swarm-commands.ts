import { configKey, isLocalSwarm, parseValue } from "../config.js";
import { HostError, syntax } from "../host-error.js";
import type {
  inspectSwarmStatus,
  swarmMembers,
  updateAccountProfile,
} from "../swarm.js";
import type { CliCommandContext } from "./context.js";
import { alignedRows, printable, storageBytes, table } from "./format.js";

export async function runSwarmCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const {
    parsed,
    io,
    client,
    emit,
    registeredSwarms,
    resolveSwarm,
    items,
    selection,
    requireSwarm,
    first,
    second,
  } = ctx;

  if (parsed.path === "swarm list") {
    const result = { swarms: registeredSwarms, ...selection() };
    const jsonSwarms = result.swarms.map((entry) => ({
      configUrl: entry.cid,
      alias: entry.alias,
      local: Boolean(entry.local),
      ...(entry.hub
        ? {
            hub: true,
            owner: entry.owner,
            ...(entry.swarmId !== undefined ? { swarmId: entry.swarmId } : {}),
          }
        : {}),
    }));
    emit(
      {
        ...result,
        swarms: jsonSwarms,
      },
      [
        ...alignedRows(
          result.swarms.map((entry) => [
            `${entry.cid === result.effectiveCurrent ? "*" : " "} ${entry.alias ?? entry.cid}${entry.local ? " [local]" : entry.hub ? " [hub]" : ""}`,
            entry.cid,
          ]),
        ),
        ...(result.source === "flag" &&
        result.effectiveCurrent !== result.savedCurrent
          ? [
              `Selected via --swarm: ${printable(String(jsonSwarms.find((entry) => entry.configUrl === result.effectiveCurrent)?.alias ?? result.effectiveCurrent ?? "(none)"))}; saved default: ${printable(String(jsonSwarms.find((entry) => entry.configUrl === result.savedCurrent)?.alias ?? result.savedCurrent ?? "(none)"))}.`,
            ]
          : []),
      ].join("\n"),
    );
    return 0;
  }

  switch (parsed.path) {
    // ---- profile show / profile set (account-level when --swarm omitted; Hub member-level when Hub --swarm passed) ----
    case "profile show":
    case "profile set": {
      const isSet = parsed.path === "profile set";
      if (parsed.flags.swarm !== undefined) {
        if (
          parsed.flags.swarm === "local" ||
          isLocalSwarm(parsed.flags.swarm)
        ) {
          throw new HostError(
            "Local swarm uses the account profile directly. Omit --swarm to view or update your account profile.",
            2,
            "INVALID_ARGUMENT",
          );
        }
        const targetUrl = resolveSwarm(parsed.flags.swarm);
        const hubEntry = registeredSwarms.find(
          (entry) => entry.hub && entry.cid === targetUrl,
        );
        if (!hubEntry) {
          throw new HostError(
            `Unknown Hub Swarm "${parsed.flags.swarm}". Connect first with ipab swarm connect <hub-url> --owner-key <owner-pubkey> --alias <alias>.`,
          );
        }
        const hubRef = hubEntry.alias ?? targetUrl;
        const identity = (await client.swarms.identity({
          ndjson: true,
        })) as {
          publicKey: string;
        };
        if (!isSet) {
          const membersResult = (await client.swarms.members(
            { swarm: hubRef },
            { ndjson: true },
          )) as {
            members: Array<{
              publicKey: string;
              profile?: { name?: string; description?: string };
            }>;
          };
          const self = membersResult.members.find(
            (m) => m.publicKey === identity.publicKey,
          );
          const name = self?.profile?.name ?? "";
          const description = self?.profile?.description ?? "";
          emit(
            {
              scope: "swarm",
              swarm: targetUrl,
              alias: hubRef,
              publicKey: identity.publicKey,
              name,
              description,
            },
            [
              `Swarm: ${hubRef} (${targetUrl})`,
              `Name: ${name}`,
              `Description: ${description}`,
              `Public key: ${identity.publicKey}`,
            ].join("\n"),
          );
          break;
        }
        const nameOpt =
          typeof parsed.options.name === "string"
            ? parsed.options.name
            : undefined;
        const descriptionOpt =
          typeof parsed.options.description === "string"
            ? parsed.options.description
            : undefined;
        let resolvedName = nameOpt;
        if (!resolvedName) {
          const membersResult = (await client.swarms.members(
            { swarm: hubRef },
            { ndjson: true },
          )) as {
            members: Array<{
              publicKey: string;
              profile?: { name?: string; description?: string };
            }>;
          };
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
        const result = await client.swarms.hubProfile({
          swarm: hubRef,
          name: resolvedName,
          ...(descriptionOpt !== undefined
            ? { description: descriptionOpt }
            : {}),
        });
        emit(
          {
            scope: "swarm",
            swarm: targetUrl,
            alias: hubRef,
            publicKey: identity.publicKey,
            name: result.name,
            ...(descriptionOpt !== undefined
              ? { description: descriptionOpt }
              : {}),
            seq: result.seq,
            headCid: result.headCid,
          },
          `Updated Hub profile "${result.name}" on ${hubRef} (seq ${result.seq}, HEAD ${result.headCid}).`,
        );
        break;
      }
      if (!isSet) {
        const profile = (await client.swarms.identity({
          ndjson: true,
        })) as {
          name: string;
          description: string;
          publicKey: string;
          updatedAt: string | null;
        };
        emit(
          {
            scope: "account",
            publicKey: profile.publicKey,
            name: profile.name,
            description: profile.description,
            profile,
            localPersisted: profile.updatedAt !== null,
          },
          `Name: ${printable(profile.name)}\nDescription: ${printable(profile.description)}\nPublic key: ${profile.publicKey}`,
        );
      } else {
        const changes = {
          ...(typeof parsed.options.name === "string"
            ? { name: parsed.options.name }
            : {}),
          ...(typeof parsed.options.description === "string"
            ? { description: parsed.options.description }
            : {}),
        };
        const result = (await client.swarms.governance("profile", changes, {
          ndjson: true,
        })) as Awaited<ReturnType<typeof updateAccountProfile>>;
        emit(
          {
            scope: "account",
            publicKey: result.profile.publicKey,
            name: result.profile.name,
            description: result.profile.description,
            ...result,
          },
          [
            `Name: ${printable(result.profile.name)}`,
            `Description: ${printable(result.profile.description)}`,
            "Personal profile saved locally.",
            ...result.swarms.map(
              (entry) =>
                `${entry.configUrl}: ${entry.synchronized ? "synchronized" : `FAILED: ${entry.error}`}`,
            ),
          ].join("\n"),
        );
        if (result.swarms.some((entry) => !entry.synchronized)) {
          io.err(
            "Profile saved locally, but some Swarms failed. Retry the profile update to synchronize.",
          );
          return 1;
        }
      }
      break;
    }

    // ---- swarm join / connect / use / rm / status / sync / member list ----
    case "swarm join": {
      const result = await client.swarms.hubJoin({
        url: first!,
        owner: String(parsed.options["owner-key"]),
        ...(typeof parsed.options.name === "string"
          ? { name: parsed.options.name }
          : {}),
        ...(typeof parsed.options.note === "string"
          ? { note: parsed.options.note }
          : {}),
        ...(typeof parsed.options["join-code"] === "string"
          ? { joinCode: parsed.options["join-code"] }
          : {}),
        ...(typeof parsed.options.alias === "string"
          ? { alias: parsed.options.alias }
          : {}),
        ...(typeof parsed.options["swarm-id"] === "string"
          ? { swarmId: parsed.options["swarm-id"] }
          : {}),
      });
      emit(
        result,
        [
          `Submitted join request ${result.requestId} to ${result.url}`,
          `  Alias: ${result.alias}`,
          `  Public Key: ${result.publicKey}`,
          `  Expires At: ${result.expiresAt}`,
        ].join("\n"),
      );
      break;
    }

    case "swarm connect": {
      const result = await client.swarms.hubConnect({
        url: first!,
        owner: String(parsed.options["owner-key"]),
        ...(typeof parsed.options.alias === "string"
          ? { alias: parsed.options.alias }
          : {}),
        ...(typeof parsed.options["swarm-id"] === "string"
          ? { swarmId: parsed.options["swarm-id"] }
          : {}),
      });
      emit(
        result,
        [
          `Connected to Hub Swarm "${result.name}" (${result.alias})`,
          `  URL: ${result.url}`,
          `  Swarm ID: ${result.swarmId}`,
          `  Authority Epoch: ${result.authorityEpoch}`,
          `  HEAD (seq ${result.seq}): ${result.headCid}`,
        ].join("\n"),
      );
      break;
    }

    case "swarm use": {
      const resolvedUrl = resolveSwarm(first!);
      const registered = registeredSwarms.find(
        (entry) => entry.cid === resolvedUrl,
      );
      if (!registered) {
        throw new HostError(
          `Unknown Swarm "${first!}". Run ipab swarm list or connect a Hub Swarm with ipab swarm connect.`,
        );
      }
      await client.host.setConfig("swarm.default", resolvedUrl, {
        fromString: true,
      });
      const result = selection(resolvedUrl);
      emit(
        registered.hub
          ? {
              ...result,
              alias: registered.alias,
              hub: true,
            }
          : result,
        registered.hub
          ? `Saved current Hub swarm: ${registered.alias} (${resolvedUrl})`
          : `Saved current swarm: ${result.savedCurrent}`,
      );
      if (result.source === "flag" || result.source === "env") {
        io.err(
          `The saved default is overridden by ${result.source}: ${result.effectiveCurrent}.`,
        );
      }
      break;
    }

    case "swarm rm": {
      const result = (await client.swarms.remove({
        swarm: first!,
      })) as {
        removed: string;
        savedCurrent: string | null;
        hub?: boolean;
      };
      emit(
        result,
        result.hub
          ? `Removed Hub Swarm registration ${result.removed}.`
          : `Removed registration ${result.removed}. Credentials, content and remote membership are unchanged.`,
      );
      break;
    }

    case "swarm status": {
      const cid = requireSwarm();
      const status = (await client.swarms.status(
        {
          swarm: cid,
          refresh: Boolean(parsed.options.refresh),
        },
        { ndjson: true },
      )) as
        | (Awaited<ReturnType<typeof inspectSwarmStatus>> & {
            meta?: {
              appPath?: string;
              bindingPath?: string;
              templatePath?: string;
              registryPath?: string;
              skillPath?: string;
              rootVersion?: 7 | 8;
            } | null;
          })
        | {
            mode: "hub";
            alias: string;
            url: string;
            swarmId: string;
            name: string;
            owner: string;
            hubPublicKey: string | null;
            authorityEpoch: number;
            seq: number;
            headCid: string;
            fsRootCid: string;
            limits: Record<string, unknown>;
            meta?: {
              appPath?: string;
              bindingPath?: string;
              templatePath?: string;
              registryPath?: string;
              skillPath?: string;
              rootVersion?: 7 | 8;
            } | null;
            offline?: boolean;
          };
      if ("mode" in status && status.mode === "hub") {
        const meta = status.meta ?? null;
        emit(
          status,
          [
            "Swarm",
            `  Mode: hub${status.offline ? " (offline verified cache)" : " (Daemon-managed HTTP client)"}`,
            `  Alias: ${status.alias}`,
            `  Name: ${status.name}`,
            `  URL: ${status.url}`,
            `  Swarm ID: ${status.swarmId}`,
            `  Owner: ${status.owner}`,
            ...(status.hubPublicKey
              ? [`  Hub Public Key: ${status.hubPublicKey}`]
              : []),
            `  Authority Epoch: ${status.authorityEpoch}`,
            `  HEAD (seq ${status.seq}): ${status.headCid}`,
            `  FS Root: ${status.fsRootCid}`,
            ...(meta
              ? [
                  "",
                  "Meta",
                  ...(meta.rootVersion !== undefined
                    ? [`  Root Version: v${meta.rootVersion}`]
                    : []),
                  ...(meta.appPath ? [`  App Path: ${meta.appPath}`] : []),
                  ...(meta.bindingPath || meta.registryPath
                    ? [
                        `  Binding Path: ${meta.bindingPath ?? meta.registryPath}`,
                      ]
                    : []),
                  ...(meta.templatePath
                    ? [`  Template Path: ${meta.templatePath}`]
                    : []),
                  ...(meta.skillPath
                    ? [`  Skill Path: ${meta.skillPath}`]
                    : []),
                ]
              : []),
          ].join("\n"),
        );
      } else {
        const meta = status.meta ?? null;
        emit(
          {
            mode: "local",
            configUrl: cid,
            root: status.head.root,
            valueCid: status.head.cid,
            properties: {
              name: status.config.name,
              description: status.config.description,
            },
            local: status.local,
            meta,
          },
          [
            "Swarm",
            "  Mode: local (built-in single-machine Swarm)",
            `  Name: ${printable(status.config.name)}`,
            `  Description: ${printable(status.config.description)}`,
            "  Config URL:",
            `    ${cid}`,
            "",
            "Content",
            "  HEAD (publication root):",
            `    ${status.head.root}`,
            "  Content CID (HEAD value):",
            `    ${status.head.cid}`,
            `  Names: ${status.local.names} (Apps: ${status.local.apps}, Templates: ${status.local.templates}, Skills: ${status.local.skills} [global: ${status.local.globalSkills}, types: ${status.local.typeSkills}], Bindings: ${status.local.registrations})`,
            ...(meta
              ? [
                  "",
                  "Meta",
                  ...(meta.rootVersion !== undefined
                    ? [`  Root Version: v${meta.rootVersion}`]
                    : []),
                  ...(meta.appPath ? [`  App Path: ${meta.appPath}`] : []),
                  ...(meta.bindingPath || meta.registryPath
                    ? [
                        `  Binding Path: ${meta.bindingPath ?? meta.registryPath}`,
                      ]
                    : []),
                  ...(meta.templatePath
                    ? [`  Template Path: ${meta.templatePath}`]
                    : []),
                  ...(meta.skillPath
                    ? [`  Skill Path: ${meta.skillPath}`]
                    : []),
                ]
              : []),
          ].join("\n"),
        );
      }
      break;
    }

    case "swarm sync": {
      const cid = requireSwarm();
      const result = await client.swarms.sync({ swarm: cid }, { ndjson: true });
      emit(
        result,
        result.updated
          ? `Synced Swarm "${result.swarm}": ${result.previousHeadCid ?? "(none)"} -> ${result.headCid}.`
          : `Swarm "${result.swarm}" is up to date at ${result.headCid}.`,
      );
      break;
    }

    case "swarm member list": {
      const result = (await client.swarms.members(
        {
          swarm: requireSwarm(),
          refresh: Boolean(parsed.options.refresh),
        },
        { ndjson: true },
      )) as
        | Awaited<ReturnType<typeof swarmMembers>>
        | {
            mode: "hub";
            alias: string;
            url: string;
            members: Array<{
              publicKey: string;
              permissions: string[];
              profile?: { name?: string };
            }>;
          };
      if ("mode" in result && result.mode === "hub") {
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
      } else {
        emit(
          result,
          [
            "Swarm: local (Built-in single-machine Swarm)",
            "Mode: local",
            "Members: local user only (single-machine; no remote collaborators)",
          ].join("\n"),
        );
      }
      break;
    }

    case "store usage": {
      const result = await client.store.usage();
      emit(
        result,
        `Cached blocks: ${storageBytes(result.cachedBytes)}\nRetained blocks (deduplicated): ${storageBytes(result.pinnedBytes)}`,
      );
      break;
    }

    case "store gc": {
      const result = await client.store.gc({ ndjson: true });
      emit(
        result,
        `Removed ${result.removedBlocks} blocks; reclaimed ${storageBytes(result.reclaimedBytes)}.`,
      );
      break;
    }

    case "config get": {
      const selected = first
        ? items.filter((item) => item.key === first)
        : items;
      emit(
        { items: selected },
        table(
          ["KEY", "VALUE", "SOURCE"],
          selected.map((item) => [item.key, String(item.value), item.source]),
          "No configuration values.",
        ),
      );
      break;
    }

    case "config set": {
      const key = configKey(first!);
      const rawInput = second!;
      parseValue(key, rawInput, true);
      const updated = await client.host.setConfig(key, rawInput, {
        fromString: true,
      });
      const currentSource = items.find((item) => item.key === key)!.source;
      const maskSource =
        currentSource === "env" || currentSource === "flag"
          ? currentSource
          : updated.effectiveSource === "env" ||
              updated.effectiveSource === "flag"
            ? updated.effectiveSource
            : undefined;
      if (maskSource) {
        io.err(`Warning: saved user value is masked by ${maskSource}.`);
      }
      const display = {
        key: updated.key,
        value: updated.value,
        source: updated.source,
      };
      emit(
        display,
        `Saved ${key} = ${printable(String(display.value))} (user).`,
      );
      break;
    }

    case "config reset": {
      await client.host.resetConfig(configKey(first!));
      emit({ reset: [first] }, `Reset user override: ${first}.`);
      break;
    }

    default:
      return undefined;
  }
  return 0;
}
