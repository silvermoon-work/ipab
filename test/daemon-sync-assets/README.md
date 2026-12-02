# Daemon asset synchronization

Private `@ipab/test-daemon-sync-assets`, genuinely rendered using the standard
Test Case Template CAR
`bafybeic46tc7i3muudoil5qwhzf7zjpul2f2scrjetw7vh3wcgok4j4qli`. Only this
independently owned source workspace changes when editing the case.

## Implemented scope

One isolated LAN contains `owner` (authorized solo Pivot) and ordinary `member`.
The public Config URL is exchanged by a tiny LAN HTTP server exposing **only**
that URL. The sole Testlab copy step transfers the signed Request for ordinary
`swarm approve`; no CAR, payload or CID evidence is copied to the member.

After a successful member daemon baseline, the owner publishes self-contained
standard Template, executable Node App and exact Agent Skill CARs, then
registers the App's exact supported Content type. Fixtures are authored locally
in `src/fixtures.mjs` using the shared Builder and CLI App contract; no
download, project install, App execution or hook occurs during build.

The member performs no foreground get/search/skills sync after publication. A
bounded read-only daemon-status poll requires a later successful cycle, changed
HEAD and successful Template/Registry/Skill synchronization. Supported local
Store GC followed by **local-only `bundle inspect CID`** proves all three exact
CIDs remain retained. The test compares the daemon HEAD with the publicly
refreshed HEAD, renders the exact Template CID and checks installed Skill bytes,
universal HOME destination and protected attribution. Both template lifecycle
and Skill script markers must remain absent.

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

**Real Docker acceptance is pending.** No run or report is claimed yet; the old
`ipab-testlab:local` image is stale. Use only a newly prepared, explicitly
authorized image and serialize Docker runs with the other cases.

```powershell
pnpm exec turbo run build typecheck test-ci --filter=@ipab/test-daemon-sync-assets
pnpm --filter @ipab/test-daemon-sync-assets test-coverage
node packages\testlab\dist\bin.js run test\daemon-sync-assets\dist\case --image AUTHORIZED_IMAGE --trust --json --report test\daemon-sync-assets\.test-work\report-01.json
```

The runner accepts `dist/case/`, not the transport/viewer CAR. Review trusted
shell and host assertions before `--trust`; IPAB Apps and the official installer
are not sandboxes. Fresh reports and `dist/` are ignored, source is tracked. The
Config-only HTTP server and managed nodes die with this run's containers.
