import { describe, expect, test } from "vitest";
import type { AssertionContext, CommandResult } from "@ipab/testlab";

const actual = (value: unknown): CommandResult => ({
  exitCode: 0,
  stdout: JSON.stringify(value),
  stderr: "",
});
const ndjson = (...values: unknown[]): CommandResult => ({
  exitCode: 0,
  stdout: values.map((value) => JSON.stringify(value)).join("\n") + "\n",
  stderr: "",
});
const raw = (stdout: string, exitCode = 0, stderr = ""): CommandResult => ({
  exitCode,
  stdout,
  stderr,
});

const skillName = "daemon-sync-proof";
const skillEntry = `---
name: ${skillName}
description:
  Proves isolated daemon synchronization without running downloaded hooks.
---

This inert Skill is a test fixture. Never execute scripts/hook.sh.
`;
const baseHead = `bafybei${"b".repeat(52)}`;
const head = `bafybei${"a".repeat(52)}`;
const templateCid = `bafybei${"t".repeat(52)}`;
const templateSchemaCid = `bafyrei${"t".repeat(52)}`;
const appCid = `bafybei${"p".repeat(52)}`;
const appSchemaCid = `bafyrei${"p".repeat(52)}`;
const supportedSchemaCid = `bafyrei${"n".repeat(52)}`;
const skillCid = `bafybei${"s".repeat(52)}`;
const skillSchemaCid = `bafyrei${"s".repeat(52)}`;
const url = "https://variables.test:8787/v1/scope/config";

const swarmStatus = (
  root = head,
  selfPivot = true,
  daemonStatus = "current",
) => ({
  configUrl: url,
  root,
  networking: {
    daemon: { status: daemonStatus, error: null },
    pivots: [
      {
        pivot: true,
        connection: { status: selfPivot ? "self" : "direct" },
      },
    ],
  },
});

const builtTemplate = {
  kind: "content-bundle",
  cid: templateCid,
  schemaCid: templateSchemaCid,
};
const builtSchema = {
  kind: "bundle-schema",
  cid: supportedSchemaCid,
  schemaCid: supportedSchemaCid,
};
const builtApp = {
  kind: "content-bundle",
  cid: appCid,
  schemaCid: appSchemaCid,
};
const builtSkill = {
  kind: "content-bundle",
  cid: skillCid,
  schemaCid: skillSchemaCid,
};
const publishResult = ndjson(
  { cid: templateCid, contentCid: templateCid },
  { cid: appCid, contentCid: appCid },
  { cid: skillCid, contentCid: skillCid },
  { association: { schemaCid: supportedSchemaCid, appCid } },
  { root: head },
);

const ctx = (
  overrides: Record<string, CommandResult> = {},
): AssertionContext => ({
  step: { id: "test", client: "member", run: "true", expected: "", assert: [] },
  steps: {
    baseline: actual(swarmStatus(baseHead)),
    "build-template": actual(builtTemplate),
    "build-app": ndjson(builtSchema, builtApp),
    "build-skill": actual(builtSkill),
    publish: publishResult,
    "sync-status": actual(swarmStatus(head)),
    ...overrides,
  },
});

const templatesList = {
  items: [
    { selector: "a", templateCid: `bafybei${"c".repeat(52)}` },
    { selector: "b", templateCid: `bafybei${"d".repeat(52)}` },
    { selector: "c", templateCid: `bafybei${"e".repeat(52)}` },
    { selector: "d", templateCid: `bafybei${"f".repeat(52)}` },
    { selector: "sync-proof", templateCid },
  ],
};
const registerList = {
  swarms: [
    {
      configUrl: url,
      items: [{ schemaCid: supportedSchemaCid, appCid }],
    },
  ],
};
const skillsList = (status = "current") => ({
  ok: true,
  items: [
    {
      name: "ipab/skills/global/seed",
      cid: `bafybei${"g".repeat(52)}`,
      identity: "seed",
      description: "Seed skill",
      status: "current",
    },
    {
      name: `ipab/skills/global/${skillName}`,
      cid: skillCid,
      identity: skillName,
      description: "Daemon sync proof skill",
      status,
    },
  ],
  typeSkills: [],
});

describe("trusted daemon asset assertions", { tags: ["release-e2e"] }, () => {
  test("requires successful commands, offline installer, and valid built fixtures", async () => {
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
    const okInstaller = [
      "HOME=/home/lab",
      "ENTRY=/workspace/apps/cli/node_modules/skills/dist/index.mjs",
      "1.9.1",
      "",
    ].join("\n");
    expect(() => {
      a.installer(raw(okInstaller));
    }).not.toThrow();
    expect(() => {
      a.installer(raw(okInstaller, 1, "ENOTCACHED"));
    }).toThrow();
    expect(() => {
      a.installer(raw(okInstaller.replace("/home/lab", "/root")));
    }).toThrow();
    expect(() => {
      a.installer(raw(okInstaller.replace("1.9.1", "2.0.0")));
    }).toThrow();
    expect(() => {
      a.pivotReady(actual(swarmStatus()));
    }).not.toThrow();
    expect(() => {
      a.pivotReady(actual(swarmStatus(head, false)));
    }).toThrow();
    expect(() => {
      a.pivotReady(actual(swarmStatus(head, true, "stale")));
    }).toThrow();
    expect(() => {
      a.builtBundle(actual(builtTemplate));
    }).not.toThrow();
    expect(() => {
      a.builtBundle(actual({ ...builtTemplate, kind: "bundle-schema" }));
    }).toThrow();
    expect(() => {
      a.builtApp(ndjson(builtSchema, builtApp));
    }).not.toThrow();
    expect(() => {
      a.builtApp(ndjson({ ...builtSchema, kind: "content-bundle" }, builtApp));
    }).toThrow();
  });

  test("verifies publication and dynamic CID synchronization via prior steps", async () => {
    const a = await import("../src/assertions.mjs");
    const context = ctx();
    expect(() => {
      a.published(publishResult, context);
    }).not.toThrow();
    expect(() => {
      a.published(
        ndjson(
          { cid: templateCid, contentCid: templateCid },
          { cid: appCid, contentCid: appCid },
          { cid: skillCid, contentCid: skillCid },
          { association: { schemaCid: supportedSchemaCid, appCid } },
          { root: templateCid },
        ),
        context,
      );
    }).toThrow();
    expect(() => {
      a.syncedStatus(actual(swarmStatus(head)), context);
    }).not.toThrow();
    expect(() => {
      a.syncedStatus(actual(swarmStatus(baseHead)), context);
    }).toThrow();
    expect(() => {
      a.syncedStatus(actual(swarmStatus(`bafybei${"z".repeat(52)}`)), context);
    }).toThrow();
    expect(() => {
      a.syncedTemplates(actual(templatesList), context);
    }).not.toThrow();
    expect(() => {
      a.syncedTemplates(
        actual({ items: templatesList.items.slice(0, 4) }),
        context,
      );
    }).toThrow();
    expect(() => {
      a.syncedRegistry(actual(registerList), context);
    }).not.toThrow();
    expect(() => {
      a.syncedRegistry(actual({ swarms: [{ items: [] }] }), context);
    }).toThrow();
    expect(() => {
      a.syncedSkills(actual(skillsList()), context);
    }).not.toThrow();
    expect(() => {
      a.syncedSkills(actual(skillsList("not installed")), context);
    }).toThrow();
  });

  test("requires post-GC local CIDs, real render bytes, isolated Skill attribution, and no hooks", async () => {
    const a = await import("../src/assertions.mjs");
    const context = ctx();
    const inspect = (cid: string, schemaCid: string) => ({
      cid,
      kind: "content-bundle",
      sourceKind: "cid",
      schemaCid,
      validation: { storage: "verified" },
    });
    const templateInspect = inspect(templateCid, templateSchemaCid);
    const appInspect = inspect(appCid, appSchemaCid);
    const skillInspect = inspect(skillCid, skillSchemaCid);
    expect(() => {
      a.retained(
        ndjson({ removed: 0 }, templateInspect, appInspect, skillInspect, {
          root: head,
        }),
        context,
      );
    }).not.toThrow();
    expect(() => {
      a.retained(
        ndjson({ removed: 0 }, templateInspect, appInspect, skillInspect, {
          root: appCid,
        }),
        context,
      );
    }).toThrow();
    expect(() => {
      a.retained(
        ndjson(
          { removed: 0 },
          templateInspect,
          appInspect,
          { ...skillInspect, cid: head },
          { root: head },
        ),
        context,
      );
    }).toThrow();
    const render = {
      templateCid,
      directory: "/home/lab/rendered",
    };
    const renderOut = (text = "synchronized|periodic\n", exitCode = 0) =>
      raw(JSON.stringify(render) + "\n" + text, exitCode);
    expect(() => {
      a.rendered(renderOut(), context);
    }).not.toThrow();
    expect(() => {
      a.rendered(renderOut("wrong\n"), context);
    }).toThrow();
    expect(() => {
      a.rendered(renderOut("synchronized|periodic\n", 1), context);
    }).toThrow();
    const path = `/home/lab/.agents/skills/${skillName}`;
    const installation = {
      cid: skillCid,
      identity: skillName,
      name: `ipab/skills/global/${skillName}`,
      path,
      agents: ["universal"],
      swarm: url,
    };
    const makeInstalled = (
      opts: {
        home?: string;
        entry?: string;
        hook?: string;
        ledger?: unknown;
        exitCode?: number;
      } = {},
    ) =>
      raw(
        `HOME=${opts.home ?? "/home/lab"}\n` +
          `=== LEDGER ===\n${JSON.stringify(
            opts.ledger ?? { v: 1, installations: { [path]: installation } },
          )}\n` +
          `=== SKILL ===\n${opts.entry ?? skillEntry}` +
          `=== HOOK ===\n${opts.hook ?? "#!/bin/sh\ntouch /home/lab/skill-hook-ran\n"}`,
        opts.exitCode ?? 0,
      );
    expect(() => {
      a.installed(makeInstalled(), context);
    }).not.toThrow();
    for (const bad of [
      makeInstalled({ home: "/root" }),
      makeInstalled({ exitCode: 1 }),
      makeInstalled({ entry: skillEntry + "changed" }),
      makeInstalled({
        ledger: {
          v: 1,
          installations: { [path]: { ...installation, cid: head } },
        },
      }),
    ])
      expect(() => {
        a.installed(bad, context);
      }).toThrow();
  });
});
