# Daemon asset synchronization

Private `@ipab/test-daemon-sync-assets`, genuinely rendered using the standard
Test Case Template CAR
`bafybeic46tc7i3muudoil5qwhzf7zjpul2f2scrjetw7vh3wcgok4j4qli`. Only this
independently owned source workspace changes when editing the case.

## Implemented scope

One isolated LAN contains `owner` and `member`, both authorized Pivots. Testlab
`copy` steps (`copy: { from, to }`) use `client://` URIs to transfer only the
public `creation.json` (Config URL) and the signed Request for ordinary
`swarm approve --pivot`, and `bundle:///fixtures/...` URIs to stage static
fixture sources onto `owner`; no CAR, payload or CID evidence is copied to the
member. This second authority is required: solo-owner direct publication is
supported only while the Swarm has exactly one member. Once another member
joins, the owner must obtain a receipt from an independent Pivot. This case
therefore does not claim acceptance of ordinary non-Pivot member
synchronization.

After a successful member daemon baseline, static fixture directories under
`fixtures/` (`template/`, `app/`, `skill/`, and `content-type.yaml`) are copied
into `owner` via `bundle:///` URIs, and the owner builds self-contained standard
Template, executable Node App (with supported schema CAR) and exact Agent Skill
CARs in-container using `ipab --json bundle build`, binds all three direct
sources through FS, and registers the App's exact supported Content type. No
pre-encoded base64 CARs are embedded in `testcase.yaml`, and no download,
project install, App execution or hook occurs during build.

The member performs no foreground get/search/skills sync after publication.
Single-command steps with `@ipab/testlab` `retry` wait for background daemon
synchronization (`sync-status`, `sync-templates`, `sync-registry`,
`sync-skills`), comparing dynamically built CIDs and HEAD across prior steps via
`AssertionContext.steps`. Supported local Store GC followed by **local-only
`bundle inspect CID`** proves all three exact CIDs remain retained. The test
compares the synchronized HEAD with the publicly refreshed HEAD, renders the
exact Template CID and checks installed Skill bytes, universal HOME destination
and protected attribution. Both template lifecycle and Skill script markers must
remain absent.

The image includes `skills@1.9.1` as the CLI's dependency. The case first
resolves that real package and invokes official
`npx --offline --package skills@1.9.1` from the CLI package directory, matching
the production installer's cwd. No npm-cache seeding, shim, alternate installer,
network download or silent fallback is used. Missing offline availability is an
explicit failed diagnostic; it is **not** accepted as successful Skill
synchronization. All installation paths are under the disposable member
container's `/home/lab`, never host HOME.

## Validation and acceptance

Implemented and locally verified: build, strict typecheck, semantic unit tests
and synthetic positive/negative trusted assertion tests; shared four 90%
coverage gates remain enforced. The trusted assertion tests are `release-e2e`
and are never imported by `test-ci`, build or ordinary root check.

**Real Docker acceptance passed: 18/18 steps and scoped cleanup.** Both bounded
attempts used exactly `ipab-testlab:bundles-395ce4a6` and fresh rebuilt case
output:

- `.test-work/report-01.json`: 13/18 planned steps passed, then `publish` failed
  on the first `ipab --json fs set ipab/templates/sync-proof --source ...`.
  Stdout was empty; stderr said
  `Publication requires an independent Pivot node ... HEAD was not changed`.
  Periodic custom-asset synchronization, post-GC retention, custom Template
  rendering and custom Skill verification were unexecuted. Offline
  official-installer preflight and seed Skill installation had already
  succeeded. Scoped cleanup passed.
- `.test-work/report-02.json`: after requesting/approving the independent member
  Pivot through supported commands, **all 18 steps passed**. The report proves a
  later changed-HEAD daemon cycle, all three exact CIDs surviving local Store
  GC, successful Template rendering, exact installed Skill bytes and protected
  attribution at `/home/lab/.agents/skills/daemon-sync-proof`, with both hook
  markers absent. Scoped cleanup passed; no planned points remain unexecuted
  within this explicitly two-Pivot scope.

Reports are local ignored evidence, not committed artifacts. Docker acceptance
does not replace root checks or final-commit CI. Future runs must remain
explicitly authorized and serialized; do not reuse the stale
`ipab-testlab:local` image.

```powershell
pnpm exec turbo run build typecheck test-ci --filter=@ipab/test-daemon-sync-assets
pnpm --filter @ipab/test-daemon-sync-assets test-coverage
node packages\testlab\dist\bin.js run test\daemon-sync-assets\dist\case --image ipab-testlab:bundles-395ce4a6 --trust --json --report test\daemon-sync-assets\.test-work\report-NEXT.json
```

The runner accepts `dist/case/`, not the transport/viewer CAR. Review trusted
shell and host assertions before `--trust`; IPAB Apps and the official installer
are not sandboxes. Fresh reports and `dist/` are ignored, source is tracked. The
managed nodes die with this run's containers.
