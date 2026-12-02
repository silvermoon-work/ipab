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

Build, typecheck, six unit/full tests, coverage (all four metrics 100%), scoped
ESLint and formatting checks pass.

**Real Docker acceptance passed: 20/20 steps and cleanup**, recorded in
`.test-work/report-final-20261203-parent.json`. This separate serialized
verification used `--image ipab-testlab:bundles-395ce4a6`, prepared after the
first upstream merge. It includes b's remote search, exact-CID/byte export and
both final isolation checks, not just assertion replay.

Earlier reports remain unchanged: the 15/20 serialized run found valid Kubo
`indirect through <current HEAD CID>` evidence but rejected it incorrectly.
Focused tests now accept recursive pins or an indirect pin through the exact
current HEAD and reject bare `indirect`, direct pins and another HEAD.
Concurrent attempts also encountered timeouts/Worker health failures; those
reports are not successful acceptance evidence. No production workaround,
timeout increase or replacement of the original `ipab-testlab:local` image was
used. The tested image does not establish acceptance of later upstream changes.
