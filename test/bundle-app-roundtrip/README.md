# Bundle App roundtrip

Private `@ipab/test-bundle-app-roundtrip`, genuinely rendered using the standard
Test Case Template CAR
`bafybeic46tc7i3muudoil5qwhzf7zjpul2f2scrjetw7vh3wcgok4j4qli`.

## Implemented scope

One LAN contains `owner` (authorized solo Pivot) and ordinary `consumer`. Only
the public Config URL (`creation.json`) and signed membership Request
(`request.json`) cross between clients via Testlab `copy` (`client://` URIs).
Static Content and App source fixtures live under `fixtures/content/` and
`fixtures/app/` and are staged into `owner` via `bundle:///fixtures/...` copy
steps (`stage-content` and `stage-app`). All published App/Content bytes reach
the consumer through real Swarm/Pivot content transport, not fixture copying or
host assertions. Step `run` commands use ordinary shell and `ipab` commands,
Testlab step `retry` replaces shell polling loops for `pivot-ready` and
`index-ready`, and `src/assertions.mjs` compares CIDs, HEADs and Swarm URLs
dynamically across completed steps via `context.steps`.

The owner builds both CAR fixtures directly inside the container with
`ipab --json bundle build` (`build-content` and `build-app`, including the
supported-schema CAR via `--schema-only --no-import`), eliminating inline
heredocs, embedded base64 blobs and host-side CAR re-encoding in assertions. The
owner publishes both Bundles and performs `register set TYPE_CID APP_CID`. No
project compiler/install, download or hook is needed inside the offline
containers. Publication and indexing finish **before** the ordinary consumer is
approved: the supported solo self-Pivot path only applies while the owner is the
sole member. Once a second member joins, owner publication would require a
distinct authorized Pivot. This case performs no further writes after consumer
approval.

The consumer queries the remote Pivot index at the actual published HEAD,
retrieves and checks exact UTF-8 bytes, then runs:

- `ipab exec --log ipab://work/apps/calculator CONTENT_CID --no-open`
- `ipab open --log ipab://work/inputs/calculation`

This is not an echo App: it uses the real runtime IPC context to inspect the
input Bundle, stream its exact entry, parse and calculate `7 + 11 + 13 = 31`,
begin an Open session, derive a Bundle and submit the exact resulting CID.
Assertions require exact stdout, sole content-CID argv for `open`, explicit
`--no-open` passthrough for `exec`, successful exit and both retained history
results through supported `history list` and per-ID `history show` commands. The
list is a summary projection, not the complete execution record. Snapshot
publication targets equal payload CIDs; HEAD is asserted separately rather than
confused with either payload.

**Headless contract:** this App is intrinsically headless, imports no browser
launcher and starts no HTTP/Web interface. Current `ipab open` does not accept a
generic `--no-open` CLI flag; its supported contract passes only the content
CID. The test uses that real supported headless path, not an unsupported flag or
a browser-opening application. `mode: headless` and `browserOpened: false` are
required result fields; wrong browser mode is rejected in negative tests.

## Validation and acceptance

Implemented and locally verified: build, strict typecheck, semantic unit tests
and synthetic trusted assertion positive/negative tests. All four shared 90%
coverage thresholds remain enforced. Trusted assertion imports are restricted to
`release-e2e` tests; ordinary build, `test-ci` and root check start no Docker.

**Real Docker acceptance passed: 18/18 steps and cleanup**, recorded in
`.test-work/report-final-20261203-parent.json`. This separately authorized
serialized verification rebuilt the corrected source and used exactly
`ipab-testlab:bundles-395ce4a6`. It accepted the complete
discovery/get/exec/open flow and both detailed retained history records. It does
not establish CI or acceptance of later upstream production changes.

The two historical bounded attempts used the same image and passed scoped
cleanup; their original reports remain unchanged:

- `.test-work/report-01.json`: **17/18 steps passed**, including solo-owner App
  and Content publication, exact type registration, consumer approval, remote
  Pivot discovery at the current HEAD, exact payload retrieval, real
  `exec --no-open` and intrinsically headless `open`. Both executions returned
  the expected sum, argv and exact submitted Bundle CID. The final
  `ipab --json history list` command exited zero and showed both successful
  output roots, but the assertion incorrectly expected full-record `origin`,
  exit and retention fields in that summary. Detailed history verification was
  not accepted. Source was corrected to call supported `history show ID` for
  each listed run; negative tests reject missing or mismatched detail records.
- `.test-work/report-02.json`: **9/18 steps passed**, then the host `published`
  assertion timed out at the unchanged **10,000 ms** limit. The complete owner
  publication command itself exited **zero**; stdout contained exact matching
  App/Content publication CIDs, the exact registration and a separate HEAD.
  Stderr contained the expected `Solo self-Pivot Swarm detected` diagnostics.
  Index readiness, approval/activation, discovery, get, exec, open and detailed
  history were unexecuted in this final attempt. This is a host-assertion
  readiness/performance blocker, **not evidence of failed publication**, and the
  corrected detailed-history path was not reached in that attempt.

The later parent verification changed no production code or timeout and used no
silent fallback. Local reports are ignored evidence, not committed artifacts;
neither historical partial run constitutes complete acceptance. Run manually
with a prepared image and a fresh report path; do not reuse a stale
`ipab-testlab:local` image.

```powershell
pnpm exec turbo run build typecheck test-ci --filter=@ipab/test-bundle-app-roundtrip
pnpm --filter @ipab/test-bundle-app-roundtrip test-coverage
node packages\testlab\dist\bin.js run test\bundle-app-roundtrip\dist\case --image ipab-testlab:bundles-395ce4a6 --trust --json --report test\bundle-app-roundtrip\.test-work\report-NEXT.json
```

`dist/case/` is the runner input, while `dist/testcase.car` is for transport and
viewing. Reports use fresh exclusive paths. Build/coverage/reports stay ignored.
Apps and trusted host assertions are not sandboxes. Testlab cleans only this
run's containers/networks, including the Config-only server and managed nodes.
