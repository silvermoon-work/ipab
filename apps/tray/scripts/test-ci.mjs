import { vitest } from "./lib/tools.mjs";

vitest("--tags-filter", "(unit or mock) and !release-e2e");
