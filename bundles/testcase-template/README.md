# Test Case Workspace Template

Private `@ipab/testcase-template` builds a **standard, data-only IPAB Template
Bundle**, not a Testlab runner or an executable App.

The five distinct stages are:

1. **Template source**: `template/` contains the explicit manifest,
   `template.yaml` and Liquid project files. Build copies the exact standard
   Template type from `templates/check/.bundle-type.yaml`.
2. **Template Bundle**: `dist/template/` and `dist/template.car`, assembled with
   `@ipab/bundle-builder`. No import, registration or publication.
3. **Test source workspace**: the existing `ipab templates render` renders that
   CAR into `test/<name>`. Rendering only writes files: no hooks, install, build
   or Docker. This is a private monorepo package, not a standalone npm project;
   it deliberately uses root tooling, catalog and workspace links.
4. **Test Case Content Bundle**: the generated package's explicit `build`
   compiles `src/testcase.ts`, validates it with `@ipab/testlab/case`, writes
   the shared `testcaseType`, copies (never imports) assertion source, and
   builds `dist/case/` plus `dist/testcase.car`.
5. **Execution**: only an explicit, reviewed `@ipab/testlab` invocation with
   `--trust` executes container shell and host JavaScript assertions. The
   existing runner accepts the local **directory**, not the CAR.

## Generate another case

From the repository root, using `.node-version` and the exact root pnpm:

```powershell
pnpm exec turbo run build --filter=@ipab/testcase-template
node apps\cli\dist\main.js --state-dir .test-work\template-render-state templates render bundles\testcase-template\dist\template.car my-case test\my-case --param "description=My E2E scenario"
# Inspect generated source, then explicitly refresh workspace links/lockfile.
pnpm install
pnpm exec turbo run build typecheck test-ci --filter=@ipab/test-my-case
```

`name` is required; `description` defaults to an empty string. Package names are
`@ipab/test-<name>`. Keep the rendered source under version control; ignore
`dist/`, `.test-work/`, coverage, caches and dependencies. Later cases are
independently owned source: rebuilding the template never rewrites them.

[`test/shell-smoke`](../../test/shell-smoke) is the first actual CAR-rendered
workspace, using two commands to prove native per-client shell persistence.

```powershell
pnpm exec turbo run build --filter=@ipab/test-shell-smoke
node packages\testlab\dist\bin.js run test\shell-smoke\dist\case --trust --json --report test\shell-smoke\.test-work\report.json
```

Docker must already be running with a prepared local Testlab image. Neither
build nor root `check` prepares images or executes assertions. See
[Testlab](../../packages/testlab/README.md) for the separate, explicitly online
`prepare` operation and scoped resource cleanup. Use a fresh report path for
repeat runs. Do not prune Docker or clean resources belonging to other runs.

## Validation

```powershell
pnpm exec turbo run build typecheck test-ci --filter=@ipab/testcase-template --filter=@ipab/test-shell-smoke
pnpm exec turbo run test --filter=@ipab/testcase-template
pnpm check
```

The template's `release-e2e` test renders a real CAR, uses existing local
dependencies without installing, builds the rendered package and checks its
directory/CAR through the shared Bundle parser, viewer preparation and runner
loader. It does not import assertions or require Docker. Unit checks cover
staging dotfiles/Liquid sources and the generated scenario contract. Generated
full tests additionally exercise trusted assertions on synthetic results,
separately tagged `release-e2e`; `test-ci` never imports them. Shared coverage
includes `.mjs` source as well as TypeScript, retaining all four 90% gates.
