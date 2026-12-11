import { access } from "node:fs/promises";

try {
  await access("/home/lab/.ready");
} catch (error) {
  console.error("Testlab health check failed:", error);
  process.exitCode = 1;
}
