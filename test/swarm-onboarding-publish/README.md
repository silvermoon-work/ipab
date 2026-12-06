# LAN Swarm onboarding and receipt publication

Private, manual Testlab case for the first-tier scenario in
[`test/TEST_PLAN.md`](../TEST_PLAN.md). Only explicit trusted execution starts
Docker; build, typecheck and unit checks do not import assertion modules.

## What it verifies

- One isolated `lan` connects independent `owner` and `member` clients to the
  prepared Variables service. Owner declares Pivot; member remains ordinary.
- Owner creates the Swarm. Member generates a v2 signed ordinary-member Request;
  Testlab `copy` (`client://member/...` to `client://owner/...`) hands the
  actual Request file to owner for `swarm approve --yes`. Host assertions
  independently verify its Ed25519 signature and identity binding.
- Member activates its own managed node and downloads the root. Assertions
  require the exact v7 type/schema, UnixFS CID, configured paths and absence of
  legacy inline Names. Both daemons are observed through ordinary
  `ipab --json swarm status --refresh` polling; owner must report current
  observations as self-Pivot, while member must report current observations with
  selected direct Pivot connectivity and no Pivot authority.
- Testlab copies the bundled UTF-8 Content Bundle fixture
  (`bundle:///fixtures/content` to `client://member/home/lab/content`); member
  locally builds/imports the schema-validated Content Bundle, then publishes
  `notes/onboarding` with `fs set notes/onboarding --source` through the
  independent owner Pivot (a direct Content Bundle target, not a mutable
  Artifact wrapper). Successful ordinary-member HEAD publication requires
  production Receipt authorization; the case does not generate certificates or
  write HEAD directly. CLI FS `result.cid` is the direct target, not the Swarm
  HEAD; a separate refreshed `swarm status.root` supplies the exact HEAD
  evidence.
- Owner's local Pivot search index is polled with `ipab --json search --refresh`
  until `headCid` reaches the exact published HEAD. The ordinary member then
  performs **remote Pivot search** with title, prefix, kind and exact schema
  filters. Assertions require exactly one match and reject wrong HEAD, path,
  reference, title, description, CID or pagination.
- Owner gets the published Bundle by Swarm Name (`owner-get`), then inspects and
  rebuilds `/home/lab/received` (`owner-verify-cid`). Host assertions compare
  cross-step outputs via `context.steps` without copying evidence JSON files to
  owner, and matching the rebuilt Content Bundle CID cryptographically proves
  exact filename and byte integrity.

Daemon/search readiness uses Testlab's built-in `retry` (`timeout: 60_000`,
`interval: 1_000`) around single ordinary CLI commands
(`ipab --json swarm status --refresh` and `ipab --json search --refresh`), with
all readiness checks in `src/assertions.mjs` — no shell polling loops, fixed
sleeps, internal daemon HTTP endpoints, silent fallback or unconditional retry
success. All run steps have explicit deadlines (30–90 seconds). The real search
command has its own 90-second deadline, without swallowing failed commands.
Infrastructure startup has the Testlab default 120-second deadline,
independently adjustable with `--startup-timeout`.

## Exact manual commands

From the repository root in PowerShell, with dependencies and workspace builds
already available:

```powershell
$env:PATH = 'C:\Users\leescott.Redmond\AppData\Roaming\nvm\v26.14.0;' + $env:PATH
node --version # v26.14.0
pnpm --version # 11.28.12
pnpm --filter @ipab/test-swarm-onboarding-publish build
pnpm --filter @ipab/test-swarm-onboarding-publish typecheck
pnpm --filter @ipab/test-swarm-onboarding-publish test-ci
pnpm --filter @ipab/test-swarm-onboarding-publish test
pnpm exec eslint test\swarm-onboarding-publish\src test\swarm-onboarding-publish\test test\swarm-onboarding-publish\scripts
pnpm exec prettier --check test\swarm-onboarding-publish
$report = 'test\swarm-onboarding-publish\.test-work\onboarding-' + [guid]::NewGuid().ToString('N') + '.json'
node packages\testlab\dist\bin.js run test\swarm-onboarding-publish\dist\case --trust --json --report $report
```

`build` writes `dist\case\` and portable `dist\testcase.car`. Execute the
directory, not the CAR. Reports are exclusive: always use a fresh filename. The
runner owns and cleans its isolated per-run resources; do not stop other runs.
Assertions are trusted JavaScript on the host, not sandboxed. Synthetic
assertion-negative tests are tagged `release-e2e`; only data/semantic unit tests
run under `test-ci`.

## Local validation evidence

On 2026-12-02, Node 26.14.0 / pnpm 11.28.12 passed package build, typecheck,
lint, format checks and all nine tests; all four coverage metrics were 100%. The
final serialized Docker execution passed all 19 steps, including the Receipt,
remote search and counterpart get/rebuild assertions, and cleanup. Its ignored
local report is `.test-work\onboarding-20261202-2341.json`. Earlier attempts
exposed a missing shell fixture-key export and incorrect test assumptions about
CLI argument placement and snapshot target versus HEAD CIDs; these were
corrected in this case, not production. An additional attempt failed Worker
startup with `ECONNREFUSED`; the final success does not claim that all
concurrent or cold-start laboratory runs are reliable.

## Prerequisites and limits

- Requires working Linux Docker and the already prepared `ipab-testlab:local`
  image. This case never prepares/pulls images, changes tags, installs host
  dependencies, publishes npm packages or accesses developer HOME state.
- Native shell sessions do not receive the `exec.mjs` credential injection.
  Owner explicitly exports the per-run `TESTLAB_API_KEY` as
  `IPAB_POINTERS_API_KEY`; it is never printed, copied or written to the report.
- Variables creation credentials/TLS and Kubo binaries are Testlab fixtures.
  This is LAN onboarding, not public internet, real PKI deployment or human
  out-of-band fingerprint verification.
- Normal production daemon sync can invoke the image-prepared Skills installer
  and install seeded Skills inside the isolated container HOME. This case does
  not bypass that behavior or claim to validate the Skills lifecycle.
- Owner's `get` verifies receipt-replicated content and export, **not an empty
  Kubo cache after Receipt**. Member remote search verifies transport from an
  ordinary non-Pivot; owner's search would be local and is not substituted.
- No partition, exclusion, concurrent CAS, daemon restart or incremental-search
  scenario is claimed here; those belong to other planned cases.
- Package checks are scoped here; the coordinating session owns root `check`.
