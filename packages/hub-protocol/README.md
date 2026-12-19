# `@ipab/hub-protocol`

Shared wire protocol, Ed25519 signing/verification helpers, nonce replay cache,
DAG-CBOR / CARv1 utilities, and path-level UnixFS tree mutations shared between
`@ipab/hub` and `@ipab/cli`.

## Exports

- `@ipab/hub-protocol`: Protocol constants, types (`Identity`, `HubAuthority`,
  `HubMembership`, `HubSnapshot`, `HubHead`, `HubFsMutationOp`,
  `HubPathConflict`, `HubInfoResponse`, etc.), `HubError`, `NonceReplayCache`,
  HTTP request and attestation signing/verification, DAG-CBOR/CAR codecs, URL
  normalization, and permission parsing.
- `@ipab/hub-protocol/unixfs`: `normalizeSwarmFsPath`, `decodeUnixfsDirectory`,
  `encodeUnixfsDirectory`, `resolveUnixfsPath`, `listUnixfsDirectory`,
  `listUnixfsDirectoryLinks`, `walkUnixfsTree` (bounded recursive traversal;
  optional `skipDotEntries` skips dot-prefixed entries at every depth before
  reading child blocks or descending, defaulting to `false`),
  `applyUnixfsMutations`, and `createJsonBundle`.
