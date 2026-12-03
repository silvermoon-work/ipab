import type { CopyStep, RunStep, StepRetry } from "@ipab/testlab/case";

export function runStep(
  id: string,
  client: string,
  run: string,
  expected: string,
  assertName: string,
  retry?: StepRetry,
): RunStep {
  return {
    id,
    client,
    run,
    expected,
    assert: [assertName],
    timeout: 90_000,
    ...(retry ? { retry } : {}),
  };
}

export function copyStep(
  id: string,
  fromClient: string,
  toClient: string,
  file: string,
): CopyStep {
  return {
    id,
    copy: {
      from: `client://${fromClient}/home/lab/${file}`,
      to: `client://${toClient}/home/lab/${file}`,
    },
    expected:
      "Copy signed onboarding or public race evidence, never payloads or private credentials.",
    assert: ["succeeds"],
  };
}

export function fixtureStep(
  id: string,
  fixture: string,
  client: string,
): CopyStep {
  return {
    id,
    copy: {
      from: `bundle:///fixtures/${fixture}`,
      to: `client://${client}/home/lab/content`,
    },
    expected: `Copy static ${fixture} payload fixture into ${client}.`,
    assert: ["succeeds"],
  };
}

export const buildPayload =
  "ipab --json bundle build /home/lab/content --output /home/lab/note.car";

export const buildHistoryPayload =
  "ipab --json bundle build /home/lab/content --output /home/lab/note.car > /home/lab/build.json && cat /home/lab/build.json";

export const launchRace = [
  'gate=$(cat /home/lab/gate.txt) && test "$gate" -gt "$(date +%s%3N)" && {',
  '  ( while [ "$(date +%s%3N)" -lt "$gate" ]; do sleep 0.05; done',
  "    s=$(date +%s%3N); ipab --json publish notes/race /home/lab/note.car --snapshot > /home/lab/race.stdout 2> /home/lab/race.stderr; rc=$?; e=$(date +%s%3N)",
  '    printf \'started=%s\\nended=%s\\nexitCode=%s\\n\' "$s" "$e" "$rc" > /home/lab/race.meta.tmp && mv /home/lab/race.meta.tmp /home/lab/race.meta',
  '  ) </dev/null >/home/lab/race.log 2>&1 & printf \'pid=%s\\ngate=%s\\n\' "$!" "$gate"; }',
].join("\n");
