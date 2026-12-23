# `@ipab/gateway` (Private Workspace Package)

Private mutual-TLS (TLS 1.3 mTLS) Gateway server, remote client transport, and
identity management library for IPAB L1 hosts.

## Delivery Model

- `@ipab/gateway` is `"private": true` and is **never** published to npm as a
  standalone package.
- Its compiled output is embedded into `@ipab/host` (`#gateway`) and `@ipab/cli`
  (`#gateway-client`, `#gateway-identity`) at build time via
  `scripts/lib/embed-gateway.mjs`.
- Gateway never imports `@ipab/kernel` or `@ipab/kernel-client`; all L0
  membership snapshots enter strictly through the narrow `MembershipSource`
  boundary provided by `@ipab/host`.

## Security Invariants

- **Key-purpose isolation**: Offline Ed25519 Directory signing key `N` is
  distinct from L0 cold root `R`, and TLS leaf certificates use dedicated
  **P-256 (`prime256v1`)** keys only (Ed25519 TLS leaf certificates are
  rejected).
- **Default off**: `gateway.enabled` defaults to `false`; enabling Gateway
  requires explicit configuration and binds HTTPS TLS 1.3 mTLS only.
- **Live L0 membership & revocation**: Peer membership is evaluated from L0
  `Authority` roster snapshots; shrinking membership immediately terminates
  revoked sockets and SSE streams.
- **Zero local fallback**: `--remote NAME` targets fail closed on
  remote/transport errors and never fall back to local IPC.
- **No blind retry on unknown-outcome commits**: `POST /v1/content/commit` is
  never retried when transport outcome is ambiguous.
