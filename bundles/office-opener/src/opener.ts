import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { encodeSchema } from "@ipab/bundle";
import type { AppContext } from "../../../apps/cli/dist/context.js";
import formats from "./formats.json" with { type: "json" };

export async function exportDocument(
  context: Pick<AppContext, "inspectBundle" | "readFile">,
  cid: string,
  directory = join(homedir(), ".ipab", "office-documents"),
): Promise<string> {
  const bundle = await context.inspectBundle(cid);
  if (bundle.cid !== cid)
    throw new Error("Office Opener requires one exact content Bundle CID.");
  let extension: string | undefined;
  for (const [candidate, type] of Object.entries(formats)) {
    if ((await encodeSchema(type)).cid.toString() === bundle.schemaCid) {
      extension = candidate;
      break;
    }
  }
  if (!extension)
    throw new Error(`Unsupported Office Bundle type: ${bundle.schemaCid}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(join(directory, "document-"));
  const file = join(folder, `document.${extension}`);
  try {
    const stream = await context.readFile(bundle.cid, bundle.entry);
    await pipeline(
      Readable.fromWeb(stream),
      createWriteStream(file, { flags: "wx", mode: 0o600 }),
    );
    return file;
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

export async function openDocument(
  file: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  let command: string;
  let args: string[];
  if (platform === "win32") {
    command = "powershell.exe";
    args = [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:IPAB_OFFICE_DOCUMENT",
    ];
  } else if (platform === "darwin") {
    command = "open";
    args = ["--", file];
  } else if (platform === "linux") {
    command = "xdg-open";
    args = [file];
  } else {
    throw new Error(`Unsupported operating system: ${platform}`);
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, IPAB_OFFICE_DOCUMENT: file },
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${command} failed (${signal ?? code}); local copy retained at ${file}`,
          ),
        );
    });
  });
}
