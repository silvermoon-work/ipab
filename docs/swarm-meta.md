# Swarm State Bundle, templates, skills and registry

Swarm Names are the only mutable naming authority. Names are flat paths: `ipab`
and `ipab/templates/node` coexist; neither is a directory lookup. New Swarms
have no bootstrap Name: their State CID is an ordinary UnixFS Content Bundle
that ordinary Bundle inspection/export tooling can open. Its typed JSON entry
contains configuration and the complete Names mapping together. A user Name
`ipab`, even when it points to a legacy Meta Bundle, never overrides this
configuration. There is no recursive Meta lookup, external prefix URI or
cross-Swarm prefix.

For the read-only App scope, UI, explicit current-State checks and future write
workflow, see [Swarm Explorer requirements and design](swarm-explorer.md).

## Exact State Bundle type

Newly created Swarms use **v7 UnixFS Root** (`dag-pb`, codec `0x70`): HEAD
`{ "root": "<HEAD_CID>" }` points **directly** to the UnixFS root directory CID
with no outer DAG-CBOR publication block. That root directory is itself a valid
Content Bundle whose entry JSON contains only root configuration (no `names`
field), while all system and user Names are mounted directly as real UnixFS
paths under the root (e.g. `ipab/templates/*`, `ipab/skills/global/ipab`,
`ipab/skills/types/<exactTypeCid>`, `ipab/registry/<exactTypeCid>`,
`docs/design`):

```yaml
contentType: application/json
schema:
  type: object
  required: [v, configUrl, templatePath, registryPath, skillPath]
  properties:
    v: { const: 7 }
    configUrl: { type: string, minLength: 1 }
    templatePath: { type: string, minLength: 1, maxLength: 196 }
    registryPath: { type: string, minLength: 1, maxLength: 196 }
    skillPath: { type: string, minLength: 1, maxLength: 196 }
  additionalProperties: false
```

v7 follows UnixFS filesystem semantics: descending through a file is rejected,
nested Bundles (directories containing `.bundle.yaml` inside another Bundle) are
supported, and deleting/unpublishing a path automatically prunes empty
intermediate parent directories up to (never removing) `/`. Reading/writing a v7
path is $O(\text{depth})$ and never fetches sibling subtrees; newly created
directory blocks are retained/pinned non-recursively (`retainDirect` /
`pin/add?recursive=false`) while target content uses recursive
retention/pinning. `@ipab/bundle` provides `openBundle(..., { shallow: true })`
to validate a v7 root's `.bundle.yaml`, type, and entry without traversing
sibling subtrees, and `@ipab/bundle/swarm-state` exports `swarmRootType`,
`swarmRootSchema`, and `parseSwarmRootState` alongside the existing v5/v6
exports. On `pivot: true` nodes, `ipab daemon` recursively replicates the full
v7 HEAD tree, maintains an incremental CID-diff SQLite search index covering all
files, directories, Bundles, and nested Bundles, and serves `GET /v1/search`
alongside `POST /v1/receipt` on the unified Kubo P2P stream
`/x/ipab-pivot/1.0.0` (see [Swarm networking](swarm-networking.md)).

Existing v6 and v5 Swarms (`dag-cbor` publication -> State Bundle) remain fully
readable and writable without implicit migration. Their v6 exact type is:

```yaml
contentType: application/json
schema:
  type: object
  required: [v, configUrl, templatePath, registryPath, skillPath, names]
  properties:
    v: { const: 6 }
    configUrl: { type: string, minLength: 1 }
    templatePath: { type: string, minLength: 1, maxLength: 196 }
    registryPath: { type: string, minLength: 1, maxLength: 196 }
    skillPath: { type: string, minLength: 1, maxLength: 196 }
    names:
      type: object
      additionalProperties: { type: string }
  additionalProperties: false
```

The entry is
`{ "v": 6, "configUrl": "https://SERVICE/v1/SCOPE_ID/CONFIG_ID", "templatePath": "ipab/templates", "registryPath": "ipab/registry", "skillPath": "ipab/skills", "names": { "NAME": "EXACT_CANONICAL_CID" } }`.
`configUrl` is the canonical stable Config Variable URL (HTTPS or HTTP loopback,
matching the Scope service protocol), not a HEAD URL, publication CID or API
discovery URL. Scope and Config IDs are opaque server-assigned 16-character
lowercase hexadecimal IDs. Credentials, query, fragment, trailing slash and URL
normalization differences are rejected. Contextual reads and writes reject a
different selected Swarm URL. Normal Names CAS retries and Owner HEAD/key/epoch
rotation preserve this field. Names remain flat and authoritative; configuration
is not duplicated in a special Name. Every Names write preserves the root
configuration and its known exact type. Both earlier exact v5 types remain
supported: one has skillPath, the earliest omits it. Ordinary writes keep each
original type and fields, without adding configUrl or skillPath. No automatic
migration occurs. Template and registry operations read both from the same
verified snapshot, including cache hits and CAS retries. The outer HEAD
authorization and CAS are unchanged. New publications link only their current
State, not the previous publication; legacy roots remain readable.

The browser-compatible shared contract is `@ipab/bundle/swarm-state`:
`swarmStateType`/`swarmStateSchema` identify v6,
`previousSwarmStateType`/`previousSwarmStateSchema` identify v5 with skillPath,
and `legacySwarmStateType`/`legacySwarmStateSchema` identify v5 without it.
`parseSwarmState(unknown)` validates exact keys, semantic Name/prefix paths,
canonical CID strings and the v6 URL. For CJS bundlers,
`@ipab/bundle/swarm-state/contract` exports the same descriptors, parser and
`SwarmState` interface without asynchronous schema initialization; callers can
encode descriptors with the ordinary `encodeSchema` API.

JSON CID strings are not native DAG links. Creation CARs and frozen recovery
closures explicitly include all Name, Artifact/history and App/source
dependencies reachable from that root. Ordinary Names and registry writes
provide/retain the new publication and State plus only this operation's content
and declared dependencies, not every current Name target. Existing Name CID
strings are copied without fetching their content; unavailable unrelated content
does not block publication or CAS retries. New candidate targets are retained
explicitly; current Artifact payload protection still uses the ordinary content
pin, without a hidden duplicate current-payload owner. Explicit replacement
preserves the existing Artifact history rules. Pinning a State Bundle explicitly
includes its current Name dependency closure. Legacy v2/v3/v4 States keep their
original native DAG links and recursive retention/provision behavior; no
implicit State migration occurs.

## Legacy exact Meta Bundle type

Use the ordinary `.bundle.yaml` manifest with a JSON entry and this complete
`.bundle-type.yaml` definition. The exact canonical DAG-CBOR/SHA-256 type CID,
not the title or MIME alone, identifies Meta:

```yaml
contentType: application/json
schema:
  type: object
  required: [templatePath, registryPath, skillPath]
  properties:
    templatePath: { type: string, minLength: 1, maxLength: 196 }
    registryPath: { type: string, minLength: 1, maxLength: 196 }
    skillPath: { type: string, minLength: 1, maxLength: 196 }
  additionalProperties: false
```

The JSON entry initially contains:

```json
{
  "templatePath": "ipab/templates",
  "registryPath": "ipab/registry",
  "skillPath": "ipab/skills"
}
```

All three values are safe, relative current-Swarm Name prefixes: no empty, dot,
parent, backslash, absolute or URI segments. The length reserves space within
the 256-character Name limit for `/` and a canonical type CID. For legacy
v2/v3/v4 States only, the fixed Meta Name and exact type contract are bootstrap
constants; the paths are data, not additional local settings.

## Creation and templates

New Swarms have root configuration, ordinary `ipab/skills/global/ipab`, and all
four repository project-template Bundles in their **first HEAD**: `node`,
`web-app`, `check`, `bundle-viewer`, under `ipab/templates/`. Complete content
is retained and provided before creation reports success. The protected creation
journal saves the exact initial CAR and root before remote HEAD allocation;
resume restores those bytes, not the currently installed CLI's resources.
Existing creation operation IDs retain their idempotency; an old unseeded HEAD
cannot be reported as a successful newly seeded creation. There are five
ordinary Names, no bootstrap Meta Name. Existing creation journals replay their
exact saved CAR/root unchanged, including older root types and seeds.

The plural `ipab/templates` prefix is the default for new Swarms only. Existing
State/Meta configuration and saved creation seeds keep their chosen prefix,
including the earlier `ipab/template`; upgrades never rename existing Names.

New creation journals explicitly select v6. The existing generic Scope API
allocates a **Config reservation Variable** first, using
`{v:1,kind:"ipab-config-reservation",owner:OWNER_PUBLIC_KEY,operation:CREATION_ID}`
and the persistent `CREATION_ID.config-reserve` idempotency key. This is not a
Config and grants no membership or usable HEAD: readers report creation as
initializing. Its opaque ID and exact value CID are persisted before seed
assembly. The seed then contains its final Config URL and is durably saved
before allocating the first HEAD directly to that final publication. After
Profile/Member allocation, the complete Config replaces only that exact
reservation via content-CID CAS. No temporary HEAD or partially valid Config is
published. A lost final CAS reply is recovered by matching the exact final
Config value CID; unrelated changes fail rather than being overwritten. Creation
succeeds only after normal complete content retention/provision. Existing
journals without the v6 marker retain their original allocation order, saved
CAR/root and exact State type. No Worker API expansion is needed.

`templates render TEMPLATE NAME [DIR]` requires an explicit template; `node`
resolves the selected Swarm's Meta and `${templatePath}/node` from one verified
HEAD. Selection, HEAD TTL, forced refresh, missing-Name refresh and lazy
retrieval follow the ordinary Swarm rules. Explicit local Bundle directories,
self-contained CARs and available exact CIDs remain usable without a selected
Swarm. Explicit IPAB URIs use the existing resolver, including their explicit
Swarm priority. There is no `builtin:template.*` lookup or fallback. Packaged
template CARs are only initialization seeds. The packaged IPAB Skill CAR is
likewise seed-only: `builtin:skill.ipab` is removed from runtime resolution, pin
lists and export. Explicit cached `get CID` remains available offline.

## Skills

Under `${skillPath}` (default `ipab/skills`), Skills are organized into two flat
subdirectories without changing `registryPath` or the Swarm Root Schema:

- `${skillPath}/global/<skill-name>`: global general-purpose Skills synchronized
  to local Agents by `skills sync` and the daemon. New Swarms and the built-in
  `local` Swarm seed `ipab/skills/global/ipab` as a direct Skill Bundle CID.
  Reads unwrap Artifact wrappers for compatibility, validate the exact
  repository Skill type CID and root `SKILL.md` (including `name` and
  `description`), and require unique frontmatter `name` identities within a
  Swarm.
- `${skillPath}/types/<schemaCid>`: 1:1 Bundle-type Skill associations keyed by
  canonical schema CIDv1 (`exactCid(leaf, true) === leaf`). Entries **must**
  directly reference an exact Skill type Bundle CID (Artifact wrappers are
  rejected). The daemon validates and retains `types/*` in the local Store under
  an independent owner (`daemon-type-skills:<hash>`) and never installs them
  into global Agent directories.

Missing `global/` or `types/` subdirectories are treated as empty without error.
Legacy flat entries directly under `${skillPath}/` are silently ignored when
reading `global/` or `types/`; there is no automatic migration. Devices whose
local `.ipab/skills/installations.json` ledger still records the legacy
`ipab/skills/ipab` path will hit the existing cross-source collision guard on
first sync and should migrate manually (clear the old install directory or pass
`--override-existing` on `skills sync`).

`skills list` shows both Global Skills (with local installation status) and Type
Skills (`TYPE CID`, `SKILL NAME`, `SKILL CID`), and adds `typeSkills` and
`description` to `--json`. `skills show SCHEMA_OR_CONTENT` resolves an exact
schema CID, content Bundle CID (unwrapping Artifacts), Swarm URI (URI Swarm
takes precedence over `--swarm` and default Swarm), or local `.car`/Bundle
directory, returning the associated Skill's identity, CID and description (or
exiting with code `1` / `SKILL_NOT_FOUND` when unassociated).
`skills set SKILL [--global] [--type SCHEMA]... [--replace]` and
`skills remove [--global NAME] [--type SCHEMA]...` commit all requested targets
atomically in a single HEAD CAS; `skills set` writes direct Skill Bundle CIDs,
returns exit code `3` (`EDIT_CONFLICT`) on occupied conflicting targets without
`--replace`, and is idempotent when all targets already match. `skills show`,
`skills set`, and `skills remove` do not invoke `skills@1.9.1` or its
Node >=22.20.0 gate.

`skills sync [NAMES...]` scans `${skillPath}/global/*` only using one selected
Swarm and one verified Meta/Names snapshot. Sync selectors accept short install
identities (`ipab code-review`) as well as full shared Names
(`ipab/skills/global/ipab`), resolved from that same snapshot. A missing
selector refreshes a cached HEAD once before failing.

The official, exactly pinned `skills@1.9.1` dependency supplies agent discovery
and declared global directories through its public API. The version-specific
adapter accounts for the two universal global-canonical opt-outs, Antigravity
and Antigravity CLI. Installation always uses the actual official
`npx --yes --package skills@1.9.1 skills add LOCAL --global --agent AGENT --skill NAME --copy --yes --json`.
Each Skill/agent is invoked separately so receipts and partial failures are
unambiguous. Node >=22.20.0 is required for Skills commands; the rest of IPAB
retains its consumer minimum. This is trusted installer execution, not a
sandbox. No Skill hooks or scripts run. The child disables official
telemetry/remote audits (`DISABLE_TELEMETRY=1`, `DO_NOT_TRACK=1`) and npm
lifecycle scripts/audits.

Before consent, sync reports source, exact version/CIDs, selected agents, actual
paths and file additions/changes/removals. Dry-run never invokes npx. Non-TTY
needs `--yes`; it skips IPAB confirmation only. Existing unowned content, local
edits, other Swarm/source ownership and symlink/junction aliases block writes,
including canonical and agent-specific directories. Checks repeat after consent.
An account-wide protected `.ipab/skills/installations.json` records stable
configuration URL, shared Name, payload CID, exact installed-byte fingerprints,
actual paths and agents. Durable per-target pending records and retained
payloads allow safe recovery of complete or partial interrupted copies. A
pending copy is retryable only if every surviving byte belongs to the recorded
old or expected new version; unrelated edits block recovery. Completed copies
require official receipts or exact pending fingerprints. Removed sources are
reported, never automatically deleted. Partial failure is nonzero and includes
every target result. Store-specific retention receipts keep previous/new roots
until the installation and attribution are confirmed and durable, then reconcile
that Store's owner to the committed CID. Failed copies retain both versions.
Other Stores' receipts and roots are untouched; syncing again with a previous
Store safely updates and reconciles its receipt. Legacy untracked owners in
other Stores are not silently released. Cancellation/overflow terminates the
PID-specific process tree (Unix process group or Windows taskkill
`/PID ... /T /F`) and awaits termination before releasing the local lock or
staging directory.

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
ipab --swarm work --json templates show team/node --refresh
ipab --swarm work templates set team/node ./template.car
ipab --swarm work templates set team/node TEMPLATE_CID --expect OLD_TARGET_CID
ipab --swarm work templates remove team/node --expect OLD_TARGET_CID
```

Bare `templates` shows help. These commands select exactly one Swarm: a single
global `--swarm` before the command, otherwise the saved default; missing
selection is an error. Repeated `--swarm`, command-local `--swarm`/`--json`,
multiple Names and cross-Swarm fallback are not supported. `list`/`show` accept
command-local `--refresh`/`--no-refresh` (legacy `--force`/`--no-force`
aliases), using normal verified HEAD caching, missing-Name refresh and lazy
private content retrieval. Meta and template Names come from the same verified
snapshot; there is no hardcoded prefix or builtin fallback.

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

`publish NAME SOURCE` now creates an Artifact for every valid Content Bundle,
including App and Meta. Iteration uses `--expect EXACT_OLD_TARGET_CID`; that
exact Artifact or direct Bundle becomes `previous`, with no synthetic baseline.
For direct binding use `fs set NAME --source SOURCE` or `fs set NAME CID`.
`--snapshot` fails early with exit 2; FS permits same-target no-op rather than
the former initial-only snapshot contract. App/Meta Publish emits an explicit
stderr migration diagnostic. Registry and Type Skill bindings remain direct;
Template set remains versioned. Legacy direct Meta cannot be maintained through
Artifact Publish: create a new v7 Swarm and transfer reviewed paths explicitly.
Current payload protection is an ordinary pin, while exact previous Bundle/App
source history has independent durable owners, including local GC/reopen.
Superseded State snapshots are not linked by new HEADs; existing independent
Store owners and Kubo pins remain untouched.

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

For an earlier **v5 State Bundle root without skillPath**, adding the field
changes the exact State type CID (both types have v:5 and
additionalProperties:false). Both known exact types remain readable and ordinary
writes preserve their original configuration/type. Skills operations on the
older root fail with an explicit migration message: create a new seeded Swarm
and explicitly republish reviewed Names there. There is no in-place
root-configuration setter or migration flag. Publishing a user Name `ipab`
cannot override root configuration and is not a root migration. The following
Meta replacement procedure applies **only to legacy v2/v3/v4 States**, never to
v5 roots.

The former exact Meta type had `required: [templatePath, registryPath]`, only
those two properties and `additionalProperties: false`. Adding `skillPath`
therefore creates a **different exact type CID**, not an optional extension to
that old type. Readers explicitly recognize both known exact types for template
and registry operations. Skills operations on the old type fail with an explicit
migration message; there is no hardcoded skillPath fallback.

To migrate a legacy v2/v3/v4 Names-only Swarm, export/review its current `ipab`
Meta and record the exact Name target CID. Create an ordinary Meta Bundle using
the complete new type above, preserve its existing templatePath and
registryPath, and choose skillPath explicitly. Build it normally, then
compare-and-swap it:

```sh
ipab --swarm work publish ipab ./reviewed-meta --expect EXACT_OLD_META_TARGET_CID
ipab --swarm work skills set ./reviewed-skill --global
ipab --swarm work skills list --refresh
```

Use the chosen skillPath rather than the example prefix if different. Existing
occupied Skill Names likewise require their exact old target CID via `--expect`.
Neither upgrades nor sync publish/overwrite Meta or other shared Names.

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
