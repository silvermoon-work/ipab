import { run, testArgs } from "./lib/run.mjs";

run("vitest", [...testArgs, "--coverage"]);
