import { describe, expect, test } from "vitest";
import { encodeSchema } from "@ipab/bundle/data";
import { appSchema } from "@ipab/cli/devtools";
import {
  fixtures,
  skillEntry,
  skillName,
  skillType,
  templateType,
} from "../src/fixtures.mjs";

const actual = (value: unknown) => ({
  exitCode: 0,
  stdout: JSON.stringify(value),
  stderr: "",
});
const fixture = await fixtures();
const head = `bafybei${"a".repeat(52)}`;
const url = "https://variables.test:8787/v1/scope/config";
const section = (
  count: number,
): { status: string; count: number; error: string | null } => ({
  status: "ok",
  count,
  error: null,
});
const sync = {
  status: "ok",
  lastSuccessAt: "2026-12-02T00:00:00Z",
  headCid: head,
  templates: section(5),
  registry: section(1),
  skills: section(2),
};
const status = (pivot = false) => ({
  v: 1,
  swarms: [
    {
      alias: "work",
      role: pivot ? "pivot" : "member",
      running: true,
      receiptRpc: { active: pivot },
      sync,
    },
  ],
});

describe("trusted daemon asset assertions", { tags: ["release-e2e"] }, () => {
  test("requires successful commands and the actual isolated offline installer", async () => {
    const a = await import("../src/assertions.mjs");
    expect(() => {
      a.succeeds({ ...actual({}), exitCode: 1 });
    }).toThrow();
    expect(() => a.result(actual([]))).toThrow();
    expect(() => {
      a.created(actual({ configUrl: url }));
    }).not.toThrow();
    expect(() => {
      a.created(actual({ configUrl: "https://other.invalid" }));
    }).toThrow();
    const probe = {
      home: "/home/lab",
      entry: "/workspace/apps/cli/node_modules/skills/dist/index.mjs",
      version: "1.9.1",
      code: 0,
      error: null,
      stdout: "1.9.1\n",
    };
    expect(() => {
      a.installer(actual(probe));
    }).not.toThrow();
    expect(() => {
      a.installer(actual({ ...probe, code: 1, stderr: "ENOTCACHED" }));
    }).toThrow();
    expect(() => {
      a.installer(actual({ ...probe, home: "/root" }));
    }).toThrow();
    expect(() => {
      a.pivotReady(actual(status(true)));
    }).not.toThrow();
    expect(() => {
      a.memberReady(actual(status()));
    }).not.toThrow();
    expect(() => {
      a.memberReady(actual(status(true)));
    }).toThrow();
    expect(() => {
      a.assetsReady(actual(status(true)));
    }).not.toThrow();
    const bad = status(true);
    bad.swarms[0]!.sync = {
      ...sync,
      skills: {
        status: "error",
        count: 0,
        error: "offline installer unavailable",
      },
    };
    expect(() => {
      a.assetsReady(actual(bad));
    }).toThrow();
  });
  test("requires exact publication and post-GC local CIDs at the synchronized HEAD", async () => {
    const a = await import("../src/assertions.mjs");
    const publication = {
      template: { cid: fixture.template.cid, contentCid: fixture.template.cid },
      app: { cid: fixture.app.cid, contentCid: fixture.app.cid },
      skill: { cid: fixture.skill.cid, contentCid: fixture.skill.cid },
      head: { root: head },
    };
    await expect(a.published(actual(publication))).resolves.toBeUndefined();
    await expect(
      a.published(
        actual({ ...publication, head: { root: fixture.template.cid } }),
      ),
    ).rejects.toThrow();
    const inspect = async (cid: string, type: unknown) => ({
      cid,
      kind: "content-bundle",
      sourceKind: "cid",
      schemaCid: (await encodeSchema(type)).cid.toString(),
      type,
      validation: { storage: "verified" },
    });
    const evidence = {
      sync: status(true),
      head: { root: head },
      template: await inspect(fixture.template.cid, templateType),
      app: await inspect(fixture.app.cid, appSchema),
      skill: await inspect(fixture.skill.cid, skillType),
    };
    await expect(a.retained(actual(evidence))).resolves.toBeUndefined();
    await expect(
      a.retained(actual({ ...evidence, head: { root: fixture.app.cid } })),
    ).rejects.toThrow();
    await expect(
      a.retained(
        actual({ ...evidence, skill: { ...evidence.skill, cid: head } }),
      ),
    ).rejects.toThrow();
  });
  test("requires real render bytes, isolated Skill attribution, and no hooks", async () => {
    const a = await import("../src/assertions.mjs");
    const render = {
      templateCid: fixture.template.cid,
      directory: "/home/lab/rendered",
    };
    const rendered = (extra = {}) => ({
      exitCode: 0,
      stdout:
        JSON.stringify(render) +
        "\n" +
        JSON.stringify({
          render,
          text: "synchronized|periodic\n",
          hookRan: false,
          ...extra,
        }),
      stderr: "",
    });
    await expect(a.rendered(rendered())).resolves.toBeUndefined();
    await expect(a.rendered(rendered({ hookRan: true }))).rejects.toThrow();
    const path = `/home/lab/.agents/skills/${skillName}`;
    const installation = {
      cid: fixture.skill.cid,
      identity: skillName,
      name: `ipab/skills/${skillName}`,
      path,
      agents: ["universal"],
      swarm: url,
    };
    const evidence = {
      home: "/home/lab",
      path,
      entry: skillEntry,
      hook: "#!/bin/sh\ntouch /home/lab/skill-hook-ran\n",
      hookRan: false,
      templateHookRan: false,
      ledger: { v: 1, installations: { [path]: installation } },
    };
    await expect(a.installed(actual(evidence))).resolves.toBeUndefined();
    for (const bad of [
      { ...evidence, home: "/root" },
      { ...evidence, hookRan: true },
      { ...evidence, entry: skillEntry + "changed" },
      {
        ...evidence,
        ledger: {
          v: 1,
          installations: { [path]: { ...installation, cid: head } },
        },
      },
    ])
      await expect(a.installed(actual(bad))).rejects.toThrow();
  });
});
