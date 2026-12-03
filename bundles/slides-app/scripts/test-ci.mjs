import { run, testArgs } from "./lib/run.mjs";

run("vitest", [
  ...testArgs,
  "--tags-filter",
  "(unit or mock) and !release-e2e",
]);
