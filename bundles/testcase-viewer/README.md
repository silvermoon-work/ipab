# Test Case Viewer App

Private read-only IPAB App Bundle for the exact v1 Testlab YAML case type. Shows
overlapping network membership, ordered shell/copy steps, natural-language
intent, named assertions and their original module text. Filtering clients
preserves original step numbering and includes file handoffs involving that
client.

Opening a case **never starts Docker or runs/imports its shell or assertion
code**. Assertion names are references, not verified exports or test results.
The source is escaped plain text, not executable JavaScript or HTML. The Viewer
is not an editor, runner or report viewer.

## Build and use

From the repository root, using the specified Node/pnpm:

```powershell
pnpm exec turbo run build --filter=@ipab/testcase-viewer
node apps\cli\dist\main.js bundle import bundles\testcase-viewer\dist\app.car
node apps\cli\dist\main.js exec <viewer-app-cid> .\packages\testlab\examples\shell-case --no-open
```

The App accepts one exact case Bundle CID or local directory; `--folder PATH` is
an explicit directory selector. Folder mode uses the standard Bundle Viewer live
preview: edits to YAML and the referenced assertion source update the view;
invalid edits hide stale content and show the error. CID mode is immutable.
Remove `--no-open` to open the browser automatically.

To use `ipab open`, explicitly register the case type and App in your chosen
Swarm. Building never imports, registers, publishes or runs a test:

```powershell
node apps\cli\dist\main.js bundle build packages\testlab\examples\shell-case
node apps\cli\dist\main.js register set <case-type-cid> <viewer-app-cid> --swarm <url-or-alias>
node apps\cli\dist\main.js open <case-content-cid> --swarm <url-or-alias>
```

The supported type comes directly from `@ipab/testlab/case`, which shares the
runner's schema and semantic parser without importing its execution machinery.
The App reads only the selected entry and referenced `.mjs` source; it does not
resolve/import JavaScript dependencies or claim that named functions exist.
Source is bounded to 256 KiB of valid UTF-8; total prepared Viewer state keeps
the SDK's 1 MiB limit. Oversized, missing, invalid or escaping resources fail
explicitly. File path confinement/snapshot checks use the existing Viewer SDK.

## Execution is separate

The executor is currently the private **`@ipab/testlab` developer tool**, not an
App Bundle. Run a reviewed local case with its explicit trust opt-in:

```powershell
node packages\testlab\dist\bin.js run packages\testlab\examples\shell-case --trust --json
```

It uses Docker and executes assertion JavaScript on the host. Viewer access does
not grant execution trust, prepare images or change that execution contract.

## Validation

```powershell
pnpm --filter @ipab/testcase-viewer typecheck
pnpm --filter @ipab/testcase-viewer test-ci
pnpm --filter @ipab/testcase-viewer test-coverage
```

Full tests execute the built App CAR against isolated local storage in both
folder and CID modes. A deliberately side-effecting assertion module is
displayed without importing it. Docker is not required for Viewer tests.
