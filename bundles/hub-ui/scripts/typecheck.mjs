import { run } from "./lib/run.mjs";

run("tsc", ["--noEmit", "--project", "tsconfig.json"]);
