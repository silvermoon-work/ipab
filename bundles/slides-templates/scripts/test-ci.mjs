import { test } from "./lib/run.mjs";

test(["--tags-filter", "(unit or mock) and !release-e2e"]);
