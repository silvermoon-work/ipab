# @ipab/app-protocol

Authoritative ABI v1 types, constants, `IpabAbiError`, IPC frames and validation
shared by the IPAB host and App SDK. This package has no runtime dependencies.
Node.js >=22.20.0 is required.

The root entry exports the ABI and protocol contracts. `/protocol` exposes IPC
helpers and the same error constructor. Neither entry reads `globalThis.ipab`,
adapts legacy contexts, starts a process, or implements App-side stream helpers.
Those conveniences remain in `@ipab/app-sdk` in `silvermoon-work/ipab-sdk`.

## Compatibility

The protocol preserves the ABI v1 wire frames, validation rules, and error
codes. `@ipab/app-sdk` root and `/protocol` entries re-export these definitions
instead of copying the error class, so consumers sharing one installed protocol
version share the same `IpabAbiError` constructor and `instanceof` identity.
