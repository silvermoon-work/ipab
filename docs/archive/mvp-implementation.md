# MVP implementation decisions

> Historical MVP record: the onboarding/authorization and Swarm-CID sections
> below have been superseded by [Scope / Variable onboarding](onboarding.md).
> Current source uses configuration URLs, file Requests, no Join, public reads,
> nonexpiring exact-ID certificates, content-CID CAS and managed private Kubo.
> Build/Artifact design decisions remain applicable; old protocol examples are
> not executable compatibility guidance.

## Protocol and authorization

The immutable swarm identifier is a typed Descriptor Bundle CID. Its entry has
exactly `service`, `variable`, and the full Ed25519 public key `owner`. Each
account has one key at `HOME/.ipab/identity/key.json` (`USERPROFILE` fallback).
The identity directory is also the initialization marker: missing/corrupt keys
in an existing directory are errors, never a reason to silently rotate identity.
Unix ownership/0700/0600 and Windows account-only ACLs are checked before use.
Changing a project or `--state-dir` does not create another identity.

Canonical upstream `d39cddd` implements the confirmed pointer API and supersedes
the earlier transient administrator-key flow. Creation now requires persistent,
account-protected and explicitly origin-bound cfg:

```sh
ipab config set pointers.service https://service.example
# Pipe the operator's key using safe stdin; never put it in command arguments.
ipab config set pointers.apiKey -
ipab swarm create
```

Cfg reuses upstream's account-protected State SQLite storage and `config-secret`
helpers, rather than a second credential configuration file. API-key queries and
confirmations are masked. Keys are sent only on POST to the explicitly
configured origin, never on GET/PUT, from a Descriptor-selected origin, or
through redirects. The owner signs POST body `{owner,root}`. The service
allocates the opaque ID; no client-selected variables or administrator-key
fallback remain in the CLI.

Initial State and a publication record are provided before POST; neither refers
to the not-yet-created Descriptor. The creation operation/idempotency key and
returned ID are persisted under protected state credentials before Descriptor
assembly/distribution. `swarm create --resume OPERATION` reuses the saved ID,
not another pointer allocation. An unconfirmed creation without an ID is blocked
after the minimum ten-minute server idempotency window, requiring operator
recovery rather than claiming permanent exactly-once behavior.

Portable client/cryptography/certificate/protocol code now lives under
`@ipab/bundle/pointer/*`; the Worker re-exports it rather than maintaining a
second protocol. The publishable CLI does not depend on a private Worker
package. The CLI now uses only `/v1/pointers/` POST and `/v1/pointers/{id}`
GET/PUT, `{root,revision}` responses, and strong revision-string ETags. The
canonical upstream client and Worker use the same shared source; old variable
and administrator endpoints are not retained as a fallback.

**Canonical shared protocol:** `pointer/protocol.ts` exports
`requestSigningMessage` and `RequestProof`. Its unambiguous UTF-8 signing
message is the JSON array:
`["IPAB-POINTER/2",service,pointerId,method,path,bodySha256,ifMatch,idempotencyKey,timestamp,nonce,subject]`.
Both the actual Worker and CLI consume this one encoder. This is an intentional
breaking API/envelope change, not backward compatibility with `/v1/value`.
Member certificates retain the existing signed certificate envelope as
`{v:2,service,pointerId,owner,member,cid,iat,exp}` and share
`certificateSigningMessage`, binding the full owner/member keys, target and
validity without delegation, aliases or fingerprints.

Network retries issue fresh nonce/timestamp proofs with the same operation key.
A rebase that creates a different CAS candidate receives a new operation key.
Server-pinned origin, atomic nonce/CAS/idempotency persistence, capacity
rejection, and recovery are preserved from canonical upstream. The integration
does not add a second server implementation or deploy anything.

Owners sign directly without self-membership certificates. Members need both an
owner-signed, non-delegating certificate and possession proof on every request.
Membership requests are typed, signed, target-bound Bundles valid for seven
days. Responses reference the exact request CID. Join checks the pending local
request, the account public key, owner, target, signature and validity, and
authenticates HEAD before saving the certificate. Certificates default to seven
days, with explicit `--expires-in` seconds (60 to 2592000).
Renewal/revocation/recovery are outside this MVP. Approval requires `--yes` or
an interactive confirmation.

## Content, Names and retention

Shared Names use `ipab://SWARM_CID_OR_ALIAS/PATH`. A URI's swarm takes
precedence over the global selection; CID authorities are portable across
devices, while aliases are local and case-sensitive. `ipab:///PATH` uses global
`--swarm CID_OR_ALIAS`, then the saved `swarm.default`; no selection is an
error. Bare references retain existing local pin/CID semantics. Legacy
`name:PATH` references are rejected with migration guidance. `IPAB_SWARM` is
ignored entirely: it neither selects a Swarm nor causes an error. Use `--swarm`
or `ipab swarm use CID_OR_ALIAS` to select a Swarm.

URI paths retain the existing formal Name validation and 256-character limit.
Encode individual path segments as UTF-8 percent escapes (for example,
`documents/hello%20%23world` names `documents/hello #world`). Decoding happens
once; encoded separators, traversal, malformed escapes and unsafe Names are
rejected. Credentials, ports, queries and fragments are not supported. Paths are
not URL-normalized or lowercased.

The service has one HEAD per swarm. HEAD is a DAG-CBOR publication
`{v:1,state:CID,previous?:CID}`. Its State contains `v:1`, mutable `properties`
(`name`, `description`) and `names` (Name to **CID links**). History links prior
publication records rather than Descriptors. Mutable properties are not in the
Descriptor. There is no arbitrary root replacement command. Shared properties
can be edited with `swarm update` as described below.

Artifact Bundles have exactly `{value,previous?,timestamp}`; timestamp is
RFC3339 UTC. Genesis omits previous. Iteration links the old **Artifact node**,
not its payload or the global snapshot. `exec`, `get` and `open` resolve
Artifact values; `get --raw` and `open --raw` select the node itself. `exec` has
no raw mode. One operation freezes its resolved target/content CIDs.

```sh
ipab fs publish apps/hello dist/app.car
ipab fs get ipab:///apps/hello -o downloaded-app --json
ipab fs get ipab://work/apps/hello -o downloaded-app
ipab fs publish apps/hello APP_V2 --expect RELEASE_V1
ipab fs set documents/snapshot --source CONTENT_CID
```

`get` without `--output` exports to a unique system temporary directory, not a
CID-named directory in the current working directory. Plain stdout contains only
the absolute directory path, including when `--output` is supplied. Use `--json`
to retain the content CID and original target CID alongside the directory.
Successful temporary exports remain after exit; callers own their cleanup and
must copy rather than symlink when installing from them. See
[command composition](reference.md#获取-bundle-与命令组合) for a failure-gated
Bash example.

Named publication creates an Artifact for all valid Content Bundles, including
Apps/Meta. Direct binding uses `fs set NAME CID` or the mutually exclusive
`fs set NAME --source SOURCE`; `--snapshot` now fails early with exit 2. FS
permits same-target no-op. Initial versions require an unoccupied Name;
iteration requires its exact old target CID, never the unwrapped payload. An old
direct Bundle becomes the exact previous tail without a synthetic node.
Different-name global CAS conflicts refresh the snapshot, preserve all other
Names, rebuild a candidate and retry (at most eight attempts). Same-name changes
return edit conflict/exit 3 with retained candidate/content CIDs. Non-CAS
network failures are not silently retried; unknown commit outcomes are not
successes. Publication does not edit, compile, execute or install.

## Swarm registry and header cache

The local registry and header cache live in the selected CLI state directory,
alongside the existing swarm membership scope. The account identity remains in
HOME. `swarm create` registers its new Swarm and accepts `--alias ALIAS`.
Membership requests never modify the registry or saved default. A local alias is
unique, case-sensitive, follows the same short-name rules as pins, and is not
the shared swarm display name. A configuration URL can be registered before
requesting membership or receiving approval:

```sh
ipab swarm connect HUB_URL --owner-key OWNER_PUBKEY --alias work
ipab swarm list
ipab swarm use work
ipab swarm rm work
```

`set ALIAS CONFIG_URL` only saves the local URL/alias mapping. It requires no
network, identity or approved membership, does not start a node, and does not
request or grant membership. Operations requiring membership still check
authorization. The first registration becomes `swarm.default` only if no saved
default exists. Setting the same mapping is idempotent. Each URL has at most one
alias; assigning a new alias to a registered URL replaces its old alias.
Retargeting an existing alias requires interactive confirmation or `--yes`, with
an atomic expected-target check to reject races. The previous URL remains
registered without that alias; its credentials, caches and saved default URL are
not changed. `request URL_OR_ALIAS` only generates or re-exports the signed
Request, without registering the URL or changing aliases. It accepts a full URL
without prior `set`; subsequent unregistered-target operations need that
explicit URL. Old `add` and `request --alias` fail with migration guidance.
`use` changes this saved configuration URL without a network request. Global
selection precedence is explicit `--swarm`, then `swarm.default`; `--swarm` also
accepts local aliases. An explicit swarm in an IPAB URI overrides this selection
for that reference. `list` shows the saved and effective selections and their
source without claiming that membership is currently authorized. `remove` only
forgets the registry entry, preserving credentials, content and remote
membership. Removing the saved current swarm clears the default atomically and
deletes its account-scoped headers and projections without silently selecting
another swarm. Legacy credentials are not automatically enumerated as
registrations; use `set`.

Shared IPAB URI resolution in `exec`, `open` and `get` reuses an authenticated
header and locally validated Names snapshot for **300 seconds by default**. An
age of exactly 300 seconds is expired. The cache persists between commands, is
bound to the account public key and stable canonical configuration URL, and
retains the verified snapshot so valid cache reads need no content Gateway or
pointer-service request. Local certificate validity and binding are still
checked on every cache hit; remote revocation may only be detected on refresh,
so a cached header is not proof of fresh service authorization.

Name search uses a versioned SQLite projection of that verified State. Registry
reads derive direct App CID mappings from Names under the prefix declared by the
root State Bundle's typed entry (legacy v2/v3/v4 use the typed `ipab` Meta
Bundle), using that same verified snapshot. Names-only mutations preserve root
configuration; an ordinary `ipab` Name cannot replace it. Legacy registration
projections are not authoritative and rebuild empty. A
per-account/configuration-URL checkpoint binds Name mappings to the actual State
CID from the Publication, HEAD root/value CID, verification time, membership
identity, head ID and epoch. Changed State replaces only that Swarm's mappings
and checkpoint in one transaction; an unchanged State only updates provenance,
even when its Publication changes. Old projection formats rebuild lazily. Legacy
verified headers acquire their State CID from the locally verified Publication
and bootstrap the projection; missing content uses the normal refresh path,
never an unverified or stale fallback. Removal and header invalidation also
remove all related projections.

Search applies JavaScript `toLowerCase()` to stored names and the query, then
SQLite `instr` for literal substring matching (not SQL wildcard matching).
Results retain JavaScript name ordering and stable configuration-URL JSON
references. No Bundle metadata or payload is automatically downloaded for
indexing. The shared DAG remains authoritative; publication writes still read
fresh State and use HEAD CAS, never projection-derived truth.

An absent or expired cache is refreshed. A Name missing from a valid cached
snapshot triggers one refresh and retry; a Name missing from a just-refreshed
snapshot fails without another refresh. Content fetch/execution failures do not
trigger header retries. `--refresh` refreshes immediately; `--no-refresh`
overrides a reusable force preference. They conflict. For `exec`, both flags
must precede APP; all flags after APP are still forwarded verbatim. Bare CID and
local pin resolution do not request a swarm header.

```sh
ipab config set swarm.cacheTtl 300
ipab config set swarm.forceRefresh false
ipab exec --refresh ipab://work/apps/hello --help
ipab fs get --refresh ipab:///documents/readme -o readme --swarm work
ipab config reset swarm.cacheTtl
```

`swarm.cacheTtl` accepts integer seconds from 0 through 86400; 0 disables cache
reuse. `swarm.forceRefresh` defaults to false. Their environment overrides are
`IPAB_SWARM_CACHE_TTL` and `IPAB_SWARM_FORCE_REFRESH`. Failed refreshes do not
extend cache lifetime or fall back to stale data. Malformed cache data fails
explicitly and can be replaced with `--refresh`. Compatibility aliases
`--force`/`--no-force` and the existing configuration/environment names remain.
The separate inspection cache for `swarm members/status` is cache-first by
default, regardless of `swarm.forceRefresh`; missing inspection cache is fetched
automatically, while `--refresh` forces a fetch. These commands never activate
nodes, probe peers, query Kubo or write remote Profiles. Status reports State
content unavailable rather than fetching it; networking comes from timestamped,
bound daemon observations. `--local` is a deprecated no-op. See
[networking](swarm-networking.md#local-pivot-visibility). Creation/join populate
the content HEAD cache; a named publication invalidates it before attempting the
remote write, including unknown write outcomes. Publication CAS baselines and
membership authorization never use cached HEAD.

### Update shared swarm information

Only the Owner can update the organization display name and description using
Owner authorization and Config content-CID CAS:

```sh
ipab swarm update --name "Team" --description "Shared workspace" --swarm work
ipab swarm update --description ""
ipab swarm status --swarm work --json
```

Existing Swarm operations select only through command-scoped
`--swarm URL_OR_ALIAS` or the saved default; removed target positionals return a
replacement hint. At least one of `--name` and `--description` is required; an
empty string clears that field. Unspecified fields and the current Names mapping
are preserved. A shared name change does not alter local aliases or registry
selection.

Personal data instead uses account-wide
`ipab profile set --name NAME --description TEXT`. Updates preserve unspecified
fields and each Swarm's network addresses, save locally by public key, then
synchronize registered memberships; partial failures exit nonzero and can be
retried by the same update or normal activation. New memberships reuse this
profile. Legacy conflicting fields require explicit selection, not an arbitrary
Swarm winner. `swarm profile --address` remains network-only. `swarm members`
reads all public members including Owner without identity or node activation.
See
[onboarding](onboarding.md#account-wide-personal-profile-and-member-directory).

The user-facing policy is last successful write wins for each specified field:
no `--expect` or revision input is accepted, and stale client data does not
produce an edit-conflict response. The pointer API still requires `If-Match` to
protect the whole shared HEAD. The CLI therefore reads the current snapshot
directly, applies only the requested properties, and automatically
rereads/reapplies them on CAS contention (up to eight attempts). This preserves
concurrent Name publications and concurrent changes to unspecified information
fields rather than overwriting an entire old snapshot. Persistent contention
fails as a busy service (exit 1), not a user baseline conflict. Other failures
or unknown write outcomes are reported explicitly without stale fallback or
automatic non-CAS retries.

The linked publication history is preserved and the local header cache is
invalidated before each write attempt. Success JSON has `cid`, `root`,
`revision` and `properties` (`name`, `description`); human output shows the same
information. `swarm status` always reads the current service state and now also
includes `properties`. No new owner-only permission or credential is introduced.

### Search named entries

`ipab fs search QUERY` performs case-insensitive literal substring matching on
formal Names, including Artifact nodes and directly named snapshots. It does not
search Check `pass` booleans, unnamed content, payload text or history. The
query must be 1..256 characters without control characters.

```sh
ipab fs search hello
ipab fs search hello --all-swarms
ipab fs search hello --refresh --swarm work
ipab fs search hello --json
```

By default it searches only the effective current Swarm (`--swarm`, then the
saved `swarm.default`). Missing selection is an error with selection guidance;
it never silently expands the scope. `--all-swarms` explicitly searches every
local registration and conflicts with both `--swarm` and `--current`.
`--current` remains an explicit spelling of the default scope and conflicts with
`--swarm`. Valid caches are searched entirely locally; only absent/expired
headers refresh unless `--refresh` is requested. Refresh verifies the public
configuration, membership and HEAD without fetching member Profiles or
activating Kubo. The private content source is authorized and activated only if
a State block is missing or Name pin synchronization needs missing content.
Non-missing content errors propagate without activating or retrying through that
source. Zero matches is success (exit 0) and does not refresh valid caches. Any
unavailable swarm fails the entire search (exit 1), rather than outputting an
incomplete success. Invalid queries/options exit 2.

Text output uses `ipab://ALIAS/ENCODED_PATH` when a local alias is available,
falling back to the full configuration-URL URI. Aliases are local and
case-sensitive; use JSON references for cross-device sharing.

JSON stdout is `{matches,swarms}`. Each match has `swarm`, nullable `alias`,
`name`, `reference` (`ipab://ENCODED_CONFIG_URL/ENCODED_PATH`) and `targetCid`,
the direct Name target, not an expanded Artifact payload CID. Each searched
swarm reports `configUrl`, `source` (`cache` or `network`), `root`, `valueCid`
and RFC3339 `verifiedAt`. Results sort by configuration URL and Name; same Names
in different swarms remain distinct. JSON references contain full configuration
URLs rather than local aliases, so they can be passed directly to `get`, `exec`
or `open` on another authorized device without a separate swarm flag.
Progress/errors use stderr. Search never downloads every Artifact or its payload
just to list names.

Content exchange requires a prepared private Kubo network. `store.gateway` stays
read-only; it does not upload. `swarm.provider` (default local port 5001) is an
explicit **CAR import bridge**, not a restored `store.rpc` backend. It POSTs
multipart CAR to `/api/v0/dag/import?pin-roots=true`, verifies every returned
root/pin result and keeps local coordinated retention. HTTP RPC is restricted to
loopback; other providers require HTTPS. Redirects are refused.
App/source/Artifact dependencies and required history are explicitly provided
and pinned before HEAD is written. Weak JSON CID references are not mistaken for
automatic IPFS links. Pin confirmation does not claim any remote member is
online or has downloaded content. Garbage collection does not unpin publication
roots; retention expiry/reclamation is not part of this MVP.

`get` validates the Bundle and unpacks only its actual files into a new/empty
directory, refusing overwrite. JSON output includes `targetCid` (the editing
baseline), `cid` (selected content) and `directory`. It never installs, edits,
builds, executes or automatically follows an App's optional `source.cid`. An
Agent obtains source with a separate `get SOURCE_CID`. Apps without source
remain downloadable/runnable. Node execution remains trusted, **not sandboxed**.

Creation, request and approval stdout are one CID line, or exactly `{cid}` with
global `--json`. Progress/errors use stderr. Management failures exit 1, syntax
errors 2, Name edit conflicts 3; App exit codes remain unchanged.

## Intentional build migration

Root `ipab build` now **only** assembles/validates a generic Bundle and writes
its CAR. It never executes an App compiler, npm script or prebuild hook. Supply
a directory containing `.bundle.yaml` and `ipab.build.yaml`, or the recipe path:

```yaml
version: 1
files:
  - source: .bundle-type.yaml
    target: .bundle-type.yaml
  - source: app.json
    target: app.json
  - source: compiled/main.cjs
    target: resources/app.cjs
imports:
  - cid: EXACT_UNIXFS_CID
    target: resources/original
```

Instance entry/type paths come only from `.bundle.yaml`; its referenced file
defines pure MIME/schema. The recipe must select both files, not duplicate their
fields. Files use explicit relative local source/target paths; no scans or
implicit resolution. CID imports are exact UnixFS content, not Names or Artifact
values. Imported root/subtree CIDs and block bytes are preserved. Only ancestor
directories are rebuilt. Needed blocks are hash-verified and included in the
final CAR. Missing/corrupt content, path collisions (including case-only
collisions), crossing files and missing entry selections fail. `bundle build`
remains the low-level direct-directory/type-only packer.

Old App `ipab.yaml`/`ipab.json` is **rejected** by root build, not silently
ignored. Its App-specific behavior is available only to explicitly invoked
project tooling: `prepareApp` in `@ipab/cli/devtools` prepares
`dist/prepared-app/` (files plus recipe). With source enabled (default), the
recipe imports the original source DAG at `source/` from a local CAR: an
`imports` entry may specify `car`, a recipe-relative file whose root must match
the declared `cid`. This needs neither a gateway nor preloaded Store blocks.
`app.json.source.cid` still identifies the source Bundle directly. Existing
metadata/supportedSchemas/source validation and trusted project prebuild rules
are retained there, outside root build. Generated templates provide:

```sh
# Explicitly link this candidate CLI as a project dependency first:
pnpm add --save-dev @ipab/cli@link:PATH_TO_THIS_WORKTREE/apps/cli
pnpm build
ipab fs publish apps/hello dist/app.car
```

Replace the link with an authorized released version when one actually exists;
templates do not invent an unpublished registry version. Installing dependencies
and linking developer tools are explicit external operations. Source snapshots
exclude generated outputs and carry the project scripts/configuration. Check
Viewer repository build likewise prepares explicitly then invokes generic
assembly using isolated local state. Old scripts that assumed `ipab build`
compiles must migrate to a project `build` script that runs preparation before
generic assembly. `build.includeSource: false` omits both the source link and
the source DAG. A separate source CAR may still be used independently; it is not
required for distribution or offline import of newly built Apps.

## Validation boundary

Validation before the confirmed pointer API migration: two isolated same-host
Kubo 0.43.1 private repos and the legacy Worker router completed Hello→Welcome
and prior-release Hello, with App/source get. Windows and `office-ubuntu`
existing private Kubo 0.43.1 nodes also verified real bidirectional Bundles: A→B
`bafybeiaeyxrgijj2cteat3pdumbesjbivxmzcbirvbzwj6qv3ox4ptqive`; B→A
`bafybeidwv32yojp3qv3pa4mnx3wht7zxmrpwoysjqawx6akc5dc6rt762y`. Only new
test-owned roots were imported/pinned; prior pin absence was checked, those test
pins were removed, and owned SSH forwards stopped. No shared daemon,
configuration, swarm connections, GC or existing pins were changed.

Canonical upstream `d39cddd` is now integrated. The actual migrated Worker
router passes the two-account MVP, including forced same-name conflict,
different-name CAS refresh/retry, v1/v2/old execution, separate App/source get,
membership and provider failure before HEAD. This uses in-memory Durable Object
storage and does not claim production transaction certification from the Node
fixture.

Authorized deployed-service validation at
`https://ipab-pointer.shazhou.workers.dev` also passes owner GET/PUT/CAS,
create/update idempotency, member authorization, cross-pointer rejection, nonce
replay and Name v1→v2 with old-release execution. Content moves through the
existing Windows/office-ubuntu private Kubo peers; IPAB execution uses two
isolated Windows HOME/state contexts, not a physical remote-CLI execution claim.
Existing remote runtimes were found read-only at
`/home/scottwei/.nvm/versions/node/v26.13.1/bin/node` and v24.22.2; no
installation or shell configuration change was performed.

Fresh online test pointer IDs (no delete API is available):
`FK6Tm4Eu70NtFOIfoTmULa8NAqu_QI7tO-tXAsiRxHQ` and
`h27rAtP-Q6WiMxRwVEldVESR58L2fp79J6D8696cTeU`. Label:
`ipab-owned-validation-bbf46206-5457-4898-8c2d-a3d1d34f6690`; Swarm CID:
`bafybeidhdslt2x3d7uxnsq4tblecxqdrwfxpipzbfygtnroljivlifk7wm`. Only roots proved
not previously pinned were imported/pinned and later unpinned; owned SSH
forwards were stopped. No production pointer, shared configuration, daemon,
swarm connection or GC was changed.

Full `check-release` exposed and fixed owning-package mock isolation and a
leading-dash opaque-ID operator parsing regression. Full validation results are
reported separately; thresholds, test selection and assertions are not weakened.

Final `pnpm check-release` and `pnpm check` pass. CLI full coverage is 95.10%
statements, 90.92% branches, 95.67% functions and 95.50% lines; Worker full
coverage is 96.78%, 92.73%, 95.83% and 96.94% respectively. All four 90% gates
remain enforced. The five delivered npm packages also pass isolated tarball
installation/import/CLI smoke. Explicit public pointer subpath exports avoid
literal wildcard imports in that smoke. Large metadata/secret test cases were
partitioned with all assertions and their existing timeouts preserved.

Focused Builder tests verify a multi-block imported UnixFS DAG remains
identical, including its original CID and all required blocks, and reject
collisions, missing/corrupt inputs. Worker tests verify version-2
service/variable binding, non-delegating certificates and nonce replay
rejection.

The `variables-worker/test/mvp.test.ts` release-E2E fixture uses separate
account HOME/state/Store contexts, a real isolated HTTP server, the actual
Worker router with isolated in-memory Durable Object storage, and an isolated
verified-CAR provider implementing Kubo's import/Gateway HTTP contract. It never
contacts a shared daemon. This is not a public deployment, real Kubo daemon
test, Cloudflare runtime certification or release authorization. It asserts
membership, Name resolution, v1/v2 output, separate App/source get, raw node
get, prior release availability, same-name conflict, different-name merge/retry
and provider failure before HEAD. It calls the canonical production Worker
router, not a competing contract server. Required checks and results are
reported separately; this document is a decision record, not fabricated
execution evidence.
