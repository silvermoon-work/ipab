# Swarm State Bundle, templates and registry

Swarm Names are the only mutable naming authority. Names are flat paths: `ipab`
and `ipab/template/node` coexist; neither is a directory lookup. New Swarms have
no bootstrap Name: their State CID is an ordinary UnixFS Content Bundle that
ordinary Bundle inspection/export tooling can open. Its typed JSON entry
contains configuration and the complete Names mapping together. A user Name
`ipab`, even when it points to a legacy Meta Bundle, never overrides this
configuration. There is no recursive Meta lookup, external prefix URI or
cross-Swarm prefix. No State viewer App is introduced.

## Exact State Bundle type

The root Bundle uses the ordinary manifest, type and JSON entry machinery. Its
exact type is:

```yaml
contentType: application/json
schema:
  type: object
  required: [v, templatePath, registryPath, names]
  properties:
    v: { const: 5 }
    templatePath: { type: string, minLength: 1, maxLength: 196 }
    registryPath: { type: string, minLength: 1, maxLength: 196 }
    names:
      type: object
      additionalProperties: { type: string }
  additionalProperties: false
```

The entry is
`{ "v": 5, "templatePath": "ipab/template", "registryPath": "ipab/registry", "names": { "NAME": "EXACT_CANONICAL_CID" } }`.
Names remain flat and authoritative; configuration is not duplicated in a
special Name. Every Names write preserves the root configuration. Template and
registry operations read both from the same verified snapshot, including cache
hits and CAS retries. The outer HEAD/publication/history protocol and
authorization are unchanged.

JSON CID strings are not native DAG links. Creation CARs and frozen recovery
closures explicitly include all Name, Artifact/history and App/source
dependencies. Ordinary publication explicitly provides/retains historical State
Name targets, preserving the old native-Name-link semantics; current Artifact
payload protection still uses the ordinary content pin, without a hidden
duplicate current-payload owner. Pinning a State Bundle explicitly includes its
current Name dependency closure.

## Legacy exact Meta Bundle type

Use the ordinary `.bundle.yaml` manifest with a JSON entry and this complete
`.bundle-type.yaml` definition. The exact canonical DAG-CBOR/SHA-256 type CID,
not the title or MIME alone, identifies Meta:

```yaml
contentType: application/json
schema:
  type: object
  required: [templatePath, registryPath]
  properties:
    templatePath: { type: string, minLength: 1, maxLength: 196 }
    registryPath: { type: string, minLength: 1, maxLength: 196 }
  additionalProperties: false
```

The JSON entry initially contains:

```json
{ "templatePath": "ipab/template", "registryPath": "ipab/registry" }
```

Both values are safe, relative current-Swarm Name prefixes: no empty, dot,
parent, backslash, absolute or URI segments. The length reserves space within
the 256-character Name limit for `/` and a canonical type CID. For legacy
v2/v3/v4 States only, the fixed Meta Name and exact type contract are bootstrap
constants; the two paths are data, not additional local settings.

## Creation and templates

New Swarms have root configuration and all four repository project-template
Bundles in their **first HEAD**: `node`, `web-app`, `check`, `bundle-viewer`,
under `ipab/template/`. Complete content is retained and provided before
creation reports success. The protected creation journal saves the exact initial
CAR and root before remote HEAD allocation; resume restores those bytes, not the
currently installed CLI's resources. Existing creation operation IDs retain
their idempotency; an old unseeded HEAD cannot be reported as a successful newly
seeded creation.

`templates render TEMPLATE NAME [DIR]` requires an explicit template; `node`
resolves the selected Swarm's Meta and `${templatePath}/node` from one verified
HEAD. Selection, HEAD TTL, forced refresh, missing-Name refresh and lazy
retrieval follow the ordinary Swarm rules. Explicit local Bundle directories,
self-contained CARs and available exact CIDs remain usable without a selected
Swarm. Explicit IPAB URIs use the existing resolver, including their explicit
Swarm priority. There is no `builtin:template.*` lookup or fallback. Packaged
template CARs are only initialization seeds; the built-in IPAB Skill remains
available.

All templates use their declared parameters without runtime shortcuts, including
literal `name` values rather than a special builtin npm-name gate. Choose a
valid npm name when generating a package intended for installation. Web App
requires `--param webAppDependency=VERSION`; Check and Bundle Viewer require
`checkSdkDependency` and `bundleViewerDependency` respectively. The latter two
SDKs are currently private: use an explicit local dependency when developing,
rather than inventing an unavailable public npm version.

### Managing templates

```sh
ipab --swarm work templates list
ipab --swarm work --json templates show team/node --force
ipab --swarm work templates set team/node ./template.car
ipab --swarm work templates set team/node TEMPLATE_CID --expect OLD_TARGET_CID
ipab --swarm work templates remove team/node --expect OLD_TARGET_CID
```

Bare `templates` shows help. These commands select exactly one Swarm: a single
global `--swarm` before the command, otherwise the saved default; missing
selection is an error. Repeated `--swarm`, command-local `--swarm`/`--json`,
multiple Names and cross-Swarm fallback are not supported. `list`/`show` accept
command-local `--force`/`--no-force`, using normal verified HEAD caching,
missing-Name refresh and lazy private content retrieval. Meta and template Names
come from the same verified snapshot; there is no hardcoded prefix or builtin
fallback.

`NAME` is relative to Meta's actual `templatePath`; nested Names are allowed,
subject to the normal safe Name rules and the complete 256-character path limit.
`set` accepts an exact Template Bundle CID, a self-contained single-root CAR or
a directory with an explicit `.bundle.yaml`. It validates the exact template
type and parameter declaration semantics, never accepts a URI, and never runs
builds, hooks or dependency installation. Like ordinary template publication, it
creates an Artifact wrapper, not a direct template link. Replacing an occupied
Name requires its exact old **target CID** (the Artifact CID when wrapped), not
the unwrapped Template CID. Adding with `--expect` also requires that exact
existing target; it is not an upsert bypass.

`remove` requires `--expect` and reports a missing Name explicitly. It removes
only that Name, never unpins, garbage-collects or deletes content, publication
history or App source dependencies. Writes resolve Meta from the actual mutation
snapshot; a concurrent Meta path change causes a conflict rather than a retry
under an obsolete path. Ordinary HEAD contention retries with exact target
checks.

Text list output identifies the Swarm alias, configuration URL and template
count, followed by selector, title and target/template CIDs; an empty list
includes guidance for adding a template. JSON list uses `{ "items": [...] }`;
human `show` presents location, a shell-quoted `templates render` example with
required inputs, a parameter table, a bounded output-file tree and versions. The
tree strips file `.liquid` suffixes exactly as rendering does, without rendering
project file contents or running hooks. It explicitly marks truncation (64
entries, depth 8, 16 KiB of path text, 512 source reads or 2 MiB of source
bytes); genuine source and path/collision failures remain errors. Only human
`show` requests the tree; JSON and other management reads do not. `name` comes
from the `NAME` positional, `description` from `--description` (or
`--param description=TEXT`), and extra parameters use `--param KEY=VALUE`.
Required inputs with defaults need not be supplied. Version output includes the
Template CID and usable reference, plus the Name target CID only when different,
for `--expect`. Meta/type CIDs and raw declarations remain in JSON, not human
text.

`get` exports the raw Bundle, including its template control files.
`templates render` validates supplied parameters/defaults and renders only
`project/` into a new or empty directory. It supports the former explicit
directory (including standalone legacy mapping), CAR, CID and IPAB URI inputs,
`--description`, repeatable `--param` and command-local refresh flags. Root
`init` and the old `--template` option are removed, without an alias.
Local/CAR/available exact-CID rendering needs no selected Swarm. Render JSON
retains the former `project-init` payload shape.

`show` and `set` return a single item with `selector`, full `name`, stable
`reference`, `swarm`, `metaCid`, `templatePath`, `targetCid`, `templateCid`,
`typeCid`, `title`, `description`, `definition` and `parameters`. Remove JSON is
`{ "removed": { ... } }` with the removed Name's location and target
identifiers. For State Bundles, `metaCid` identifies the root State CID used to
resolve configuration for that operation, not a special `ipab` target; writes
report the mutation's basis snapshot.

## Registry and publishing

The Name `${registryPath}/${exactTypeCid}` directly links the chosen App Bundle
CID. `register list/set/remove` is a convenience view/writer for those Names,
using the same Names publication/CAS machinery and HEAD write permissions. There
is no second authoritative registration index. `--replace` is required for a
different existing App; equal registrations are idempotent.

Generic `publish NAME SOURCE` remains the naming operation. App and Meta Bundles
publish direct CID links, including outside these prefixes; other ordinary
publications keep their Artifact records. Replacing a direct link uses
`--expect EXACT_OLD_CID`; Artifact links use their exact old Artifact CID.
`--snapshot` remains initial-only. Publication history and App source dependency
retention are preserved.

Open resolves Meta and the registry Name from the same verified snapshot, using
the content URI's Swarm, then explicit `--swarm`, then the saved default. It
validates the exact `supportedSchemas` before running the App with one argument:
the content CID. Custom association argv and `-- TEMPLATE...` are explicitly
rejected; adapt the App or use `exec APP_CID ARGS`. No missing entry,
unsupported type or execution failure falls back to another App, another Swarm
or old registrations.

## Existing Swarms and migration

CLI upgrades never overwrite existing Names, implicitly convert a legacy State
into a root Bundle, or install default content. Legacy States still resolve only
their typed `ipab` Meta; missing or invalid Meta explicitly blocks dependent
selector rendering, open and register operations, but not ordinary content
reading or publication. An existing Names-only Swarm can explicitly publish the
typed Meta Bundle and the desired templates/Apps, checking occupied Names with
`--expect`. Export the seed Bundles from a deliberately created Swarm with
`get`, not a hidden runtime builtin.

Old inline State v2 and linked State v3/v4 remain readable for content/history.
An existing nonempty shared `registrations` index is retained unchanged for
recovery but is **inactive**, and dependent registry operations fail with an
explicit migration/custom-argv error. The supported safe migration is to create
a new seeded Swarm, review the old associations and explicitly register only
intended Apps there, adapting custom argv first. No automatic index conversion
or dual-authority fallback occurs. Ordinary publication in an old Swarm
preserves its inert index as v3; legacy Names-only writes keep
`{v:4,names:CID-link}`. There is no implicit conversion into a State Bundle or
dual configuration authority. Owner exclusion/recovery retains the complete old
and new publication dependency closures, including inert legacy App sources.

Legacy local `legacy_user_registrations` remains an untouched archive, not an
input to automatic migration. Existing Store owners, history and pins are not
removed.
