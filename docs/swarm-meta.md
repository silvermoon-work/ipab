# Swarm Meta, templates and registry

Swarm Names are the only mutable naming authority. Names are flat paths: `ipab`
and `ipab/template/node` coexist; neither is a directory lookup. The only
bootstrap Name is `ipab`, directly linked to a typed Meta Bundle. There is no
recursive Meta lookup, external prefix URI or cross-Swarm prefix.

## Exact Meta Bundle type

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
the 256-character Name limit for `/` and a canonical type CID. The fixed Meta
Name and exact type contract are bootstrap constants; the two paths are data,
not additional configuration settings.

## Creation and templates

New Swarms have Meta and all four repository project-template Bundles in their
**first HEAD**: `node`, `web-app`, `check`, `bundle-viewer`, under
`ipab/template/`. Complete content is retained and provided before creation
reports success. The protected creation journal saves the exact initial CAR and
root before remote HEAD allocation; resume restores those bytes, not the
currently installed CLI's resources. Existing creation operation IDs retain
their idempotency; an old unseeded HEAD cannot be reported as a successful newly
seeded creation.

`init NAME` defaults to selector `node`; `--template node` resolves the selected
Swarm's Meta and `${templatePath}/node` from one verified HEAD. Selection, HEAD
TTL, forced refresh, missing-Name refresh and lazy retrieval follow the ordinary
Swarm rules. Explicit local Bundle directories, self-contained CARs and
available exact CIDs remain usable without a selected Swarm. Explicit IPAB URIs
use the existing resolver, including their explicit Swarm priority. There is no
`builtin:template.*` lookup or fallback. Packaged template CARs are only
initialization seeds; the built-in IPAB Skill remains unchanged.

All templates use their declared parameters without runtime shortcuts, including
literal `name` values rather than a special builtin npm-name gate. Choose a
valid npm name when generating a package intended for installation. Web App
requires `--param webAppDependency=VERSION`; Check and Bundle Viewer require
`checkSdkDependency` and `bundleViewerDependency` respectively. The latter two
SDKs are currently private: use an explicit local dependency when developing,
rather than inventing an unavailable public npm version.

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

CLI upgrades never overwrite existing Names or install default content. Missing
or invalid Meta explicitly blocks dependent selector init, open and register
operations, but not ordinary content reading or publication. An existing
Names-only Swarm can explicitly publish the typed Meta Bundle and the desired
templates/Apps, checking occupied Names with `--expect`. Export the seed Bundles
from a deliberately created Swarm with `get`, not a hidden runtime builtin.

Old inline State v2 and linked State v3 remain readable for content/history. An
existing nonempty shared `registrations` index is retained unchanged for
recovery but is **inactive**, and dependent registry operations fail with an
explicit migration/custom-argv error. The supported safe migration is to create
a new seeded Swarm, review the old associations and explicitly register only
intended Apps there, adapting custom argv first. No automatic index conversion
or dual-authority fallback occurs. Ordinary publication in an old Swarm
preserves its inert index; new Names-only writes use `{v:4,names:CID-link}`.
Owner exclusion/recovery retains the complete old and new publication dependency
closures, including inert legacy App sources.

Legacy local `legacy_user_registrations` remains an untouched archive, not an
input to automatic migration. Existing Store owners, history and pins are not
removed.
