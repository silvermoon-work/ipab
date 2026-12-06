# IPAB Template Viewer App

A private IPAB Web App built on
[`@ipab/bundle-viewer-sdk`](../../packages/bundle-viewer-sdk) for inspecting and
interactively previewing Project Template Content Bundles
(`urn:ipab:project-template.v1`, canonical type CID
`bafyreieosvcalrhqa3brr3zmxuoryztfmqez2y5ugb37kgrsamvq6n6v5u`).

## Capabilities

- **Template inspection**: displays bundle metadata (`title`, `description`,
  source CID or folder), declared parameters, and the `project/` output tree.
- **Live Liquid preview**: fills declared parameters (`string`, `number`,
  `boolean`, `json`) in the browser and renders `.liquid` files in real time
  using the same restricted Liquid tag/filter allowlist as the IPAB CLI.
  Supports **Rendered**, **Source**, and **Split** views.
- **Copyable CLI command**: generates a shell-quoted `ipab templates render`
  command in PowerShell or POSIX syntax reflecting the current parameter values.
- **Local folder watch**: pass a local template directory (or `--folder PATH`)
  to preview edits automatically without rebuilding or importing the template.
- **Rendered export**: packages rendered output into an uncompressed `.zip`
  archive or single file for browser download. (When running inside IPAB's
  sandboxed `allow-scripts allow-forms` iframe where browser downloads are
  restricted, use the copyable `ipab templates render` command to materialize
  files on disk.)

It is read-only and never installs dependencies, writes to the filesystem, or
executes template code.

## Usage

From the repository root:

```powershell
pnpm build
node apps\cli\dist\main.js bundle build templates\node
node apps\cli\dist\main.js bundle import bundles\template-viewer\dist\app.car
```

Register the App for the canonical template type in a Swarm and open any
Template Bundle:

```powershell
node apps\cli\dist\main.js register set bafyreieosvcalrhqa3brr3zmxuoryztfmqez2y5ugb37kgrsamvq6n6v5u <viewer-app-cid> --swarm <url-or-alias>
node apps\cli\dist\main.js open <template-cid> --swarm <url-or-alias>
```

Or run directly against a local template folder with live reload:

```powershell
node apps\cli\dist\main.js exec <viewer-app-cid> .\templates\node
```
