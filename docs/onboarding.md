# Scope / Variable onboarding

This protocol intentionally replaces the old Swarm CID, Pointer revision,
expiring certificate, Request/Response Bundle and Join protocols. There is no
migration or authentication fallback. Existing HOME identities, Store contents
and unrelated Kubo daemons are never cleared.

## Device journey

For single-machine use without a Scope/Variable service, Kubo, daemon or HOME
identity, IPAB provides a built-in singleton `local` Swarm
(`https://example.invalid/v1/0000000000000000/0000000000000000`) selected by
default when `swarm.default` is unset. It is lazily seeded on first content
access (never by read-only `ipab doctor`), cannot be created, updated or
removed, and rejects remote collaboration commands. See
[local Swarm design](local-swarm.md).

Before activating rc.8 networking in an existing Swarm, upgrade every member
client first. rc.7 rejects the new Profile `pivot` field even when false;
upgrading only the Pivot is insufficient. New clients still accept old Profiles
as ordinary nodes. This does not migrate State or reset identities, keys or
listeners. See [coordinated upgrades](swarm-networking.md#rc8-协调升级前提).

Prepare the device explicitly before Swarm onboarding:

```sh
ipab doctor
ipab doctor --fix --yes
```

Doctor always checks state/configuration, managed Kubo, HOME identity and local
Swarm registration, official compatible release metadata and the CLI-bundled
IPAB Skill for detected global Agents. Authorized `--fix` installs/updates that
Skill using the pinned official installer, without joining a Swarm. It preserves
custom installations/local edits and refuses to take over Swarm-managed Skills.
Inspection is read-only: no directories, locks, SQLite sidecars, credentials or
cache writes. Missing optional sharing components do not fail basic local
readiness; existing damaged configuration does. It does not create a Swarm repo,
contact/start/stop daemons, deploy services or install login startup. The
archive is trusted only after its official release URL and SHA-256 digest are
verified. Only `--fix` authorizes safe missing-component repair and upgrades of
healthy managed Kubo within `^0.43.2` (>=0.43.2, <0.44.0). Draft/prerelease
releases are excluded, all official release pages are inspected and versions are
compared by SemVer precedence. Build metadata is accepted but does not make a
version newer; equivalent-build ties are selected deterministically. Metadata
failures explicitly leave updates unchecked; they never establish that the
installed program is latest. Repair extracts the verified archive directly and
checks the executable version, the supported repo format (18) and required
command surface; SemVer alone is not runtime proof. The isolated onboarding test
also exercises real private-network RPC, content transfer, identity isolation
and interruption/recovery. Doctor reports installation stages and download
progress on stderr, including with `--yes` or `--json`; stdout retains only the
final result. The local installation lock wait and release metadata request each
have a 30-second limit. The GitHub archive download has no fixed total timeout:
every five seconds stderr reports received/total MiB, percentage and estimated
remaining time. The total comes from official GitHub release metadata; ETA uses
average transfer speed since the response arrived and is unavailable before data
or during a stall. TTY stderr updates one line in place; redirected output
retains ordinary lines without terminal control codes, and JSON stdout remains
unchanged. After at least five seconds without new data, it also reports the
wait duration, including while waiting for the server or a stalled transfer.
Press Ctrl+C to cancel. Cancellation removes temporary archive/extraction files
and releases the local installation lock before returning exit code 130; SIGTERM
returns 143.

Use a dedicated local state directory even if you have no pointer API key.
Doctor inspects existing permissions but does not change them; safe missing
state is created only with authorized repair. Normal first initialization
protects SQLite and its live sidecars before use. If an old custom directory is
shared, linked, or not recognizably IPAB's, stop the clients, back up the state,
and migrate only known IPAB files to a new private directory. Do not reset the
permissions of HOME or a project tree.

There is no archive-source flag/configuration or diagnosis scope option. A
current installation is never reinstalled merely because its verification
archive cache is absent. When installation or upgrade is needed, IPAB uses its
automatic protected `STATE_DIR/kubo-cache/kubo_vVERSION_PLATFORM-ARCH.EXT`
cache. Existing cache entries require private regular paths and the official
SHA-256; invalid cache is an explicit error, not silently deleted or
redownloaded. Absent cache is downloaded into journaled staging, verified and
atomically cached before installation; partial transfers are never valid cache
entries. The reviewed baseline digests remain bundled; newer receipts are bound
to official metadata and the verified archive's executable rather than trusting
a local hash alone. Baseline provenance also uses the reviewed bundled archive
digest. A protected legacy receipt alone establishes only a local byte
comparison, not official provenance. Without a vetted archive cache, read-only
doctor reports provenance unchecked and never downloads an archive. Authorized
`--fix` may download/cache the **same-version** trusted official archive for
byte verification, not reinstallation. The prompt names that exact version and
says no reinstall or node stopping. Matching executable bytes are reused; a
mismatch is an error and the existing program and receipt are never overwritten.
Verification is allowed while nodes are running, but binary switching remains
blocked. After verification, doctor rechecks before authorized dependent repairs
or a separately authorized compatible upgrade. Refusal or cancellation never
silently continues with dependent repair. The baseline's reviewed bundled digest
and fixed official URL are trusted same-version evidence even if update metadata
is unavailable; this does not establish the latest release. Downloads with no
known total size remain bounded and report received bytes without inventing a
total or ETA. For newer versions, official release metadata independently
establishes the expected digest. An existing verified cache member is streamed
to memory for comparison with the installed binary, without filesystem
extraction or locks. Verification repair uses the existing installation lock,
journaled staging and atomic cache placement; partial files are never treated as
cache. It never executes the unverified program to authenticate itself. Do not
unpack or place an executable in `kubo-bin`. A missing digest or metadata
mismatch blocks installation. Healthy obsolete installations are retained until
the candidate passes validation. Live/uncertain managed nodes block switching;
doctor never stops them or migrates repos. A blocked upgrade or dependent repair
keeps `--fix` unsuccessful even if an independent repair succeeds. Startup
shares the installation lock through PID persistence so it cannot race the final
switching check.

`--fix` prompts after inspection only when there are actual actions; healthy
current components do not prompt. Noninteractive repairs require `--fix --yes`;
`--yes` without `--fix` is invalid. After repair all checks are repeated.
`--json` emits one `{ready,checks,repairs}` object; private keys and API keys
are never reported. `ready` is basic readiness without configuration/repair
errors, not a claim that optional Swarm is configured or updates were checked.
Exit 0 means ready, 1 means missing required state/configuration errors or
failed/ declined repair, and 2 means invalid arguments. Old `setup` returns 2
with doctor guidance and never installs. SQLite inspection reads committed WAL
data from a protected temporary copy, verifies two captures agree, then removes
the copy without modifying the source database or sidecars. A WAL alone does not
prove another process is running. Continuously changing files, a nonempty
rollback journal or files exceeding the 256 MiB per-file snapshot budget block
inspection explicitly; preserve sidecars rather than deleting them.

Failures identify release metadata, archive transfer/verification, extraction,
installation, or account identity preparation. Retry doctor after correcting the
reported problem. A killed installation is recovered under the local
installation lock. Only the journaled stage is reclaimed; unidentified legacy
archives and unrecorded executables are left for manual inspection. Do not
delete a verified installation or reset an existing identity to retry a
download.

Owner configures an HTTPS Scope service and its origin-bound creation API key:

```sh
ipab config set pointers.service https://service.example
ipab config set pointers.apiKey -
ipab swarm create --name Team --alias work
ipab --swarm work swarm status --refresh
```

Pipe the API key through stdin; never put it in arguments. The key permits Scope
creation only. Creation returns a public configuration URL,
`https://service.example/v1/SCOPE_ID/CONFIG_ID`. Share that URL and the Owner
fingerprint shown by status through a trusted independent channel.

Member creates a self-contained Request without needing private-network access:

```sh
ipab profile --name Wei
ipab swarm set work CONFIG_URL
ipab swarm request work > request.json
# Or write directly to a new file:
ipab swarm request work --output request.json
ipab --swarm work swarm export --output request-again.json
```

No Owner fingerprint input or confirmation is required to create the Request.
The command prints the Owner fingerprint and a verification reminder on stderr;
without `--output`, stdout is the complete signed Request JSON, including with
`--json`, so redirection creates a directly approvable file. With
`--output FILE`, the command writes to a new file and reports its absolute path
on stderr; ordinary stdout is empty and `--json` returns `file`, `requestId` and
`ownerFingerprint` metadata instead of the Request. Existing files are never
overwritten by `--output`. Verify the printed fingerprint through a trusted
independent channel before manually sending the file to the Owner. Creation does
not send the Request or grant membership.

The exact signed Request, X25519 encryption identity and Kubo PeerID association
are saved locally. Re-export does not rotate identity, node or Request ID.
`request` accepts an alias or a configuration URL and never changes local
registrations, aliases or the saved default, including on retries and failures.
You may use `ipab swarm request CONFIG_URL` without first setting an alias. For
unregistered targets, use the explicit configuration URL for subsequent
operations; use `swarm set` separately to include them in local lists and
default selection.

Local registration is independent of membership. Use
`ipab swarm set work CONFIG_URL` to save a local alias, even before requesting
membership or receiving approval. This command requires no network or account
identity, does not start a node, and does not request or grant membership.
Operations requiring membership still check authorization. The first
registration becomes the saved default only when no default exists. Setting the
same mapping is idempotent. Each URL has at most one alias; setting a different
alias for that URL replaces its previous alias. Retargeting an existing alias to
another URL shows both URLs and requires interactive confirmation or explicit
`--yes` in scripts. The old URL remains registered without that alias;
credentials, caches and the saved default URL are preserved. Concurrent changes
during confirmation fail instead of being overwritten. Use another alias to keep
both short names. The old `swarm add` and `swarm request --alias` interfaces
return migration errors: use `swarm set ALIAS CONFIG_URL`, then
`swarm request ALIAS`.

Requests have a signed file ID and application time, not expiry. Owner must
confirm the applicant's real identity, using IM or an in-person second channel:

```sh
ipab --swarm work swarm approve request.json --yes
# Or read JSON from stdin:
ipab --swarm work swarm approve - --yes < request.json
```

In PowerShell, use
`Get-Content -Raw request.json | ipab --swarm work swarm approve - --yes`. Stdin
input is bounded to 16 KiB and undergoes the same format and signature checks as
file input. `approve -` requires explicit `--yes` before reading input; it never
reads an interactive confirmation from the JSON stream. The verified applicant
summary remains on stderr. Empty, malformed, oversized or tampered input fails
without approval. Use UTF-8 when redirecting JSON; in Windows PowerShell 5.1,
prefer `--output` to avoid its default UTF-16 file encoding.

Approval creates the member's public profile and publishes an encrypted,
Owner-signed package in configuration. No Invite, password, Response file or
Join command exists. The member's next normal operation discovers the package,
verifies exact Request/Owner/identity/resource bindings, decrypts, configures
its private Kubo node and continues:

```sh
ipab --swarm work swarm status --refresh
ipab get ipab://work/notes/hello
ipab --swarm work publish notes/new CONTENT_CID --snapshot
ipab profile --name Wei --description "Developer"
ipab --swarm work swarm members --refresh
ipab --swarm work swarm profile --address /ip4/192.168.1.12/tcp/PORT/p2p/PEER_ID
```

`swarm status` and `swarm members` default to protected inspection caches, with
timestamps and freshness. No cache is an explicit error telling you to use
`--refresh`. Neither command reads or initializes HOME identity, activates a
node, contacts Kubo, probes peers or changes topology, even with `--refresh`.
Refresh validates public Config, immutable Scope Owner, Member records, Profiles
and HEAD, then rechecks Config/member bindings before saving one complete
snapshot. A failed refresh exits nonzero and preserves the last good cache. It
never changes remote Profiles or the account-specific content HEAD cache.
Member/Profile reads retain the 16-request concurrency bound. Successful status
is not proof of local membership, connectivity or a completed Owner switch.
`--local` remains a deprecated no-op, not the former activating diagnostic.

Status groups organization details, Owner fingerprint and content, with `(none)`
for an empty description. JSON retains shared fields `configUrl`, `owner`,
`ownerFingerprint`, `epoch`, `root`, `valueCid` and `properties`, adding
`scopeId`, `headId`, `cache`, `state` and `networking`. Live
`peerId`/`addresses` are no longer claimed. State is explicitly unavailable:
inspection does not download or verify content; use `get ipab:///` to obtain the
State Bundle. The HEAD is the publication root; the Content CID identifies the
HEAD value. IPv4 TCP candidate addresses must end in the approved PeerID;
several addresses still represent one member. Only nodes with local
`swarm.pivot=true` (`IPAB_SWARM_PIVOT=true`) automatically publish interface
snapshots, including public IPv4 and CGNAT/VPN interfaces, excluding internal,
link-local, multicast and known container bridges. These are IP snapshots, not
verified reachability claims. Ordinary nodes publish no automatic address
snapshots. Legacy profiles without `pivot:true` are not relay opt-ins. A LAN
listener does not advertise loopback as a substitute for a missing interface.
Check `ipab --swarm work swarm status --refresh`; use
`ipab --swarm work swarm profile --address MULTIADDR` to replace **your own**
manual hints with the candidate IP, swarm port and approved PeerID. Explicit
addresses are retained locally and merged with a pivot's current snapshot; old
snapshots are replaced when interfaces change. Existing profile addresses are
preserved as manual hints on first pivot activation for backwards compatibility.
Manual addresses on ordinary profiles do not enable relay discovery. Updates
write only when the role or address set changes, never a heartbeat. Address
updates do not rebind node identity. Owner alone changes organization
name/description using `swarm update`. Members may share display names.

### Account-wide personal profile and member directory

`ipab profile` reads one personal name and description per HOME account public
key. It never initializes identity, saves personal data, or activates a remote
node. A read requires an existing account (`ipab doctor --fix --yes` prepares
it). An explicit update prepares a missing account identity without starting
Kubo. Updating with `ipab profile --name NAME --description TEXT` preserves
unspecified fields; `--description ""` clears the description. No Swarm selector
is accepted. Protected files under `HOME/.ipab/profiles/` are keyed by public
key, independent of the selected Swarm or CLI state directory. No private keys
appear in output.

On first use, existing public profiles are read across registered Swarms.
Unanimous values are preserved; missing legacy descriptions mean empty text.
Differing values require an explicit replacement for each conflicting field; no
Swarm is arbitrarily chosen. Public read failures block initialization rather
than silently dropping profiles. Reads do not persist this inferred baseline.
Supplying both personal fields explicitly avoids legacy baseline reads, so local
initialization can succeed offline; subsequent synchronization failures are
still reported per Swarm.

Updates persist locally before synchronizing registered memberships through
public HTTP reads and authorized Profile writes, without activating nodes.
Name/description are synchronized independently of each Swarm's addresses. JSON
returns `{profile, localPersisted, swarms}` with each Swarm's `configUrl`,
`synchronized`, and optional `error`. Partial failure reports all results and
exits nonzero; local changes remain saved. Repeat a profile update to retry all
registered Swarms, or perform normal membership activation for a failed Swarm to
synchronize the saved profile. Pending requests may fail synchronization until
approval; their first activation adopts the saved profile. Future created/joined
memberships also adopt it. `swarm create --name` still sets the **organization**
name, not the Owner's personal name. The old `swarm request --name` and
`swarm profile --name` are rejected with a personal-profile replacement hint.
`swarm profile --address` and `--pivot true|false` configure this member's
network hints and Pivot role, not personal data.

`ipab --swarm work swarm members` lists every member including the Owner, with
name, description, owner/member role, one PIVOT column, and full public key for
`swarm exclude`. JSON is
`{configUrl, cache, local, members: [{publicKey, role, name, description, pivot, localStatus, peerId, updatedAt}]}`
in Config directory order. Config/Member/Profile reads use batches of at most 16
and fail the command on any invalid/unavailable record, after in-flight reads
settle on `--refresh`; the default only reads saved directory declarations.
`pivot` is a declaration boolean, not selection. Bound daemon observations
refine the PIVOT column to `selected`, `cooldown`, `unknown`, `self` or
`candidate`; ordinary members stay `-` with null `localStatus`. Selection means
successfully applied Bootstrap/StaticRelays, not connection success.
Missing/stale observations mean unknown, never offline. `swarm status` always
adds daemon freshness, last Pivot probes/cooldown and separate saved
direct/relay connection observations. Only the daemon samples its authenticated
owned node, during its existing cycle; inspection never makes a live connection
query. Fresh Variables do not make connections or probes fresh. Stopped, crashed
or stale daemon data is labeled and never asserted as current connectivity. See
the exact
[local diagnostics contract](swarm-networking.md#local-pivot-visibility).

All operations selecting an existing Swarm use the global `--swarm URL_OR_ALIAS`
before the command, otherwise the saved `swarm.default`; neither means an error.
Old target positionals on status/update/resume/export/profile are rejected with
a replacement hint. Approval's Request must match the selected Swarm. Object
positionals remain: approve REQUEST_FILE, exclude MEMBER_PUBLIC_KEY, request
CONFIG_URL, and local add/use/remove. `swarm list` remains local-only.

`--swarm CONFIG_URL` and registered aliases select the content endpoint as well
as HEAD. `ipab://Work/path` selects the exact case-sensitive local alias;
`ipab:///path` uses `--swarm` or the saved default. For a cross-device
reference, copy the `reference` field from `ipab --json search`. Ordinary search
text uses local aliases when available, or the full configuration URL otherwise.
To construct a cross-device URI, percent-encode the **entire** configuration
URL, then encode each Name segment separately, keeping `/` between segments. For
example:
`ipab://https%3A%2F%2Fservice.example%2Fv1%2F1111111111111111%2F2222222222222222/notes/Hello%20World`.
Do not paste a bare `https://` after `ipab://` or encode a Name separator as
`%2F`. Unknown aliases can be checked with `ipab swarm list`; for an old Swarm
descriptor CID, ask the Owner for the configuration URL. Direct CID/pin
operations without a selected Swarm remain local and do not require Kubo;
selecting a Swarm enables its read-through block source.

## Resource service

One SQLite-backed Scope Durable Object is the coordination atom. Scope holds the
immutable Owner Ed25519 key; Variables do not repeat their trust root. Scope and
Variable IDs independently use 8 CSPRNG bytes encoded as exactly 16 lowercase
hex characters (64 bits each). IDs are opaque, not names. Scope allocation uses
a global persistent registry to reject collisions across owners; only allocation
uses this coordinator. Variables check collisions within their Scope, including
deleted tombstones. IDs are never reused. Request IDs, nonces and keys retain
their existing longer encodings; they are not resource IDs. Old base64url
resource URLs are deliberately unsupported and require explicit recreation.

| Operation              | Endpoint                            | Authorization                                 |
| ---------------------- | ----------------------------------- | --------------------------------------------- |
| Allocate Scope         | `POST /v1/scopes`, `{owner}`        | Creation API key + Owner proof                |
| Read Scope trust root  | `GET /v1/SCOPE`                     | Public                                        |
| Allocate Variable      | `POST /v1/SCOPE`, `{value}`         | Owner proof                                   |
| Read value             | `GET /v1/SCOPE/VARIABLE`            | Public                                        |
| CAS value              | `PUT /v1/SCOPE/VARIABLE`, `{value}` | Owner or exact-ID certificate + subject proof |
| Freeze writes          | `POST /v1/SCOPE/VARIABLE/freeze`    | Owner proof                                   |
| Delete frozen resource | `DELETE /v1/SCOPE/VARIABLE`         | Owner proof                                   |

The client retries public Scope and Variable **GET** requests only. A transient
connection/stream failure (for example `ETIMEDOUT` or `ECONNRESET`), a read
timeout, or HTTP 502/503/504 allows at most three attempts including the first.
Each attempt has eight seconds for headers **and** body; backoffs of 200 and 500
ms plus up to 50 ms jitter share a 30-second budget per GET. Cancellation also
stops a pending backoff. Parallel member profile reads keep separate budgets;
this is not a timeout for the whole command.

Malformed success data, TLS/authorization failures, missing resources and CAS
conflicts are not transient. A final gateway error still reports its HTTP status
even if the body is not JSON. Check connectivity to the reported Scope service
origin and its availability, not the content peers. The client does not force
IPv4 or change address-family preferences. A signed write is sent once: after a
lost response the result is unknown. Inspect the resource or use the operation's
existing recovery flow; do not generate a new intent or replay its signature.

Successful Variable GET, PUT, allocation and freeze responses return the value
directly as the JSON body, with `ETag: "VALUE_CID"` in the response headers.
Allocation also returns `Location: /v1/SCOPE/VARIABLE`; deletion returns
HTTP 204. Lifecycle is not included in read responses: frozen values remain
readable, but writes fail with HTTP 423; deleted resources return HTTP 410. JSON
fields named `value`, `cid` or `status` inside application data are not
unwrapped. The client verifies ETag against the canonical value CID and retains
`{value,cid}` internally for CAS. `If-Match: "VALUE_CID"` is the only write
precondition. The server computes canonical CIDv1 / DAG-CBOR / SHA-256 itself;
A→B→A permits a writer holding old A to write C. There is no history revision.

New records also expose `x-ipab-update`, base64url-encoded JSON:
`{v:1,scopeId,variableId,cid,subject,updatedAt}`. The service records the
authenticated Ed25519 `subject` and its own UTC ISO timestamp atomically with
each successful allocation or CAS write, including same-CID writes. Conflicts,
rejected proofs and failed transactions do not refresh this information;
idempotent retries replay the original result, and freezing preserves it. The
SDK verifies the resource/value binding and returns optional `update` alongside
`value,cid`. Raw response bodies, content ETags, signing tuples, certificates
and ABA semantics are unchanged. Browsers can read this header through CORS. Old
clients may ignore it; new clients accept its absence from old services/records
and report the last writer/time as unknown. Deployment does not backfill
history: only subsequent successful writes establish provenance.

This is an HTTPS service assertion, not an independently signed offline receipt
or hardware identity. A copied device key identifies the same authenticated
subject. `swarm status` displays this public key, service time and the matching
public Profile name/PeerID without fetching State. Profile names are mutable
labels, not authenticated hardware names. Acquisition failures include the
requested block CID and the HEAD publication/value CID actually used, plus a
last-writer hint when available. Ask the corresponding device/key holder to come
online, or find another content copy. The last writer is neither proof of
current possession nor evidence that no other copies exist; bringing it online
does not guarantee recovery. Cached inspection metadata retains its displayed
cache freshness and is not evidence that the remote HEAD is still unchanged.

State-changing proofs use `Ed25519 SIGNATURE`, `x-ipab-subject`,
`x-ipab-timestamp`, `x-ipab-nonce`, `idempotency-key` and optionally
`x-ipab-certificate` (base64url JSON). Shared signing messages bind protocol,
service origin, Scope, Variable, HTTP method, exact path, body hash, CAS,
idempotency key, timestamp, nonce and subject. Timestamps allow ±60 seconds;
successful mutation transactions retain nonces for 130 seconds. Reusing a proof
is rejected, even for an idempotent operation. A network retry must use a fresh
nonce/proof and the same operation key/body/CAS.

The Owner certificate body is
`{v:1,service,scopeId,subject,write:[EXACT_VARIABLE_IDS]}` with an Owner
signature. It has no expiry, renewal, read permission, wildcard or management
capability. The subject must sign every mutation: an encrypted certificate is
not a bearer token. The member certificate grants current HEAD and only that
member's profile. Old permissions become useless when their exact HEAD/profile
IDs retire; there is no generic certificate revocation or membership-generation
service.

Lifecycle is irreversible: writable → frozen/readable → deleted. Freeze and CAS
linearize in the same Scope transaction. Frozen values cannot be changed even by
Owner; deletion requires freeze and leaves a tombstone. PUT cannot create a
missing/deleted resource; retired IDs are not reallocated.

JSON values permit null, boolean, strings, finite numbers and plain JSON
objects/arrays. Integers must be safe; unpaired Unicode surrogates, undefined,
binary, CID objects, cycles and non-plain objects are rejected. Limits are
inclusive 64 KiB in both canonical DAG-CBOR and compact UTF-8 JSON, depth 32,
8192 traversed entries, 128 KiB wire body, 16 KiB headers, 8 KiB certificate and
32 exact certificate IDs. Each Scope/Owner has a lifetime allocation limit of
4096 Variables/Scopes. Allocation/lifecycle retry results remain durable (at
most 12288 per Scope); ordinary PUT retries expire 600 seconds after the first
commit without renewal, with at most 4096 live records per Scope. Live records
are never evicted. Resuming an ambiguous organization publication also checks
its exact value CID before retrying CAS, so an expired retry cannot silently
allocate a replacement or overwrite later configuration.

## Configuration, publication and crypto

Each member uses a single **account Ed25519 key** for three purposes:
control-layer & Request signing, managed Kubo node identity (`Identity.PrivKey`
written in libp2p Ed25519 protobuf format, with `PeerID` deterministically
derived from `publicKey`), and X25519 key agreement for Approval encryption via
birational Edwards-to-Montgomery conversion (`@noble/curves/ed25519.js`).

Config v3 contains immutable Scope/Owner binding, name/description, current HEAD
ID, epoch, bootstrap addresses and a flattened public directory
`members:[{publicKey,role,profileId,approvalId}]` (`peerId` is omitted on wire
and deterministically derived from `publicKey`; `role` is `"ordinary" | "pivot"`
anchored by Owner). Owner does not need an approval envelope
(`approvalId: null`, no empty Variable allocated). Each non-Owner member's
Approval Variable stores only a 2-field dual-ECDH authenticated Approval v2
envelope `{v:2,ciphertext}` where `ciphertext` is
`base64url(ephemeral_32B || iv_12B || tag_16B || aes_gcm_ciphertext)`, with
`IKM = ECDH(ephemeral_priv, member_x25519_pub) || ECDH(owner_x25519_priv, member_x25519_pub)`,
`salt = ephemeral_pub_32B`, and implicit binding
`["IPAB-APPROVAL/2", configUrl, owner, member, role, profileId, headId, epoch]`
used as HKDF `info` and AES-256-GCM `AAD`. Certificate write grants follow
`role`: `pivot` receives `[headId, profileId]` (can write HEAD directly and
issue short-lived `ScopeWriteReceipt` tokens), whereas `ordinary` receives only
`[profileId]` (server cryptographically rejects direct HEAD writes; updating
HEAD requires a Pivot/Owner-signed `ScopeWriteReceipt` via
`x-ipab-write-receipt`). Approval Variables are publicly readable over HTTPS
before private-network activation and writable only by Owner (member
certificates do not grant its ID).

Membership Request v2 is a 7-field offline-signed JSON document
`{v:2,requestedAt,configUrl,owner,member,role,signature}` (max 16 KiB, default
`role: "ordinary"`, `--pivot` for `"pivot"`). Generating a Request does not
initialize a Kubo repo, generate a separate X25519 key, or embed a display name
(Owner initializes the member's Profile with `name: ""`, and the member syncs
personal profile data on activation). Legacy Request v1 is rejected during
approval with migration guidance to regenerate via `swarm request`.

Public Profile remains `{name,description,addresses,updatedAt}` (plus optional
`pivot` / `publicationPin` / `publicationPins`) with only that member's Profile
ID granted to them. Reading other members' Profiles and verifying address
PeerIDs (`swarm members`, `swarm status`, daemon Pivot discovery and `doctor`)
requires **0 reads** of any Approval Variable (`Config → Profiles` directly).
Only the member itself (on first join or when `epoch` / `headId` / `profileId` /
`approvalId` changes) reads its own Approval Variable; Owner creates and retires
Approval Variables during approval and epoch rotation (and requires 0 reads of
old Approval Variables on Config v3 rotation because X25519 keys and PeerIDs are
derived from `publicKey`). Legacy `{name,addresses,updatedAt}` remains readable
with an empty description; unrelated or malformed fields are rejected. An
organization has at most 256 members including Owner; each profile has at most
16 addresses. A normal N-member Swarm has `2N + 1` live Variables: 1 Config, 1
HEAD, N Profiles and N - 1 Approvals. Profile reads run in batches of at most 16
and await in-flight batch completion on failure.

Using real certificates and encrypted approval envelopes, 256 inline members
require about 398 KiB compact JSON (a short service URL, empty description and
no bootstrap). Flattening `{publicKey,profileId,approvalId}` into Config v3 fits
well under 64 KiB compact JSON and DAG-CBOR even at 256 members with maximum
Unicode organization text (256 Chinese characters name, 2048 Chinese characters
description) and 64 bootstrap addresses; individual Approval v2 Variables are
about 0.7 KiB. Tests enforce both 64 KiB encodings at that 256-member maximum.
The limit is not raised.

New Swarms use Config v3 + Approval v2 + Request v2. Existing Config v2
(`{publicKey,memberId}` directory + Member Variables) and inline Config v1
remain readable (including legacy v1 Approval envelopes with stored X25519
credentials); an Owner approval or member-removal publication upgrades them to
Config v3 + Approval v2 using journaled allocation without changing `configUrl`
or (for approval) `headId`. Note that upgrading a legacy v1/v2 Swarm with random
Kubo PeerIDs to Config v3 transitions PeerID bindings to account-derived
`peerId(publicKey)`. New Approval/epoch Variables are created before publishing
Config v3, so readers do not combine a new approval with an old Config
generation. Interrupted allocation reuses the same saved payload and operation
key. Removed/replaced Approval Variables (and migrated legacy Member Variables)
are frozen/deleted after the new configuration and network are confirmed. The
existing 4096-Variable lifetime allocation limit still applies:
generation-specific records consume it even after deletion, especially with
large membership rotations.

HEAD value is `{root:HEAD_CID}`: for newly created **v7** Swarms, `HEAD_CID`
points directly to the UnixFS directory root (`dag-pb`, codec `0x70`) with no
outer DAG-CBOR publication wrapper. That root directory is a valid Content
Bundle containing `v:7`, canonical `configUrl`, `templatePath`, `registryPath`,
and `skillPath` (no `names` map); all Names live directly as UnixFS paths under
the root. Reading, writing, and deleting v7 paths operate in $O(\text{depth})$
without fetching sibling subtrees, pruning empty parent directories on delete;
local Store uses direct non-recursive retention for new path directory blocks
and recursive retention for target content, and Kubo imports a shallow CAR with
`pin-roots=false` followed by `pin/add?recursive=false` (path directories) and
`pin/add?recursive=true` (target roots). On `pivot: true` nodes, `ipab daemon`
recursively fetches/pins the full v7 `HEAD` tree, maintains an incremental
CID-diff SQLite search index, and exposes `GET /v1/search` alongside
`POST /v1/receipt` on the unified Kubo P2P stream `/x/ipab-pivot/1.0.0`; v7
`ipab search` queries the local index on an active Pivot or fails over across
declared Pivot peers via temporary `p2p/forward` streams, failing explicitly if
no Pivot search service is available. Existing **v2–v6** Swarms (`dag-cbor`
HEADs, codec `0x71`) keep their `{v:1,state:STATE_CID}` publication format and
local projection search, and are never implicitly migrated.

For legacy v2–v6 HEADs, `{root:PUBLICATION_CID}` points to
`{v:1,state:STATE_CID}` without a previous-publication link. A normal Name,
template or registry mutation reads the current State and CAS-updates HEAD,
without fetching superseded publications. Legacy publications with `previous`
remain readable; explicit legacy-root retention and frozen recovery still follow
their original DAG links. New State is an ordinary UnixFS Content Bundle with an
exact-type JSON entry containing `v:6`, canonical stable Config Variable
`configUrl`, current-Swarm `templatePath`, `registryPath` and `skillPath`
prefixes, and `names` mapping flat paths to canonical CID strings. Configuration
and Names are one immutable snapshot; an ordinary Name `ipab` never overrides
root configuration. New Swarms seed root configuration and all four default
template Bundles in their first HEAD; persistent creation recovery reuses the
exact saved seed CAR, even after CLI resources change. New creation first
allocates a typed `ipab-config-reservation` Variable, not a Config or a
provisional HEAD. Its server-assigned opaque ID fixes configUrl; the journal
persists that ID/value CID, then the complete final seed CAR/root before HEAD
allocation. The first HEAD already points to the correctly addressed seed. Only
after dependent records exist does exact reservation-CID CAS publish the
complete Config. Reservation reads explicitly report initialization; failed or
interrupted creation never reports success. Recovery recognizes a committed
final Config after acknowledgement loss and never overwrites unrelated values.
Old journals retain their exact seed and original allocation order. This uses
the existing generic Variable API. Normal writes and HEAD/key/epoch rotation
preserve configUrl; contextual State reads and writes reject a cross-Swarm URL.
Both exact v5 Bundle types remain readable/writable without adding configUrl or
changing their type identity. Registry Names `${registryPath}/${exactTypeCid}`
directly identify App Bundle CIDs; Open passes only the content CID, without
per-association argv. Existing inline State v2 and linked DAG-CBOR State v3/v4
remain readable for content and history, keeping their typed `ipab` Meta
configuration and old write format. Nonempty old shared registrations remain
inert recovery data and explicitly block registry operations; ordinary
publication preserves that index without making it authoritative.
Missing/invalid Meta blocks only dependent operations; upgrades never overwrite
existing Swarms. See the exact type and safe migration in
[Swarm Meta](swarm-meta.md). State has no organization metadata, profiles or
node addresses. Registry changes share the same Names HEAD CAS and
operation-scoped content retention as Names. New HEADs do not retain superseded
State snapshots; member removal preserves registered App/source dependencies
from the final snapshot (and any history linked by a legacy frozen root).
Artifact Bundles retain their exact Bundle type and optional previous Artifact
link. This is a first semantic split, not a sharded/lazy index: the current
reader still loads the complete Names map and caches the hydrated snapshot. JSON
CID references require explicit retention/provision: seed and frozen recovery
CARs include the complete reachable content/Artifact-history/source closure;
normal v5/v6 publication only includes the new State and this operation's
content/dependencies, without fetching unrelated Name targets, while preserving
ordinary current-payload pin semantics and explicitly retaining the new target.
The same scope applies after a HEAD CAS retry. Legacy v2/v3/v4 native DAG links
keep their recursive behavior without implicit migration. Existing Store owners
and Kubo pins are not automatically released, and no GC runs during publication.
Removing the publication-history link does not release those independent
protections. Legacy publication history and CAR memory budgets remain enforced.

Verified State also feeds a versioned, account/configuration-URL-scoped SQLite
query projection for Names. Registry reads derive only from Names and Meta in
one verified snapshot; no old registration projection is authoritative. Its
checkpoint binds the actual State CID and selected HEAD/membership provenance;
unchanged State reuses mapping rows, while changed State replaces mappings and
checkpoint atomically. Reads retain existing cache freshness and verification
rules, and publication writes still read fresh shared State with HEAD CAS. See
[the local query implementation](mvp-implementation.md#swarm-registry-and-header-cache).

The raw-value/ETag HTTP format requires a coordinated client/Worker upgrade; the
CLI rejects old envelope responses or missing/mismatched ETags, rather than
silently accepting a different wire contract. No Worker deployment occurs
automatically.

Request has independent account and node possession signatures. Kubo's new
Ed25519 node identity signs its account-bound Request; the account signs the
Request and node proof. X25519 encryption uses an ephemeral key, HKDF-SHA-256
with a random 32-byte salt, and AES-256-GCM with a random 12-byte IV. AAD, HKDF
info and Owner signature bind the exact configuration URL, Scope, Owner, member,
encryption key, Request ID, PeerID, profile ID, HEAD ID and epoch. The encrypted
plaintext contains only the certificate and Swarm PSK.

Normal operation uses saved HEAD/package information without fetching
configuration every time. HEAD lookup has the existing bounded local cache; HEAD
read failure or write rejection refreshes configuration at most once. Ordinary
content CAS conflict is handled separately, not mistaken for revoked
authorization. Signature, decryption, networking and identity errors remain
distinct. Frozen old HEAD is readable until deleted, permitting old snapshots.

A normal shared-name `get` (including `--raw`) or `search` can use a verified,
unexpired HEAD from an earlier CLI process. It checks the protected local
account and membership, known epoch and any pending Owner transition. With all
requested blocks in the local Store, it neither reads remote profiles nor starts
or waits for Kubo. This is a cached read, not proof of current remote
membership. `--refresh`, expired HEADs and exact Names absent from a cached HEAD
still refresh. Search returns matches from its selected snapshot.

On the first missing block, `get` rechecks live membership and the cached
epoch/HEAD identity before attaching the approved private source; an epoch
switch requires a new `--refresh` resolution. Corrupt local blocks do not cause
a network fallback. Explicit local node diagnostics, publication and its
provide/pin-before-HEAD semantics are unchanged.

## Member removal and interruption

```sh
ipab --swarm work swarm exclude MEMBER_PUBLIC_KEY --yes
ipab --swarm work swarm resume
```

The persistent Owner-only operation records the old configuration, final frozen
HEAD, new HEAD/key/epoch, package generation and publication progress. It first
atomically freezes old HEAD, downloads and retains its final committed
publication while still on the old private network, then creates new HEAD with
the same final value. Capture includes every State in publication history and
the weak JSON string references in Artifact `value`/`previous` and App
`source.cid`, not merely DAG-CBOR/PB links. It downloads/retains the full
closure on the old network, records its exact roots, and provides/pins those
same roots after switching networks. It rotates PSK and remaining packages,
freezes/deletes the leaving profile, CAS-publishes configuration at the
unchanged URL, switches the managed Owner node, provides the captured final DAG
to the new network, deletes old HEAD and retires replaced Member records.
Interrupted operations visibly require `swarm resume`; no step unfreezes old
HEAD. Do not abandon a failed transition by creating another organization or
editing progress files. Successful pre-freeze writes are included regardless of
content creation time.

Approval history only warns about repeated Requests. An exact
completed-operation retry returns its prior result with a warning, without
granting new authority. `swarm approve FILE --yes --again` is an explicit new
approval, distinct from resuming a previously unconfirmed operation; a
previously removed identity may be approved again. History is not a reliable
revocation boundary. Members who lose account or local Request keys must create
a new identity/Request and have Owner remove the old identity. Lost Owner/Swarm
keys have no system recovery, second Owner or recovery key: make secure backups.

## Managed node boundary

Kubo **^0.43.2** is the maintained compatible stable range. Doctor selects the
latest verified compatible platform release; ordinary lazy installs make the
same verified selection only when installation is needed, without querying
latest releases or upgrading an existing installation merely to choose a target.
Installation retrieves the official version-specific release asset and SHA-256
digest over HTTPS, bounds the download, verifies the archive before extraction,
validates layout/version and protects/verifies the installed executable.
Windows, macOS and Linux x64/arm64 assets are supported when published by that
exact release. One protected binary installation is shared across this state
directory's Swarms; each Scope gets a different protected repo, node identity,
PSK, daemon log and API/Gateway/TCP ports. Repo identity uses the full
service-origin + Scope ID, preventing cross- service ID collisions. API/Gateway
bind loopback; admin RPC also requires a separate protected random Bearer
secret, never published in configuration or approval packages. The server
profile's private-address dial filters are cleared. Public bootstrap, mDNS,
AutoConf, AutoTLS, NAT port mapping and delegated HTTP routing/publishing are
off; `LIBP2P_FORCE_PNET=1` prevents accidental public networking. Kubo's private
peer/content routing is enabled: pivots use `dhtserver`, ordinary nodes
`dhtclient`, with dual WAN/LAN routing to accommodate public and private IPs.
All DHT transport still requires this Swarm's PSK. Hole punching and relay
clients are enabled; only pivots enable the circuit-v2 relay service.

Kubo only activates the hop service when libp2p classifies the host public.
Because private swarms disable public AutoNAT, IPAB deliberately sets
`Internal.Libp2pForceReachability=public` on self-declared pivots to activate
it, and `private` on ordinary clients to obtain reservations. This is a declared
role, **not** a claim that a private/loopback address is Internet reachable.

CLI starts an owned daemon only on demand, verifies readiness and PeerID and
leaves it running after CLI exits. Device restart needs no login service: next
use restores the same repo/PeerID and starts it again. Epoch switching stops
only the verified managed node before replacing its PSK and connections. Store
remains local; `withLocalSource()` supplies an isolated verified read-through
block source. Publication explicitly imports/pins CAR roots into the selected
node before CAS. No Store RPC backend or shared-daemon management is restored.

On activation IPAB replaces all-member `Peering.Peers` with Pivot-only peering
on backbone nodes (ordinary nodes retain an empty list), and replaces Bootstrap
and RelayClient.StaticRelays with other approved members whose Profile Variable
explicitly declares `pivot:true`. Address PeerIDs are validated against the
approved roster; legacy organization bootstrap hints cannot opt a member into
relay service. No reservation addresses are published to Variables. Startup
options (relay service/client, DHT, bootstrap candidates) are not assumed to hot
reload: changes stop only the authenticated, PeerID-verified local node and
restart the same protected repo. Unchanged polls do not restart it. Epoch
rotation still replaces the PSK; local candidate removal is not revocation.

Run `ipab daemon` explicitly in the foreground to manage all registered Swarms
independently, or `ipab daemon --swarm work` for one. It manages existing local
nodes only, ignoring the saved default when no `--swarm` is supplied. One safe
state-dir lock prevents duplicate managers. Actual Swarm network activation
automatically starts this manager in the background for all registered Swarms,
serialized across concurrent launches and verified through an authenticated
loopback readiness endpoint before the parent proceeds. Launch errors fail the
command explicitly; diagnostics go to `swarm-daemon/daemon.log` in the state
directory. The manager continues after the invoking command exits. No OS service
or login startup is installed, so a reboot requires the next network operation
before this device is online again. Help/version, doctor, local-only commands
and status/members inspections never start it. The explicit foreground command
is an alternative only when no background manager owns the lock. An existing
`--swarm` foreground manager is not silently treated as an all-Swarm manager:
on-demand startup asks you to stop it first rather than changing its scope.
Ctrl-C/TERM cancels/drains foreground work and releases locks, leaving Kubo up.

Every 30–45 seconds the daemon dials candidates to verify connectivity
(disconnected alone is not failure), counting PeerIDs rather than addresses.
Failed dials trigger profile rediscovery; three unchanged-address failures
remove that local Bootstrap/relay candidate for an exponentially increasing,
jittered 1–15 minute cooldown. Jittered delays are rounded up to whole
milliseconds so cooldown observations remain valid when persisted. Changed
addresses reset failure state, and unchanged addresses become retryable after
cooldown. Profiles refresh at most every two minutes with healthy peers and
every tick when no pivot is healthy. Variables failures retain last-known
candidates only for still-approved members and emit explicit stderr errors.
Membership/epoch checks precede rediscovery; removal is never repaired by
trusting a stale profile. The daemon never edits another member's Variables.

Node readiness does not await peer dials. Kubo maintains connections and
reconnects in the background with backoff. On a Store miss the CLI checks Kubo's
local block cache offline; a hit never triggers a supplemental dial. After a
confirmed miss, Bitswap gets the first chance. At most once per content source
the CLI may supplement a slow read with one bounded connect per **disconnected**
approved pivot, grouping all its addresses. A connected non-provider does not
exclude other candidates. Unfinished supplemental RPCs are cancelled when the
read ends. Failed reads report a peer count; `IPAB_SWARM_DIAL_DEBUG=1` opts into
address-level stderr diagnostics. Ordinary publications also require a durable
Pivot pin confirmation; see below.

### Pivot backbone and persistent pins

Pivot is the single backbone role: connectivity/routing and durable Pin service
are inseparable. There is no separate Store/S role. Declare an approved device
with `ipab --swarm work swarm profile --pivot true`; `--pivot false` withdraws
that Swarm's role without unpinning saved data. `swarm members --refresh` shows
the public `pivot` declaration, not a liveness or replica-health guarantee.
Doctor warns when no approved member declares Pivot; failed directory checks are
`not-checked`, not evidence of an empty directory.

An explicit `swarm.pivot` / `IPAB_SWARM_PIVOT` setting overrides the device's
per-Swarm declarations on activation. Without an explicit override, each
Profile's role is preserved. Restart an existing daemon after changing
device-wide configuration. Operators provide continuous uptime, disk capacity
and Tailscale connectivity themselves; IPAB installs no OS startup service and
does not install, authenticate or configure Tailscale.

Pivots peer with all other currently usable approved Pivots. Ordinary nodes
bootstrap through reachable Pivots but do not become an all-member mesh and need
not join Tailscale. Advertised IPv4 snapshots include Tailscale interfaces when
present. Backbone traffic is normal private IPFS over directly reachable
addresses (Tailscale may carry that connection), not an assumption that limited
circuit-v2 Bitswap will work. Replication, not transitive relay connectivity,
makes publisher D -> Pivot C -> Pivot B -> reader A survive D going offline.

Ordinary member approval (`swarm approve`) grants write access **only** to that
member's own Profile Variable, not to `HEAD`. Owner explicitly grants a Pivot
HEAD receipt-signing authority via `swarm approve REQUEST_FILE --pivot --yes` or
`swarm pivot grant MEMBER_PUBLIC_KEY --yes` (which records `pivotAuthority:true`
on the Member record so `swarm exclude` rotation preserves it). Revoking Pivot
HEAD authority requires `swarm exclude` (epoch/HEAD rotation) because exact-ID
certificates are stateless with no expiry.

Receipt requests (`POST /v1/receipt`) and v7 search queries (`GET /v1/search`)
share the Swarm's single private PSK-protected libp2p service
(`/x/ipab-pivot/1.0.0`, using Kubo `Experimental.Libp2pStreamMounting`
`p2p/listen` and temporary `p2p/forward`), never exposing a public HTTP port or
Kubo admin API. After providing its candidate through its own managed Kubo, the
publishing member signs a `PivotReceiptRequest` (binding service, scope, HEAD,
epoch, candidate root, `ifCid`, `idempotencyKey`, member key, timestamp, nonce,
and PeerID-validated addresses) and sends it to an authorized Pivot. An
authorized publishing Pivot processes the same signed request locally before
trying remote Pivots; ordinary members still require a remote authorized Pivot.
The Pivot verifies its own HEAD certificate, current membership, and member
signature; for v7 UnixFS roots (`dag-pb`), it validates the Swarm Root Bundle
for `configUrl` and recursively pins the full root tree in its managed Kubo,
while for legacy `dag-cbor` publications it also verifies `writer === member`
and pins the full publication closure; it then rechecks membership and signs a
standard `ScopeWriteReceipt` for `PUT /v1/{scopeId}/{headId}` using the Pivot's
key and Owner-issued HEAD certificate.

The publishing client then submits that exact `ScopeWriteReceipt` directly to
the Variables service (`ScopeClient.writeWithReceipt`). The Variables service
stays completely generic with its existing 2-layer verification
(`Owner -> Pivot certificate -> Pivot Ed25519 ScopeProof`); it does not parse
Swarm membership or Member identities. `lastWriter` on HEAD records the signing
Pivot's public key, while the publication DAG-CBOR's `writer` field records the
authenticated submitting member. Legacy Profile
`publicationPin`/`publicationPins` fields remain tolerated when reading older
profiles, and Pivot daemons continue syncing the current HEAD closure in the
background so other Pivots catch up.

The closure includes publication/State structure, every current Name target,
Artifact value/previous versions, App source, legacy registrations and any
existing publication history links, within the existing dependency/history and
DAG budgets. JSON CID references are explicitly discovered, not mistaken for
native DAG links. Unpublished private device files are never scanned or copied.

Normal Name/template/Registry publication requires **one authorized Pivot** to
return a valid `ScopeWriteReceipt` before the client submits HEAD CAS. A
publishing Owner/Pivot or Owner-authorized member Pivot can issue this receipt
locally, regardless of the number of ordinary members or offline authorized
Pivots. Local issuance uses the same membership/signature verification, root
validation, recursive durable pin, post-pin authorization recheck and signed
HEAD CAS as remote issuance; it is not a direct unsigned write or a permission
upgrade. Merely declaring `pivot:true` does not grant HEAD signing authority.
The former independent-Pivot requirement ensured a second device held the
candidate before publication, but unnecessarily blocked a single online Pivot. A
local receipt confirms storage on that Pivot only, **not an independent
replica**; other Pivots catch up through the existing background HEAD sync.
Publishing does not wait for offline Pivots. A 90-second timeout, failed pin
without another successful Pivot, or mismatched receipt does not advance HEAD;
CAS contention recomputes and requests a fresh receipt. Same-device, same-Swarm
publications serialize. The single-member Owner/Pivot case also uses this
verified receipt path rather than the former direct-write exception.

Initial creation has no independent existing member; Owner rotation retains its
frozen-State recovery protocol. Neither is a new independent-replica promise. A
Swarm with no Pivots cannot publish ordinary updates: doctor warns and the
publisher fails without changing HEAD, never silently downgrading to local-only
storage. Existing pins, uncommitted candidates and old published closures are
not automatically unpinned or garbage-collected; plan for accumulating storage.
A receipt trusts the approved Pivot operator and disk, not a proof against
malicious acknowledgments, later disk loss or simultaneous replica failure.

`swarm.listen` (default `lan`) selects the swarm listener binding. `lan` binds
`0.0.0.0` so other devices dial this node. `loopback` binds `127.0.0.1` and
advertises only that address, for nodes reached exclusively on this machine; set
it with `ipab config set swarm.listen loopback` or `IPAB_SWARM_LISTEN`. Windows
Firewall creates an inbound rule per program that listens off-loopback (allow
when the prompt is accepted, block when declined), so each new managed binary
path would otherwise prompt again and cannot run unattended. A loopback listener
creates no rule at all, which is why automated same-host tests use it. A repo
keeps the binding it was created with; changing the mode for an existing repo
fails instead of silently rebinding it. API/Gateway always bind loopback
regardless of this setting.

### Stock Kubo relay boundary

Circuit-v2 reservations and relayed control connections do not imply content
availability. Kubo 0.43.2 / Boxo Bitswap does not opt its outgoing streams into
libp2p limited relay connections. A direct connection or successful DCUtR
upgrade is needed for reliable content transfer; pure-relay Bitswap is not a
supported guarantee. Relay resource limits are retained, not zeroed or inflated
to conceal this restriction. Same-host isolated tests exercise real private DHT
and direct content discovery plus the limited-circuit boundary; they do not
prove cross-NAT traversal. Deploy reachable pivots, permit their TCP listener,
and verify actual device-to-device content transfer on your network.

libp2p AutoRelay additionally suppresses non-public relay addresses when
building automatic circuit advertisements. A LAN/VPN/loopback pivot may accept
reservations and explicit circuit dials without clients advertising that path.
Publicly addressable pivots avoid that address-filter limitation, but still do
not remove the limited Bitswap-stream restriction. IPAB does not invent a public
address or write reservation addresses to Variables to conceal it. Bootstrap
supplies every candidate address; StaticRelays carries one entry per PeerID to
avoid libp2p counting duplicate-address entries as extra candidates. On cold
start/restart IPAB clears only Kubo 0.43.2's `/local/temp_bootstrap_peers`
fallback key through the offline diagnostic CLI, so saved stale/public backup
bootstrap peers cannot override the approved set. Identity, blockstore and other
datastore keys are preserved.

IPAB does not provision a public relay or content host. Public metadata privacy
is accepted. PSK is not a PeerID allowlist and private networking is **not
content encryption**. Rotation accepts temporary write interruption, offline
clients' switch windows and stale old-network uploads of uncommitted content.
Old blocks and caches are not erased, and old-key holders can still exchange old
data among themselves. Only switched managed nodes stop their old connections.
