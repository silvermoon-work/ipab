import { run } from "./lib/tasks.mjs";
run("typescript/bin/tsc", ["--noEmit", "--project", "tsconfig.json"]);
