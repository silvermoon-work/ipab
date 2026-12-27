# IPAB Open App Template (`open-app`)

Official project template for Layer 2 single-track editable IPAB Open Apps built
with the minimal `@ipab/open-sdk/editor` Editor API (`defineEditor` +
`runEditor`) and `@ipab/open-sdk/editor/view` (`bootEditorView` +
`EditorViewMount`).

## Render

```sh
ipab template render open-app my-open-app
```

Optional parameters:

- `description`: Package and bundle description (default `""`).
- `openSdkDependency`: `@ipab/open-sdk` dependency version (default defined in
  `template.yaml`).
- `cliDependency`: `@ipab/cli` devDependency version (default defined in
  `template.yaml`).

## Build

```sh
cd my-open-app
pnpm install
pnpm typecheck
pnpm build
```

## Derived Bundles and Shutdown

The editor can derive a new immutable Bundle from its current model without
changing a content-tree path. To support publishing into a namespace, supply an
explicit `createSubmit` handler and call `submit` separately; this template does
not infer a writable path from the input Bundle. `runEditor` closes the editor
session on shutdown without implicitly deriving or submitting changes.
