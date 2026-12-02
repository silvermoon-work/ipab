import type { RunStep, TestCase } from "@ipab/testlab/case";
import { content, manifest, name, type } from "./fixtures.mjs";

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const node = (script: string) => `node -e ${quote(script)}`;
const read = `const fs=require("node:fs"); const read=p=>JSON.parse(fs.readFileSync("/home/lab/"+p,"utf8"));`;
const capture = (args: string, file: string) =>
  `ipab --json ${args} > /home/lab/${file} && cat /home/lab/${file}`;
const step = (
  id: string,
  client: string,
  run: string,
  expected: string,
  assertion: string,
  timeout = 30_000,
): RunStep => ({ id, client, run, expected, assert: [assertion], timeout });

const daemonReady = (pivot: boolean, publication = false) =>
  node(`
  ${read}
  const {setTimeout:delay}=require("node:timers/promises");
  (async()=>{
    const deadline=Date.now()+60000; let last;
    while(Date.now()<deadline) {
      try {
        const {port}=read("state/swarm-daemon/endpoint.json");
        const response=await fetch("http://127.0.0.1:"+port+"/api/status",{signal:AbortSignal.timeout(2000)});
        if(!response.ok) throw Error("daemon HTTP "+response.status);
        const status=await response.json(); last=status;
        const swarm=status.swarms.find(s=>s.alias==="work");
        if(swarm?.running && swarm.role===${JSON.stringify(pivot ? "pivot" : "member")} &&
           swarm.receiptRpc.active===${pivot} && swarm.sync.lastSuccessAt &&
           ${pivot ? "true" : "swarm.connections.peers.length>0"} &&
           ${publication ? 'swarm.sync.headCid===read("publication.json").status.root' : "true"}) {
          console.log(JSON.stringify(${publication ? '{status,publish:read("publication.json")}' : "status"})); return;
        }
      } catch(error) { last=String(error); }
      await delay(250);
    }
    throw Error("daemon readiness deadline: "+JSON.stringify(last));
  })().catch(error=>{console.error(error);process.exitCode=1;});
`);

export const testcase: TestCase = {
  version: 1,
  title: "swarm-onboarding-publish",
  topology: {
    clients: ["owner", "member"],
    networks: { lan: { clients: ["owner", "member"] } },
  },
  timeout: 90_000,
  assertionTimeout: 10_000,
  assertions: "assertions.mjs",
  steps: [
    step(
      "owner-pivot",
      "owner",
      'export IPAB_POINTERS_API_KEY="$TESTLAB_API_KEY"\nipab --json config set swarm.pivot true && ipab --json config set swarm.syncInterval 1',
      "The owner declares its Pivot role and bounded periodic sync.",
      "configured",
    ),
    step(
      "member-ordinary",
      "member",
      "ipab --json config set swarm.pivot false && ipab --json config set swarm.syncInterval 1",
      "The member remains ordinary, with no independent Receipt authority.",
      "configured",
    ),
    step(
      "create",
      "owner",
      capture("swarm create --name Onboarding --alias work", "creation.json"),
      "Owner creates and registers a fresh Swarm.",
      "created",
      90_000,
    ),
    {
      id: "handoff-config",
      copy: {
        fromClient: "owner",
        source: "/home/lab/creation.json",
        toClient: "member",
        destination: "/home/lab/creation.json",
      },
      expected: "Only the public creation result crosses to the applicant.",
      assert: ["succeeds"],
    },
    step(
      "register",
      "member",
      `config_url=$(${node(`${read} process.stdout.write(read("creation.json").configUrl);`)}) && ipab --json swarm set work "$config_url"`,
      "Member explicitly registers the public URL under its own alias.",
      "registered",
    ),
    step(
      "request",
      "member",
      capture(
        "swarm request work --output /home/lab/request.json",
        "request-result.json",
      ) +
        ` && ${node(`${read} console.log(JSON.stringify(read("request.json")));`)}`,
      "A self-contained ordinary member Request carries its member signature.",
      "requested",
    ),
    {
      id: "handoff-request",
      copy: {
        fromClient: "member",
        source: "/home/lab/request.json",
        toClient: "owner",
        destination: "/home/lab/request.json",
      },
      expected:
        "The signed Request is transferred by Testlab copy, not a join shortcut.",
      assert: ["succeeds"],
    },
    step(
      "approve",
      "owner",
      capture("swarm approve /home/lab/request.json --yes", "approval.json") +
        ` && ${node(`${read} console.log(JSON.stringify({creation:read("creation.json"),approval:read("approval.json"),request:read("request.json")}));`)}`,
      "Owner verifies and approves the ordinary member without granting Pivot authority.",
      "approved",
      90_000,
    ),
    step(
      "join-sync",
      "member",
      capture(
        "get --refresh ipab://work/ --output /home/lab/initial-root",
        "root-get.json",
      ) +
        " && ipab --json bundle inspect /home/lab/initial-root > /home/lab/root-inspect.json" +
        ` && ${node(`${read} const inspect=read("root-inspect.json"); console.log(JSON.stringify({get:read("root-get.json"),inspect,state:read("initial-root/"+inspect.manifest.entry)}));`)}`,
      "The approved member activates its own node and exports the exact v7 UnixFS Root Bundle.",
      "v7Root",
      90_000,
    ),
    step(
      "owner-daemon-ready",
      "owner",
      daemonReady(true),
      "Owner daemon is running as the authorized Pivot with an active Receipt RPC and completed sync.",
      "pivotReady",
      70_000,
    ),
    step(
      "member-daemon-ready",
      "member",
      daemonReady(false),
      "Member daemon completed real sync and has a live peer observation without Receipt authority.",
      "memberReady",
      70_000,
    ),
    step(
      "create-content",
      "member",
      node(`
      const fs=require("node:fs");
      fs.mkdirSync("/home/lab/content");
      for(const [path,value] of Object.entries(${JSON.stringify({
        ".bundle.yaml": JSON.stringify(manifest) + "\n",
        ".bundle-type.yaml": JSON.stringify(type) + "\n",
        "note.json": content,
      })})) fs.writeFileSync("/home/lab/content/"+path,value,{flag:"wx"});
      console.log("content-created");
    `),
      "Member writes a real schema-validated Content Bundle with exact UTF-8 bytes.",
      "contentCreated",
    ),
    step(
      "build-content",
      "member",
      capture(
        "bundle build /home/lab/content --output /home/lab/note.car",
        "build.json",
      ),
      "CLI builds and imports the Content Bundle and reports its content and type CIDs.",
      "built",
      60_000,
    ),
    step(
      "publish",
      "member",
      capture(`publish ${name} /home/lab/note.car --snapshot`, "publish.json") +
        " && ipab --json swarm status --refresh > /home/lab/published-status.json" +
        ` && ${node(`${read} const evidence={build:read("build.json"),publish:read("publish.json"),status:read("published-status.json")}; fs.writeFileSync("/home/lab/publication.json",JSON.stringify(evidence)); console.log(JSON.stringify(evidence));`)}`,
      "An ordinary member publishes through the independent authorized owner Pivot Receipt; no direct HEAD authority.",
      "published",
      90_000,
    ),
    {
      id: "handoff-build-evidence",
      copy: {
        fromClient: "member",
        source: "/home/lab/build.json",
        toClient: "owner",
        destination: "/home/lab/build.json",
      },
      expected:
        "Only public CID evidence, not payload bytes, is copied to the owner.",
      assert: ["succeeds"],
    },
    {
      id: "handoff-publish-evidence",
      copy: {
        fromClient: "member",
        source: "/home/lab/publication.json",
        toClient: "owner",
        destination: "/home/lab/publication.json",
      },
      expected:
        "Owner receives the exact successful HEAD CID for cross-node comparison.",
      assert: ["succeeds"],
    },
    step(
      "published-index-ready",
      "owner",
      daemonReady(true, true),
      "Owner Pivot completes a real daemon index/sync cycle at the exact published HEAD.",
      "indexReady",
      70_000,
    ),
    step(
      "remote-search",
      "member",
      `schema_cid=$(${node(`${read} process.stdout.write(read("build.json").schemaCid);`)}) && ` +
        `ipab --json search "LAN onboarding receipt note" --refresh --prefix ${name} --kind bundle --schema "$schema_cid" > /home/lab/search.json` +
        ` && ${node(`${read} console.log(JSON.stringify({...read("publication.json"),search:read("search.json"),creation:read("creation.json")}));`)}`,
      "Ordinary member queries the ready remote Pivot index; the response must contain the exact published HEAD and one typed Bundle match.",
      "searched",
      90_000,
    ),
    step(
      "owner-get",
      "owner",
      capture(
        `get --refresh ipab://work/${name} --output /home/lab/received`,
        "get.json",
      ) +
        " && ipab --json bundle inspect /home/lab/received > /home/lab/inspect.json" +
        " && ipab --json bundle build /home/lab/received --output /home/lab/received.car --no-import > /home/lab/rebuilt.json" +
        ` && ${node(`${read} const files={}; for(const path of fs.readdirSync("/home/lab/received").sort()) files[path]=fs.readFileSync("/home/lab/received/"+path,"utf8"); console.log(JSON.stringify({...read("publication.json"),get:read("get.json"),inspect:read("inspect.json"),rebuilt:read("rebuilt.json"),files}));`)}`,
      "The counterpart exports the receipt-replicated Bundle; rebuilding must reproduce its exact CID, schema and bytes.",
      "downloaded",
      90_000,
    ),
  ],
};
