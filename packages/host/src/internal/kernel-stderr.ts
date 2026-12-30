import type { ChildProcess } from "node:child_process";

const MAX_STDERR_BYTES = 8 * 1024;

export function attachStderrCollector(child: ChildProcess): () => string {
  const chunks: Buffer[] = [];
  let collected = 0;
  let truncated = false;
  child.stderr?.on("data", (chunk: Buffer | string) => {
    if (collected >= MAX_STDERR_BYTES) {
      truncated = true;
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    const remaining = MAX_STDERR_BYTES - collected;
    if (buf.length > remaining) {
      chunks.push(buf.subarray(0, remaining));
      collected = MAX_STDERR_BYTES;
      truncated = true;
    } else {
      chunks.push(buf);
      collected += buf.length;
    }
  });
  return () => {
    const text = Buffer.concat(chunks, collected).toString("utf8").trim();
    if (!text) return "";
    return truncated ? `${text} (truncated)` : text;
  };
}
