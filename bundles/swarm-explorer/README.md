# Swarm Explorer

Read-only file explorer for an exact v7 UnixFS Swarm State Bundle CID. Browse
folders, nested Bundle contents and files using breadcrumbs, back/forward/up,
folder shortcuts, folder-local search, sorting and a hidden-files toggle. Select
an item to copy its path and CID; explicitly inspect a Bundle folder's metadata.
The details panel never executes files. Self-hosted Hub discovery, verified HEAD
checks, metadata fetching and switching to a fixed root are separate, explicit
actions. Opening a snapshot uses the host's local-only read bridge. No
publication, registration, target execution or Swarm changes occur.

The v7 interface fills the viewport with a fixed workspace. Folder shortcuts,
the file list, selection details and expanded State/origin content scroll
independently; navigation, column headings and the item count stay visible.
State/origin describes the whole snapshot and opens in a modal dialog from the
header, independently of file selection. Close it with the Close button or
Escape; focus returns to the header button. Narrow screens stack the browser and
details within the same fixed workspace. The legacy v5/v6 Names layout is
unchanged.

Current-State progress, cancellation and errors remain inside the global
State/origin dialog. Built-in `local` Swarm snapshots have no remote Variable
service, so remote current-State checks are disabled and never issue network
requests. The isolated preview uses `example.invalid` as its Config URL; it has
no live service, so checking current State in that fixture fails.

The file-explorer interface targets the latest v7 tree only. Exact v6 and both
v5 State types retain the earlier flat Names interface without migration.
Folders load on demand, not through a recursive scan. Read failures are reported
without changing the displayed folder. Bundle folders are identified by their
manifest link; this is not a substitute for explicit Bundle validation.

## Build

From the repository root, using the documented Node and pnpm versions:

```sh
pnpm exec turbo run build --filter=@ipab/swarm-explorer
```

Outputs `dist/app.car` and `dist/app.source.car`. Building does not import
content into the device Store, publish to a Swarm, or register an application.

## Open the built-in App

The CLI ships a precompiled, self-contained `app.swarm-explorer.car`. No Kubo,
remote Swarm installation or separate Explorer import is required:

```sh
ipab exec builtin:app.swarm-explorer STATE_CID
ipab open STATE_CID
```

`open` uses the exact State's own Registry association when present; otherwise
the four supported State types use the host's built-in default. A broken custom
association fails rather than silently switching versions. The built-in is a
read-only local Pin/block source and upgrades with the CLI. Implicit App
selection for an exact local reference first requires local type metadata;
missing metadata fails without a gateway fallback. Import it first, or
explicitly choose an App when using the CLI's general content acquisition.

The same App serves a native MCP Apps view through the Daemon's
`session_open`/`session_exec` and generic `ui://ipab/session-host`, an
independent Web UI, and text tools. These interfaces share one Session and
fixed-root state. Closing or tearing down a viewport does not close the Session;
use the explicit Session close action. In the MCP Apps view, the current
directory and selected Folder/File/Bundle/Artifact metadata are synchronized to
the host via `ui/update-model-context` (`[IPAB Focus Context]`) with
deduplication, debouncing, and unmount cleanup—strictly read-only and offline,
without affecting the independent Web UI.

## Run a separately built App

Import into your chosen Store, then use the returned App CID:

```sh
ipab bundle import bundles/swarm-explorer/dist/app.car
ipab exec APP_CID STATE_CID
```

The State and inspected content must be available locally. Missing blocks fail
explicitly; they do not enable a gateway fallback. The Node application runs
with your permissions; IPAB is not a sandbox. To customize `open`, associate
each desired exact State type with this App through the existing
`register set TYPE_CID APP_CID` command. Neither building nor running creates
those associations. With a CLI supporting root references, use
`ipab open ipab:///` for the selected Swarm or `ipab open ipab://ALIAS/` for an
explicit Swarm. The empty Name resolves to its exact root State, not the
publication, and cannot be overwritten by publishing a Name.

File browsing requires the host `explorerRead` capability. Old hosts fail with
an upgrade message rather than falling back to potentially networked reads.

For a self-hosted Hub, discover local registrations or enter a trusted Hub URL
and Owner key; confirm the source without connecting. Authorize one signed HEAD
check, including trust-verification blocks. `HubHead.current` identifies the Hub
Snapshot; its `fsRootCid`, not the HEAD or Snapshot CID, is browsable. Checks
never switch roots or fetch the content tree. Separately authorize a bounded
metadata fetch, then choose the exact observed root to view it. Selected
bindings, payloads and previous bindings have their own one-shot metadata-fetch
control. None of these operations creates a persistent pin. Placeholder
`configUrl` values are not Hub discovery metadata.

For historical Scope-backed States, current-State checks use their Config URL.
Verify the full URL, consent, then select **Check current State**. A different
CID does not establish version order. The service's Owner remains externally
unverified. **View current State** loads the exact last checked CID, not a live
subscription. **Cancel request** aborts in-flight work without replacing the
displayed State.

Inspection preserves direct filesystem bindings. Only the exact Artifact type
exposes `value`, timestamp and one `previous` binding at a time; it does not
silently replace the binding with its payload. History detects cycles and stops
at 64 levels. Local availability (`complete`, `partial`, `missing`, `unknown`)
is separate from recorded pins/holds. Records are not a fresh durability probe;
IPLD closure does not include JSON-string Artifact links.

State entry reads are limited to 4 MiB, publication blocks to 64 KiB, and
folder/current-State requests to 20 seconds. A directory request is limited to
64 path levels, 1,000 immediate entries, 64 KiB per block, 4 MiB of block reads
and a 48 KiB response. Only ordinary UnixFS directories are supported, not
HAMT-sharded directories. Limits and unavailable blocks fail explicitly rather
than showing a partial listing. Snapshot navigation above 48 KiB also fails
explicitly; open its CID with the CLI.

## Validate and preview

```sh
pnpm --filter @ipab/swarm-explorer typecheck
pnpm --filter @ipab/swarm-explorer test-ci
pnpm --filter @ipab/swarm-explorer test-coverage
```

Full tests include real App CAR startup and SSR hydration, using temporary HOME,
CLI state and Store directories. They do not use your Swarm or identity. For a
temporary local fixture, after building:

```sh
cd bundles/swarm-explorer
node test/fixture.ts --serve
```

Open the printed loopback URL. Stop the fixture process explicitly when
finished; closing a viewport is not a Session close. This is a test preview, not
a persistent content import.

Requirements, trust boundaries and future write scope:
[Swarm Explorer design](../../docs/swarm-explorer.md).
