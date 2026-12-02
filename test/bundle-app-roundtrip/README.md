# Bundle App roundtrip

Private `@ipab/test-bundle-app-roundtrip`, genuinely rendered using the standard
Test Case Template CAR
`bafybeic46tc7i3muudoil5qwhzf7zjpul2f2scrjetw7vh3wcgok4j4qli`.

## Implemented scope

One LAN contains `owner` (authorized solo Pivot) and ordinary `consumer`. The
public Config URL is exchanged through an isolated LAN Config-only HTTP
endpoint. The **only** Testlab copy transfers the signed membership Request. All
published App/Content bytes reach the consumer through real Swarm/Pivot content
transport, not fixture copying or host assertions.

`src/fixtures.mjs` assembles a genuine Node App Bundle using the shared Builder,
the CLI's current exported App contract and a single exact supported-schema CAR.
The owner publishes it and the exact supported JSON Content Bundle and performs
`register set TYPE_CID APP_CID`. No project compiler/install, download or hook
is needed inside the offline containers.

The consumer queries the remote Pivot index at the actual published HEAD,
retrieves and checks exact UTF-8 bytes, then runs:

- `ipab exec --log ipab://work/apps/calculator CONTENT_CID --no-open`
- `ipab open --log ipab://work/inputs/calculation`

This is not an echo App: it uses the real runtime IPC context to inspect the
input Bundle, stream its exact entry, parse and calculate `7 + 11 + 13 = 31`,
begin an Open session, derive a Bundle and submit the exact resulting CID.
Assertions require exact stdout, sole content-CID argv for `open`, explicit
`--no-open` passthrough for `exec`, successful exit and both retained history
results. Snapshot publication targets equal payload CIDs; HEAD is asserted
separately rather than confused with either payload.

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

**Real Docker acceptance is pending.** No run or report is claimed yet. The old
`ipab-testlab:local` image is stale; use only the parent's newly prepared,
explicitly authorized image, with all Docker runs serialized.

```powershell
pnpm exec turbo run build typecheck test-ci --filter=@ipab/test-bundle-app-roundtrip
pnpm --filter @ipab/test-bundle-app-roundtrip test-coverage
node packages\testlab\dist\bin.js run test\bundle-app-roundtrip\dist\case --image AUTHORIZED_IMAGE --trust --json --report test\bundle-app-roundtrip\.test-work\report-01.json
```

`dist/case/` is the runner input, while `dist/testcase.car` is for transport and
viewing. Reports use fresh exclusive paths. Build/coverage/reports stay ignored.
Apps and trusted host assertions are not sandboxes. Testlab cleans only this
run's containers/networks, including the Config-only server and managed nodes.
