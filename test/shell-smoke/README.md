# Test case source workspace

Generated from `@ipab/testcase-template` for the IPAB monorepo's `test/*`
workspaces. Keep this source package under version control; edit
`src/testcase.ts` and `src/assertions.mjs`, not `dist/`.

From the repository root, build this package with Turbo (use its package name
from `package.json`). `build` produces `dist/case/`, a local Test Case Content
Bundle, and the equivalent portable `dist/testcase.car`. The v1 schema is
generated from `@ipab/testlab/case`, not copied into source. Build and unit
checks do not import assertion modules, start Docker, install, or publish.

`test-ci` only validates the data contract. Full `test` / `test-coverage`
additionally exercise the trusted assertion functions with synthetic command
results (tagged `release-e2e`, never imported by the ordinary check). Coverage
includes both TypeScript and assertion `.mjs` source with the shared thresholds.

After review, explicitly execute the directory using the existing runner:

```powershell
node packages\testlab\dist\bin.js run test\<name>\dist\case --trust --json --report test\<name>\.test-work\report.json
```

Requires Linux Docker and an already prepared Testlab image. Image preparation
is a separate, explicitly online operation; see `packages/testlab/README.md`.
The runner accepts local Bundle directories, **not CAR files**. The CAR is for
transport/viewing; materialize it first if executing elsewhere. Assertions run
trusted JavaScript on the host; this is not a sandbox. Reports are exclusive:
use a fresh report filename on subsequent runs.
