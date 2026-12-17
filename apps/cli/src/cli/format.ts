import { createInterface } from "node:readline/promises";
import type { IpfsStore } from "@ipab/ipfs-store";
import stringWidth from "string-width";
import { renderHelp } from "../cli-spec.js";
import { readSecretStream } from "../config-secret.js";
import { HostError, syntax } from "../host-error.js";
import { formatNameReference } from "../name-reference.js";
import type { RunRecord } from "../state.js";
import type { searchNames } from "../swarm.js";

export interface IO {
  out(text: string): void;
  outBytes?(chunk: Uint8Array): void | Promise<void>;
  err(text: string, progress?: boolean): void;
  tty: boolean;
  stdoutIsTty?: boolean;
  columns?(): number | undefined;
  confirm(text: string, signal?: AbortSignal): Promise<boolean>;
  readSecret?(): Promise<string>;
  requestInput?(): AsyncIterable<string | Uint8Array>;
}

let progressLine = false;
export const processIO: IO = {
  out(text) {
    process.stdout.write(`${text}\n`);
  },
  outBytes(chunk) {
    if (chunk.byteLength === 0) return;
    if (!process.stdout.write(chunk)) {
      return new Promise<void>((resolveDrain) => {
        process.stdout.once("drain", resolveDrain);
      });
    }
    return;
  },
  err(text, progress = false) {
    if (progress && process.stderr.isTTY) {
      const width =
        (process.stderr.columns > 1 ? process.stderr.columns : 80) - 1;
      process.stderr.write(`\r\x1b[2K${text.slice(0, width)}`);
      progressLine = true;
    } else {
      process.stderr.write(`${progressLine ? "\n" : ""}${text}\n`);
      progressLine = false;
    }
  },
  tty: Boolean(process.stdin.isTTY && process.stderr.isTTY),
  stdoutIsTty: Boolean(process.stdout.isTTY),
  columns() {
    return process.stdout.columns;
  },
  requestInput() {
    if (process.stdin.isTTY) {
      syntax("Pipe input into stdin or pass a file path.");
    }
    return process.stdin;
  },
  async readSecret() {
    if (process.stdin.isTTY) {
      syntax("Pipe secret input into stdin instead of passing it on the CLI.");
    }
    return readSecretStream(process.stdin);
  },
  async confirm(text, signal) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      const answer = await rl.question(`${text} [y/N] `, {
        ...(signal ? { signal } : {}),
      });
      return /^y(?:es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  },
};

export function help(path = ""): string {
  const rendered = renderHelp(path);
  if (!rendered) syntax(`Unknown command "${path}".`);
  return rendered;
}

export function printable(text: string): string {
  return [...text]
    .map((char) =>
      char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127
        ? JSON.stringify(char).slice(1, -1)
        : char,
    )
    .join("");
}

export function formatSearchResults(
  matches: Awaited<ReturnType<typeof searchNames>>["matches"],
): string {
  return matches.length
    ? alignedRows(
        matches.map((match) => [
          match.alias ?? match.swarm,
          match.name,
          match.targetCid,
        ]),
      )
        .map((row, index) => {
          const match = matches[index]!;
          return `${row}\n  ipab fs get ${formatNameReference(match.alias ?? match.swarm, match.name)}`;
        })
        .join("\n")
    : "No matching Names.";
}

export function runTime(value: string, field: "start" | "end"): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw new HostError(`Execution record has an invalid ${field} time.`);
  const pad = (part: number): string => String(part).padStart(2, "0");
  const day = [
    String(date.getFullYear()).padStart(4, "0"),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(pad)
    .join(":");
  const offset = -date.getTimezoneOffset();
  const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
  return `${day} ${time} ${zone}`;
}

export function runDuration(
  record: Pick<RunRecord, "startedAt" | "endedAt">,
): string {
  const started = Date.parse(record.startedAt);
  if (!Number.isFinite(started))
    throw new HostError("Execution record has an invalid start time.");
  const duration = Date.parse(record.endedAt) - started;
  if (!Number.isFinite(duration) || duration < 0)
    throw new HostError("Execution record has an invalid duration.");
  return `${Math.floor(duration / 1000)}s`;
}

export function storageBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let scaled = bytes;
  let unit = 0;
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit++;
  }
  const exact = bytes.toLocaleString("en-US");
  return unit === 0
    ? `${exact} bytes`
    : `${scaled.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${units[unit]} (${exact} bytes)`;
}

export function alignedRows(rows: string[][]): string[] {
  const cells = rows.map((row) => row.map(printable));
  const widths = (cells[0] ?? []).map((_, column) =>
    cells.reduce((width, row) => Math.max(width, stringWidth(row[column]!)), 0),
  );
  return cells.map((row) =>
    row
      .map((cell, column) =>
        column === widths.length - 1
          ? cell
          : cell.padEnd(cell.length + widths[column]! - stringWidth(cell)),
      )
      .join("  "),
  );
}

export function shortCid(cid: string): string {
  return cid.length > 18 ? `${cid.slice(0, 12)}…${cid.slice(-4)}` : cid;
}

export function table(
  headers: string[],
  rows: string[][],
  empty: string,
): string {
  return rows.length ? alignedRows([headers, ...rows]).join("\n") : empty;
}

export function runDetails(record: RunRecord): string {
  const fields: [string, string][] = [
    ["Run", record.id],
    ["Origin", record.origin],
    ["App CID", record.appCid],
    ["Argv", JSON.stringify(record.argv)],
    ["Started", runTime(record.startedAt, "start")],
    ["Ended", runTime(record.endedAt, "end")],
    ["Duration", runDuration(record)],
    ["Status", record.status],
    [
      "App exit",
      record.appExitCode === null ? "unavailable" : String(record.appExitCode),
    ],
    ["Output CID", record.outputCid ?? "none"],
    ["Mount", record.outputPath ? `ipab://local/${record.outputPath}` : "none"],
    [
      "Retention",
      `${record.retention.state} (${record.retention.owned ? "record-owned" : "not record-owned"})`,
    ],
    [
      "Error",
      record.error
        ? `${record.error.phase}/${record.error.code}: ${record.error.message}`
        : "none",
    ],
  ];
  if (record.retention.owner)
    fields.push(["Retention owner", record.retention.owner]);
  return fields.map(([key, value]) => `${key}: ${printable(value)}`).join("\n");
}

export async function closeStore(
  store: IpfsStore | undefined,
  appExitCode: number | undefined,
): Promise<void> {
  try {
    await store?.close();
  } catch (error) {
    const { message } = await import("../errors.js");
    throw new HostError(
      `Store cleanup failed: ${message(error)}`,
      appExitCode || 1,
      "CLEANUP_FAILED",
      "cleanup",
    );
  }
}
