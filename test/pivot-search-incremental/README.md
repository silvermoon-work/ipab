# Pivot incremental remote search

Private, CAR-rendered `@ipab/test-pivot-search-incremental` source workspace.
`build` emits the standard Test Case Content Bundle directory `dist/case/` and
`dist/testcase.car`; it validates data and copies, never imports, trusted
assertions. It does not install dependencies, start Docker, prepare images or
publish anything.

## Exact manual scenario

- One LAN, owner `pivot` and ordinary `member`. Owner creates a fresh v7 UnixFS
  Swarm. The member's signed ordinary-role Request crosses a Testlab `copy` step
  and is approved by its owner.
- The member publishes a deterministic Content Bundle with `--snapshot` at
  `docs/design`. It contains a nested Bundle at `docs/design/sub/spec`. Initial
  `search design` returns exactly six indexed paths: `docs/design`, its
  `entry.json`, `notes.txt`, `sub`, `sub/spec`, and `sub/spec/entry.json`.
  Assertions check all six exact CIDs and both Bundle titles.
- Remote `q=needle`, `prefix=docs/design`, `kind=bundle`, and exact
  `schemaCid=bafyreiabfzbswfpkkxsnpo2ejpivwxllzgf2bak6bdojysu6gqwrkxgrya` return
  exactly the two Bundles. Independent dir/file prefix filters and a zero-result
  filter are checked. CLI spelling for `schemaCid` is `--schema`. Three actual
  `--limit 2` requests follow returned `nextOffset` values 0 → 2 → 4, with exact
  totals, ordering, disjoint paths and terminal metadata.
- A same-name `publish --expect EXACT_OLD_CID` replaces `docs/design` with an
  Artifact pointing to a fresh text Bundle. Search must index the updated HEAD,
  return exactly the Artifact plus its `entry.json`, and remove all old
  descendants and old title/description hits. `get` verifies both the Artifact
  target/payload CIDs and exact `updated search content\n` bytes.
- The **supported deletion interface** is exercised: `templates set prune/only`
  publishes a genuine standard Template, then
  `templates remove prune/only --expect EXACT_TARGET_CID` removes its Name and
  empty `prune` parent. Searching `prune` at the new indexed HEAD returns zero
  entries; unrelated `docs/design` remains.
- Finally the Pivot daemon is stopped using only the exact PID in its own
  container's endpoint file. The member already has local content, but its next
  search must fail explicitly with `No Pivot search service is available`, not
  return local traversal matches.

Every successful phase polls actual remote search until `headCid` **and**
reported root equal the freshly read HEAD (90-second deadline, 500 ms retry
interval, 90-second per-command timeout). Retries are observations, not a
sleep-only readiness claim. Step deadlines are 180 seconds. The Pivot uses a
two-second sync interval for incremental namespace refresh; the ordinary
member's unrelated content/Skill synchronization stays on a daily interval. A
separate activation step proves the actual remote search protocol works at the
initial HEAD before publishing, rather than waiting on unrelated Skill
synchronization or retrying a possibly committed write. Run reports include
prefixed per-command stage diagnostics; errors additionally collect safe daemon
status fields without endpoint tokens.

**Boundary:** arbitrary Name deletion has no public CLI command: `unpublish`
exists internally in `apps/cli/src/swarm.ts` but is neither imported nor
dispatched by `cli.ts`. This case uses the real scoped `templates remove`
interface, not a fabricated general deletion command or private API call. It
proves observable subtree removal/empty-parent pruning, not internal SQLite read
counts, changed-block counts, or unchanged-subtree optimization; those belong to
`apps/cli/test/pivot-search.test.ts`.

The fixture reuses the repository's exact `templates/check/.bundle-type.yaml`
Template type. It builds its own tiny Template and nested Content CARs; no
prepared fixture import, registration or dependency install is needed. Native
shell commands pass the run-scoped `TESTLAB_API_KEY` into
`IPAB_POINTERS_API_KEY` without printing its value.

## Build, validate, explicitly run

From the repository root, with exact `.node-version` Node and `pnpm@11.28.12` on
the process-local PATH:

```powershell
pnpm --filter @ipab/test-pivot-search-incremental build
pnpm --filter @ipab/test-pivot-search-incremental typecheck
pnpm --filter @ipab/test-pivot-search-incremental test
node packages\testlab\dist\bin.js run test\pivot-search-incremental\dist\case --trust --json --report test\pivot-search-incremental\.test-work\report-fresh.json
```

Docker must already run with `ipab-testlab:local`; this case never prepares,
re-tags or prunes images. Runner cleanup is scoped to its own run. Reports use
fresh exclusive paths; `dist/` and `.test-work/` remain ignored. The runner
accepts a directory, not the CAR.

`test-ci` validates scenario semantics without importing assertions or running
Docker. Full `test` adds explicitly tagged `release-e2e` **synthetic assertion**
tests, not the actual Docker scenario. This manually invoked E2E is outside
ordinary CI/release gates. Assertions execute trusted host JavaScript only when
explicitly running the reviewed Bundle with `--trust`; they are not a sandbox.

## Validation evidence (2026-12-03)

Using process-local Node 26.14.0 and pnpm 11.28.12: build, typecheck, type-aware
ESLint, formatting, seven unit/synthetic assertion tests and the CI-safe
two-test selection pass. Full package coverage preserves and passes all four 90%
gates: statements 99.09%, branches 100%, functions 96.15%, lines 99.07%. These
are static/synthetic results, not Docker acceptance.

Ignored `.test-work/` reports preserve unsuccessful real runs, including
`report-03.json` (all search/filter/pagination/update/get/deletion phases
passed; the then-current shutdown probe failed), `report-05.json` (Worker
`ECONNREFUSED` during infrastructure readiness, no steps), and `report-06.json`
(first five onboarding steps passed; the former combined activation/publication
step reached its unchanged 180-second deadline). The final source separates real
search readiness from publication and records per-command stages so a timeout
identifies the outstanding operation.

**Real Docker acceptance passed: 12/12 steps and cleanup**, recorded in
`.test-work/report-final-20261203-parent.json`. This separate serialized
verification rebuilt the corrected source and used
`--image ipab-testlab:bundles-395ce4a6`. All filters, pagination, same-name
replacement/get, template deletion/pruning and explicit no-Pivot failure passed
together. It does not claim arbitrary Name deletion or validate later upstream
production changes.

Historical serialized attempt `report-07.json` passed all six
creation/join/actual remote-search readiness steps, then both publication
commands exited successfully. Its bounded 90-second updated-HEAD poll still saw
`bafybeic4aqmaskbee3ouxjewpp7s3sstu3vs5zfidlfvribugjqlulfscq` instead of the
freshly read `bafybeiaqpyexifct3e42brorktxub3rlmiuu2wrciayrf3yuue7b74abli`.
Cleanup passed. This run still configured a daily Pivot sync interval; the
source now restores the two-second Pivot refresh used in the earlier run that
passed through deletion. That report remains failed and does not establish a
production root cause; the later separately authorized acceptance above does not
rewrite it.
