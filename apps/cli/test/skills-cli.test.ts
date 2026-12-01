import { describe, expect, it } from "vitest";
import { help, parse } from "../src/cli.js";

describe("Skills CLI grammar", { tags: ["unit"] }, () => {
  it("selects one global Swarm and accepts named sync, repeatable agents and preview flags", () => {
    expect(
      parse([
        "--json",
        "--swarm",
        "work",
        "skills",
        "sync",
        "ipab/skills/ipab",
        "--agent",
        "github-copilot",
        "--agent",
        "claude-code",
        "--dry-run",
        "--override-existing",
        "--yes",
        "--no-force",
      ]),
    ).toMatchObject({
      path: "skills sync",
      flags: { json: true, swarm: "work" },
      positional: ["ipab/skills/ipab"],
      agents: ["github-copilot", "claude-code"],
      options: {
        "dry-run": true,
        "override-existing": true,
        yes: true,
        "no-force": true,
      },
    });
    expect(parse(["skills", "list", "--force"])).toMatchObject({
      path: "skills list",
      options: { force: true },
    });
    for (const args of [
      ["skills", "sync", "--all"],
      ["skills", "sync", "--agent"],
      ["skills", "list", "unexpected"],
      ["skills", "list", "--agent", "github-copilot"],
      ["skills", "list", "--override-existing"],
      ["skills", "sync", "--override-existing", "--override-existing"],
      ["--swarm", "one", "--swarm", "two", "skills", "list"],
      ["skills", "sync", "--swarm", "work"],
      ["skills", "list", "--force", "--no-force"],
    ])
      expect(() => parse(args)).toThrow();
  });
  it("documents installer consent, global-only targets, dry-run and compatibility in discoverable help", () => {
    expect(help()).toContain("skills");
    expect(help("skills")).toContain("list");
    expect(help("skills sync")).toContain("--dry-run");
    expect(help("skills sync")).toContain("--override-existing");
    expect(help("skills sync")).toContain("~/.agents/skills");
    expect(help("skills sync")).toContain("skills@1.9.1");
    expect(help("skills sync")).toContain("Node >=22.20.0");
    expect(help("skills list")).toContain("no --all");
  });
});
