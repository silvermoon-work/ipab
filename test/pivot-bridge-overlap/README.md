# Pivot bridge across isolated LANs

Manual first-tier E2E case from `test/TEST_PLAN.md`. Real topology:
`lan-a: [a, pivot]`, `lan-b: [pivot, b]`. Each client also has its own isolated
Variables service bridge. There is no shared payload service.

The case checks interface counts, absence of default routes, disabled IPv4/IPv6
forwarding and bidirectional a/b TCP isolation before and after the scenario.
Each TCP listener is first checked locally; a/b must reach Pivot but time out or
report an unreachable route to the other client's live listener. The tiny
case-owned HTTP probe advertises only topology addresses and the public Config
URL, never payloads, blocks or client files.

Pivot Owner creates a v7 Swarm. Both ordinary clients generate signed Requests;
explicit Testlab copy steps transfer **only those Requests** to Owner for
approval. After bounded daemon readiness polls, a constructs and builds a typed
JSON Content Bundle and publishes `notes/overlap` with `--snapshot` (direct
Content Bundle mounting, not an Artifact wrapper). The committed HEAD writer
must be the sole Pivot Owner, not a. Pivot must index that HEAD and retain the
payload recursively or indirectly beneath a recursive pin.

Non-Pivot b remotely searches the Pivot index for the exact path/title/current
HEAD, gets the Bundle by Swarm Name, checks exact UTF-8 bytes and rebuilds the
export to verify the searched/get/rebuilt CIDs are identical. Payload bytes
include the fresh Swarm Config URL. No payload is copied by the host. Receipt
replication and daemon synchronization may prepopulate Kubo/Store: this proves
Pivot-backed availability/export across isolated LANs, **not an uncached direct
a-to-b Bitswap transfer**, relay traversal or publisher-offline GC.

From the repository root (prepared Docker image `ipab-testlab:local` required):

```powershell
pnpm --filter @ipab/test-pivot-bridge-overlap build
pnpm --filter @ipab/test-pivot-bridge-overlap typecheck
pnpm --filter @ipab/test-pivot-bridge-overlap test-ci
pnpm --filter @ipab/test-pivot-bridge-overlap test
pnpm --filter @ipab/test-pivot-bridge-overlap test-coverage
node packages\testlab\dist\bin.js run test\pivot-bridge-overlap\dist\case --trust --json --report test\pivot-bridge-overlap\.test-work\report-unique.json
```

Use a fresh report filename every time. Build outputs `dist/case/` and
`dist/testcase.car`; the runner consumes the directory, not the CAR. Build and
unit/check validation neither import trusted assertions nor execute Docker.
Focused assertion acceptance/rejection tests are tagged `release-e2e` and run
only in explicit full tests/coverage. All business steps and readiness polls are
bounded; failures are reported without fallback. Runner cleanup is scoped to its
newly created resources. This manual case is not an automatic release gate.

## Validation status (2026-12-03)

Build, typecheck, unit/full tests, coverage (all four metrics 100%), scoped
ESLint and formatting checks pass. The real Docker case is **not yet accepted**.
The sole final serialized run,
`.test-work/report-20261202-2354-serialized.json`, passed the first 15 of 20
unique steps: topology/isolation, v7 creation, both signed Request/approval/join
flows, and a's snapshot publish through Pivot. The next step successfully found
the exact title/path at the current indexed HEAD and obtained Kubo pin evidence,
but its host assertion incorrectly expected `Type: "indirect"` instead of Kubo's
actual `Type: "indirect through <current HEAD CID>"`. This was a case assertion
defect, not a demonstrated production failure.

The assertion is corrected with focused acceptance/rejection tests: recursive
pins or indirect pins through the exact current HEAD are accepted; bare
`indirect`, direct pins and another HEAD are rejected. The corrected assertion
also passes against the saved real command result without rerunning Docker. The
original report remains failed; b's remote search, exact-CID/byte export and the
two post-operation isolation checks were not executed. Cleanup passed. Earlier
concurrent attempts timed out or failed Worker health; their cause remains
unproven. No further Docker retry was performed.

Runtime scope: the existing `ipab-testlab:local` image predates the parent's
subsequent origin/main merge (13 upstream commits, including solo self-Pivot and
CLI changes). This run does **not** validate that merged production code. No
image was rebuilt or retagged, and no production workaround was made.
