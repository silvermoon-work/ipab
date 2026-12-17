import { resolve } from "node:path";
import { CID } from "multiformats/cid";
import { isBuiltinReference } from "../builtin-uri.js";
import { resolveLocalPathIfPresent } from "../cli-daemon.js";
import { HostError } from "../host-error.js";
import { parseNameReference } from "../name-reference.js";
import type { searchNames } from "../swarm.js";
import {
  BINARY_SNIFF_BYTES,
  isBinaryBuffer,
  parseFsReadTarget,
} from "../swarm-fs-path.js";
import type { CliCommandContext } from "./context.js";
import { formatSearchResults, storageBytes } from "./format.js";
import { assertSwarmTargetConsistent } from "./parse.js";

export async function runFsCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const {
    parsed,
    io,
    client,
    closeCliHandle,
    emit,
    registeredSwarms,
    resolveSwarm,
    selectedSwarm,
    requireSwarm,
    explicitRefresh,
    first,
    second,
  } = ctx;

  switch (parsed.path) {
    // ---- fs ls / stat / cat / get / search / set / publish / rm ----
    case "fs ls": {
      const parsedTarget = parseFsReadTarget(first, {
        allowRoot: true,
        allowTrailingSlash: true,
        allowEmpty: true,
      });
      let requestParams: {
        target?: string;
        swarm?: string;
        path?: string;
      };
      if (parsedTarget.mode === "cid") {
        requestParams = {
          target: first!,
          ...(parsed.flags.swarm !== undefined
            ? { swarm: resolveSwarm(parsed.flags.swarm) }
            : {}),
        };
      } else {
        assertSwarmTargetConsistent(
          parsedTarget.swarm,
          parsed.flags.swarm,
          resolveSwarm,
        );
        const targetSwarm =
          parsedTarget.swarm !== undefined
            ? resolveSwarm(parsedTarget.swarm)
            : requireSwarm();
        requestParams = {
          swarm: targetSwarm,
          path: parsedTarget.path,
        };
      }
      const result = await client.swarms.fsLs(
        {
          ...requestParams,
          all: Boolean(parsed.options.all),
          recursive: Boolean(parsed.options.recursive),
          refresh: explicitRefresh,
        },
        { ndjson: true },
      );
      const text = result.entries.length
        ? result.entries
            .map(
              (entry) =>
                `${result.recursive ? entry.path : entry.name}\t${entry.cid ?? "<dir>"}\t${entry.size !== null ? String(entry.size) : entry.kind}`,
            )
            .join("\n")
        : "No entries.";
      emit(result, text);
      if (result.truncated || result.skippedSubtrees > 0) {
        io.err(
          `Listing incomplete: truncated=${String(result.truncated)}, skippedSubtrees=${String(result.skippedSubtrees)}.`,
        );
      }
      break;
    }

    case "fs stat": {
      const parsedTarget = parseFsReadTarget(first, {
        allowRoot: true,
        allowTrailingSlash: true,
      });
      let requestParams: {
        target?: string;
        swarm?: string;
        path?: string;
      };
      if (parsedTarget.mode === "cid") {
        requestParams = {
          ...(first !== undefined ? { target: first } : {}),
          ...(parsed.flags.swarm !== undefined
            ? { swarm: resolveSwarm(parsed.flags.swarm) }
            : {}),
        };
      } else {
        assertSwarmTargetConsistent(
          parsedTarget.swarm,
          parsed.flags.swarm,
          resolveSwarm,
        );
        const targetSwarm =
          parsedTarget.swarm !== undefined
            ? resolveSwarm(parsedTarget.swarm)
            : requireSwarm();
        requestParams = {
          swarm: targetSwarm,
          path: parsedTarget.path,
        };
      }
      const result = await client.swarms.fsStat(
        {
          ...requestParams,
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
        },
        { ndjson: true },
      );
      const statRecord = result as unknown as {
        path: string;
        cid: string | null;
        kind: string;
        size: number | null;
        isBundle?: boolean;
        entryCount?: number;
        entryFile?: string;
        title?: string;
        swarm?: string;
        alias?: string;
        rootCid?: string;
        snapshotVersion?: string;
        headCid?: string;
        seq?: number;
      };
      const lines = [
        `Path: ${statRecord.path || "/"}`,
        `CID: ${statRecord.cid ?? "(virtual)"}`,
        `Kind: ${statRecord.kind}`,
        `Size: ${statRecord.size !== null ? String(statRecord.size) : "unavailable"}`,
        ...(statRecord.kind === "directory" && statRecord.isBundle !== undefined
          ? [`Bundle: ${statRecord.isBundle ? "yes" : "no"}`]
          : []),
        ...(statRecord.title ? [`Title: ${statRecord.title}`] : []),
        ...(statRecord.entryFile ? [`Entry: ${statRecord.entryFile}`] : []),
        ...(statRecord.kind === "directory" &&
        statRecord.entryCount !== undefined
          ? [`Entries: ${statRecord.entryCount}`]
          : []),
        statRecord.snapshotVersion === "cid"
          ? `Source: ipfs://${statRecord.rootCid}`
          : statRecord.snapshotVersion === "hub"
            ? `Swarm: ${statRecord.alias ?? ""} (${statRecord.swarm ?? ""})`
            : `Swarm: ${statRecord.swarm}`,
        ...(statRecord.snapshotVersion === "hub" && statRecord.headCid
          ? [
              `HEAD: ${statRecord.headCid} (seq ${String(statRecord.seq ?? "?")})`,
            ]
          : [
              `Snapshot: ${
                statRecord.snapshotVersion === "cid"
                  ? "direct CID (read-only)"
                  : "unixfs"
              }`,
            ]),
      ];
      emit(result, lines.join("\n"));
      break;
    }

    case "fs cat": {
      const parsedTarget = parseFsReadTarget(first, {
        allowRoot: true,
        allowTrailingSlash: false,
      });
      const entry = Boolean(parsed.options.entry);
      const raw = Boolean(parsed.options.raw);
      const offset =
        typeof parsed.options.offset === "string"
          ? Number(parsed.options.offset)
          : undefined;
      const bytes =
        typeof parsed.options.bytes === "string"
          ? Number(parsed.options.bytes)
          : undefined;

      let requestParams: {
        target?: string;
        swarm?: string;
        path?: string;
      };
      if (parsedTarget.mode === "cid") {
        requestParams = {
          ...(first !== undefined ? { target: first } : {}),
          ...(parsed.flags.swarm !== undefined
            ? { swarm: resolveSwarm(parsed.flags.swarm) }
            : {}),
        };
      } else {
        assertSwarmTargetConsistent(
          parsedTarget.swarm,
          parsed.flags.swarm,
          resolveSwarm,
        );
        const targetSwarm =
          parsedTarget.swarm !== undefined
            ? resolveSwarm(parsedTarget.swarm)
            : requireSwarm();
        requestParams = {
          ...(first !== undefined ? { target: first } : {}),
          swarm: targetSwarm,
        };
      }

      const writeRaw = async (chunk: Uint8Array): Promise<void> => {
        if (chunk.byteLength === 0) return;
        if (io.outBytes) {
          await io.outBytes(chunk);
        } else {
          process.stdout.write(chunk);
        }
      };

      const catResponse = await client.swarms.fsCat({
        ...requestParams,
        ...(offset !== undefined ? { offset } : {}),
        ...(bytes !== undefined ? { limit: bytes } : {}),
        ...(entry ? { entry: true } : {}),
        raw,
        ...(explicitRefresh !== undefined ? { refresh: explicitRefresh } : {}),
      });

      const stdoutIsTty = io.stdoutIsTty ?? io.tty;
      if (!raw && stdoutIsTty) {
        const sniffChunks: Uint8Array[] = [];
        let sniffBytes = 0;
        let sniffPassed = false;
        for await (const chunk of catResponse.stream) {
          if (sniffPassed) {
            await writeRaw(chunk);
            continue;
          }
          sniffChunks.push(chunk);
          sniffBytes += chunk.byteLength;
          if (sniffBytes >= BINARY_SNIFF_BYTES) {
            const combined = Buffer.concat(sniffChunks);
            if (
              isBinaryBuffer(combined.subarray(0, BINARY_SNIFF_BYTES), false)
            ) {
              catResponse.abort();
              throw new HostError(
                "Refusing to write binary content to a terminal. Redirect output, pipe to another command, or pass --raw.",
                1,
                "BINARY_OUTPUT",
                "state",
              );
            }
            sniffPassed = true;
            await writeRaw(combined);
            sniffChunks.length = 0;
          }
        }
        if (!sniffPassed && sniffChunks.length > 0) {
          const combined = Buffer.concat(sniffChunks);
          if (isBinaryBuffer(combined, true)) {
            throw new HostError(
              "Refusing to write binary content to a terminal. Redirect output, pipe to another command, or pass --raw.",
              1,
              "BINARY_OUTPUT",
              "state",
            );
          }
          await writeRaw(combined);
        }
      } else {
        for await (const chunk of catResponse.stream) {
          await writeRaw(chunk);
        }
      }
      break;
    }

    case "fs get": {
      const destination =
        typeof parsed.options.output === "string"
          ? resolve(parsed.options.output)
          : undefined;
      let uriSwarm: string | undefined;
      if (!isBuiltinReference(first!)) {
        try {
          CID.parse(first!);
        } catch {
          const parsedTarget = parseFsReadTarget(first, {
            allowRoot: true,
            allowTrailingSlash: true,
          });
          if (parsedTarget.mode === "swarm") {
            uriSwarm = parsedTarget.swarm;
          }
        }
      }
      assertSwarmTargetConsistent(uriSwarm, parsed.flags.swarm, resolveSwarm);
      const targetSwarm =
        uriSwarm !== undefined ? resolveSwarm(uriSwarm) : selectedSwarm;
      const result = await client.store.export(
        {
          mode: "get",
          target: first!,
          ref: first!,
          ...(destination !== undefined ? { destination } : {}),
          ...(targetSwarm ? { swarm: targetSwarm } : {}),
          raw: Boolean(parsed.options.raw),
          ...(explicitRefresh !== undefined
            ? { refresh: explicitRefresh }
            : {}),
        },
        { ndjson: true },
      );
      await closeCliHandle();
      const destPath = result.destination;
      const kindLabel = result.kind ?? "content";
      const filesCount = result.filesWritten;
      const bytesCount = result.bytesWritten;
      emit(
        result,
        filesCount !== undefined && bytesCount !== undefined
          ? `Exported ${kindLabel} (${filesCount} file(s), ${storageBytes(bytesCount)}) to ${destPath}`
          : destPath,
      );
      break;
    }

    case "fs search": {
      const result = (await client.swarms.search(
        {
          ...(parsed.options["all-swarms"]
            ? { swarms: registeredSwarms.map((entry) => entry.cid) }
            : { swarm: requireSwarm() }),
          q: first!,
          ...(typeof parsed.options.prefix === "string"
            ? { prefix: parsed.options.prefix }
            : {}),
          ...(typeof parsed.options.kind === "string"
            ? {
                kind: parsed.options.kind as "all" | "bundle" | "dir" | "file",
              }
            : {}),
          ...(typeof parsed.options.schema === "string"
            ? { schemaCid: parsed.options.schema }
            : {}),
          ...(typeof parsed.options.limit === "string"
            ? { limit: parsed.options.limit }
            : {}),
          ...(typeof parsed.options.offset === "string"
            ? { offset: parsed.options.offset }
            : {}),
          refresh: explicitRefresh,
        },
        { ndjson: true },
      )) as Awaited<ReturnType<typeof searchNames>>;
      emit(result, formatSearchResults(result.matches));
      break;
    }

    case "fs set": {
      const target =
        typeof parsed.options.source === "string"
          ? { source: await resolveLocalPathIfPresent(parsed.options.source) }
          : { cid: second! };
      const result = await client.swarms.fsSet(
        {
          swarm: requireSwarm(),
          path: first!,
          ...target,
          ...(typeof parsed.options.expect === "string"
            ? { expect: parsed.options.expect }
            : {}),
          ...(parsed.options.replace ? { replace: true } : {}),
        },
        { ndjson: true },
      );
      emit(
        result,
        result.changed
          ? `Set ${result.path} -> ${result.cid} (HEAD ${result.headCid})`
          : `Unchanged ${result.path} -> ${result.cid} (HEAD ${result.headCid})`,
      );
      break;
    }

    case "fs publish": {
      const named = parseNameReference(first!);
      const targetSwarm = named?.swarm
        ? resolveSwarm(named.swarm)
        : requireSwarm();
      const source = await resolveLocalPathIfPresent(second!);
      const result = await client.swarms.fsSet(
        {
          swarm: targetSwarm,
          kind: "publish",
          name: first!,
          source,
          ...(typeof parsed.options.expect === "string"
            ? { expect: parsed.options.expect }
            : {}),
        },
        { ndjson: true },
      );
      emit(result, result.cid);
      break;
    }

    case "fs rm": {
      const result = await client.swarms.fsRm(
        {
          swarm: requireSwarm(),
          path: first!,
          ...(typeof parsed.options.expect === "string"
            ? { expect: parsed.options.expect }
            : {}),
        },
        { ndjson: true },
      );
      emit(
        result,
        `Removed ${result.path} (was ${result.removedCid}, HEAD ${result.headCid})`,
      );
      break;
    }

    default:
      return undefined;
  }
  return 0;
}
