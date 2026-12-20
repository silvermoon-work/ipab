import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.kind === "request") {
    const text = Buffer.from(msg.payload.data, "base64url").toString("utf8");
    const reply = Buffer.from(`echo:${text}`, "utf8").toString("base64url");
    process.stdout.write(
      `${JSON.stringify({ kind: "response", id: msg.id, payload: { data: reply } })}\n`,
    );
  } else if (msg.kind === "notify") {
    const text = Buffer.from(msg.payload.data, "base64url").toString("utf8");
    process.stderr.write(`notify:${text}\n`);
  } else if (msg.kind === "stop") {
    process.stderr.write("graceful-stop\n");
    process.exit(0);
  }
});
