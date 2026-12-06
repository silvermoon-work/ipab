# Swarm Explorer

Read-only file explorer for an exact v7 UnixFS Swarm State Bundle CID. Browse
folders, nested Bundle contents and files using breadcrumbs, back/forward/up,
folder shortcuts, folder-local search, sorting and a hidden-files toggle. Select
an item to copy its path and CID; explicitly inspect a Bundle folder's metadata.
The details panel never executes files. You can explicitly check the State
observed through its Config URL. Opening a snapshot never contacts that URL. No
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

## Run explicitly

Import into your chosen Store, then use the returned App CID:

```sh
ipab bundle import bundles/swarm-explorer/dist/app.car
ipab exec APP_CID STATE_CID
```

The State and any inspected content must be available to the selected Store or
its content source. The Node application runs with your permissions; IPAB is not
a sandbox. To use `open`, explicitly associate each desired exact State type
with this App through the existing `register set TYPE_CID APP_CID` command in
your chosen Swarm. Neither building nor running creates those associations. With
a CLI supporting root references and those associations installed, use
`ipab open ipab:///` for the selected Swarm or `ipab open ipab://ALIAS/` for an
explicit Swarm. The empty Name resolves to its exact root State, not the
publication, and cannot be overwritten by publishing a Name.

File browsing and current-State checks require host `readBlock` support.
Current-State checks use the snapshot's Config URL. Verify the full URL,
consent, then select **Check current State**. A different CID does not establish
version order. The service's Owner remains externally unverified. **View current
State** loads the exact last checked CID, not a live subscription. **Cancel
request** aborts in-flight work without replacing the displayed State.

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

Open the printed loopback URL. Close the page to end the App and clean up its
isolated fixture. This is a test preview, not a persistent content import.

Requirements, trust boundaries and future write scope:
[Swarm Explorer design](../../docs/swarm-explorer.md).
