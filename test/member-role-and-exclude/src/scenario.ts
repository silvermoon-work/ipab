import type { CopyStep, RunStep, StepRetry } from "@ipab/testlab/case";

export function step(
  id: string,
  client: string,
  run: string,
  expected: string,
  assertion: string,
  retry?: StepRetry,
): RunStep {
  return {
    id,
    client,
    run,
    expected,
    assert: [assertion],
    timeout: 90_000,
    ...(retry ? { retry } : {}),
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

export const readJsonField = (file: string, expr: string) =>
  `$(node -p 'JSON.parse(require("fs").readFileSync("${file}","utf8")).${expr}')`;

export const buildNoteBundle = [
  "mkdir -p /home/lab/content &&",
  "printf 'title: Role boundary note\\nentry: note.txt\\ntype: .bundle-type.yaml\\n' > /home/lab/content/.bundle.yaml &&",
  "printf 'contentType: text/plain\\n' > /home/lab/content/.bundle-type.yaml &&",
  "printf 'member role boundary — exact bytes\\n' > /home/lab/content/note.txt &&",
  "ipab --json bundle build /home/lab/content --output /home/lab/note.car",
].join("\n");

export const stopDaemon = (pivot: boolean) =>
  [
    `ipab --json config set swarm.pivot ${String(pivot)} >/dev/null &&`,
    `kill -TERM ${readJsonField("/home/lab/state/swarm-daemon/endpoint.json", "pid")}`,
  ].join("\n");

export const waitDaemonStopped = (id: string, client: string): RunStep =>
  step(
    id,
    client,
    "test ! -e /home/lab/state/swarm-daemon/endpoint.json",
    "Wait for the stopped daemon endpoint file to be removed.",
    "succeeds",
    { timeout: 10_000, interval: 200 },
  );

export const waitPivotReady = (
  id: string,
  client: string,
  expected: string,
): RunStep =>
  step(
    id,
    client,
    "ipab --json swarm status --refresh",
    expected,
    "pivotReady",
    {
      timeout: 60_000,
      interval: 1_000,
    },
  );
