# Publication race and exact-old CAS

Private `@ipab/test-publish-cas-conflict`, actually rendered from Template CAR
`bafybeic46tc7i3muudoil5qwhzf7zjpul2f2scrjetw7vh3wcgok4j4qli` using isolated
`.test-work/publish-cas-render`, then independently edited.

## Implemented

LAN topology is `pivot`, `a`, `b`. Ordinary applicants use signed Request copy
and explicit Owner approval, not a join shortcut. Two independent processes wait
on one public future start barrier and publish distinct snapshot payloads to the
same absent Name. Acceptance requires overlapping command intervals, exactly one
success, one `EDIT_CONFLICT`, and the exact winner CID and bytes. Sequential
blind writes cannot satisfy these assertions.

A subsequent `--expect EXACT_OLD_TARGET` replacement creates an Artifact target.
The other member's stale expectation must fail with exit 3 / `EDIT_CONFLICT` and
preserve the exact replacement HEAD, target, payload and bytes. Snapshot
`publish.cid` is a payload target, never a HEAD CID; HEAD is queried separately.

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
**Real Docker acceptance is pending authorization**; no real report exists yet.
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

Only with the parent's fresh-image authorization and exclusive Docker turn:

```powershell
node packages\testlab\dist\bin.js run test\publish-cas-conflict\dist\case --trust --json --report test\publish-cas-conflict\.test-work\report-01.json
```

Choose a new report for each attempt, preserve failed command diagnostics, and
make at most two bounded diagnostic/fix attempts. Do not inflate timeouts.
