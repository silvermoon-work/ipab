import type { RunStep, CopyStep } from "@ipab/testlab/case";

export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const node = (script: string) => `node -e ${quote(script)}`;
export const prelude = `
const fs=require("node:fs"), assert=require("node:assert/strict");
const {spawnSync,spawn}=require("node:child_process");
const read=p=>JSON.parse(fs.readFileSync("/home/lab/"+p,"utf8"));
const save=(p,v)=>fs.writeFileSync("/home/lab/"+p,JSON.stringify(v));
const cli=(args,ok=true)=>{
 const r=spawnSync("ipab",["--json",...args],{encoding:"utf8",timeout:85000});
 if(r.error) throw Error(JSON.stringify({args,error:String(r.error),stdout:r.stdout,stderr:r.stderr}));
 if(ok && r.status!==0) throw Error(JSON.stringify({args,...r}));
 return {exitCode:r.status,stdout:r.stdout,stderr:r.stderr};
};
const json=args=>JSON.parse(cli(args).stdout);
const status=()=>json(["swarm","status","--refresh"]);
`;
export function step(
  id: string,
  client: string,
  script: string,
  expected: string,
): RunStep {
  return {
    id,
    client,
    run: node(
      `${prelude}(async()=>{${script}})().catch(e=>{console.error(e);process.exitCode=1;});`,
    ),
    expected,
    assert: ["evidence"],
    timeout: 90_000,
  };
}
export function copy(
  id: string,
  fromClient: string,
  toClient: string,
  file: string,
): CopyStep {
  return {
    id,
    copy: {
      fromClient,
      toClient,
      source: `/home/lab/${file}`,
      destination: `/home/lab/${file}`,
    },
    expected:
      "Copy signed onboarding or public race evidence, never payloads or private credentials.",
    assert: ["succeeds"],
  };
}
export const ready = `
const {setTimeout:delay}=require("node:timers/promises");
const deadline=Date.now()+60000;let last;
while(Date.now()<deadline){
 try{
  const endpoint=read("state/swarm-daemon/endpoint.json");
  const response=await fetch("http://127.0.0.1:"+endpoint.port+"/api/status",{signal:AbortSignal.timeout(2000)});
  assert.equal(response.status,200);last=await response.json();
  const s=last.swarms.find(s=>s.alias==="work");
  if(s?.running && s.sync.lastSuccessAt && s.receiptRpc.active){console.log(JSON.stringify({kind:"ready",swarm:s}));return;}
 }catch(e){last=String(e);}
 await delay(250);
}
throw Error("Pivot readiness deadline: "+JSON.stringify(last));
`;
export function payload(client: string) {
  return `
fs.mkdirSync("/home/lab/content");
fs.writeFileSync("/home/lab/content/.bundle.yaml",JSON.stringify({title:"CAS ${client}",entry:"note.txt",type:".bundle-type.yaml"})+"\\n");
fs.writeFileSync("/home/lab/content/.bundle-type.yaml",JSON.stringify({contentType:"text/plain"})+"\\n");
fs.writeFileSync("/home/lab/content/note.txt","CAS contender ${client} — exact bytes\\n");
const build=json(["bundle","build","/home/lab/content","--output","/home/lab/note.car"]);save("build.json",build);
console.log(JSON.stringify({kind:"built",build}));
`;
}
export const launch = `
const gate=read("gate.json"),build=read("build.json");
assert.ok(gate.at>Date.now(),"race gate already passed");
const script=${JSON.stringify(`
const fs=require("node:fs"),{spawnSync}=require("node:child_process");
const {setTimeout:delay}=require("node:timers/promises");
(async()=>{
 const gate=JSON.parse(fs.readFileSync("/home/lab/gate.json","utf8"));
 await delay(Math.max(0,gate.at-Date.now()));
 const started=Date.now();
 const r=spawnSync("ipab",["--json","publish","notes/race","/home/lab/note.car","--snapshot"],{encoding:"utf8",timeout:85000});
 fs.writeFileSync("/home/lab/race.json",JSON.stringify({started,ended:Date.now(),exitCode:r.status,stdout:r.stdout,stderr:r.stderr,error:r.error?.message,build:JSON.parse(fs.readFileSync("/home/lab/build.json","utf8"))}));
})().catch(e=>{console.error(e);process.exitCode=1;});
`)};
const log=fs.openSync("/home/lab/race.log","wx");
const child=spawn(process.execPath,["-e",script],{detached:true,stdio:["ignore",log,log]});child.unref();fs.closeSync(log);
assert.ok(child.pid);save("race-pid.json",{pid:child.pid});
console.log(JSON.stringify({kind:"launched",pid:child.pid,gate:gate.at,cid:build.cid}));
`;
export const collect = `
const {setTimeout:delay}=require("node:timers/promises");
const deadline=Date.now()+85000;
while(Date.now()<deadline){
 if(fs.existsSync("/home/lab/race.json")){
  const race=read("race.json");assert.ok(!race.error,JSON.stringify(race));
  console.log(JSON.stringify({kind:"collected",race}));return;
 }
 try{process.kill(read("race-pid.json").pid,0);}catch(e){throw Error("race process exited without result: "+fs.readFileSync("/home/lab/race.log","utf8")+String(e));}
 await delay(100);
}
throw Error("race collection deadline: "+fs.readFileSync("/home/lab/race.log","utf8"));
`;
