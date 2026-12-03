import { run } from "./lib/run.mjs";

run("../../node_modules/typescript/bin/tsc", [
  "--noEmit",
  "--project",
  "tsconfig.json",
]);
