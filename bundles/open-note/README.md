# Open Note: shared editable model, Web UI + MCP

Private usable example, not an npm release. One declarative editor supports two
**exact** Bundle types: v1 `{title,text}` and v2
`{version:2,title,body:{text}}`. Both load into the same validated
`{title,text}` model and use the same `read_entry` / `update_note` Actions. Type
matching is by complete type CID, never MIME or structural guesswork. There is
no migration: saving a v1 input writes v1, and saving v2 writes v2.

Formats read only the entry with a 1 MiB UTF-8 limit and validate its shape. The
SDK bounds and validates control files. Save returns only the replacement entry;
the session retains every other original file, including the manifest, exact
type, and `companion.txt`. Inputs are immutable. Checkpoints and finish produce
new ordinary Content Bundles, not an `output/` wrapper and not edits to the
original CID.

## Build

From the repository root with the specified Node/pnpm and installed
dependencies:

```sh
pnpm exec turbo run build --filter=@ipab/open-note
```

The build imports the **pure** declarative App definition, derives supported
exact types with `supportedTypes`, and passes them to `prepareApp`. There is no
second schema path list in `ipab.yaml`. Trusted prebuild bundles the Node entry
and a framework-free browser script separately. Outputs are `dist/app.car`,
`dist/app.source.car`, `dist/note.car` and `dist/note-v2.car` in this directory.
Build does not register, publish, pin, or import into your Store.

## Isolated local trial (PowerShell)

Run from the repository root; the trial does not use HOME identity or your
existing Store/configuration:

```powershell
$trial = (New-Item -ItemType Directory ".\.test-work\open-trial-$([guid]::NewGuid().ToString('N'))" -Force).FullName
$previousContentConfig = $env:TASK_CONTENT_CONFIG
$env:TASK_CONTENT_CONFIG = Join-Path $trial "store.json"
[IO.File]::WriteAllText($env:TASK_CONTENT_CONFIG, (@{ backend = "local"; dataDir = (Join-Path $trial "blocks") } | ConvertTo-Json))
function Invoke-TrialIpab { & node .\apps\cli\dist\main.js --state-dir (Join-Path $trial "state") @args }
$app = (Invoke-TrialIpab --json bundle import .\bundles\open-note\dist\app.car | ConvertFrom-Json).cid
$bundle = (Invoke-TrialIpab --json bundle import .\bundles\open-note\dist\note-v2.car | ConvertFrom-Json).cid
Invoke-TrialIpab exec $app $bundle --no-open | Tee-Object -FilePath (Join-Path $trial "descriptor.json")
```

The last command stays running and prints exactly one discovery descriptor line;
diagnostics use stderr. Do not add CLI `--json` to exec/open. This example does
not automatically launch a browser: open the descriptor URL yourself. In another
root terminal, use the actual trial directory:

```powershell
$descriptor = Get-Content ".\.test-work\<trial>\descriptor.json" -Raw | ConvertFrom-Json
Start-Process $descriptor.interfaces.web.url
pnpm --filter @ipab/open-note read-mcp $descriptor.interfaces.mcp.url
```

The iframe UI uses the opaque Web App browser bridge, not direct HTTP access or
exposed bridge credentials. CSP permits the separately bundled script; no inline
executable script or framework is needed. It polls shared revisions. While the
form is clean, Agent changes appear automatically. Dirty local drafts are
preserved with a conflict notice; reload requires confirmation, and applying a
known conflicting draft requires an explicit overwrite confirmation.

**Apply draft** invokes the same `update_note` Action as MCP; it does not
persist a Bundle by itself. **Checkpoint** saves an immutable snapshot but keeps
both interfaces alive. **Finish** saves the final Bundle and closes both
services only after the response is sent. **Cancel** closes without a final
result; checkpoints are retained only until process exit. Explicitly pin their
CIDs before closing for durable retention. Closing a tab does not cancel the
shared session. Ctrl+C cancels the owning process.

MCP exposes the shared model as the `entry` resource and fixed input Bundle
metadata as `metadata`, plus these explicit tools:

| Tool          | Input          | Effect                             |
| ------------- | -------------- | ---------------------------------- |
| `read_entry`  | `{}`           | Read current `{title,text}`        |
| `update_note` | `{title,text}` | Validate and replace shared model  |
| `checkpoint`  | `{}`           | Persist snapshot, continue session |
| `finish`      | `{}`           | Persist final result, then close   |
| `cancel`      | `{}`           | End without a final result         |

No arbitrary path, CID, Store or secret is exposed. An Agent may connect with
the official Streamable HTTP MCP transport using only the descriptor MCP URL.

## Shared routing (separate explicit action)

The local trial uses `exec`. `register` and `open` require a selected Swarm and
never use local associations. Inspect either note to obtain its exact type CID,
then explicitly register both formats if desired:

```powershell
ipab register set TYPE_CID APP_CID --swarm URL_OR_ALIAS
ipab open CONTENT_CID --swarm URL_OR_ALIAS
```

Registration writes shared Names. Custom registration argv is **not supported**;
Open passes only the content CID. This example does not need `--no-open` for
shared routing because its browser launch is disabled by default.

After the App stops, inspect its run history to discover the final output CID;
checkpoint tool responses contain their own saved Bundle CID. Retrieve a result
using `ipab get CID` with the same isolated Store configuration. Restore the
trial environment after all processes exit; delete only the actual trial path:

```powershell
$env:TASK_CONTENT_CONFIG = $previousContentConfig
Remove-Item -LiteralPath $trial -Recurse -Force
Remove-Item Function:\Invoke-TrialIpab
```

## Validation and boundaries

```sh
pnpm --filter @ipab/open-note typecheck
pnpm --filter @ipab/open-note test-ci
pnpm --filter @ipab/open-note test
```

Unit/mock tests exercise exact dual-format loading, bounded reads, invalid data,
cancellation, entry-only saves, shared Actions, tool validation and dirty
drafts. Release E2E tests use real HTTP/MCP and a real App CAR/CLI execution,
including the Open route with an isolated registry fixture; no real Swarm is
contacted.

Loopback only, trusted Node execution, **not a sandbox**, daemon, or persistent
MCP session service. Readiness is not a browser hydration guarantee. See
[Open SDK](../../packages/open-sdk/README.md) for the declarative API and result
lifecycle.
