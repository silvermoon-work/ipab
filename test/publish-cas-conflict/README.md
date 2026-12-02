# Publication race and exact-old CAS

Private `@ipab/test-publish-cas-conflict`, actually rendered from Template CAR
`bafybeic46tc7i3muudoil5qwhzf7zjpul2f2scrjetw7vh3wcgok4j4qli` using isolated
`.test-work/publish-cas-render`, then independently edited.

## Implemented

LAN topology is `pivot`, `a`, `b`. Ordinary applicants use signed Request copy
and explicit Owner approval, not a join shortcut. Two independent processes wait
on one public future start barrier and publish distinct snapshot payloads to the
same absent Name. Acceptance requires overlapping command intervals, exactly one
success, one exit-3 `Edit conflict for notes/race` error, and the exact winner
CID and bytes. Sequential blind writes cannot satisfy these assertions.

A subsequent `--expect EXACT_OLD_TARGET` replacement creates an Artifact target.
The other member's stale expectation must fail with exit 3 /
`Edit conflict for notes/race` and preserve the exact replacement HEAD, target,
payload and bytes. Snapshot `publish.cid` is a payload target, never a HEAD CID;
HEAD is queried separately.

Before applicants exist, the Pivot publishes a separate **ordinary**,
non-snapshot payload. The scenario explicitly unpins it and calls CLI Store GC
plus the owned Kubo's authenticated public pin/GC APIs. It requires local
`refs/local` absence and a failing exact-CID CLI fetch with an explicitly
unavailable loopback upstream (never a public gateway) before proceeding. No
hidden database edits, fake missing CID, host HOME, remote service, or Docker
network changes are involved. The unrelated Name's Artifact still exists, but
its historical payload is unavailable. Successful later race/CAS publication
therefore tests history decoupling rather than merely assuming it. If production
retention prevents that public eviction, the step fails and reports that
blocker; it does not pretend history was offline or weaken the assertion.

## Validation and acceptance

Implemented source and synthetic assertion negatives are not Docker acceptance.
**Real Docker acceptance passed: 32/32 steps in the separately authorized final
verification.** Authorized image: `ipab-testlab:bundles-395ce4a6` (current-main,
Node 26.14.0). The historical two-attempt round finished with both runner
cleanup results **passed**:

- `.test-work/report-01.json`: **26/32 steps passed**. Initial publication,
  actual historical-payload eviction, onboarding and both overlapping contenders
  completed. Copying A's result then failed `EEXIST`, because Testlab
  deliberately refuses overwrite. The fixture now renames B's evidence before
  that copy.
- `.test-work/report-02.json`: **27/32 steps passed**. `verify-conflict`
  executed successfully and recorded genuine overlapping commands, one exit-3
  conflict and one successful B publication; exact winner content was exported.
  The host assertion nevertheless failed because the built assertion module
  still expected literal `EDIT_CONFLICT`, while this CLI emits human
  `Edit conflict for notes/race` even with `--json`. Source assertions and their
  negative tests now check the observed exact message plus exit 3. The second
  report contains the stale built assertion, not the current source matcher. A
  subsequent **non-Docker replay** of that step's recorded output through the
  corrected source assertion passed: overlap **13,132 ms**, exact B payload
  `bafybeihlaak4yorvwjqvuwe5ke43lon2fgba3zip2frp7cusr5spsxr5zq` and
  `CAS contender b — exact bytes\n`. This does not change the report's failed
  status or execute the later steps.

In those historical runs, the final four steps (winner-evidence handoff,
exact-old CAS, replacement handoff and stale-CAS preservation) were **not
reached**. Those two reports did not establish real acceptance of that part. The
unrelated historical payload was proven unavailable in both attempts, without
preventing the real publications. That historical round stopped at its
two-attempt cap, without timeout inflation, gate weakening or production
changes. Scoped container/network absence was checked after cleanup.

### Separately authorized final corrected-fixture verification

The Parent explicitly authorized **one additional final verification** after the
historical two-attempt round; it is not counted inside the original cap. No
source revision or retry occurred during this final pass.

- A fresh direct build immediately preceded execution. The case was copied to
  immutable `.test-work/case-final-03` so concurrent root builds could not
  replace its assertions.
- `.test-work/report-03.json`: **passed, 32/32 steps**, image
  `ipab-testlab:bundles-395ce4a6`.
- Actual unrelated historical-payload eviction and failed exact-CID retrieval
  passed before later publications, proving history decoupling.
- The genuine same-name race overlapped **4,468 ms**: B won and A exited 3 with
  the exact conflict. The exported winner CID and bytes matched B.
- Exact-old `--expect` replacement passed. The stale expectation exited 3 and
  preserved the exact replacement HEAD, Artifact target, payload CID and bytes.
- Runner cleanup **passed** for run `54fd2dbc6b247c28f69ad13a98e17275`;
  subsequent label-scoped Docker inspection found **zero remaining containers
  and networks**.

When root builds run concurrently, stage a reviewed immutable copy of the built
case under this workspace's `.test-work/` before a future authorized run, so
shared `dist/` restoration cannot replace host assertion code mid-run.

Locally passed on Node 26.14.0: build, strict typecheck/type-aware lint, format
check, semantic `test-ci`, and full synthetic assertion tests. Coverage is
statements 100% (96/96), branches 100% (30/30), functions 100% (12/12), lines
100% (90/90). Local synthetic coverage reports are
`coverage/coverage-final.json` and `coverage/index.html`, not real Docker
reports.

```powershell
pnpm exec turbo run build typecheck test-ci --filter=@ipab/test-publish-cas-conflict
pnpm exec turbo run test-coverage --filter=@ipab/test-publish-cas-conflict
```

Build/check neither imports assertions nor runs Docker. Full trusted assertion
tests carry `release-e2e`; `test-ci` is semantic-only. Strict types/lint and the
shared four 90% coverage gates remain unchanged.

For a future separately authorized round, use an exclusive Docker turn:

```powershell
node packages\testlab\dist\bin.js run test\publish-cas-conflict\dist\case --image ipab-testlab:bundles-395ce4a6 --trust --json --report test\publish-cas-conflict\.test-work\report-04.json
```

Choose a new report for each attempt, preserve failed command diagnostics, and
make at most two bounded diagnostic/fix attempts. Do not inflate timeouts.
