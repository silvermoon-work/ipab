# Open Note: one Bundle, Web UI + MCP

Private usable example, not an npm release. The exact input note Bundle is
loaded once (manifest/type ≤64 KiB each, UTF-8 entry ≤1 MiB). The UI renders its
note and metadata safely; MCP lists `metadata`/`entry` resources and the typed,
read-only `read_entry` tool. No other CID, path, secret or ambient Store is
exposed.

## Build

From the repository root, with its specified Node/pnpm and installed
dependencies:

```sh
pnpm exec turbo run build --filter=@ipab/open-note
```

This uses existing `prepareApp`, explicit trusted prebuild, source snapshot and
App/Content Bundle tooling. Outputs:

- `bundles\open-note\dist\app.car` — executable, self-contained Node App.
- `bundles\open-note\dist\app.source.car` — source Bundle.
- `bundles\open-note\dist\note.car` — trial content, exact supported type.

The build imports nothing into the default Store and does not register or pin.
App/source CIDs can change when example source changes; use actual import
results. The supported note type CID is
`bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi`. Registration uses
this exact type, not MIME matching.

## Try it (PowerShell, isolated state and Store)

Run from the repository root. This does not touch HOME identity or existing IPAB
Store/config. The only imported content is in this trial's directory.

```powershell
$trial = (New-Item -ItemType Directory ".\.test-work\open-trial-$([guid]::NewGuid().ToString('N'))" -Force).FullName
$previousContentConfig = $env:TASK_CONTENT_CONFIG
$env:TASK_CONTENT_CONFIG = Join-Path $trial "store.json"
[IO.File]::WriteAllText($env:TASK_CONTENT_CONFIG, (@{ backend = "local"; dataDir = (Join-Path $trial "blocks") } | ConvertTo-Json))
function Invoke-TrialIpab { & node .\apps\cli\dist\main.js --state-dir (Join-Path $trial "state") @args }
$app = (Invoke-TrialIpab --json bundle import .\bundles\open-note\dist\app.car | ConvertFrom-Json).cid
$bundle = (Invoke-TrialIpab --json bundle import .\bundles\open-note\dist\note.car | ConvertFrom-Json).cid
$type = (Invoke-TrialIpab --json bundle inspect $bundle | ConvertFrom-Json).schemaCid
Invoke-TrialIpab register set $type $app -- "%" --no-open
Invoke-TrialIpab open $bundle | Tee-Object -FilePath (Join-Path $trial "descriptor.json")
```

The last command **stays running** and outputs one Open Descriptor line when
both HTTP endpoints listen. Diagnostics go to stderr. **Do not add CLI
`--json`** to exec/open: this is the opted-in App's stdout protocol, not CLI
JSON mode.

In a second root terminal, substitute the printed trial directory:

```powershell
$descriptor = Get-Content ".\.test-work\<your-open-trial-directory>\descriptor.json" -Raw | ConvertFrom-Json
Start-Process $descriptor.interfaces.web.url
pnpm --filter @ipab/open-note read-mcp $descriptor.interfaces.mcp.url
```

The official MCP client initializes, lists resources, reads metadata and
original entry, lists tools and calls `read_entry`, printing the same note as
the Web UI. An Agent's MCP client can also connect using Streamable HTTP and the
descriptor's MCP URL. No web bridge token is needed or returned.

For direct exec instead of registration/open, stop the prior command, then:

```powershell
Invoke-TrialIpab exec $app $bundle --no-open
```

Omit `--no-open` to allow automatic browser launch (for open, reset the
registration without its custom template). Closing a tab leaves MCP alive. Use
**Ctrl+C in the owning terminal** to stop the App and both endpoints. After all
trial processes have exited, restore the environment and remove **only this
trial**:

```powershell
$env:TASK_CONTENT_CONFIG = $previousContentConfig
Remove-Item -LiteralPath $trial -Recurse -Force
Remove-Item Function:\Invoke-TrialIpab
```

Local loopback only, trusted Node execution, no sandbox, persistent MCP
sessions, daemon or arbitrary-path tool. Interface readiness does not promise
browser hydration. Ordinary Web Apps and Bundle Viewers retain their default
tab-owned lifetime; only this SDK opts into process-owned services. See
[Open SDK](../../packages/open-sdk/README.md) for the author API and protocol.
