# @ipab/cli

Node subprocess App host for IPAB (InterPlanetary Artifact Bundle). **Not a
sandbox**: only execute Apps you trust.

Current source replaces `setup` with `ipab doctor`: read-only inspection of
state/configuration, managed Kubo, HOME identity, local Swarm registration and
compatible updates. `ipab doctor --fix --yes` authorizes only safe missing
components and compatible stable Kubo upgrades within `^0.43.2`. Healthy current
components require neither prompting nor download; archives are automatically
verified and cached in the protected state directory. No daemon is contacted,
started or stopped, and damaged credentials/installations are never replaced.
For existing unverified Kubo, authorized repair downloads/caches the
same-version official archive and compares bytes without executing or
reinstalling the program. Matching bytes are reused; a mismatch is an error and
never overwritten. Independent CID/local Store use still does not require Kubo.

`0.1.0-rc.5` is published, with Kubo installation progress and cancellation,
protected state storage, Scope request retries and local alias references in
search text output. Install this RC:

```sh
npm install --global @ipab/cli@0.1.0-rc.5
ipab --version
ipab --help
```

The current candidate is `0.1.0-rc.6`, not yet published. It depends on Bundle
and Builder `0.1.0-rc.6`, Web App `0.1.0-rc.3` and the unchanged Store
`0.1.0-rc.2`. The install command above deliberately uses the published RC.
Candidate preparation does not update installed CLIs or deploy the Worker.

The candidate replaces local named pins with fixed-version `pin CID` and
canonical Swarm/name subscriptions via `pin ipab://SWARM/NAME`. Related HEAD
reads verify and retain the new version before releasing the old one; failures
or deleted Names preserve the last successful content. `unpin REF` releases only
local retention, never edits shared Names or runs GC. Existing named pins are
archived intact in `legacy_named_pins`; exact-CID unpin can release their saved
holders. Snapshot/history links and old Kubo availability pins remain
independent. Local content aliases and App/IPC `resolvePin` are removed.

Use `publish NAME SOURCE` for shared naming: exact Bundle CID, self-contained
CAR, supported file, Bundle directory or source project directory, without
compilation or hooks. An occupied Name still requires `--expect` with its exact
previous Artifact CID. See the command reference for migration and limitations.

Node.js 22.15.0 or newer is required. Built-in Node and Web App project
templates are validated CAR assets shipped in this package; initialization works
offline and does not install dependencies or run hooks.

The current source also ships `builtin:skill.ipab`, a validated Markdown Skill
Bundle about sharing information and Artifacts between people and Agents within
a Swarm. Export it offline with `ipab get builtin:skill.ipab`; its concise
`SKILL.md` links bundled usage references. It is included starting with the rc.3
release. Shipping the Bundle does not install it into Agent directories or
configure automatic loading.

See the [user guide](https://github.com/silvermoon-work/ipab#readme) and
[command reference](https://github.com/silvermoon-work/ipab/blob/main/docs/reference.md)
for Store configuration, execution, pins, templates and App development.

The current CLI removes the Kubo RPC backend and legacy alias state. Use the
Local Store and `store.gateway`; reset old `store.rpc` configuration and
explicitly pin intended Bundle CIDs or shared Names. Remote Kubo pins and
retention are not automatically migrated or released. This is an intentional
prerelease compatibility change.

The rc.2 release adds shared swarm Names, authenticated five-minute HEAD
caching, local swarm registration/selection and named search. See the
[MVP implementation](../../docs/mvp-implementation.md) for force controls and
the migration from legacy creation/membership records.

The current source implements
[Scope / Variable onboarding](../../docs/onboarding.md): signed Request files,
trusted Owner fingerprints, encrypted nonexpiring exact-ID certificates, lazy
membership activation and checksum-verified managed Kubo within `^0.43.2`. Each
Swarm uses a separate protected repo, key and ports; daemons start on demand and
survive CLI exit. No Invite/Response/Join or old Swarm CID protocol fallback
exists.

Shared references use `ipab://ALIAS_OR_ENCODED_CONFIG_URL/PATH`; `ipab:///PATH`
selects `--swarm` or the saved `swarm.default`, in that order. URI swarm
authorities take precedence and local aliases are case-sensitive. Search text
uses local alias URIs when available, falling back to full configuration URLs.
JSON `reference` fields always use full configuration-URL-based URIs for sharing
across devices. Legacy `name:PATH` references and `IPAB_SWARM` are no longer
supported; remove the variable and use `--swarm` or `swarm use`.

`search QUERY` searches only the current Swarm by default (`--swarm`, then the
saved default); missing selection is an error. Use `search QUERY --all` to
search every registered Swarm. `--all` conflicts with `--swarm` and `--current`;
`--current` remains an explicit spelling of the default scope. Valid caches
require no network requests. Expired or forced searches read public
configuration and HEAD without member Profile reads or Kubo activation; private
networking is activated only to obtain missing State or Name pin content. Search
matches shared Names, not built-in templates or Bundle metadata.

Owner uses `swarm update` for organization information and `swarm exclude` /
`swarm resume` for irreversible, resumable member removal. Members change only
their account-wide personal name/description using `ipab profile`, independently
of Swarm selection. Updates save protected public-key-bound HOME data first,
then synchronize all registered memberships, preserving each Swarm's addresses.
Partial failures exit nonzero with per-Swarm results; retry the update or
activate the failed membership normally. Future memberships adopt the same
profile. Legacy fields are reused only when unanimous; conflicts require
explicit choices. `swarm profile --address` is network-only. `swarm members`
publicly lists all members, including Owner, with full public keys; no identity
or node is needed. Existing Swarm operations use global `--swarm URL_OR_ALIAS`
or the saved default, never target positionals. `swarm create --name` still sets
the organization name. HEAD uses content-CID CAS, not a history revision.

Current-source protocol updates (not in rc.5) keep Variable JSON bodies raw and
use content-CID ETags for CAS. Config v2 supports 256 members through compact
Member Variable references; Owner-only Member records and member-writable
Profiles remain separate. State v3 links independent Names and registrations
roots. Existing inline Config/State can be read, but the HTTP client and Worker
must be upgraded together. See [the protocol](../../docs/onboarding.md).

The current source adds a Swarm-only App registry (not included in rc.5), saving
exact type CID -> App CID + argv associations. `register list/set/remove`
without explicit `--swarm` uses the saved default Swarm; no selection is an
error with `--swarm` / `ipab swarm use` guidance. Use
`ipab register set TYPE_CID ipab:///apps/reader --swarm work --swarm team` to
register in multiple Swarms; an IPAB URI resolves independently for each target
and only the exact App CID is saved. Shared writes require HEAD write access and
commit sequentially, not atomically across Swarms. Failures identify completed
targets. Open uses only the content URI's Swarm, then explicit `--swarm`, then
the saved default; no selection is an error. Local associations and other Swarms
are never consulted; retrieval, compatibility and execution failures never
trigger fallback. `exec` remains the way to select an App directly. Existing
User registrations are preserved in-place as the inactive
`legacy_user_registrations` state-database table, never uploaded or deleted.
Register/Open warn with the archive location; review it and explicitly publish
only intended associations with `register set ... --swarm ...`.

`swarm status` reads public configuration, Scope, HEAD and verified State
content. Available content needs no HOME identity or managed node; missing
content may activate the registered Swarm's private source, with an explicit
diagnostic. Use `swarm status --local` for membership/Owner-interruption checks,
node connection, account-specific HEAD-cache updates and local PeerID/addresses.
Default JSON omits `peerId` and `addresses`; `--local` retains those fields.
