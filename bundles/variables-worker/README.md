# @ipab/variables-worker

Private Cloudflare Scope / Variable service. One immutable-Owner Scope Durable
Object atomically coordinates independent opaque Variables, content CID CAS
(including ABA), nonces, idempotency and irreversible writable→frozen→deleted
lifecycle. Live values are public; only writes and Owner management
authenticate. The old Pointer v2 routes and revision semantics are unsupported.

The current source returns raw Variable values with a content-CID `ETag`, not
`{value,cid,status}`. Allocation identifies the new resource through `Location`;
delete returns HTTP 204. Frozen values remain readable, while writes fail
with 423. CAS still uses `If-Match`. Upgrade clients and the Worker together; no
deployment is automatic. SDK callers retain `{value,cid}` internally. The
operator's delete result is `{deleted:[id]}`.

The optional `x-ipab-update` response header records
`{v:1,scopeId,variableId,cid,subject,updatedAt}` as base64url JSON. Successful
allocation/CAS commits the authenticated writer and service UTC timestamp in the
same transaction as the value; conflicts do not update it, retries replay it,
and freeze preserves it. The SDK exposes optional `update` without changing raw
values or ETags. Existing clients can ignore the header; legacy records remain
unknown until their next successful write. No deployment or historical backfill
is automatic. This HTTPS service assertion identifies a key holder, not hardware
or a guaranteed available content replica.

See [the implemented protocol and device journey](../../docs/onboarding.md) for
schemas, signing tuples, limits, certificates, Kubo onboarding and removal.

Scope and Variable IDs are independent 64-bit random values encoded as 16
lowercase hex characters. Scope allocation checks a global persistent registry;
Variable allocation checks the Scope's live entries and deleted tombstones.
Resource IDs are never reused. Old base64url resource URLs are unsupported;
request IDs, nonces and signing keys are unchanged.

## Local operator

Variable results contain the verified `value` and `cid`; allocation also returns
`id`. Successful deletion uses HTTP 204; the operator prints `{"deleted":[id]}`.
Frozen resources remain publicly readable, but reject writes; deleted resources
return HTTP 410.

Use the workspace's exact Node/pnpm. Configure `POINTER_SERVICE` and the
`POINTER_API_KEY_SHA256` secret in ignored `.dev.vars` for local development.
Production deployment is always explicit. Logs/traces are enabled without
logging credentials, keys, certificates or request bodies.

The package is `@ipab/variables-worker`, with default Worker name
`ipab-variables`. Supply the deployment's custom domain and canonical
`POINTER_SERVICE` origin explicitly; the configuration intentionally contains no
personal production hostname. The existing `POINTER_SERVICE`,
`POINTER_API_KEY_SHA256` and `pointers.service` names remain unchanged protocol
and CLI interfaces. Renaming the package does not migrate deployed Durable
Objects or existing Swarm URLs and credentials to another origin.

```powershell
pnpm cli api-key
pnpm cli keygen --out .keys\owner.json
pnpm dev
```

`api-key` prints a new raw key once and its SHA-256 digest. Do not run it in a
recorded terminal or store the first line in logs. Only Scope allocation uses
the origin-bound API key. A protected operator JSON config may contain
`pointers.service` and `pointers.apiKey`, selected with `--config-file`;
`--api-key-file` selects a protected raw-key file instead. No plaintext
command-line API-key parameter exists.

```powershell
pnpm cli create-scope --key .keys\owner.json --config-file .keys\service.json --idempotency-key SAVED_OPERATION_KEY
pnpm cli create --key .keys\owner.json --service https://service.example --scope SCOPE_ID --value '{"hello":"world"}'
pnpm cli read --service https://service.example --scope SCOPE_ID --id VARIABLE_ID
pnpm cli write --key .keys\owner.json --service https://service.example --scope SCOPE_ID --id VARIABLE_ID --value '{"hello":"again"}' --if-cid CONTENT_CID
pnpm cli freeze --key .keys\owner.json --service https://service.example --scope SCOPE_ID --id VARIABLE_ID
pnpm cli delete --key .keys\owner.json --service https://service.example --scope SCOPE_ID --id VARIABLE_ID
```

`certify --issuer OWNER_FILE --subject PUBLIC_KEY --scope SCOPE_ID --write HEAD_ID,PROFILE_ID --out CERTIFICATE_FILE`
issues a nonexpiring exact-ID write certificate. It is not a member keystore or
bearer token; members must prove subject-key possession. IPAB's ordinary file
Request flow packages certificates securely without requiring members to use
this operator.

Regenerate bindings after config changes:

```powershell
pnpm exec wrangler types worker-configuration.d.ts --include-runtime false --strict-vars false
pnpm typecheck
pnpm test-ci
```

Wrangler migration history retains old classes, not old HTTP routes. The new
Scope classes use SQLite-backed storage and RPC. Unit/mock tests use a
transactional DO port; `test\mvp.test.ts` additionally runs isolated, checksum-
installed real Kubo nodes, uncached two-way transfers, multiple private networks
and interrupted removal recovery. It never controls a shared daemon.
