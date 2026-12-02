import { run } from "./lib/run.mjs";
run("../../node_modules/typescript/bin/tsc", [
  "--project",
  "tsconfig.build.json",
]);
