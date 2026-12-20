import { createInterface } from "node:readline/promises";
import stringWidth from "string-width";
import { renderHelp } from "../cli-spec.js";
import { readSecretStream } from "../config-secret.js";
import { syntax } from "@ipab/host-client";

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
