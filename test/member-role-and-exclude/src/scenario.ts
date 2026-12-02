import type { RunStep, CopyStep } from "@ipab/testlab/case";

export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export const node = (script: string) => `node -e ${quote(script)}`;
export const prelude = `
const fs=require("node:fs"), assert=require("node:assert/strict");
const {spawnSync}=require("node:child_process");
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
const publicConfig=async()=>{const r=await fetch(read("creation.json").configUrl,{signal:AbortSignal.timeout(5000)});assert.equal(r.status,200);const config=await r.json();assert.equal(config.v,3);return config;};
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
      "Transfer only the signed Request or public evidence, never private credentials.",
    assert: ["succeeds"],
  };
}
export const content = `
fs.mkdirSync("/home/lab/content");
fs.writeFileSync("/home/lab/content/.bundle.yaml",JSON.stringify({title:"Role boundary note",entry:"note.txt",type:".bundle-type.yaml"})+"\\n");
fs.writeFileSync("/home/lab/content/.bundle-type.yaml",JSON.stringify({contentType:"text/plain"})+"\\n");
fs.writeFileSync("/home/lab/content/note.txt","member role boundary — exact bytes\\n");
save("build.json",json(["bundle","build","/home/lab/content","--output","/home/lab/note.car"]));
`;
export const stopDaemon = `
const endpoint=read("state/swarm-daemon/endpoint.json");
const health=await fetch("http://127.0.0.1:"+endpoint.port+"/health",{headers:{authorization:"Bearer "+endpoint.token},signal:AbortSignal.timeout(2000)});
assert.equal(health.status,200);const identity=await health.json();
assert.equal(identity.pid,endpoint.pid);assert.equal(identity.stateDir,"/home/lab/state");
process.kill(endpoint.pid,"SIGTERM");
const {setTimeout:delay}=require("node:timers/promises");const deadline=Date.now()+10000;
while(fs.existsSync("/home/lab/state/swarm-daemon/endpoint.json") && Date.now()<deadline)await delay(100);
const daemonStopped=!fs.existsSync("/home/lab/state/swarm-daemon/endpoint.json");
assert.ok(daemonStopped,"authenticated owned daemon did not stop");
`;
export const ready = `
const {setTimeout:delay}=require("node:timers/promises");
const deadline=Date.now()+60000;let last;
while(Date.now()<deadline){
 try{
  const endpoint=read("state/swarm-daemon/endpoint.json");
  const response=await fetch("http://127.0.0.1:"+endpoint.port+"/api/status",{signal:AbortSignal.timeout(2000)});
  assert.equal(response.status,200);
  last=await response.json();
  const s=last.swarms.find(s=>s.alias==="work");
  if(s?.running && s.sync.lastSuccessAt && s.receiptRpc.active){console.log(JSON.stringify({kind:"ready",swarm:s}));return;}
 }catch(e){last=String(e);}
 await delay(250);
}
throw Error("Pivot readiness deadline: "+JSON.stringify(last));
`;
