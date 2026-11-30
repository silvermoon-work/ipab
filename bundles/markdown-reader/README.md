# Markdown Reader App

A private, read-only local IPAB Web App for Issues, Work Items and other
Markdown Bundles. Node resolves and verifies content; the browser renders
Markdown with tables and fenced code, and navigates without executing a target
App. Initial content is server-rendered and hydrated by the same React UI.

## Build and run

Use the current workspace CLI: older installed CLIs do not provide the required
`context.inspectBundle` capability.

```powershell
pnpm exec turbo run build --filter=@ipab/markdown-reader
node apps\cli\dist\main.js bundle import bundles\markdown-reader\dist\app.car
node apps\cli\dist\main.js exec <reader-app-cid> ipab:///issues/index
```

Pass one CID, packaged builtin, Swarm IPAB reference or `ipfs://CID/path.md`.
The system browser opens automatically; `--no-open` reports a URL for manual
opening. The server binds only to localhost and closes after the last browser
tab disconnects. It is a trusted Node App, not a Node sandbox.

Build creates App/source CARs without importing, pinning, publishing or
registering them. To retain the imported App, explicitly use `pin APP_CID`. To
associate **plain** Markdown Bundles, explicitly register the exact type:

```powershell
node apps\cli\dist\main.js register set bafyreibgy3656jwtmixp3ysgvgzfhcy2hehvchylkqc35oyddbvxrqeuqi <reader-app-cid> --swarm <url-or-alias>
node apps\cli\dist\main.js open ipab:///work/items/ipab-swarm-onboarding-reliability --swarm <url-or-alias>
```

That type is exactly `{contentType: text/markdown}`. Markdown Bundles with
additional frontmatter schemas have different type identities: use explicit
`exec` to read them; this App does not claim `open` support for every schema.

## Navigation

- IPAB links resolve the named Artifact's current content. An empty authority
  (`ipab:///...`) uses the viewed Bundle's Swarm when available, otherwise the
  CLI's selected Swarm. Explicit aliases/configuration URLs select their own
  Swarm. There is no HTTP gateway fallback for IPAB names.
- `ipfs://CID/path.md` requires the CID to identify a complete Bundle, not a
  standalone file or arbitrary directory. The optional path selects a file.
- Relative Markdown links resolve from the current Markdown file's directory;
  `/path.md` starts at the Bundle root. Parent traversal may stay inside the
  Bundle but cannot escape it. Encoded separators, backslashes and query
  parameters are rejected. Heading fragments scroll within a document.
- Non-Markdown Bundles display their metadata and validated file list. Select a
  `.md`/`.markdown` resource to read it; other files are listed but not run.
- Back/Forward restores immutable content CIDs, including browser history.
  Refresh re-resolves the current reference. A session retains at most 100
  navigation entries.
- Only actual Markdown links navigate. Names written as plain text or inline
  code, including the current hand-written Issue index table, are not inferred
  as links; enter an IPAB reference in the address field instead.

Raw HTML is not executed, images are shown as alt-text placeholders, and
external HTTP/other-protocol links report an unsupported-link error. No remote
assets, scripts, public web server, content editing or shared-state writes are
provided. Navigation errors are visible rather than showing an old document as
the newly requested content.

The host verifies complete Bundle structure, entry and DAG integrity before
listing it; its normal Bundle budgets still apply. Selected Markdown is limited
to 512 KiB of valid UTF-8; prepared page JSON is limited to 1 MiB and
transferred in 8000-character chunks over the existing bounded Web App bridge.
Up to 32 in-flight/unreleased snapshots are held for at most 60 seconds, and
released after reading. Content is retained for the App invocation, not pinned
or published as a side effect.

Shared name resolution currently inherits the CLI's bounded control-plane and
Swarm activation operations. Cancellation interrupts content reads, but does not
yet interrupt every underlying membership/control-plane request.

## Validation

```powershell
pnpm --filter @ipab/markdown-reader test
pnpm --filter @ipab/markdown-reader typecheck
pnpm check
```

Unit/mock tests cover relative and cross-Bundle link routing, non-Markdown
resources, Markdown rendering, explicit failures, UTF-8/size limits and chunked
transport. Real App CAR execution and browser navigation are release-E2E
validation, not mocked evidence.
