# Security Policy

## Supported Versions

Security updates are provided for the current release line:

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Trust Model

**IPAB is not a sandbox.**

- In 0.3 the L1 Host checks the L0 Trust decision for the exact App CID before
  launch. Registering an App or binding a type to it is not approval.
  Long-running services also require explicit service authorization tied to the
  current Trust state.
- IPAB applications run as subprocesses on the Host with the permissions of the
  current operating system user (filesystem, network, and environment access).
  Only execute or open trusted application bundles.
- The loopback Web Host uses activity-scoped access and a sandboxed iframe for
  MCP Apps UI. Keep browser capability URLs private. Browser isolation does not
  restrict the Node App process or grant child-session or Console privileges.
- Local control uses a Unix domain socket or Windows named pipe. The optional
  mTLS Gateway is off by default and authenticates remote clients separately
  from App execution Trust. Remote access does not bypass Host authorization or
  inherit former Hub membership. For existing Hub deployments see the
  [retirement and migration notes](docs/self-hosted-hub.md).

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
