import type { TestCase } from "@ipab/testlab/case";
import { collect, copy, launch, payload, ready, step } from "./scenario.js";

const applicant = (client: string) => [
  copy(`config-${client}`, "pivot", client, "creation.json"),
  step(
    `request-${client}`,
    client,
    `
    json(["config","set","swarm.pivot","false"]);json(["config","set","swarm.syncInterval","1"]);
    json(["swarm","set","work",read("creation.json").configUrl]);
    const result=json(["swarm","request","work","--output","/home/lab/${client}-request.json"]);
    console.log(JSON.stringify({kind:"request",result,request:read("${client}-request.json")}));`,
    "An independent ordinary applicant exports a signed Request.",
  ),
  copy(`request-copy-${client}`, client, "pivot", `${client}-request.json`),
  step(
    `approve-${client}`,
    "pivot",
    `
    const result=json(["swarm","approve","/home/lab/${client}-request.json","--yes"]);
    console.log(JSON.stringify({kind:"approved",result,request:read("${client}-request.json")}));`,
    "Owner approves the signed ordinary Request without a join shortcut.",
  ),
  step(
    `activate-${client}`,
    client,
    `
    const result=json(["get","--refresh","ipab://work/","--output","/home/lab/root"]);
    console.log(JSON.stringify({kind:"activated",result}));`,
    "Activate the independently initialized member and fetch a verified root.",
  ),
  step(
    `content-${client}`,
    client,
    payload(client),
    "Build distinct deterministic contender content.",
  ),
];

export const testcase: TestCase = {
  version: 1,
  title: "publish-cas-conflict",
  topology: {
    clients: ["pivot", "a", "b"],
    networks: { lan: { clients: ["pivot", "a", "b"] } },
  },
  timeout: 90_000,
  assertionTimeout: 10_000,
  assertions: "assertions.mjs",
  steps: [
    step(
      "create",
      "pivot",
      `
      process.env.IPAB_POINTERS_API_KEY=process.env.TESTLAB_API_KEY;
      json(["config","set","swarm.pivot","true"]);json(["config","set","swarm.syncInterval","1"]);
      const result=json(["swarm","create","--name","CAS race","--alias","work"]);save("creation.json",result);
      console.log(JSON.stringify({kind:"created",result}));`,
      "Create a fresh Swarm with an authorized owner Pivot.",
    ),
    step(
      "pivot-ready",
      "pivot",
      ready,
      "Poll real Pivot RPC and sync readiness, not a sleep-only delay.",
    ),
    step(
      "history-content",
      "pivot",
      payload("history"),
      "Build a distinct unrelated payload before any applicant joins.",
    ),
    step(
      "history-publish",
      "pivot",
      `
      const build=read("build.json");
      const result=json(["publish","notes/unrelated-history","/home/lab/note.car"]);
      save("history.json",{build,result});console.log(JSON.stringify({kind:"history",build,result}));`,
      "Publish ordinary content (not a snapshot) so only its explicit CID pin protects the payload.",
    ),
    step(
      "history-unavailable",
      "pivot",
      `
      const history=read("history.json"),cid=history.build.cid;
      json(["unpin",cid]);json(["store","gc"]);
      const base="/home/lab/state/swarm-nodes";
      const dirs=fs.readdirSync(base,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name);assert.equal(dirs.length,1);
      const node=JSON.parse(fs.readFileSync(base+"/"+dirs[0]+"/node.json","utf8"));
      const rpc=async(command)=>{
        const r=await fetch("http://127.0.0.1:"+node.api+"/api/v0/"+command,{method:"POST",headers:{authorization:"Bearer "+node.auth},signal:AbortSignal.timeout(10000)});
        const text=await r.text();assert.equal(r.status,200,command+": "+text);
        const rows=text.trim().split("\\n").filter(Boolean).map(s=>JSON.parse(s));for(const row of rows)assert.ok(!row.Error,text);return rows;
      };
      const pins=await rpc("pin/ls?type=recursive");assert.equal(pins.length,1);
      if(Object.hasOwn(pins[0].Keys,cid))await rpc("pin/rm?arg="+cid+"&recursive=true");
      await rpc("repo/gc");
      const refs=await rpc("refs/local");assert.ok(!refs.some(r=>r.Ref===cid),"historical payload still exists in Kubo");
      const probe=cli(["--store-gateway","http://127.0.0.1:1","get",cid,"--output","/home/lab/should-not-exist"],false);
      assert.notEqual(probe.exitCode,0,JSON.stringify(probe));
      console.log(JSON.stringify({kind:"unavailable",history,probe,absent:true}));`,
      "Explicitly unpin/GC through public CLI and Kubo APIs, then prove the sole node lacks the unrelated historical payload.",
    ),
    ...applicant("a"),
    ...applicant("b"),
    step(
      "race-gate",
      "pivot",
      `
      const gate={at:Date.now()+15000};save("gate.json",gate);
      console.log(JSON.stringify({kind:"gate",gate}));`,
      "Create a shared future start barrier for genuine overlapping publications.",
    ),
    copy("gate-a", "pivot", "a", "gate.json"),
    copy("gate-b", "pivot", "b", "gate.json"),
    step(
      "launch-a",
      "a",
      launch,
      "Start A's bounded background contender before the shared barrier.",
    ),
    step(
      "launch-b",
      "b",
      launch,
      "Start B's independent contender before the same barrier.",
    ),
    step(
      "collect-a",
      "a",
      collect,
      "Collect A's exact exit code/stdout/stderr, with bounded process-aware polling.",
    ),
    step(
      "collect-b",
      "b",
      collect,
      "Collect B's evidence without hiding failed command output.",
    ),
    copy("race-evidence", "b", "pivot", "race.json"),
    step(
      "preserve-b-evidence",
      "pivot",
      `fs.renameSync("/home/lab/race.json","/home/lab/race-b.json");console.log(JSON.stringify({kind:"saved"}));`,
      "Preserve B's evidence before replacing the transferred result.",
    ),
    copy("race-a-to-pivot", "a", "pivot", "race.json"),
    step(
      "verify-conflict",
      "pivot",
      `
      const a=read("race.json"),b=read("race-b.json"),head=status();
      const result=json(["get","--refresh","ipab://work/notes/race","--output","/home/lab/winner"]);
      const content=fs.readFileSync("/home/lab/winner/note.txt","utf8");
      save("winner.json",{a,b,head,result,content});
      console.log(JSON.stringify({kind:"race",a,b,head,result,content}));`,
      "Require overlapping intervals, exactly one winner, EDIT_CONFLICT loser, and exact winner bytes/CID.",
    ),
    copy("winner-a", "pivot", "a", "winner.json"),
    step(
      "exact-old-cas",
      "a",
      `
      const winner=read("winner.json"),old=winner.result.targetCid;
      const result=json(["publish","notes/race","/home/lab/note.car","--expect",old]);
      const head=status();save("replacement.json",{result,head,old});
      console.log(JSON.stringify({kind:"replaced",result,head,old,build:read("build.json")}));`,
      "Replace the exact old snapshot target using --expect; inspect payload and Artifact target separately.",
    ),
    copy("replacement-b", "a", "b", "replacement.json"),
    step(
      "stale-cas",
      "b",
      `
      const replacement=read("replacement.json"),before=status();
      const result=cli(["publish","notes/race","/home/lab/note.car","--expect",replacement.old],false);
      const after=status(),get=json(["get","--refresh","ipab://work/notes/race","--output","/home/lab/current"]);
      console.log(JSON.stringify({kind:"stale",result,before,after,get,replacement,content:fs.readFileSync("/home/lab/current/note.txt","utf8")}));`,
      "Reject stale exact-old expectation with EDIT_CONFLICT, preserving exact replacement HEAD, target and bytes.",
    ),
  ],
};
