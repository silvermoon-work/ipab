import type { RunStep, TestCase } from "@ipab/testlab/case";
import { fixtures, skillName } from "./fixtures.mjs";
import {
  capture,
  configReady,
  node,
  read,
  readiness,
  register,
  serveConfig,
} from "./commands.mjs";

const fixture = await fixtures();
const step = (
  id: string,
  client: string,
  run: string,
  expected: string,
  assertion = "succeeds",
  timeout = 90_000,
): RunStep => ({ id, client, run, expected, assert: [assertion], timeout });

export const testcase: TestCase = {
  version: 1,
  title: "daemon-sync-assets",
  topology: {
    clients: ["owner", "member"],
    networks: { lan: { clients: ["owner", "member"] } },
  },
  timeout: 90_000,
  assertionTimeout: 10_000,
  assertions: "assertions.mjs",
  steps: [
    step(
      "owner-config",
      "owner",
      'export IPAB_POINTERS_API_KEY="$TESTLAB_API_KEY"\nipab --json config set swarm.pivot true && ipab --json config set swarm.syncInterval 1',
      "Owner declares its Pivot role with one-second periodic synchronization.",
    ),
    step(
      "member-config",
      "member",
      "ipab --json config set swarm.pivot true && ipab --json config set swarm.syncInterval 1",
      "Member declares an independent Pivot; all Skills destinations remain within its isolated HOME.",
    ),
    step(
      "installer-preflight",
      "member",
      node(`${read}
      const {createRequire}=require("node:module");const local=createRequire("/workspace/apps/cli/package.json");
      const entry=local.resolve("skills");const meta=JSON.parse(fs.readFileSync(require("node:path").join(require("node:path").dirname(entry),"../package.json"),"utf8"));
      const probe=require("node:child_process").spawnSync("npx",["--offline","--yes","--package","skills@1.9.1","skills","--version"],{cwd:"/workspace/apps/cli",encoding:"utf8",timeout:15000});
      console.log(JSON.stringify({home:process.env.HOME,entry,version:meta.version,code:probe.status,stdout:probe.stdout,stderr:probe.stderr,error:probe.error?.message??null}));
      if(probe.error || probe.status!==0)process.exitCode=1;`),
      "Investigate the real preinstalled official installer offline; unsupported availability is a hard diagnostic failure, not a skipped Skill test.",
      "installer",
      25_000,
    ),
    step(
      "create",
      "owner",
      capture("swarm create --name Assets --alias work", "creation.json"),
      "Create a fresh Swarm.",
      "created",
    ),
    step(
      "public-config-server",
      "owner",
      `${serveConfig}\n${configReady}`,
      "Serve only the public Config URL on the isolated LAN, never assets.",
      "created",
    ),
    step(
      "register",
      "member",
      `config_url=$(${register}) && ipab --json swarm set work "$config_url"`,
      "Register the LAN-exchanged public Config URL.",
    ),
    step(
      "request",
      "member",
      capture(
        "swarm request work --pivot --output /home/lab/request.json",
        "request-result.json",
      ),
      "Generate a genuine signed Pivot-role Request.",
    ),
    {
      id: "handoff-request",
      copy: {
        fromClient: "member",
        source: "/home/lab/request.json",
        toClient: "owner",
        destination: "/home/lab/request.json",
      },
      expected: "Only the signed Request is transferred by Testlab copy.",
      assert: ["succeeds"],
    },
    step(
      "approve",
      "owner",
      capture(
        "swarm approve /home/lab/request.json --pivot --yes",
        "approval.json",
      ),
      "Authorize the independent member Pivot needed for owner publication in a two-member Swarm.",
    ),
    step(
      "activate",
      "member",
      capture(
        "get --refresh ipab://work/ --output /home/lab/root",
        "root.json",
      ),
      "Activate member's own managed node and daemon.",
    ),
    step(
      "pivot-ready",
      "owner",
      readiness(true),
      "Boundedly verify real owner Receipt RPC and a successful cycle.",
      "pivotReady",
      70_000,
    ),
    step(
      "baseline",
      "member",
      readiness(true),
      "Capture a successful member cycle BEFORE the owner publishes new assets.",
      "pivotReady",
      70_000,
    ),
    step(
      "fixtures",
      "owner",
      node(
        `${read}for(const [name,base64] of Object.entries(${JSON.stringify({ "app.car": fixture.app.base64, "template.car": fixture.template.base64, "skill.car": fixture.skill.base64 })}))fs.writeFileSync("/home/lab/"+name,Buffer.from(base64,"base64"),{flag:"wx"});console.log("fixtures-ready");`,
      ),
      "Materialize only owner's local self-contained Template, App and Skill CAR fixtures.",
    ),
    step(
      "publish",
      "owner",
      "ipab --json publish ipab/templates/sync-proof /home/lab/template.car --snapshot > /home/lab/template-publish.json && ipab --json publish apps/sync-proof /home/lab/app.car --snapshot > /home/lab/app-publish.json && ipab --json publish ipab/skills/daemon-sync-proof /home/lab/skill.car --snapshot > /home/lab/skill-publish.json" +
        ` && ipab --json register set ${fixture.schemaCid} ${fixture.app.cid} > /home/lab/register.json && ipab --json swarm status --refresh > /home/lab/final-head.json && ${node(`${read}console.log(JSON.stringify({template:read("template-publish.json"),app:read("app-publish.json"),skill:read("skill-publish.json"),head:read("final-head.json")}));`)}`,
      "Publish three exact snapshot payloads and register App's exact supported Content type.",
      "published",
    ),
    step(
      "periodic-sync",
      "member",
      readiness(true, true),
      "Without any member get/search/skills sync after publication, require a LATER actual daemon cycle, changed HEAD and successful Template/Registry/Skill sections.",
      "assetsReady",
      70_000,
    ),
    step(
      "retained-store",
      "member",
      "ipab --json store gc > /home/lab/gc.json" +
        ` && ipab --json bundle inspect ${fixture.template.cid} > /home/lab/template-inspect.json && ipab --json bundle inspect ${fixture.app.cid} > /home/lab/app-inspect.json && ipab --json bundle inspect ${fixture.skill.cid} > /home/lab/skill-inspect.json && ipab --json swarm status --refresh > /home/lab/head.json` +
        ` && ${node(`${read}console.log(JSON.stringify({sync:read("synchronized.json"),head:read("head.json"),template:read("template-inspect.json"),app:read("app-inspect.json"),skill:read("skill-inspect.json"),gc:read("gc.json")}));`)}`,
      "Run supported local Store GC; all three exact CIDs still inspect locally with no Swarm content source, and synchronized HEAD equals publicly refreshed HEAD.",
      "retained",
    ),
    step(
      "render",
      "member",
      capture(
        `templates render ${fixture.template.cid} synchronized /home/lab/rendered --description periodic`,
        "render.json",
      ) +
        ` && ${node(`${read}console.log(JSON.stringify({render:read("render.json"),text:fs.readFileSync("/home/lab/rendered/proof.txt","utf8"),hookRan:fs.existsSync("/home/lab/template-hook-ran")}));`)}`,
      "Render the exact synchronized Template CID from the local Store; no template package lifecycle hook runs.",
      "rendered",
    ),
    step(
      "skill-installed",
      "member",
      node(`${read}
      const home=require("node:os").homedir();const path=home+"/.agents/skills/${skillName}";
      const ledger=JSON.parse(fs.readFileSync(home+"/.ipab/skills/installations.json","utf8"));
      console.log(JSON.stringify({home,path,entry:fs.readFileSync(path+"/SKILL.md","utf8"),hook:fs.readFileSync(path+"/scripts/hook.sh","utf8"),hookRan:fs.existsSync("/home/lab/skill-hook-ran"),templateHookRan:fs.existsSync("/home/lab/template-hook-ran"),ledger}));`),
      "Official installer really installed exact Skill bytes under this member container's HOME; protected attribution binds exact CID and no downloaded hooks executed.",
      "installed",
    ),
  ],
};
