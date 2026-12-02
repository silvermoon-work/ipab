import type { RunStep, TestCase } from "@ipab/testlab/case";
import { fixtures } from "./fixtures.mjs";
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
  title: "bundle-app-roundtrip",
  topology: {
    clients: ["owner", "consumer"],
    networks: { lan: { clients: ["owner", "consumer"] } },
  },
  timeout: 90_000,
  assertionTimeout: 10_000,
  assertions: "assertions.mjs",
  steps: [
    step(
      "owner-config",
      "owner",
      'export IPAB_POINTERS_API_KEY="$TESTLAB_API_KEY"\nipab --json config set swarm.pivot true && ipab --json config set swarm.syncInterval 1',
      "Owner is the solo authorized Pivot; periodic daemon synchronization is enabled.",
    ),
    step(
      "consumer-config",
      "consumer",
      "ipab --json config set swarm.pivot false && ipab --json config set swarm.syncInterval 1",
      "Consumer has no Pivot authority.",
    ),
    step(
      "create",
      "owner",
      capture("swarm create --name Roundtrip --alias work", "creation.json"),
      "Create a fresh Swarm.",
      "created",
    ),
    step(
      "public-config-server",
      "owner",
      `${serveConfig}\n${configReady}`,
      "Serve only the public Config URL on the isolated LAN, never CARs or payloads.",
      "created",
    ),
    step(
      "register",
      "consumer",
      `config_url=$(${register}) && ipab --json swarm set work "$config_url"`,
      "Learn the public URL over LAN and explicitly register it.",
    ),
    step(
      "request",
      "consumer",
      capture(
        "swarm request work --output /home/lab/request.json",
        "request-result.json",
      ),
      "Generate a genuine signed ordinary-member Request.",
    ),
    {
      id: "handoff-request",
      copy: {
        fromClient: "consumer",
        source: "/home/lab/request.json",
        toClient: "owner",
        destination: "/home/lab/request.json",
      },
      expected: "Only the signed Request is transferred by Testlab copy.",
      assert: ["succeeds"],
    },
    step(
      "pivot-ready",
      "owner",
      readiness(true),
      "Wait for actual owner Receipt RPC and a successful daemon cycle.",
      "pivotReady",
      70_000,
    ),
    step(
      "fixtures",
      "owner",
      node(
        `${read}for(const [name,base64] of Object.entries(${JSON.stringify({ "app.car": fixture.app.base64, "content.car": fixture.content.base64 })}))fs.writeFileSync("/home/lab/"+name,Buffer.from(base64,"base64"),{flag:"wx"});console.log("fixtures-ready");`,
      ),
      "Materialize only the owner's self-contained, shared-contract App and Content CAR fixtures.",
    ),
    step(
      "publish",
      "owner",
      "ipab --json publish apps/calculator /home/lab/app.car --snapshot > /home/lab/app-publish.json && ipab --json publish inputs/calculation /home/lab/content.car --snapshot > /home/lab/content-publish.json" +
        ` && ipab --json register set ${fixture.schemaCid} ${fixture.app.cid} > /home/lab/register.json && ipab --json swarm status --refresh > /home/lab/final-head.json && ${node(`${read}console.log(JSON.stringify({app:read("app-publish.json"),content:read("content-publish.json"),registry:read("register.json"),head:read("final-head.json")}));`)}`,
      "Publish actual App and supported Content, then map their exact complete type; HEAD is not the payload CID.",
      "published",
    ),
    step(
      "index-ready",
      "owner",
      readiness(true, 'swarm.sync.headCid===read("final-head.json").root'),
      "Boundedly wait for the exact final HEAD in Pivot's real index.",
      "pivotReady",
      70_000,
    ),
    step(
      "approve",
      "owner",
      capture("swarm approve /home/lab/request.json --yes", "approval.json"),
      "After solo-owner publication, approve the ordinary consumer without Pivot authority.",
    ),
    step(
      "activate",
      "consumer",
      capture(
        "get --refresh ipab://work/ --output /home/lab/root",
        "root.json",
      ),
      "Activate consumer's own managed node through the actual Swarm.",
    ),
    step(
      "discover",
      "consumer",
      "ipab --json search calculator --refresh --prefix apps --kind bundle > /home/lab/search.json && ipab --json swarm status --refresh > /home/lab/head.json" +
        ` && ${node(`${read}console.log(JSON.stringify({search:read("search.json"),head:read("head.json"),creation:read("creation.json")}));`)}`,
      "Remote Pivot search returns the actual App CID at the verified current HEAD.",
      "discovered",
    ),
    step(
      "get",
      "consumer",
      "ipab --json get --refresh ipab://work/inputs/calculation --output /home/lab/input > /home/lab/get.json" +
        ` && ${node(`${read}console.log(JSON.stringify({get:read("get.json"),payload:fs.readFileSync("/home/lab/input/input.json","utf8")}));`)}`,
      "Payload bytes arrive through Swarm/Pivot, never Testlab copy.",
      "downloaded",
    ),
    step(
      "exec",
      "consumer",
      `ipab exec --log ipab://work/apps/calculator ${fixture.content.cid} --no-open > /home/lab/exec.stdout && cat /home/lab/exec.stdout`,
      "Execute real Node App: inspect/read IPC, sum=31, explicit no-open argv and exact submitted Bundle CID.",
      "executed",
    ),
    step(
      "open",
      "consumer",
      "ipab open --log ipab://work/inputs/calculation > /home/lab/open.stdout && cat /home/lab/open.stdout",
      "Use Swarm's exact type mapping; the App is intrinsically headless (no browser/server), fixed sole content-CID argv.",
      "opened",
    ),
    step(
      "history",
      "consumer",
      "ipab --json history list > /home/lab/history.json" +
        ` && ${node(`${read}const history=read("history.json");const details=history.items.map(item=>{const r=require("node:child_process").spawnSync("ipab",["--json","history","show",item.id],{encoding:"utf8",timeout:10000});if(r.error||r.status!==0)throw Error("history show "+item.id+": "+(r.error?.message??r.stderr));return JSON.parse(r.stdout);});console.log(JSON.stringify({...history,details}));`)}`,
      "Both real runs succeed with the exact submitted output root in persistent execution history.",
      "history",
    ),
  ],
};
