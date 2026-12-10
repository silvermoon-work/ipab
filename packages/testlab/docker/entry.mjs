import { mkdir, writeFile } from "node:fs/promises";

process.umask(0o077);
await mkdir("/home/lab/state", { recursive: true, mode: 0o700 });
if (process.argv[2] === "client") {
  await writeFile("/home/lab/.ready", "1");
  setInterval(() => {}, 60_000);
} else {
  throw new Error("Expected client role.");
}
