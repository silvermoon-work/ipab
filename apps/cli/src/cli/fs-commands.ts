import { HostError } from "@ipab/host-client";
import {
  fsCat,
  fsGet,
  fsLs,
  fsRm,
  fsSet,
  fsStat,
  parseKernelTarget,
} from "../kernel-content.js";
import { isBinaryBuffer } from "../path-tools.js";
import {
  parseContentSpace,
  rejectPrivateBinding,
  requireLocalContent,
  selectContent,
  transferContent,
} from "../private-content.js";
import type { CliCommandContext } from "./context.js";
import { storageBytes } from "./format.js";

export async function runFsCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const { parsed, io, emit, withWorkbench, first, second } = ctx;
  const space = parsed.options.private ? "private" : "shared";
  const conditionOptions = {
    ...(typeof parsed.options.expect === "string"
      ? { expect: parsed.options.expect }
      : {}),
    ...(typeof parsed.options["expected-head"] === "string"
      ? { expectedHead: parsed.options["expected-head"] }
      : {}),
    replace: Boolean(parsed.options.replace),
  };

  switch (parsed.path) {
    case "fs scope": {
      const { path, root } = parseKernelTarget(first, {
        allowRoot: true,
        allowEmpty: false,
      });
      if (root !== null)
        throw new HostError(
          "Scope queries require a path, not a CID.",
          2,
          "INVALID_INPUT",
        );
      const scope = await withWorkbench((client) =>
        requireLocalContent(client).scope({ path, space }),
      );
      emit(
        scope,
        `${scope.path}: ${scope.space} (${scope.origin} from ${scope.boundary})`,
      );
      return 0;
    }
    case "fs snapshot": {
      const snapshot = await withWorkbench((client) =>
        selectContent(client, space).content.snapshot(),
      );
      emit(snapshot, `${snapshot.headCid} (cursor: ${snapshot.cursor})`);
      return 0;
    }
    case "fs cp":
    case "fs mv": {
      const from = parseContentSpace(
        parsed.options["from-space"],
        "--from-space",
      );
      const to = parseContentSpace(parsed.options["to-space"], "--to-space");
      const result = await withWorkbench((client) =>
        transferContent(
          client,
          parsed.path === "fs cp" ? "copy" : "move",
          first!,
          second!,
          from,
          to,
          { ...conditionOptions, expose: Boolean(parsed.options.expose) },
        ),
      );
      emit(result, `${to}:${second} (head: ${result.headCid})`);
      return 0;
    }
    case "fs ls": {
      const target = parseKernelTarget(first, {
        allowRoot: true,
        allowEmpty: true,
      });
      const result = await withWorkbench((client) =>
        fsLs(selectContent(client, space), target, {
          all: Boolean(parsed.options.all),
          recursive: Boolean(parsed.options.recursive),
        }),
      );
      const text = result.entries.length
        ? result.entries
            .map(
              (entry) =>
                `${result.recursive ? entry.path : entry.name}\t${entry.cid}\t${entry.kind}`,
            )
            .join("\n")
        : "No entries.";
      emit(result, text);
      return 0;
    }

    case "fs stat": {
      const target = parseKernelTarget(first, {
        allowRoot: true,
        allowEmpty: true,
      });
      const result = await withWorkbench((client) =>
        fsStat(selectContent(client, space), target),
      );
      const lines = [
        `Path: ${result.path}`,
        `CID: ${result.cid}`,
        `Root CID: ${result.rootCid}`,
        `Kind: ${result.kind}`,
        ...(result.size !== null ? [`Size: ${storageBytes(result.size)}`] : []),
        ...(result.entries !== null ? [`Entries: ${result.entries}`] : []),
        ...(result.isBundle
          ? [
              `Bundle: yes`,
              ...(result.tid ? [`TID: ${result.tid}`] : []),
              ...(result.manifest ? [`Title: ${result.manifest.title}`] : []),
              ...(result.manifest ? [`Entry: ${result.manifest.entry}`] : []),
            ]
          : []),
      ];
      emit(result, lines.join("\n"));
      return 0;
    }

    case "fs cat": {
      const target = parseKernelTarget(first, {
        allowRoot: true,
        allowEmpty: false,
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
      const result = await withWorkbench((client) =>
        fsCat(selectContent(client, space), target, {
          entry,
          ...(offset !== undefined ? { offset } : {}),
          ...(bytes !== undefined ? { bytes } : {}),
        }),
      );
      if (!raw && (io.stdoutIsTty ?? io.tty) && isBinaryBuffer(result.bytes)) {
        throw new HostError(
          "Binary content detected on TTY; re-run with --raw or redirect output.",
          1,
          "BINARY_OUTPUT",
        );
      }
      if (io.outBytes) {
        await io.outBytes(result.bytes);
      } else {
        io.out(Buffer.from(result.bytes).toString("utf8"));
      }
      return 0;
    }

    case "fs get": {
      const target = parseKernelTarget(first, {
        allowRoot: true,
        allowEmpty: false,
      });
      const output =
        typeof parsed.options.output === "string"
          ? parsed.options.output
          : undefined;
      if ((space === "private" || parsed.options.car) && output === undefined) {
        throw new HostError(
          "Private and CAR exports require an explicit --output path.",
          2,
          "INVALID_INPUT",
        );
      }
      if (space === "private")
        io.err(
          "Exported data will no longer be protected by the private content space.",
        );
      const result = await withWorkbench((client) =>
        fsGet(selectContent(client, space), target, {
          ...(output !== undefined ? { output } : {}),
          car: Boolean(parsed.options.car),
        }),
      );
      emit(
        result,
        `Exported ${result.kind} (${result.cid}) to ${result.destination} (${result.filesWritten} file(s), ${storageBytes(result.bytesWritten)}).`,
      );
      return 0;
    }

    case "fs set": {
      if (parsed.options["from-space"] !== undefined) {
        const from = parseContentSpace(
          parsed.options["from-space"],
          "--from-space",
        );
        if (from === "private" && space === "shared") rejectPrivateBinding();
        if (from !== space)
          throw new HostError(
            "Use fs cp to copy between content spaces.",
            2,
            "INVALID_INPUT",
          );
        const result = await withWorkbench((client) =>
          transferContent(
            client,
            "copy",
            second!,
            first!,
            from,
            space,
            conditionOptions,
          ),
        );
        emit(result, `${space}:${first} (head: ${result.headCid})`);
        return 0;
      }
      const result = await withWorkbench((client) =>
        fsSet(selectContent(client, space), first!, second!, conditionOptions),
      );
      emit(result, `${result.path} → ${result.cid} (head: ${result.headCid})`);
      return 0;
    }

    case "fs rm": {
      const expect =
        typeof parsed.options.expect === "string"
          ? parsed.options.expect
          : undefined;
      const expectedHead =
        typeof parsed.options["expected-head"] === "string"
          ? parsed.options["expected-head"]
          : undefined;
      const result = await withWorkbench((client) =>
        fsRm(selectContent(client, space), first!, {
          ...(expect !== undefined ? { expect } : {}),
          ...(expectedHead !== undefined ? { expectedHead } : {}),
        }),
      );
      emit(result, `Removed ${result.path} (head: ${result.headCid})`);
      return 0;
    }

    default:
      return undefined;
  }
}
