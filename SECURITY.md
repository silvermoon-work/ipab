# Security Policy

## Supported Versions

Security updates are provided for the current release line:

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Trust Model

**IPAB is not a sandbox.**

- IPAB applications run as local subprocesses with the permissions of the
  current operating system user (filesystem, network, and environment access).
  Only execute or open trusted application bundles.
- Ordinary Apps have scoped child-session embedding (`scoped-app` via
  `ipab.embed/v1`) enabled by default during an active run, constrained to
  `kind: "target"` (readable CID or authorized Swarm `ipab://` URI), sandboxed
  iframes, anti-cycle/self-embed checks, quotas, and parent-run teardown.
  Privileged session attachment (`kind: "session"`) and `console.*` operations
  remain strictly isolated to `builtin://console` via `ConsoleGrant`.
- When operating a self-hosted `@ipab/hub`, protect the Owner private key
  (prefer cold storage / separate personal device) and terminate TLS at a
  trusted reverse proxy or tunnel.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report vulnerabilities privately via
[GitHub Security Advisories](https://github.com/silvermoon-work/ipab/security/advisories/new)
for `silvermoon-work/ipab`.

When reporting, please include:

- A clear description of the vulnerability and its potential impact
- Affected package(s) and version(s)
- Reproduction steps or a minimal proof of concept
- Any suggested mitigations or fixes (optional)

We will acknowledge receipt and work with you to assess, fix, and coordinate
disclosure.
