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
import type { CliCommandContext } from "./context.js";
import { storageBytes } from "./format.js";

export async function runFsCommand(
  ctx: CliCommandContext,
): Promise<number | undefined> {
  const { parsed, io, emit, withWorkbench, first, second } = ctx;

  switch (parsed.path) {
    case "fs ls": {
      const target = parseKernelTarget(first, {
        allowRoot: true,
        allowEmpty: true,
      });
      const result = await withWorkbench("ensure", (client) =>
        fsLs(client, target, {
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
      const result = await withWorkbench("ensure", (client) =>
        fsStat(client, target),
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
      const result = await withWorkbench("ensure", (client) =>
        fsCat(client, target, {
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
      const result = await withWorkbench("ensure", (client) =>
        fsGet(client, target, {
          ...(output !== undefined ? { output } : {}),
        }),
      );
      emit(
        result,
        `Exported ${result.kind} (${result.cid}) to ${result.destination} (${result.filesWritten} file(s), ${storageBytes(result.bytesWritten)}).`,
      );
      return 0;
    }

    case "fs set": {
      const expect =
        typeof parsed.options.expect === "string"
          ? parsed.options.expect
          : undefined;
      const expectedHead =
        typeof parsed.options["expected-head"] === "string"
          ? parsed.options["expected-head"]
          : undefined;
      const result = await withWorkbench("ensure", (client) =>
        fsSet(client, first!, second!, {
          replace: Boolean(parsed.options.replace),
          ...(expect !== undefined ? { expect } : {}),
          ...(expectedHead !== undefined ? { expectedHead } : {}),
        }),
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
      const result = await withWorkbench("ensure", (client) =>
        fsRm(client, first!, {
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
