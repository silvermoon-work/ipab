import { lstat, open, realpath } from "node:fs/promises";
import { dirname } from "node:path";

const [action, path] = process.argv.slice(2);
const parent = await realpath(dirname(path));
if (!parent.startsWith("/home/lab/") && parent !== "/home/lab")
  throw new Error("Copy escapes client HOME.");
if (action === "read") {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
    throw new Error("Copy requires a regular file up to 8 MiB.");
  const file = await open(path, "r");
  try {
    process.stdout.write((await file.readFile()).toString("base64"));
  } finally {
    await file.close();
  }
} else if (action === "write") {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 12 * 1024 * 1024) throw new Error("Copy input exceeded limit.");
    chunks.push(chunk);
  }
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(
      Buffer.from(Buffer.concat(chunks).toString(), "base64"),
    );
  } finally {
    await file.close();
  }
} else throw new Error("Unknown copy action.");
