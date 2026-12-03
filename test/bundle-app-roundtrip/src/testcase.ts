import { appSchema } from "@ipab/cli/devtools";
import type { RunStep, StepRetry, TestCase } from "@ipab/testlab/case";
import {
  appManifest,
  appMetadata,
  appSource,
  contentType,
  manifest,
  payload,
} from "./fixtures.mjs";

const step = (
  id: string,
  client: string,
  run: string,
  expected: string,
  assertion = "succeeds",
  options: { timeout?: number; retry?: StepRetry } = {},
): RunStep => ({
  id,
  client,
  run,
  expected,
  assert: [assertion],
  timeout: options.timeout ?? 90_000,
  ...(options.retry ? { retry: options.retry } : {}),
});

const heredoc = (path: string, content: string) =>
  `cat <<'EOF' > ${path}\n${content.trimEnd()}\nEOF`;

const buildContent = [
  "set -e",
  "mkdir -p /home/lab/content",
  heredoc("/home/lab/content/.bundle.yaml", JSON.stringify(manifest)),
  heredoc("/home/lab/content/.bundle-type.yaml", JSON.stringify(contentType)),
  heredoc("/home/lab/content/input.json", payload),
  "ipab --json bundle build /home/lab/content --no-import --output /home/lab/content.car > /home/lab/content-build.json",
  "cat /home/lab/content-build.json",
].join("\n");

const buildApp = [
  "set -e",
  "mkdir -p /home/lab/app/resources",
  heredoc("/home/lab/app/.bundle.yaml", JSON.stringify(appManifest)),
  heredoc("/home/lab/app/.bundle-type.yaml", JSON.stringify(appSchema)),
  heredoc("/home/lab/app/app.json", JSON.stringify(appMetadata)),
  heredoc("/home/lab/app/resources/app.cjs", appSource),
  "ipab --json bundle build /home/lab/content/.bundle-type.yaml --schema-only --no-import --output /home/lab/app/resources/supported-schemas.car > /dev/null",
  "ipab --json bundle build /home/lab/app --no-import --output /home/lab/app.car > /home/lab/app-build.json",
  "cat /home/lab/app-build.json",
].join("\n");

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
      "ipab --json swarm create --name Roundtrip --alias work > /home/lab/creation.json && cat /home/lab/creation.json",
      "Create a fresh Swarm.",
      "created",
    ),
    {
      id: "handoff-config",
      copy: {
        fromClient: "owner",
        source: "/home/lab/creation.json",
        toClient: "consumer",
        destination: "/home/lab/creation.json",
      },
      expected: "Only the public Config URL crosses to the consumer.",
      assert: ["succeeds"],
    },
    step(
      "register",
      "consumer",
      'CONFIG_URL=$(node -p \'JSON.parse(require("fs").readFileSync("/home/lab/creation.json","utf8")).configUrl\')\nipab --json swarm set work "$CONFIG_URL"',
      "Register the public Swarm Config URL under the consumer's alias.",
    ),
    step(
      "request",
      "consumer",
      "ipab --json swarm request work --output /home/lab/request.json",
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
      expected: "Transfer the signed membership Request to the owner.",
      assert: ["succeeds"],
    },
    step(
      "pivot-ready",
      "owner",
      "ipab --json swarm status --refresh",
      "Wait for the owner daemon to report current verified Pivot status.",
      "pivotReady",
      { retry: { timeout: 60_000, interval: 1_000 } },
    ),
    step(
      "build-content",
      "owner",
      buildContent,
      "Build the typed JSON Content Bundle CAR inside the owner container.",
      "builtContent",
    ),
    step(
      "build-app",
      "owner",
      buildApp,
      "Build the Node calculator App Bundle CAR with its supported schema inside the owner container.",
      "builtApp",
    ),
    step(
      "publish",
      "owner",
      [
        "ipab --json publish apps/calculator /home/lab/app.car --snapshot &&",
        "ipab --json publish inputs/calculation /home/lab/content.car --snapshot &&",
        'ipab --json register set "$(node -p \'require("/home/lab/content-build.json").schemaCid\')" "$(node -p \'require("/home/lab/app-build.json").cid\')" &&',
        "ipab --json swarm status --refresh",
      ].join("\n"),
      "Publish actual App and supported Content, then map their exact complete type; HEAD is not the payload CID.",
      "published",
    ),
    step(
      "index-ready",
      "owner",
      "ipab --json search calculator --refresh --prefix apps --kind bundle",
      "Boundedly wait for the exact final HEAD in Pivot's real index.",
      "indexReady",
      { retry: { timeout: 60_000, interval: 1_000 } },
    ),
    step(
      "approve",
      "owner",
      "ipab --json swarm approve /home/lab/request.json --yes",
      "After solo-owner publication, approve the ordinary consumer without Pivot authority.",
    ),
    step(
      "activate",
      "consumer",
      "ipab --json get --refresh ipab://work/ --output /home/lab/root",
      "Activate consumer's own managed node through the actual Swarm.",
    ),
    step(
      "discover",
      "consumer",
      [
        "ipab --json search calculator --refresh --prefix apps --kind bundle &&",
        "ipab --json swarm status --refresh",
      ].join("\n"),
      "Remote Pivot search returns the actual App CID at the verified current HEAD.",
      "discovered",
    ),
    step(
      "get",
      "consumer",
      [
        "ipab --json get --refresh ipab://work/inputs/calculation --output /home/lab/input > /home/lab/input-get.json &&",
        "cat /home/lab/input-get.json &&",
        "cat /home/lab/input/input.json",
      ].join("\n"),
      "Payload bytes arrive through Swarm/Pivot, never Testlab copy.",
      "downloaded",
    ),
    step(
      "exec",
      "consumer",
      [
        "CONTENT_CID=$(node -p 'require(\"/home/lab/input-get.json\").cid')",
        'ipab exec --log ipab://work/apps/calculator "$CONTENT_CID" --no-open',
      ].join("\n"),
      "Execute real Node App: inspect/read IPC, sum=31, explicit no-open argv and exact submitted Bundle CID.",
      "executed",
    ),
    step(
      "open",
      "consumer",
      "ipab open --log ipab://work/inputs/calculation",
      "Use Swarm's exact type mapping; the App is intrinsically headless (no browser/server), fixed sole content-CID argv.",
      "opened",
    ),
    step(
      "history",
      "consumer",
      [
        "set -e",
        "ipab --json history list > /home/lab/history.json",
        "cat /home/lab/history.json",
        'for id in $(node -p \'require("/home/lab/history.json").items.map(i=>i.id).join("\\n")\'); do ipab --json history show "$id"; done',
      ].join("\n"),
      "Both real runs succeed with the exact submitted output root in persistent execution history.",
      "history",
    ),
  ],
};
