# Check Bundle project template

Data-only Project Template Bundle for scaffolding a unified **Check Bundle**
source project (`check.yaml` + `instructions/*.md` + self-contained
`impl/index.mjs`). Rendering runs no hooks and installs nothing.

## 1. Initialize a new Check Bundle project

Using the IPAB CLI, render this template from a local directory, CAR file, or
CID:

```powershell
$template = (Resolve-Path .\templates\check).Path
ipab templates render $template my-check
Set-Location .\my-check
pnpm install
```

## 2. Edit the Check Spec and preview locally

Edit `check.yaml` (parameters, ordered checkpoints, rules, outputs, and
`handler` names) and the Markdown files under `instructions/`.

Preview the Spec live with the Check Runner App (`bundles/check-viewer`) without
rebuilding or importing after every edit:

```powershell
ipab exec <check-runner-cid> .
```

The Check Runner watches `.bundle.yaml`, `.bundle-type.yaml`, `check.yaml`, and
referenced `instructions/*.md` files and reloads the view automatically.

## 3. Implement checkpoint handlers

Complete the exported handler functions in `src/index.ts` matching each
checkpoint's `handler` field in `check.yaml`.

Each handler receives `(input, context)` and returns either:

- `{ pass: true, output }` — passes and exposes `output` to downstream
  checkpoints via `context.outputOf("<checkpoint-id>")`
- `{ pass: false, problems: [{ code, context }] }` — fails with structured
  problems matching declared `rules`

Typecheck before building:

```powershell
pnpm typecheck
```

## 4. Build `impl/index.mjs` and `dist/bundle.car`

```powershell
pnpm build
```

`scripts/build.mjs` bundles `src/index.ts` into a self-contained ESM module at
`impl/index.mjs` using `esbuild`, then runs:

```powershell
ipab bundle build . --output dist/bundle.car --no-import --replace
```

Development files (`/src/`, `/scripts/`, `/node_modules/`, `/package.json`,
`/tsconfig.json`, `/dist/`, etc.) are excluded by `.bundle-ignore`, so
`dist/bundle.car` contains only the Check Spec, `instructions/*.md`, and
`impl/index.mjs`.

## 5. Run the Check Bundle locally

Execute the local folder (or built `dist/bundle.car` / imported CID) through the
Check Runner App in `run` mode by passing JSON parameters on STDIN (or
`--input <file>`):

```powershell
'{"text":"hello"}' | ipab exec <check-runner-cid> run .
'{"text":"goodbye"}' | ipab exec <check-runner-cid> run .
```

Both runs exit `0` and commit a structured Result Bundle; the second reports
`pass: false` with a `text-matches-greeting` problem. Invalid JSON or
schema-invalid input exits non-zero without committing a result.
