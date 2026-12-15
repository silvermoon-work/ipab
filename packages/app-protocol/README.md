# @ipab/app-protocol

Authoritative ABI v1 types, constants, `IpabAbiError`, IPC frames and validation
shared by the IPAB host and App SDK. This package has no runtime dependencies.
Node.js >=22.20.0 is required.

The root entry exports the ABI and protocol contracts. `/protocol` exposes IPC
helpers and the same error constructor. Neither entry reads `globalThis.ipab`,
adapts legacy contexts, starts a process, or implements App-side stream helpers.
Those conveniences remain in `@ipab/app-sdk` in `silvermoon-work/ipab-sdk`.

The initial candidate is `0.1.0-rc.0`, not a published version. Package-name
research through npmx.dev was rate-limited; the configured official registry
returned an explicit package 404 on 2026-12-15. Recheck availability before any
separately authorized publication.

## Compatibility and release order

Extraction preserves the existing ABI, wire frames, validation and error codes.
SDK root and `/protocol` entries re-export these definitions instead of copying
the error class. Consumers sharing one installed protocol version therefore
share the constructor and `instanceof` identity; independently installed old SDK
implementations or bundled copies cannot be assumed to share constructors.

Publish this package first, then a new App SDK version, then dependent upper
SDKs/CLI as needed. The SDK's registry install is blocked until this exact
protocol version exists. Temporary tarball integration is not evidence that a
normal registry install or a release gate passed.

The npm administrator must configure a new Trusted Publisher for
`silvermoon-work/ipab`, workflow `publish-npm.yaml`, environment `npm`.
Publishing still requires explicit exact-version/commit authorization and
successful exact-SHA main-push CI and complete Release validation. No release or
account change is authorized by adding this package.
