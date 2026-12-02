export const quote = (/** @type {string} */ text) =>
  `'${text.replaceAll("'", "'\\''")}'`;
export const node = (/** @type {string} */ script) =>
  `node -e ${quote(script)}`;
export const read =
  'const fs=require("node:fs");const read=p=>JSON.parse(fs.readFileSync("/home/lab/"+p,"utf8"));';
export const capture = (
  /** @type {string} */ args,
  /** @type {string} */ file,
) => `ipab --json ${args} > /home/lab/${file} && cat /home/lab/${file}`;
export const serveConfig =
  node(`${read}
  require("node:http").createServer((req,res)=>{
    if(req.url!=="/config" || req.method!=="GET"){res.writeHead(404).end();return;}
    res.setHeader("Content-Type","application/json");res.end(JSON.stringify(read("creation.json")));
  }).listen(18991,"0.0.0.0");`) + " > /home/lab/config-server.log 2>&1 &";
export const register = node(`
  (async()=>{const r=await fetch("http://owner:18991/config",{signal:AbortSignal.timeout(5000)});
  if(!r.ok)throw Error("public config HTTP "+r.status);
  const creation=await r.json();require("node:fs").writeFileSync("/home/lab/creation.json",JSON.stringify(creation),{flag:"wx"});
  process.stdout.write(creation.configUrl);})().catch(e=>{console.error(e);process.exitCode=1;});`);
export const configReady = node(`
  (async()=>{const deadline=Date.now()+10000;let last;
  while(Date.now()<deadline){try{const r=await fetch("http://127.0.0.1:18991/config",{signal:AbortSignal.timeout(1000)});if(!r.ok)throw Error("config HTTP "+r.status);console.log(JSON.stringify(await r.json()));return;}catch(error){last=String(error);}await require("node:timers/promises").setTimeout(100);}
  throw Error("public Config server readiness: "+last);
  })().catch(error=>{console.error(error);process.exitCode=1;});`);

/** @param {boolean} pivot @param {boolean} [assets] */
export function readiness(pivot, assets = false) {
  return node(`${read}
  const {setTimeout:delay}=require("node:timers/promises");
  (async()=>{const deadline=Date.now()+60000;let last;
    while(Date.now()<deadline){
      try{
        const {port}=read("state/swarm-daemon/endpoint.json");
        const r=await fetch("http://127.0.0.1:"+port+"/api/status",{signal:AbortSignal.timeout(2000)});
        if(!r.ok)throw Error("daemon HTTP "+r.status);
        const status=await r.json();last=status;
        const swarm=status.swarms.find(s=>s.alias==="work");
        if(swarm?.running && swarm.role===${JSON.stringify(pivot ? "pivot" : "member")} && swarm.receiptRpc.active===${pivot} && swarm.sync.lastSuccessAt &&
          ${assets ? 'swarm.sync.headCid!==read("baseline.json").swarms[0].sync.headCid && swarm.sync.lastSuccessAt>read("baseline.json").swarms[0].sync.lastSuccessAt && swarm.sync.templates.status==="ok" && swarm.sync.templates.count>=5 && swarm.sync.registry.status==="ok" && swarm.sync.registry.count===1 && swarm.sync.skills.status==="ok" && swarm.sync.skills.count>=2' : "true"}){
          fs.writeFileSync("/home/lab/${assets ? "synchronized" : "baseline"}.json",JSON.stringify(status));console.log(JSON.stringify(status));return;
        }
      }catch(error){last=String(error);}
      await delay(500);
    }
    console.error(fs.existsSync("/home/lab/state/swarm-daemon/daemon.log")?fs.readFileSync("/home/lab/state/swarm-daemon/daemon.log","utf8").slice(-16000):"No daemon log");
    throw Error("bounded daemon readiness: "+JSON.stringify(last));
  })().catch(error=>{console.error(error);process.exitCode=1;});`);
}
