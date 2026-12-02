# Member roles and exclusion

Private `@ipab/test-member-role-and-exclude`, actually rendered from Template
CAR `bafybeic46tc7i3muudoil5qwhzf7zjpul2f2scrjetw7vh3wcgok4j4qli` using isolated
`.test-work/member-role-render` state, then independently edited.

## Implemented

LAN clients `owner`, `writer`, `excluded` have independent container HOME,
identity, Store and Kubo. Signed ordinary/Pivot Requests are copied to the Owner
for explicit approval. The scenario checks ordinary no-Pivot failure with
unchanged HEAD, denied self-grant, explicit Owner self-Pivot declaration,
authorized member Pivot readiness, ordinary publication via Receipt, and Owner
exclusion with epoch/HEAD-ID rotation. The excluded former Pivot must fail to
publish and leave the fresh HEAD unchanged; the surviving writer must still
retrieve the exact CID and UTF-8 bytes.

Current Config v3 uses `members[].role`, not the legacy `pivotAuthority` field.
The host verifies Request signatures and exact role/rotation evidence. Snapshot
`publish.cid` is the payload target; `swarm status.root` is HEAD. Public CLI
publication failure is the tested HEAD-write boundary; there is no raw
HEAD-write CLI. This case does not claim a separately forged low-level Scope
request or decrypt private certificates on the host.

## Validation and acceptance

Implemented source and synthetic negative assertion tests are separate from real
Docker acceptance. **Docker acceptance is pending**; no image preparation or
Docker execution has been authorized for this case. No report exists yet.
Locally passed on Node 26.14.0: build, strict typecheck/type-aware lint, format
check, semantic `test-ci`, and full synthetic assertion tests. Coverage is
statements 100% (76/76), branches 100% (20/20), functions 100% (13/13), lines
100% (70/70). Reports are `coverage/coverage-final.json` and
`coverage/index.html`; these are local synthetic coverage reports, not Docker
acceptance reports.

```powershell
pnpm exec turbo run build typecheck test-ci --filter=@ipab/test-member-role-and-exclude
pnpm exec turbo run test-coverage --filter=@ipab/test-member-role-and-exclude
```

Build validates the case and copies, never imports, assertion code. Ordinary
`test-ci` runs semantic tests only; full tests import trusted assertions only
under `release-e2e`. Shared strict types/lint and four 90% coverage gates apply.

Only after explicit image authorization and an exclusive Docker turn:

```powershell
node packages\testlab\dist\bin.js run test\member-role-and-exclude\dist\case --trust --json --report test\member-role-and-exclude\.test-work\report-01.json
```

Use the parent's fresh image selection, never an old local image implicitly. Use
a new report name on every attempt. Read the failed step's complete command
output before one bounded diagnostic/fix retry; do not extend timeouts to hide
readiness or production failures.
