import type { RunStep, TestCase } from "@ipab/testlab/case";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { encodeSchema } from "@ipab/bundle";
import { readFile } from "node:fs/promises";

const type = { contentType: "application/json", schema: { type: "object" } };
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const files = new Map([
  [
    ".bundle.yaml",
    bytes({
      title: "Design Overview",
      description: "Architecture needle",
      type: ".bundle-type.yaml",
      entry: "entry.json",
    }),
  ],
  [".bundle-type.yaml", bytes(type)],
  ["entry.json", bytes({ revision: 1 })],
  ["notes.txt", new TextEncoder().encode("design note\n")],
  [
    "sub/spec/.bundle.yaml",
    bytes({
      title: "Nested Specification",
      description: "Nested needle",
      type: ".bundle-type.yaml",
      entry: "entry.json",
    }),
  ],
  ["sub/spec/.bundle-type.yaml", bytes(type)],
  ["sub/spec/entry.json", bytes({ nested: true })],
]);
const encoded = await encodeBundleCar(memoryTree(files));
let car: string;
try {
  car = Buffer.from(await new Response(encoded.stream).arrayBuffer()).toString(
    "base64",
  );
} finally {
  await encoded.close();
}
export const fixtureCid = encoded.cid.toString();
export const schemaCid = (await encodeSchema(type)).cid.toString();

// Reuse the standard Template type verbatim, not a lookalike schema.
const templateType = await readFile(
  new URL("../../../templates/check/.bundle-type.yaml", import.meta.url),
  "utf8",
).catch(async () =>
  readFile(
    new URL("../../../../templates/check/.bundle-type.yaml", import.meta.url),
    "utf8",
  ),
);
const template = await encodeBundleCar(
  memoryTree(
    new Map([
      [
        ".bundle.yaml",
        bytes({
          title: "Prunable Template",
          type: ".bundle-type.yaml",
          entry: "template.yaml",
        }),
      ],
      [".bundle-type.yaml", new TextEncoder().encode(templateType)],
      [
        "template.yaml",
        bytes({
          version: 1,
          root: "project",
          render: { suffix: ".liquid" },
          parameters: {
            name: { type: "string", required: true },
            description: { type: "string", default: "" },
          },
        }),
      ],
      ["project/README.md.liquid", new TextEncoder().encode("{{ name }}")],
    ]),
  ),
);
let templateCar: string;
try {
  templateCar = Buffer.from(
    await new Response(template.stream).arrayBuffer(),
  ).toString("base64");
} finally {
  await template.close();
}

const harness = `
const fs = require("node:fs");
const assert = require("node:assert/strict");
const {spawnSync} = require("node:child_process");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function stage(value) { console.error("[pivot-search] "+value); }
function command(args, ok=true) {
  stage(JSON.stringify(args));
  const r = spawnSync("ipab", ["--json", ...args], {
    encoding:"utf8", timeout:90000,
    env:{...process.env,IPAB_POINTERS_API_KEY:process.env.TESTLAB_API_KEY}
  });
  if (r.error) throw r.error;
  if (ok) assert.equal(r.status, 0, r.stderr);
  return {exitCode:r.status, stdout:r.stdout, stderr:r.stderr};
}
const ipab = (...args) => JSON.parse(command(args).stdout);
const save = (name, value) => fs.writeFileSync("/home/lab/"+name+".json", JSON.stringify(value));
const load = name => JSON.parse(fs.readFileSync("/home/lab/"+name+".json", "utf8"));
async function poll(check) {
  const deadline = Date.now()+90000;
  let last;
  do {
    try { return await check(); } catch (e) { last=e; }
    await pause(500);
  } while (Date.now()<deadline);
  throw last;
}
const search = (...args) => ipab("search", ...args, "--refresh");
async function indexed(q, expectedHead, ...args) {
  return poll(() => {
    const result = search(q, ...args);
    assert.equal(result.swarms.length, 1);
    assert.equal(result.swarms[0].headCid, expectedHead);
    assert.equal(result.swarms[0].root, expectedHead);
    return result;
  });
}
function emit(value) { process.stdout.write(JSON.stringify(value)); }
async function failure(error) {
  console.error(error);
  try {
    const endpoint=JSON.parse(fs.readFileSync("/home/lab/state/swarm-daemon/endpoint.json","utf8"));
    const status=await (await fetch("http://127.0.0.1:"+endpoint.port+"/api/status",{
      signal:AbortSignal.timeout(3000)
    })).json();
    console.error(JSON.stringify({daemon:status.swarms.map(s=>({
      role:s.role,running:s.running,error:s.error,receiptRpc:s.receiptRpc,
      sync:s.sync,connections:s.connections
    }))}));
  } catch (diagnostic) { console.error("Daemon diagnostics unavailable: "+diagnostic.message); }
  process.exitCode=1;
}
`;

function step(
  id: string,
  client: string,
  code: string,
  assertion: string,
  expected: string,
): RunStep {
  return {
    id,
    client,
    run: `node <<'IPAB_SEARCH_NODE'\n${harness}\n(async()=>{\n${code}\n})().catch(failure);\nIPAB_SEARCH_NODE`,
    timeout: 180_000,
    expected,
    assert: [assertion],
  };
}

export const testcase: TestCase = {
  version: 1,
  title: "Pivot remote incremental search and scoped pruning",
  topology: {
    clients: ["pivot", "member"],
    networks: { lan: { clients: ["pivot", "member"] } },
  },
  assertions: "assertions.mjs",
  steps: [
    step(
      "create",
      "pivot",
      `
ipab("config","set","swarm.pivot","true");
ipab("config","set","swarm.syncInterval","2");
const created = ipab("swarm","create","--name","Search incremental","--alias","work");
save("creation", created);
emit(created);`,
      "created",
      "Owner Pivot creates a fresh v7 UnixFS Swarm.",
    ),
    {
      id: "copy-config",
      copy: {
        fromClient: "pivot",
        source: "/home/lab/creation.json",
        toClient: "member",
        destination: "/home/lab/creation.json",
      },
      expected: "Only the public configuration URL crosses the LAN.",
      assert: ["succeeds"],
    },
    step(
      "request",
      "member",
      `
ipab("config","set","swarm.pivot","false");
ipab("config","set","swarm.syncInterval","86400");
ipab("swarm","set","work",load("creation").configUrl);
ipab("swarm","request","work","--output","/home/lab/request.json");
emit(load("request"));`,
      "requested",
      "Ordinary member creates a signed Request, not a self-approved membership.",
    ),
    {
      id: "copy-request",
      copy: {
        fromClient: "member",
        source: "/home/lab/request.json",
        toClient: "pivot",
        destination: "/home/lab/request.json",
      },
      expected: "The signed Request is transferred unchanged to its owner.",
      assert: ["succeeds"],
    },
    step(
      "approve",
      "pivot",
      `
ipab("swarm","approve","/home/lab/request.json","--yes");
emit({approved:true});`,
      "approved",
      "Owner verifies and approves the signed ordinary-member Request.",
    ),
    step(
      "activate-search",
      "member",
      `
ipab("get","--refresh","ipab://work/","--output","/home/lab/initial");
const head=ipab("swarm","status","--refresh").root;
stage("waiting for actual remote Pivot index at initial HEAD");
const initialSearch=await indexed("design",head,"--limit","100");
emit({initialSearch});`,
      "ready",
      "Ordinary member activates its identity, fetches the v7 root and proves the real remote Pivot search protocol is ready.",
    ),
    step(
      "publish",
      "member",
      `
fs.writeFileSync("/home/lab/design.car",Buffer.from("${car}","base64"));
fs.writeFileSync("/home/lab/template.car",Buffer.from("${templateCar}","base64"));
const published = ipab("publish","docs/design","/home/lab/design.car","--snapshot");
assert.equal(published.cid, "${fixtureCid}");
const removable = ipab("templates","set","prune/only","/home/lab/template.car");
save("published",published); save("removable",removable);
const head = ipab("swarm","status","--refresh").root;
const all = await indexed("design",head,"--limit","100");
const pruning = await indexed("prune",head,"--limit","100");
emit({published, removable, all, pruning});`,
      "initial",
      "Receipt-backed publication indexes nested paths and nested Bundle at the current HEAD.",
    ),
    step(
      "filters-pages",
      "member",
      `
const head = ipab("swarm","status","--refresh").root;
const first = await indexed("design",head,"--limit","2","--offset","0");
const pages = [first];
while(pages.at(-1).swarms[0].hasMore) {
  assert.ok(pages.length<10);
  pages.push(await indexed("design",head,"--limit","2","--offset",String(pages.at(-1).swarms[0].nextOffset)));
}
const bundles = await indexed("needle",head,"--prefix","docs/design","--kind","bundle","--schema","${schemaCid}");
const dirs = await indexed("design",head,"--prefix","docs","--kind","dir");
const files = await indexed("design",head,"--prefix","docs/design/sub","--kind","file");
const empty = await indexed("needle",head,"--prefix","elsewhere","--kind","bundle");
const wrongSchema = await indexed("needle",head,"--kind","bundle","--schema",load("removable").typeCid);
emit({pages,bundles,dirs,files,empty,wrongSchema});`,
      "filtered",
      "Remote q/prefix/kind/exact schemaCid filters and three real disjoint pages have exact paths/counts.",
    ),
    step(
      "update",
      "member",
      `
const before = ipab("swarm","status","--refresh").root;
fs.writeFileSync("/home/lab/replacement.txt","updated search content\\n");
const published = ipab("publish","docs/design","/home/lab/replacement.txt","--expect",load("published").cid);
save("updated",published);
const head = ipab("swarm","status","--refresh").root;
assert.notEqual(head,before);
const all = await indexed("design",head,"--limit","100");
const stale = await indexed("needle",head,"--prefix","docs/design");
const got = ipab("get","--refresh","ipab://work/docs/design","--output","/home/lab/updated");
emit({before,head,published,all,stale,got,content:fs.readFileSync("/home/lab/updated/replacement.txt","utf8")});`,
      "updated",
      "Same-name exact --expect advances indexed HEAD, removes stale descendants and retrieves new payload.",
    ),
    step(
      "delete-prune",
      "member",
      `
const removable=load("removable");
const before=ipab("swarm","status","--refresh").root;
const removed=ipab("templates","remove","prune/only","--expect",removable.targetCid);
const head=ipab("swarm","status","--refresh").root;
assert.notEqual(head,before);
const gone=await indexed("prune",head,"--limit","100");
const retained=await indexed("design",head,"--limit","100");
emit({before,head,removed,gone,retained});`,
      "pruned",
      "Supported templates remove deletes the only leaf and prunes its empty prune parent; unrelated updated Name remains.",
    ),
    step(
      "disable-pivot",
      "pivot",
      `
ipab("config","set","swarm.pivot","false");
const endpointPath="/home/lab/state/swarm-daemon/endpoint.json";
const endpoint=JSON.parse(fs.readFileSync(endpointPath,"utf8"));
assert.ok(Number.isInteger(endpoint.pid) && endpoint.pid>1);
process.kill(endpoint.pid,"SIGTERM");
await poll(()=>assert.equal(fs.existsSync(endpointPath),false));
emit({disabled:true});`,
      "disabled",
      "Stop only this container's exact daemon PID and observe endpoint removal before probing failure.",
    ),
    step(
      "no-pivot",
      "member",
      `
const failure = await poll(()=>{
  const result=command(["search","design","--refresh"],false);
  assert.notEqual(result.exitCode,0);
  assert.match(result.stderr+"\\n"+result.stdout,/No Pivot search service is available/);
  return result;
});
emit(failure);`,
      "unavailable",
      "Member with previously fetched local content gets explicit no-Pivot failure, never local traversal results.",
    ),
  ],
};
