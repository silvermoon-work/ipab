import { access, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { initHub, startHubServer } from "@ipab/hub";
import { runCli, type IO } from "../src/cli.js";
import { DaemonService, createDaemonApiHandler } from "../src/daemon-api.js";
import { createDaemonMcpHandler, DaemonMcpServer } from "../src/daemon-mcp.js";
import { serveDaemon, type DaemonClientEndpointInfo } from "../src/daemon.js";
import { accountIdentity } from "../src/identity.js";
import { skillType } from "../src/skill-definition.js";
import { content } from "./helpers.js";

const distBuiltinsDir = fileURLToPath(
  new URL("../dist/builtins", import.meta.url),
);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function buildDisposableSkillCar(
  dir: string,
  fileName: string,
  name: string,
  body: string,
): Promise<{ path: string; cid: string }> {
  const skillMd = `---\nname: ${name}\ndescription: Disposable test skill ${name}\n---\n\n# ${name}\n\n${body}\n`;
  const manifest = {
    title: `Skill ${name}`,
    description: `Disposable test skill ${name}`,
    entry: "SKILL.md",
    type: ".bundle-type.yaml",
  };
  const enc = new TextEncoder();
  const built = await encodeBundleCar(
    memoryTree(
      new Map<string, Uint8Array>([
        [".bundle.yaml", enc.encode(JSON.stringify(manifest))],
        [".bundle-type.yaml", enc.encode(JSON.stringify(skillType))],
        ["SKILL.md", enc.encode(skillMd)],
        ["references/GUIDE.md", enc.encode(`# Guide\n\n${body}\n`)],
      ]),
    ),
  );
  const outPath = join(dir, `${fileName}.car`);
  const { writeFile } = await import("node:fs/promises");
  try {
    const chunks: Uint8Array[] = [];
    for await (const chunk of built.stream) {
      chunks.push(chunk);
    }
    await writeFile(outPath, Buffer.concat(chunks));
    return { path: outPath, cid: built.cid.toString() };
  } finally {
    await built.close();
  }
}

async function createActor(
  root: string,
  label: string,
): Promise<{
  readonly home: string;
  readonly stateDir: string;
  readonly storeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly service: DaemonService;
  readonly endpoint: DaemonClientEndpointInfo;
  readonly mcp: Client;
  readonly cli: (
    args: string[],
  ) => Promise<{ code: number; out: string; err: string }>;
}> {
  const home = join(root, `${label}-home`);
  const stateDir = join(root, `${label}-state`);
  const storeDir = join(root, `${label}-store`);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    IPAB_STORE_DIR: storeDir,
  };
  await accountIdentity(env, true);
  const service = await DaemonService.create({ stateDir, env });
  cleanups.push(() => service.close());
  const mcpServer = new DaemonMcpServer({
    backend: service.createMcpBackend(),
  });
  cleanups.push(() => mcpServer.close());
  let endpoint!: DaemonClientEndpointInfo;
  const closeServer = await serveDaemon(stateDir, {
    port: 0,
    env,
    publishEndpoint: true,
    onEndpoint: (info) => {
      endpoint = info;
      service.setDaemonPort(info.port);
    },
    apiHandler: createDaemonApiHandler(service),
    mcpHandler: createDaemonMcpHandler(mcpServer),
  });
  cleanups.push(() => closeServer());

  const mcp = new Client(
    { name: `hub-catalog-${label}`, version: "1.0.0" },
    { capabilities: {} },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${endpoint.port}/mcp`),
    {
      requestInit: {
        headers: { authorization: `Bearer ${endpoint.token}` },
      },
    },
  );
  await mcp.connect(transport);
  cleanups.push(() => mcp.close());

  const cli = async (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: IO = {
      out: (t) => out.push(t),
      outBytes: () => {},
      err: (t) => err.push(t),
      tty: false,
      stdoutIsTty: false,
      columns: () => 100,
      confirm: () => Promise.resolve(true),
      readSecret: () => Promise.resolve(""),
    };
    const code = await runCli(
      ["--state-dir", stateDir, "--store-data-dir", storeDir, ...args],
      io,
      env,
    );
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  return { home, stateDir, storeDir, env, service, endpoint, mcp, cli };
}

describe(
  "Remote Hub typed Template and Skill catalogs end-to-end (BUG-003)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "supports full writer/cold-peer template and skill CRUD, rendering, cache/offline matrix, CAS conflicts, MCP tools, and zero unsolicited installs",
      { timeout: 90_000 },
      async () => {
        const root = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-hub-catalog-e2e-"),
        );
        cleanups.push(() => rm(root, { recursive: true, force: true }));

        const ownerHome = join(root, "owner-home");
        const ownerEnv: NodeJS.ProcessEnv = {
          HOME: ownerHome,
          USERPROFILE: ownerHome,
        };
        const ownerIdentity = await accountIdentity(ownerEnv, true);
        const hubDir = join(root, "hub-data");
        const initialized = await initHub({
          hubDir,
          name: "Catalog Hub",
          ownerIdentity,
        });
        let hub = await startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: 0,
        });
        cleanups.push(() => hub.close());

        const writer = await createActor(root, "writer");
        const peer = await createActor(root, "peer");
        const outsider = await createActor(root, "outsider");

        // Join & approve writer and cold peer on Hub; leave outsider unapproved
        for (const actor of [writer, peer]) {
          const joined = await actor.cli([
            "swarm",
            "join",
            hub.url,
            "--owner-key",
            initialized.owner,
            "--alias",
            "work",
            "--json",
          ]);
          expect(joined.code, joined.err).toBe(0);
          const { requestId } = JSON.parse(joined.out) as { requestId: string };
          await hub.engine.reviewJoinRequest(initialized.owner, {
            requestId,
            decision: "approve",
          });
          const connected = await actor.cli([
            "swarm",
            "connect",
            hub.url,
            "--owner-key",
            initialized.owner,
            "--alias",
            "work",
            "--json",
          ]);
          expect(connected.code, connected.err).toBe(0);
        }
        // Outsider registers Hub alias without approval
        const outsiderJoin = await outsider.cli([
          "swarm",
          "join",
          hub.url,
          "--owner-key",
          initialized.owner,
          "--alias",
          "work",
          "--json",
        ]);
        expect(outsiderJoin.code, outsiderJoin.err).toBe(0);

        const templateNodeCar = join(distBuiltinsDir, "template.node.car");
        const templateWebCar = join(distBuiltinsDir, "template.web-app.car");
        const skillV1 = await buildDisposableSkillCar(
          root,
          "qa-remote-skill-v1",
          "qa-remote-skill",
          "Version 1 instructions",
        );
        const skillV2 = await buildDisposableSkillCar(
          root,
          "qa-remote-skill-v2",
          "qa-remote-skill",
          "Version 2 instructions",
        );

        const writerStore = await writer.service.getStore();
        const docBundle = await content(writerStore, { topic: "catalog-e2e" });
        const docSchemaCid = docBundle.schema;
        expect(
          (
            await writer.cli([
              "fs",
              "set",
              "notes/doc",
              docBundle.root,
              "--swarm",
              "work",
              "--json",
            ])
          ).code,
        ).toBe(0);

        const statusSeq = async (actor: typeof writer) => {
          const res = await actor.cli([
            "swarm",
            "status",
            "--swarm",
            "work",
            "--refresh",
            "--json",
          ]);
          expect(res.code, res.err).toBe(0);
          return (JSON.parse(res.out) as { seq: number }).seq;
        };

        // ---- 1. Template publish, list, show, render, update, conflict, remove ----
        const seqBeforeTpl = await statusSeq(writer);
        const pub1 = await writer.cli([
          "template",
          "publish",
          "team/node",
          templateNodeCar,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(pub1.code, pub1.err).toBe(0);
        const pub1Json = JSON.parse(pub1.out) as {
          selector: string;
          name: string;
          targetCid: string;
          templateCid: string;
          seq: number;
          headCid: string;
        };
        expect(pub1Json.selector).toBe("team/node");
        expect(pub1Json.name).toBe("ipab/templates/team/node");
        expect(pub1Json.targetCid).toBe(pub1Json.templateCid);
        expect(pub1Json.seq).toBe(seqBeforeTpl + 1);

        // Unapproved outsider write fails cleanly without advancing seq
        const outsiderPub = await outsider.cli([
          "template",
          "publish",
          "unauthorized/tpl",
          templateNodeCar,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(outsiderPub.code).not.toBe(0);
        expect(await statusSeq(writer)).toBe(pub1Json.seq);

        // Cold peer lists, shows, and renders remote template by selector and by ipab:// URI
        const peerList1 = await peer.cli([
          "template",
          "list",
          "--swarm",
          "work",
          "--refresh",
          "--json",
        ]);
        expect(peerList1.code, peerList1.err).toBe(0);
        const peerList1Json = JSON.parse(peerList1.out) as {
          items: Array<{ selector: string; targetCid: string }>;
        };
        expect(peerList1Json.items.map((i) => i.selector)).toEqual([
          "team/node",
        ]);
        expect(peerList1Json.items[0]?.targetCid).toBe(pub1Json.targetCid);

        const peerShow = await peer.cli([
          "template",
          "show",
          "team/node",
          "--swarm",
          "work",
          "--json",
        ]);
        expect(peerShow.code, peerShow.err).toBe(0);
        expect(
          (JSON.parse(peerShow.out) as { templateCid: string }).templateCid,
        ).toBe(pub1Json.templateCid);

        const renderedDir1 = join(root, "rendered-by-selector");
        const render1 = await peer.cli([
          "template",
          "render",
          "team/node",
          "hello-remote",
          "--swarm",
          "work",
          "-o",
          renderedDir1,
          "--json",
        ]);
        expect(render1.code, render1.err).toBe(0);
        expect(
          await readFile(join(renderedDir1, "package.json"), "utf8"),
        ).toContain("hello-remote");

        const renderedDir2 = join(root, "rendered-by-uri");
        const render2 = await peer.cli([
          "template",
          "render",
          "ipab://work/ipab/templates/team/node",
          "hello-uri",
          "-o",
          renderedDir2,
          "--json",
        ]);
        expect(render2.code, render2.err).toBe(0);
        expect(
          await readFile(join(renderedDir2, "package.json"), "utf8"),
        ).toContain("hello-uri");

        // Stale conflict without --expect -> exit 3 PATH_CONFLICT, seq unchanged
        const conflictTpl = await writer.cli([
          "template",
          "publish",
          "team/node",
          templateWebCar,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(conflictTpl.code).toBe(3);
        expect(JSON.parse(conflictTpl.out)).toMatchObject({
          code: "PATH_CONFLICT",
        });
        expect(await statusSeq(writer)).toBe(pub1Json.seq);

        // Authorized update with exact --expect succeeds in 1 seq advance
        const pub2 = await writer.cli([
          "template",
          "publish",
          "team/node",
          templateWebCar,
          "--expect",
          pub1Json.targetCid,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(pub2.code, pub2.err).toBe(0);
        const pub2Json = JSON.parse(pub2.out) as {
          targetCid: string;
          seq: number;
        };
        expect(pub2Json.targetCid).not.toBe(pub1Json.targetCid);
        expect(pub2Json.seq).toBe(pub1Json.seq + 1);

        // Peer cache/refresh semantics: --no-refresh keeps primed V1, --refresh fetches V2
        const peerNoRefresh = await peer.cli([
          "template",
          "list",
          "--swarm",
          "work",
          "--no-refresh",
          "--json",
        ]);
        expect(peerNoRefresh.code, peerNoRefresh.err).toBe(0);
        expect(
          (
            JSON.parse(peerNoRefresh.out) as {
              items: Array<{ targetCid: string }>;
            }
          ).items[0]?.targetCid,
        ).toBe(pub1Json.targetCid);

        const peerRefreshed = await peer.cli([
          "template",
          "list",
          "--swarm",
          "work",
          "--refresh",
          "--json",
        ]);
        expect(peerRefreshed.code, peerRefreshed.err).toBe(0);
        expect(
          (
            JSON.parse(peerRefreshed.out) as {
              items: Array<{ targetCid: string }>;
            }
          ).items[0]?.targetCid,
        ).toBe(pub2Json.targetCid);

        // ---- 2. Atomic Skill set (global + type), no-op, conflict, replace, list, resolve, remove ----
        const seqBeforeSkill = await statusSeq(writer);
        const skillSet1 = await writer.cli([
          "skill",
          "set",
          skillV1.path,
          "--global",
          "--schema",
          docSchemaCid,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(skillSet1.code, skillSet1.err).toBe(0);
        const skillSet1Json = JSON.parse(skillSet1.out) as {
          cid: string;
          identity: string;
          changed: boolean;
          seq: number;
          targets: Array<{ scope: string; name: string; changed: boolean }>;
        };
        expect(skillSet1Json.cid).toBe(skillV1.cid);
        expect(skillSet1Json.identity).toBe("qa-remote-skill");
        expect(skillSet1Json.changed).toBe(true);
        // Both global + type links written atomically in ONE seq advance!
        expect(skillSet1Json.seq).toBe(seqBeforeSkill + 1);
        expect(skillSet1Json.targets).toHaveLength(2);

        // Idempotent no-op produces ZERO seq advance
        const skillNoop = await writer.cli([
          "skill",
          "set",
          skillV1.path,
          "--global",
          "--schema",
          docSchemaCid,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(skillNoop.code, skillNoop.err).toBe(0);
        expect(JSON.parse(skillNoop.out)).toMatchObject({
          changed: false,
          seq: skillSet1Json.seq,
        });

        // Different CID without --replace -> exit 3 PATH_CONFLICT, seq unchanged
        const skillConflict = await writer.cli([
          "skill",
          "set",
          skillV2.path,
          "--global",
          "--schema",
          docSchemaCid,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(skillConflict.code).toBe(3);
        expect(JSON.parse(skillConflict.out)).toMatchObject({
          code: "PATH_CONFLICT",
        });
        expect(await statusSeq(writer)).toBe(skillSet1Json.seq);

        // Replace updates both atomically in 1 seq advance
        const skillReplace = await writer.cli([
          "skill",
          "set",
          skillV2.path,
          "--global",
          "--schema",
          docSchemaCid,
          "--replace",
          "--swarm",
          "work",
          "--json",
        ]);
        expect(skillReplace.code, skillReplace.err).toBe(0);
        expect(JSON.parse(skillReplace.out)).toMatchObject({
          cid: skillV2.cid,
          changed: true,
          seq: skillSet1Json.seq + 1,
        });

        // Cold peer lists skills & resolves Type Skill by schema CID and ipab:// URI
        const peerSkillList = await peer.cli([
          "skill",
          "list",
          "--swarm",
          "work",
          "--refresh",
          "--json",
        ]);
        expect(peerSkillList.code, peerSkillList.err).toBe(0);
        const peerSkillListJson = JSON.parse(peerSkillList.out) as {
          items: Array<{ identity: string; cid: string }>;
          typeSkills: Array<{ schemaCid: string; cid: string }>;
        };
        expect(peerSkillListJson.items).toEqual([
          expect.objectContaining({
            identity: "qa-remote-skill",
            cid: skillV2.cid,
          }),
        ]);
        expect(peerSkillListJson.typeSkills).toEqual([
          expect.objectContaining({
            schemaCid: docSchemaCid,
            cid: skillV2.cid,
          }),
        ]);

        const peerResolveBySchema = await peer.cli([
          "skill",
          "resolve",
          docSchemaCid,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(peerResolveBySchema.code, peerResolveBySchema.err).toBe(0);
        expect(JSON.parse(peerResolveBySchema.out)).toMatchObject({
          schemaCid: docSchemaCid,
          cid: skillV2.cid,
          identity: "qa-remote-skill",
        });

        const peerResolveByUri = await peer.cli([
          "skill",
          "resolve",
          "ipab://work/notes/doc",
          "--json",
        ]);
        expect(peerResolveByUri.code, peerResolveByUri.err).toBe(0);
        expect(JSON.parse(peerResolveByUri.out)).toMatchObject({
          schemaCid: docSchemaCid,
          cid: skillV2.cid,
          resolvedFrom: "uri",
        });

        // Hub Skill dry-run sync (online): must NOT fail with "IPFS store is closed.",
        // must fingerprint nested bundle files (SKILL.md + references/GUIDE.md), and must preserve zero HOME writes.
        for (let attempt = 0; attempt < 2; attempt++) {
          const dryRunSync = await peer.cli([
            "skill",
            "sync",
            "--swarm",
            "work",
            "--dry-run",
            "--json",
          ]);
          expect(dryRunSync.code, dryRunSync.err).toBe(0);
          const dryRunJson = JSON.parse(dryRunSync.out) as {
            dryRun: boolean;
            ok: boolean;
            results: unknown[];
            items: Array<{
              identity: string;
              cid: string;
              agents: Array<{
                status: string;
                changes?: {
                  added: string[];
                  updated: string[];
                  removed: string[];
                };
              }>;
            }>;
          };
          expect(dryRunJson.dryRun).toBe(true);
          expect(dryRunJson.ok).toBe(true);
          expect(dryRunJson.results).toEqual([]);
          expect(dryRunJson.items).toHaveLength(1);
          expect(dryRunJson.items[0]?.identity).toBe("qa-remote-skill");
          expect(dryRunJson.items[0]?.cid).toBe(skillV2.cid);
          expect(dryRunJson.items[0]?.agents[0]?.status).toBe("not installed");
          expect(dryRunJson.items[0]?.agents[0]?.changes?.added).toEqual(
            expect.arrayContaining(["SKILL.md", "references/GUIDE.md"]),
          );
          await expect(
            access(join(peer.home, ".ipab", "skills")),
          ).rejects.toThrow();
          await expect(access(join(peer.home, ".agents"))).rejects.toThrow();
        }

        // ---- 3. Offline primed reads & offline dry-run sync vs forced --refresh outage ----
        await hub.close();

        const offlineTpl = await peer.cli([
          "template",
          "list",
          "--swarm",
          "work",
          "--json",
        ]);
        expect(offlineTpl.code, offlineTpl.err).toBe(0);
        expect(
          (
            JSON.parse(offlineTpl.out) as {
              items: Array<{ targetCid: string }>;
            }
          ).items[0]?.targetCid,
        ).toBe(pub2Json.targetCid);

        const offlineSkill = await peer.cli([
          "skill",
          "list",
          "--swarm",
          "work",
          "--json",
        ]);
        expect(offlineSkill.code, offlineSkill.err).toBe(0);
        expect(
          (
            JSON.parse(offlineSkill.out) as {
              items: Array<{ cid: string }>;
            }
          ).items[0]?.cid,
        ).toBe(skillV2.cid);

        const offlineDryRunSync = await peer.cli([
          "skill",
          "sync",
          "--swarm",
          "work",
          "--dry-run",
          "--json",
        ]);
        expect(offlineDryRunSync.code, offlineDryRunSync.err).toBe(0);
        const offlineDryRunJson = JSON.parse(offlineDryRunSync.out) as {
          dryRun: boolean;
          ok: boolean;
          items: Array<{
            identity: string;
            agents: Array<{ changes?: { added: string[] } }>;
          }>;
        };
        expect(offlineDryRunJson.dryRun).toBe(true);
        expect(offlineDryRunJson.ok).toBe(true);
        expect(offlineDryRunJson.items[0]?.identity).toBe("qa-remote-skill");
        expect(offlineDryRunJson.items[0]?.agents[0]?.changes?.added).toEqual(
          expect.arrayContaining(["SKILL.md", "references/GUIDE.md"]),
        );
        await expect(
          access(join(peer.home, ".ipab", "skills")),
        ).rejects.toThrow();
        await expect(access(join(peer.home, ".agents"))).rejects.toThrow();

        const forcedOfflineFail = await peer.cli([
          "template",
          "list",
          "--swarm",
          "work",
          "--refresh",
          "--json",
        ]);
        expect(forcedOfflineFail.code).toBe(1);

        // Restart Hub on the same port? Dynamic port may change, so verify persistence via same hubDir on restarted server?
        // Actually we can restart Hub on the EXACT same port by passing the previous port!
        const hubPort = Number(new URL(hub.url).port);
        hub = await startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: hubPort,
        });

        // ---- 4. MCP template_* & skill_* parity against Remote Hub ----
        const mcpTplList = await peer.mcp.callTool({
          name: "template_list",
          arguments: { swarm: "work" },
        });
        expect(mcpTplList.isError).not.toBe(true);
        expect(
          (
            mcpTplList.structuredContent as {
              templates: Array<{ cid: string }>;
            }
          ).templates[0]?.cid,
        ).toBe(pub2Json.targetCid);

        const mcpTplInspect = await peer.mcp.callTool({
          name: "template_inspect",
          arguments: { template: "team/node", swarm: "work" },
        });
        expect(mcpTplInspect.isError).not.toBe(true);
        expect(mcpTplInspect.structuredContent).toMatchObject({
          cid: pub2Json.targetCid,
        });

        const mcpSkillList = await peer.mcp.callTool({
          name: "skill_list",
          arguments: { swarm: "work" },
        });
        expect(mcpSkillList.isError).not.toBe(true);
        expect(
          (mcpSkillList.structuredContent as { skills: unknown[] }).skills
            .length,
        ).toBe(2);

        const mcpSkillGet = await peer.mcp.callTool({
          name: "skill_get",
          arguments: { skill: "qa-remote-skill", swarm: "work" },
        });
        expect(mcpSkillGet.isError).not.toBe(true);
        expect(
          (mcpSkillGet.structuredContent as { content: string }).content,
        ).toContain("Version 2 instructions");

        // ---- 5. Atomic Skill rm (partial missing rejects entire batch, valid removes in 1 seq) & Template rm ----
        const missingSchema = (
          await content(
            writerStore,
            { other: 1 },
            { type: "object", title: "UnboundSchema" },
          )
        ).schema;
        const seqBeforeBadRm = await statusSeq(writer);
        const badSkillRm = await writer.cli([
          "skill",
          "rm",
          "qa-remote-skill",
          "--schema",
          missingSchema,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(badSkillRm.code).toBe(1);
        expect(JSON.parse(badSkillRm.out)).toMatchObject({
          code: "SKILL_NOT_FOUND",
        });
        expect(await statusSeq(writer)).toBe(seqBeforeBadRm);

        const goodSkillRm = await writer.cli([
          "skill",
          "rm",
          "qa-remote-skill",
          "--schema",
          docSchemaCid,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(goodSkillRm.code, goodSkillRm.err).toBe(0);
        expect(JSON.parse(goodSkillRm.out)).toMatchObject({
          changed: true,
          seq: seqBeforeBadRm + 1,
        });

        const rmTpl = await writer.cli([
          "template",
          "rm",
          "team/node",
          "--expect",
          pub2Json.targetCid,
          "--swarm",
          "work",
          "--json",
        ]);
        expect(rmTpl.code, rmTpl.err).toBe(0);

        // Peer sync + refresh sees removal
        expect(
          (await peer.cli(["swarm", "sync", "--swarm", "work", "--json"])).code,
        ).toBe(0);
        const peerEmptyTpl = await peer.cli([
          "template",
          "list",
          "--swarm",
          "work",
          "--refresh",
          "--json",
        ]);
        expect(peerEmptyTpl.code, peerEmptyTpl.err).toBe(0);
        expect(
          (JSON.parse(peerEmptyTpl.out) as { items: unknown[] }).items,
        ).toEqual([]);

        const peerEmptySkill = await peer.cli([
          "skill",
          "list",
          "--swarm",
          "work",
          "--refresh",
          "--json",
        ]);
        expect(peerEmptySkill.code, peerEmptySkill.err).toBe(0);
        expect(
          JSON.parse(peerEmptySkill.out) as {
            items: unknown[];
            typeSkills: unknown[];
          },
        ).toMatchObject({ items: [], typeSkills: [] });

        // Zero unsolicited agent/skills directory writes in either writer or peer HOME!
        for (const home of [writer.home, peer.home]) {
          await expect(access(join(home, ".ipab", "skills"))).rejects.toThrow();
          await expect(access(join(home, ".agents"))).rejects.toThrow();
        }
      },
    );
  },
);
