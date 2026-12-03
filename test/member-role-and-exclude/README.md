# Member roles and exclusion

Private `@ipab/test-member-role-and-exclude`, actually rendered from Template
CAR `bafybeic46tc7i3muudoil5qwhzf7zjpul2f2scrjetw7vh3wcgok4j4qli` using isolated
`.test-work/member-role-render` state, then independently edited.

## Implemented

LAN clients `owner`, `writer`, `excluded` have independent container HOME,
identity, Store and Kubo. Each `run` step executes a single-purpose 1–5 line
shell or `ipab --json` CLI command directly (no `node -e` / `spawnSync` harness,
no shell polling loops, and no `echo "---...---"` output concatenation).
Readiness and daemon-stop checks use `@ipab/testlab` `RunStep.retry`; all JSON
parsing, Request Ed25519 signature verification, CID integrity comparisons
(`bundle build --no-import`), and before/after state checks live in
`src/assertions.mjs` via `AssertionContext.steps`. Signed ordinary/Pivot
Requests are copied to the Owner for explicit approval using unified
`copy: { from, to }` URIs (`client://<clientId>/home/lab/...`), and the note
Content Bundle fixture in `fixtures/note/` is staged onto `writer` and
`excluded` via `bundle:///fixtures/note` ->
`client://<clientId>/home/lab/content` before running
`ipab --json bundle build`. The Owner starts as a real authorized Pivot; the
ordinary writer fetches and CID-verifies the exact HEAD over the LAN before the
Owner's Pivot service is deliberately disabled. The scenario checks ordinary
no-Pivot failure with unchanged warmed HEAD, denied self-grant, restored Owner
Pivot declaration, authorized member Pivot readiness, ordinary publication via
Receipt, and Owner exclusion with epoch/HEAD-ID rotation. The excluded former
Pivot must fail to publish and leave the fresh HEAD unchanged; the surviving
writer must still retrieve and CID-verify the exact published bundle.

Current Config v3 uses `members[].role`, not the legacy `pivotAuthority` field.
The host verifies Request signatures and exact role/rotation evidence. Snapshot
`publish.cid` is the payload target; `swarm status.root` is HEAD. Public CLI
publication failure is the tested HEAD-write boundary; there is no raw
HEAD-write CLI. This case does not claim a separately forged low-level Scope
request or decrypt private certificates on the host.

## Validation and acceptance

Implemented source and synthetic negative assertion tests are separate from real
Docker acceptance. **Docker acceptance failed; this case is not accepted.**

Authorized image: `ipab-testlab:bundles-395ce4a6` (current-main, Node 26.14.0).
The historical two-attempt round completed, both with runner cleanup **passed**:

- `.test-work/report-01.json`: **4/20 steps passed**; `approve-writer` exposed a
  fixture bug: public Variable GET returns the raw Config, not the SDK's
  `{ value }` wrapper. The fixture now checks raw Config v3.
- `.test-work/report-02.json`: **5/20 steps passed**; `no-pivot` failed its
  strict error assertion. The cold ordinary writer could not acquire the initial
  HEAD root and returned
  `Content acquisition timed out for block bafybeic23rnlo7bucjwmn3gxc4djvfujljunvago3rcqflbnw63262yy64`,
  **not** `No Pivot nodes`. HEAD was unchanged. This is a bootstrap prerequisite
  blocker, not evidence that the explicit no-Pivot branch was exercised.

The remaining 14 steps in those original 20-step reports (self-grant boundary,
Pivot transition/readiness, excluded-member onboarding, Receipt publication,
exclusion/rotation and post-rotation checks) were not reached. That original
round stopped at its two-attempt limit without timeout inflation, fallback
success or production changes. Reports retain full command diagnostics. These
runs' scoped cleanup completed before the Docker slot moved to the CAS case.

### Corrected fixture and separately authorized final verification

A single follow-up fixture revision now has **23 steps** and removes the known
cold-bootstrap prerequisite failure without copying seed or payload bytes:

1. Create a genuinely authorized Owner Pivot and poll its live Receipt RPC and
   successful sync.
2. Approve the ordinary writer, fetch `ipab://work/` through the real LAN,
   rebuild the exported root to its exact HEAD CID, and validate v7/config URL
   binding.
3. Configure the Owner non-Pivot; authenticate its protected endpoint through
   `/health`, verify exact PID/state directory, signal only that owned daemon,
   and poll endpoint removal. Only after shutdown, set its public profile
   non-Pivot, avoiding a live daemon overwriting the deliberate role change.
   Require both approved members ordinary, unchanged epoch/HEAD ID/root and
   stopped daemon.
4. Publish from the warmed ordinary writer. The assertion still requires
   explicit `No Pivot nodes`, zero Pivot candidates and exactly the warmed HEAD
   unchanged. A content-acquisition timeout remains a failing negative test.
5. Restore Owner Pivot configuration/profile, activate its owned node/daemon
   normally, and require live Receipt readiness before the later permission,
   publication and exclusion checks.

This follows public Config v3 role/profile commands and authenticated
owned-daemon shutdown; it does not forge HEAD, edit hidden databases or transfer
payloads through Testlab copy. `publish` has no `--refresh` flag; its existing
membership and Receipt validation is used, with fresh public status checks
around it. Build, strict types/lint, semantic tests and full synthetic assertion
tests pass.

After the original two-attempt round, the Parent **separately authorized one
final verification**, not a retry within the old two-attempt cap:

- Fresh direct build immediately before execution, copied to immutable
  `.test-work/case-final-03` to prevent concurrent build-output replacement.
- `.test-work/report-03.json`: **7/23 steps passed**, failed at
  `owner-disable-pivot`. Real Owner Pivot readiness and the ordinary writer's
  exact network-fetched/rebuilt v7 HEAD **passed**, resolving the earlier cold
  acquisition prerequisite.
- Authenticated shutdown and endpoint-removal polling completed. The subsequent
  profile/status actions left an endpoint present again, so recorded
  `daemonStopped` was **false** and its strict host assertion failed. The Owner
  profile was non-Pivot, both Config v3 members were ordinary, and exact
  HEAD/epoch/HEAD ID were unchanged. This is not a successful no-Pivot
  permission result: that assertion and the remaining **15 steps were not
  reached**.
- Runner cleanup **passed** for run `1db6002d263561ce684c60e914f0a229`;
  label-scoped Docker inspection found **zero remaining containers and
  networks**.

Those historical reports remain failed and unchanged.

### Parent lifecycle correction and final evidence

The profile command legitimately reactivates the owned daemon. Shutdown evidence
is now captured immediately after authenticated shutdown, before that command,
rather than incorrectly requiring its endpoint to remain absent afterward. Both
non-Pivot and Pivot configuration transitions use the same authenticated
shutdown helper so the next daemon loads the intended configuration.

- `.test-work/report-final-20261203-parent.json` passed 11/23 planned steps: the
  warmed no-Pivot rejection and denied self-grant both passed. The old
  restoration path left the daemon configured ordinary, so Pivot readiness did
  not pass.
- After making the restart symmetric,
  `.test-work/report-final-20261203-restored-pivot.json` passed **18/23 planned
  steps**, including both role transitions, explicit no-Pivot rejection, denied
  self-grant, the second signed Pivot approval and both live Pivot services.
  `writer-publish` then exited 1 with `Error: fetch failed`; the case stopped
  without retrying that potentially committed write. The remaining four
  exclusion/rotation/evidence/retrieval steps were unexecuted.
- Both parent runs used `ipab-testlab:bundles-395ce4a6` and passed scoped
  cleanup. No production change, timeout increase or fallback success was used.
  The generic fetch failure does not establish a production root cause or
  successful exclusion acceptance.

Locally passed on Node 26.14.0: build, strict typecheck/type-aware lint, format
check, semantic `test-ci`, and full synthetic assertion tests. All four coverage
metrics remain 100%, including the shared authenticated shutdown helper. Reports
are `coverage/coverage-final.json` and `coverage/index.html`; these are local
synthetic coverage reports, not Docker acceptance reports.

```powershell
pnpm exec turbo run build typecheck test-ci --filter=@ipab/test-member-role-and-exclude
pnpm exec turbo run test-coverage --filter=@ipab/test-member-role-and-exclude
```

Build validates the case and copies, never imports, assertion code. Ordinary
`test-ci` runs semantic tests only; full tests import trusted assertions only
under `release-e2e`. Shared strict types/lint and four 90% coverage gates apply.

For a future separately authorized acceptance round, use an exclusive Docker
turn:

```powershell
node packages\testlab\dist\bin.js run test\member-role-and-exclude\dist\case --image ipab-testlab:bundles-395ce4a6 --trust --json --report test\member-role-and-exclude\.test-work\report-04.json
```

Use the parent's fresh image selection, never an old local image implicitly. Use
a new report name on every attempt. Read the failed step's complete command
output before one bounded diagnostic/fix retry; do not extend timeouts to hide
readiness or production failures.
