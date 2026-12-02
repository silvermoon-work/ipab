import { test } from "./lib/tasks.mjs";
test(["--tags-filter", "(unit or mock) and !release-e2e"]);
