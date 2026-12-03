import type { RunStep, StepRetry, TestCase } from "@ipab/testlab/case";
import { content, manifest, name, type } from "./fixtures.mjs";

const step = (
  id: string,
  client: string,
  run: string,
  expected: string,
  assertion: string,
  options: { timeout?: number; retry?: StepRetry } = {},
): RunStep => ({
  id,
  client,
  run,
  expected,
  assert: [assertion],
  timeout: options.timeout ?? 30_000,
  ...(options.retry ? { retry: options.retry } : {}),
});

const readyRetry: StepRetry = { timeout: 60_000, interval: 1_000 };

const createContent = [
  "mkdir -p /home/lab/content",
  `cat <<'EOF' > /home/lab/content/.bundle.yaml\n${JSON.stringify(manifest)}\nEOF`,
  `cat <<'EOF' > /home/lab/content/.bundle-type.yaml\n${JSON.stringify(type)}\nEOF`,
  `cat <<'EOF' > /home/lab/content/note.json\n${content.trimEnd()}\nEOF`,
  "ls -A /home/lab/content",
].join("\n");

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
      [
        'export IPAB_POINTERS_API_KEY="$TESTLAB_API_KEY"',
        "ipab --json config set swarm.pivot true &&",
        "ipab --json config set swarm.syncInterval 1",
      ].join("\n"),
      "The owner declares its Pivot role and bounded periodic sync.",
      "configured",
    ),
    step(
      "member-ordinary",
      "member",
      [
        "ipab --json config set swarm.pivot false &&",
        "ipab --json config set swarm.syncInterval 1",
      ].join("\n"),
      "The member remains ordinary, with no independent Receipt authority.",
      "configured",
    ),
    step(
      "create",
      "owner",
      [
        "ipab --json swarm create --name Onboarding --alias work > /home/lab/creation.json &&",
        "cat /home/lab/creation.json",
      ].join("\n"),
      "Owner creates and registers a fresh Swarm.",
      "created",
      { timeout: 90_000 },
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
      [
        "config_url=$(node -p 'require(\"/home/lab/creation.json\").configUrl') &&",
        'ipab --json swarm set work "$config_url"',
      ].join("\n"),
      "Member explicitly registers the public URL under its own alias.",
      "registered",
    ),
    step(
      "request",
      "member",
      [
        "ipab --json swarm request work --output /home/lab/request.json &&",
        "cat /home/lab/request.json",
      ].join("\n"),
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
      "ipab --json swarm approve /home/lab/request.json --yes",
      "Owner verifies and approves the ordinary member without granting Pivot authority.",
      "approved",
      { timeout: 90_000 },
    ),
    step(
      "join-sync",
      "member",
      [
        "ipab --json get --refresh ipab://work/ --output /home/lab/initial-root &&",
        "ipab --json bundle inspect /home/lab/initial-root &&",
        "cat /home/lab/initial-root/entry.json",
      ].join("\n"),
      "The approved member activates its own node and exports the exact v7 UnixFS Root Bundle.",
      "v7Root",
      { timeout: 90_000 },
    ),
    step(
      "owner-daemon-ready",
      "owner",
      "ipab --json swarm status --refresh",
      "Owner daemon is running as the authorized Pivot with current observations and completed sync.",
      "pivotReady",
      { retry: readyRetry },
    ),
    step(
      "member-daemon-ready",
      "member",
      "ipab --json swarm status --refresh",
      "Member daemon completed real sync and has a live peer observation without Pivot authority.",
      "memberReady",
      { retry: readyRetry },
    ),
    step(
      "create-content",
      "member",
      createContent,
      "Member writes a real schema-validated Content Bundle with exact UTF-8 bytes.",
      "contentCreated",
    ),
    step(
      "build-content",
      "member",
      [
        "ipab --json bundle build /home/lab/content --output /home/lab/note.car > /home/lab/build.json &&",
        "cat /home/lab/build.json",
      ].join("\n"),
      "CLI builds and imports the Content Bundle and reports its content and type CIDs.",
      "built",
      { timeout: 60_000 },
    ),
    step(
      "publish",
      "member",
      `ipab --json publish ${name} /home/lab/note.car --snapshot`,
      "An ordinary member publishes through the independent authorized owner Pivot Receipt; no direct HEAD authority.",
      "published",
      { timeout: 90_000 },
    ),
    step(
      "published-status",
      "member",
      "ipab --json swarm status --refresh",
      "Refreshed Swarm status reports the updated HEAD CID distinct from the snapshot Content Bundle CID.",
      "publishedHead",
    ),
    step(
      "published-index-ready",
      "owner",
      `ipab --json search "${manifest.title}" --refresh --prefix ${name}`,
      "Owner Pivot completes a real daemon index/sync cycle at the exact published HEAD.",
      "indexReady",
      { retry: readyRetry },
    ),
    step(
      "remote-search",
      "member",
      [
        "schema_cid=$(node -p 'require(\"/home/lab/build.json\").schemaCid') &&",
        `ipab --json search "${manifest.title}" --refresh --prefix ${name} --kind bundle --schema "$schema_cid"`,
      ].join("\n"),
      "Ordinary member queries the ready remote Pivot index; the response must contain the exact published HEAD and one typed Bundle match.",
      "searched",
      { timeout: 90_000 },
    ),
    step(
      "owner-get",
      "owner",
      `ipab --json get --refresh ipab://work/${name} --output /home/lab/received`,
      "The counterpart exports the receipt-replicated Bundle by Swarm Name.",
      "downloaded",
      { timeout: 90_000 },
    ),
    step(
      "owner-verify-cid",
      "owner",
      [
        "ipab --json bundle inspect /home/lab/received &&",
        "ipab --json bundle build /home/lab/received --output /home/lab/received.car --no-import",
      ].join("\n"),
      "Inspecting and rebuilding the exported directory reproduces the exact Content Bundle CID, schema and manifest.",
      "verifiedBundle",
      { timeout: 60_000 },
    ),
  ],
};
