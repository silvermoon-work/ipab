import type { CaseStep, TestCase } from "@ipab/testlab/case";

const helpers = `
const fs = require("node:fs");
const assert = require("node:assert/strict");
const {spawnSync} = require("node:child_process");
process.env.IPAB_POINTERS_API_KEY = process.env.TESTLAB_API_KEY;
const read = path => JSON.parse(fs.readFileSync(path, "utf8"));
const save = (path, value) => fs.writeFileSync(path, JSON.stringify(value));
const cli = (...args) => {
  const result = spawnSync("ipab", ["--json", ...args], {encoding:"utf8", timeout:95000});
  if(result.status !== 0) {
    const log = "/home/lab/state/swarm-daemon/daemon.log";
    const diagnostics = fs.existsSync(log) ? fs.readFileSync(log,"utf8").slice(-12000) : "No daemon log";
    throw new Error(JSON.stringify({args,...result,diagnostics}));
  }
  return JSON.parse(result.stdout);
};
const poll = async (label, action, timeout=60000) => {
  const deadline = Date.now()+timeout;
  let last;
  do {
    try { const result = await action(); if (result) return result; }
    catch(error) { last = String(error); }
    await new Promise(resolve => setTimeout(resolve, 1000));
  } while(Date.now()<deadline);
  throw new Error(label+" not ready: "+last);
};
const daemon = async () => {
  const {port} = read("/home/lab/state/swarm-daemon/endpoint.json");
  const response = await fetch("http://127.0.0.1:"+port+"/api/status", {signal:AbortSignal.timeout(3000)});
  assert.equal(response.status, 200);
  return (await response.json()).swarms[0];
};
`;
const script = (body: string) =>
  `node <<'NODE'\n${helpers}\n(async () => {\n${body}\n})().catch(error => { console.error(error); process.exitCode=1; });\nNODE`;
const run = (
  id: string,
  client: string,
  body: string,
  expected: string,
  assertion = "succeeds",
  timeout = 120_000,
): CaseStep => ({
  id,
  client,
  run: script(body),
  expected,
  assert: [assertion],
  timeout,
});

const setup = (client: string) =>
  run(
    `probe-${client}`,
    client,
    `
const {spawn} = require("node:child_process");
const server = ${JSON.stringify(`
const http = require("node:http");
const dns = require("node:dns").promises;
http.createServer(async (_request, response) => {
  try {
    const addresses = ${JSON.stringify(client)} === "pivot"
      ? {a:(await dns.lookup("a",{family:4})).address,b:(await dns.lookup("b",{family:4})).address}
      : {};
    const fs = require("node:fs");
    const configUrl = ${JSON.stringify(client)} === "pivot" && fs.existsSync("/home/lab/creation.json")
      ? JSON.parse(fs.readFileSync("/home/lab/creation.json","utf8")).configUrl : null;
    response.end(JSON.stringify({client:${JSON.stringify(client)},addresses,configUrl}));
  } catch(error) { response.statusCode=500; response.end(String(error)); }
}).listen(41234,"0.0.0.0");
`)};
const child = spawn(process.execPath, ["-e", server], {detached:true,stdio:"ignore"});
child.unref();
await poll("topology probe", async () => {
  const response = await fetch("http://127.0.0.1:41234", {signal:AbortSignal.timeout(1000)});
  return response.ok;
}, 10000);
const interfaces = Object.values(require("node:os").networkInterfaces()).flat().filter(i=>!i.internal&&i.family==="IPv4");
assert.equal(interfaces.length, ${client === "pivot" ? 3 : 2});
assert.equal(fs.readFileSync("/proc/sys/net/ipv4/ip_forward","utf8").trim(),"0");
assert.equal(fs.readFileSync("/proc/sys/net/ipv6/conf/all/forwarding","utf8").trim(),"0");
const routes = JSON.parse(require("node:child_process").execFileSync("ip",["-j","route"],{encoding:"utf8"}));
assert.equal(routes.some(route=>route.dst==="default"),false);
console.log(JSON.stringify({client:${JSON.stringify(client)},interfaces:interfaces.map(i=>i.address),ipv4Forwarding:0,ipv6Forwarding:0,defaultRoute:false}));
`,
    `${client} has only its declared data LAN(s) plus its isolated service bridge; forwarding is disabled.`,
    "networkShape",
  );

const isolation = (client: "a" | "b", suffix = "") =>
  run(
    `isolation-${client}${suffix}`,
    client,
    `
const pivotResponse = await fetch("http://pivot:41234", {signal:AbortSignal.timeout(3000)});
assert.equal(pivotResponse.status,200);
const pivot = await pivotResponse.json();
assert.equal(pivot.client,"pivot");
const remote = pivot.addresses.${client === "a" ? "b" : "a"};
const code = await new Promise(resolve => {
  const socket = require("node:net").connect({host:remote,port:41234});
  socket.setTimeout(1500);
  socket.on("connect",()=>{socket.destroy();resolve("CONNECTED");});
  socket.on("timeout",()=>{socket.destroy();resolve("ETIMEDOUT");});
  socket.on("error",error=>resolve(error.code));
});
assert.ok(["ETIMEDOUT","ENETUNREACH","EHOSTUNREACH"].includes(code),String(code));
console.log(JSON.stringify({client:${JSON.stringify(client)},pivotReachable:true,remote,code}));
`,
    `${client} reaches the dual-LAN Pivot but cannot reach the other client's live TCP listener.`,
    "isolated",
  );

const onboarding = (client: "a" | "b"): CaseStep[] => [
  run(
    `request-${client}`,
    client,
    `
cli("config","set","swarm.pivot","false");
cli("config","set","swarm.syncInterval","86400");
const response = await fetch("http://pivot:41234", {signal:AbortSignal.timeout(3000)});
assert.equal(response.status,200);
const {configUrl} = await response.json();
assert.match(configUrl,/^https:\\/\\/variables\\.test:8787\\/v1\\//);
cli("swarm","set","work",configUrl);
cli("swarm","request","work","--output","/home/lab/request-${client}.json");
console.log(JSON.stringify(read("/home/lab/request-${client}.json")));
`,
    `${client} creates its own signed ordinary-member Request, using only the Pivot's advertised Config URL.`,
    "signedRequest",
  ),
  {
    id: `copy-request-${client}`,
    copy: {
      fromClient: client,
      source: `/home/lab/request-${client}.json`,
      toClient: "pivot",
      destination: `/home/lab/request-${client}.json`,
    },
    expected:
      "Only the signed membership Request crosses the host copy channel.",
    assert: ["succeeds"],
  },
  run(
    `approve-${client}`,
    "pivot",
    `console.log(JSON.stringify(cli("swarm","approve","/home/lab/request-${client}.json","--yes")));`,
    `Owner verifies and authorizes ${client} as an ordinary member, not another Pivot.`,
  ),
  run(
    `join-${client}`,
    client,
    `
const root = cli("get","--refresh","ipab://work/","--output","/home/lab/initial-root");
const entry = read("/home/lab/initial-root/entry.json");
assert.equal(entry.v,7);
const status = cli("swarm","status","--refresh");
assert.equal(entry.configUrl,status.configUrl);
const ready = await poll("ordinary member daemon", async () => {
  const state = await daemon();
  return state.role==="member" && state.running && state.sync.lastSuccessAt &&
    state.connections.observedAt && state.pivots.some(p=>p.probe==="success") && state;
});
console.log(JSON.stringify({root,entry,status,daemon:ready}));
`,
    `${client} joins the same v7 Swarm and has a live ordinary-member daemon with a reachable Pivot.`,
    "joined",
  ),
];

export const testcase: TestCase = {
  version: 1,
  title: "Dual-LAN Pivot Receipt publish, remote search and isolated export",
  topology: {
    clients: ["a", "pivot", "b"],
    networks: {
      "lan-a": { clients: ["a", "pivot"] },
      "lan-b": { clients: ["pivot", "b"] },
    },
  },
  assertions: "assertions.mjs",
  steps: [
    setup("a"),
    setup("b"),
    setup("pivot"),
    isolation("a"),
    isolation("b"),
    run(
      "create",
      "pivot",
      `
cli("config","set","swarm.pivot","true");
cli("config","set","swarm.syncInterval","2");
const creation = cli("swarm","create","--name","Dual LAN bridge","--alias","work");
save("/home/lab/creation.json",creation);
cli("get","--refresh","ipab://work/","--output","/home/lab/initial-root");
const entry = read("/home/lab/initial-root/entry.json");
const ready = await poll("authorized Pivot receipt server", async () => {
  const state = await daemon();
  return state.role==="pivot" && state.running && state.receiptRpc.active && state.sync.lastSuccessAt && state;
});
console.log(JSON.stringify({creation,entry,daemon:ready}));
`,
      "Owner creates a v7 UnixFS Swarm and runs the sole authorized Pivot Receipt service on both LANs.",
      "created",
    ),
    ...onboarding("a"),
    ...onboarding("b"),
    run(
      "publish-a",
      "a",
      `
const status = cli("swarm","status","--refresh");
const request = read("/home/lab/request-a.json");
assert.notEqual(request.member,status.owner);
fs.mkdirSync("/home/lab/content");
const payload = JSON.stringify({message:"Across isolated LANs — 经 Pivot",configUrl:status.configUrl})+"\\n";
fs.writeFileSync("/home/lab/content/entry.json",payload);
fs.writeFileSync("/home/lab/content/.bundle.yaml",JSON.stringify({
  title:"Overlap bridge evidence",description:"Receipt-persisted content from a",entry:"entry.json",type:".bundle-type.yaml"
}));
fs.writeFileSync("/home/lab/content/.bundle-type.yaml",JSON.stringify({
  contentType:"application/json",schema:{type:"object",required:["message","configUrl"],
  properties:{message:{type:"string"},configUrl:{type:"string"}},additionalProperties:false}
}));
const built = cli("bundle","build","/home/lab/content","--output","/home/lab/content.car");
const published = cli("publish","notes/overlap","/home/lab/content","--snapshot");
const after = cli("swarm","status","--refresh");
assert.equal(built.cid,published.contentCid);
assert.equal(after.lastWriter.subject,after.owner);
assert.notEqual(after.lastWriter.subject,request.member);
save("/home/lab/published.json",{built,published,status:after});
console.log(JSON.stringify({built,published,status:after,request}));
`,
      "a builds and publishes a real Bundle; the HEAD writer is the sole Pivot Owner, not a (Receipt-backed CAS).",
      "published",
    ),
    run(
      "pivot-persistence",
      "pivot",
      `
const status = cli("swarm","status","--refresh");
const search = await poll("Pivot incremental search index", () => {
  const result = cli("search","Overlap bridge evidence","--prefix","notes/overlap","--kind","bundle","--refresh");
  return result.swarms[0].headCid===status.root && result.matches.length===1 && result;
});
const dirs = fs.readdirSync("/home/lab/state/swarm-nodes");
assert.equal(dirs.length,1);
const node = read("/home/lab/state/swarm-nodes/"+dirs[0]+"/node.json");
const cid = search.matches[0].targetCid;
const response = await fetch("http://127.0.0.1:"+node.api+"/api/v0/pin/ls?arg="+cid+"&type=all",
  {method:"POST",headers:{authorization:"Bearer "+node.auth},signal:AbortSignal.timeout(5000)});
assert.equal(response.status,200,await response.clone().text());
const pins = await response.json();
console.log(JSON.stringify({search,status,cid,pin:pins.Keys[cid]}));
`,
      "Pivot indexes the committed HEAD and retains the published content recursively in its own Kubo.",
      "persisted",
    ),
    run(
      "remote-search-b",
      "b",
      `
const status = cli("swarm","status","--refresh");
const state = await daemon();
assert.equal(state.role,"member");
assert.equal(state.receiptRpc.active,false);
const search = await poll("b remote Pivot search", () => {
  const result = cli("search","Overlap bridge evidence","--prefix","notes/overlap","--kind","bundle","--refresh");
  return result.swarms[0].headCid===status.root && result.matches.length===1 && result;
});
save("/home/lab/search.json",search);
console.log(JSON.stringify({search,status,daemon:state}));
`,
      "Non-Pivot b remotely searches the Pivot's current v7 index and finds the exact path and Bundle title.",
      "searched",
    ),
    run(
      "get-b",
      "b",
      `
const search = read("/home/lab/search.json");
const match = search.matches[0];
assert.equal(fs.existsSync("/home/lab/received"),false);
const received = cli("get","--refresh","ipab://work/notes/overlap","--output","/home/lab/received");
const rebuilt = cli("bundle","build","/home/lab/received","--output","/home/lab/received.car");
const actualPayload = fs.readFileSync("/home/lab/received/entry.json","utf8");
const expectedPayload = JSON.stringify({message:"Across isolated LANs — 经 Pivot",configUrl:search.swarms[0].configUrl})+"\\n";
console.log(JSON.stringify({search,received,rebuilt,actualPayload,expectedPayload,
  files:fs.readdirSync("/home/lab/received").sort()}));
`,
      "b gets/exports the exact searched CID and byte-exact payload through Pivot availability; no uncached direct Bitswap claim.",
      "exported",
    ),
    isolation("a", "-after"),
    isolation("b", "-after"),
  ],
};
