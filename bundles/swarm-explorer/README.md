# Swarm Explorer

Read-only Web App for an exact Swarm State Bundle CID. Browse and search flat
Names, inspect a selected target or Artifact payload, and explicitly check the
State observed through its Config URL. Opening a snapshot never contacts that
URL. No publication, registration, target execution or Swarm changes occur.

Supports exact v6 and both v5 State types. Older v5 snapshots remain browsable
without guessing an origin or upgrading their configuration.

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

Current-State checks require a v6 Config URL and host `readBlock` support.
Verify the full URL, consent, then select **Check current State**. A different
CID does not establish version order. The service's Owner remains externally
unverified. **View current State** loads the exact last checked CID, not a live
subscription. **Cancel request** aborts in-flight work without replacing the
displayed State.

State entry reads are limited to 4 MiB, publication blocks to 64 KiB, and checks
to 20 seconds. Navigation above 48 KiB fails explicitly; open the reported exact
CID with the CLI instead.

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
