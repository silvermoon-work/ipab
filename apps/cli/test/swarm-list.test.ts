import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { State } from "../src/state.js";

vi.mock("@ipab/bundle", () => {
  throw new Error("swarm list must not load Bundle validation");
});
vi.mock("../src/builtins.js", () => {
  throw new Error("swarm list must not load built-in content");
});
vi.mock("../src/swarm.js", () => {
  throw new Error("swarm list must not load Swarm networking");
});
vi.mock("../src/runtime.js", () => {
  throw new Error("swarm list must not load App execution");
});
vi.mock("../src/state-storage.js", () => ({
  openStateStorage(directory: string) {
    mkdirSync(directory, { recursive: true });
    return join(directory, "state.sqlite");
  },
}));

describe("lightweight swarm list", { tags: ["mock"] }, () => {
  let root: string;
  let directory: string;
  const configUrl = "https://example.test/v1/0123456789abcdef/0123456789abcdef";

  beforeEach(async () => {
    mkdirSync(resolve(".test-work"), { recursive: true });
    root = await mkdtemp(join(resolve(".test-work"), "swarm-list-"));
    directory = join(root, "state");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function list(args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const io: IO = {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      tty: false,
      confirm: () => Promise.resolve(false),
    };
    const code = await runCli(
      ["--state-dir", directory, ...args, "swarm", "list"],
      io,
      {},
    );
    expect(err).toEqual([]);
    expect(code).toBe(0);
    return out.join("\n");
  }

  it("lists local state without loading content, networking or execution", async () => {
    expect(JSON.parse(await list(["--json"]))).toEqual({
      swarms: [{ configUrl: LOCAL_SWARM_URL, alias: "local", local: true }],
      savedCurrent: null,
      effectiveCurrent: LOCAL_SWARM_URL,
      source: "default",
    });
    const state = new State(directory);
    try {
      expect(state.localSwarmHead()).toBeUndefined();
    } finally {
      state.close();
    }
  });

  it("preserves saved selection, flag overrides and human output", async () => {
    const state = new State(directory);
    try {
      state.setSwarm("work", configUrl, null);
    } finally {
      state.close();
    }
    expect(JSON.parse(await list(["--json"]))).toMatchObject({
      swarms: [
        { configUrl: LOCAL_SWARM_URL, alias: "local", local: true },
        { configUrl, alias: "work", local: false },
      ],
      savedCurrent: configUrl,
      effectiveCurrent: configUrl,
      source: "user",
    });
    const human = await list([]);
    expect(human).toContain("* work");
    expect(human).toContain(configUrl);
    const out: string[] = [];
    const err: string[] = [];
    const rejected = await runCli(
      ["--state-dir", directory, "--swarm", "local", "swarm", "list"],
      {
        out: (t) => out.push(t),
        err: (t) => err.push(t),
        tty: false,
        confirm: () => Promise.resolve(false),
      },
      {},
    );
    expect(rejected).toBe(2);
  });
});
