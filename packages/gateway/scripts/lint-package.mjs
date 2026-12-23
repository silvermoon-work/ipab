import { readFile } from "node:fs/promises";
import { publint } from "publint";
import { formatMessage } from "publint/utils";

const pkgDir = process.cwd();
const pkg = JSON.parse(await readFile(`${pkgDir}/package.json`, "utf8"));
const { messages } = await publint({ pkgDir, strict: true });

for (const message of messages) {
  const formatted = formatMessage(message, pkg);
  if (formatted) {
    console.error(formatted);
  }
}

if (messages.length > 0) {
  process.exitCode = 1;
}
