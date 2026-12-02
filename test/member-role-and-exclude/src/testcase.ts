import type { TestCase } from "@ipab/testlab/case";
import { content, copy, ready, step, stopDaemon } from "./scenario.js";

const applicant = (client: string, pivot: boolean) => [
  copy(`config-${client}`, "owner", client, "creation.json"),
  step(
    `request-${client}`,
    client,
    `json(["config","set","swarm.pivot",${JSON.stringify(String(pivot))}]);json(["config","set","swarm.syncInterval","1"]);
     json(["swarm","set","work",read("creation.json").configUrl]);
     const result=json(["swarm","request","work",${pivot ? '"--pivot",' : ""}"--output","/home/lab/${client}-request.json"]);
     console.log(JSON.stringify({kind:"request",result,request:read("${client}-request.json")}));`,
    "Register locally and export a member-signed role-specific Request.",
  ),
  copy(`request-copy-${client}`, client, "owner", `${client}-request.json`),
  step(
    `approve-${client}`,
    "owner",
    `const result=json(["swarm","approve","/home/lab/${client}-request.json",${pivot ? '"--pivot",' : ""}"--yes"]);
     console.log(JSON.stringify({kind:"approval",result,config:await publicConfig(),request:read("${client}-request.json")}));`,
    "Owner approval grants ordinary profile-only or explicit Pivot authority.",
  ),
];

export const testcase: TestCase = {
  version: 1,
  title: "member-role-and-exclude",
  topology: {
    clients: ["owner", "writer", "excluded"],
    networks: { lan: { clients: ["owner", "writer", "excluded"] } },
  },
  timeout: 90_000,
  assertionTimeout: 10_000,
  assertions: "assertions.mjs",
  steps: [
    step(
      "create",
      "owner",
      `
      process.env.IPAB_POINTERS_API_KEY=process.env.TESTLAB_API_KEY;
      json(["config","set","swarm.pivot","true"]);json(["config","set","swarm.syncInterval","1"]);
      const result=json(["swarm","create","--name","Roles","--alias","work"]);save("creation.json",result);
      console.log(JSON.stringify({kind:"created",result}));`,
      "Create a fresh Swarm whose Owner is an authorized, declared Pivot.",
    ),
    step(
      "owner-initial-ready",
      "owner",
      ready,
      "Require the real initial Owner Pivot Receipt RPC and successful sync before onboarding.",
    ),
    ...applicant("writer", false),
    step(
      "writer-warm-head",
      "writer",
      `
      const before=status();
      const result=json(["get","--refresh","ipab://work/","--output","/home/lab/warm-root"]);
      const rebuilt=json(["bundle","build","/home/lab/warm-root","--output","/home/lab/warm-root.car","--no-import"]);
      const inspect=json(["bundle","inspect","/home/lab/warm-root"]),state=read("warm-root/"+inspect.manifest.entry);
      const after=status();save("warm-head.json",{root:result.targetCid});
      console.log(JSON.stringify({kind:"warm",result,rebuilt,state,configUrl:read("creation.json").configUrl,before,after}));`,
      "The ordinary writer legitimately fetches the complete exact v7 HEAD over the LAN and rebuilds its CID before Pivot shutdown.",
    ),
    step(
      "owner-disable-pivot",
      "owner",
      `
      const before=status();json(["config","set","swarm.pivot","false"]);
      ${stopDaemon}
      const result=json(["swarm","profile","--pivot","false"]),config=await publicConfig(),after=status();
      console.log(JSON.stringify({kind:"disabled",result,config,before,after,stoppedPid:endpoint.pid,daemonStopped}));`,
      "Stop only the authenticated owned daemon before the profile command can reactivate it as ordinary; require no authorized Pivots and unchanged HEAD.",
    ),
    step(
      "no-pivot",
      "writer",
      `
      ${content}
      const before=status();const result=cli(["publish","notes/no-pivot","/home/lab/note.car","--snapshot"],false);const after=status();
      console.log(JSON.stringify({kind:"denied",reason:"no-pivot",result,before,after,warm:read("warm-head.json")}));`,
      "The warmed ordinary writer must reach explicit No Pivot nodes rejection, with zero candidates and the exact warmed HEAD unchanged.",
    ),
    step(
      "owner-only-grant",
      "writer",
      `
      const before=status();const result=cli(["swarm","pivot","grant",read("writer-request.json").member,"--yes"],false);const after=status();
      console.log(JSON.stringify({kind:"denied",reason:"owner",result,before,after}));`,
      "An ordinary writer cannot grant itself HEAD authority.",
    ),
    step(
      "owner-pivot",
      "owner",
      `
      json(["config","set","swarm.pivot","true"]);
      ${stopDaemon}
      const result=json(["swarm","profile","--pivot","true"]);
      json(["get","--refresh","ipab://work/","--output","/home/lab/owner-root"]);
      console.log(JSON.stringify({kind:"profile",result}));`,
      "Restore Owner Pivot authority and reactivate its own daemon with the new configuration for later publication and exclusion.",
    ),
    step(
      "owner-ready",
      "owner",
      ready,
      "Poll authenticated local daemon state until Receipt RPC and sync are ready.",
    ),
    ...applicant("excluded", true),
    step(
      "activate-excluded",
      "excluded",
      `
      ${content}
      const result=json(["get","--refresh","ipab://work/","--output","/home/lab/root"]);
      console.log(JSON.stringify({kind:"activated",result}));`,
      "The explicitly authorized Pivot activates its independent private node.",
    ),
    step(
      "excluded-ready",
      "excluded",
      ready,
      "The authorized Pivot serves Receipt RPC after real synchronization.",
    ),
    step(
      "writer-publish",
      "writer",
      `
      const result=cli(["publish","notes/writer","/home/lab/note.car","--snapshot"]);
      const published=JSON.parse(result.stdout),head=status();
      console.log(JSON.stringify({kind:"published",result,published,build:read("build.json"),head}));`,
      "An ordinary writer publishes only through a Pivot-signed Receipt; payload CID differs from HEAD.",
    ),
    step(
      "exclude-rotate",
      "owner",
      `
      const before=await publicConfig(),request=read("excluded-request.json");
      const result=json(["swarm","exclude",request.member,"--yes"]);const after=await publicConfig();
      save("rotation.json",{before,after,member:request.member});
      console.log(JSON.stringify({kind:"rotated",result,before,after,member:request.member}));`,
      "Owner excludes the authorized Pivot, rotates epoch and HEAD ID, and removes its membership.",
    ),
    copy("rotation-evidence", "owner", "excluded", "rotation.json"),
    step(
      "excluded-denied",
      "excluded",
      `
      const before=status();const result=cli(["publish","notes/forbidden","/home/lab/note.car","--snapshot"],false);const after=status();
      console.log(JSON.stringify({kind:"denied",reason:"excluded",result,before,after,rotation:read("rotation.json")}));`,
      "Excluded identity cannot publish to the rotated HEAD; exact fresh HEAD remains unchanged.",
    ),
    step(
      "writer-after-rotation",
      "writer",
      `
      const result=json(["get","--refresh","ipab://work/notes/writer","--output","/home/lab/received"]);
      const rebuilt=json(["bundle","build","/home/lab/received","--output","/home/lab/received.car","--no-import"]);
      console.log(JSON.stringify({kind:"download",result,rebuilt,build:read("build.json"),content:fs.readFileSync("/home/lab/received/note.txt","utf8")}));`,
      "The remaining ordinary writer still resolves the exact published CID and bytes after rotation.",
    ),
  ],
};
