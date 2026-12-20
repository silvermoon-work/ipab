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

## Managed Exec Web Readiness (`ipab.web/v1`)

`IPAB_WEB_CHANNEL_NAME` (`"ipab.web/v1"`) defines a one-shot ABI v1 readiness
channel for managed `exec` Web Apps. It does not bump the ABI version and does
not define a JSON-RPC service.

- The App announces its bound IPv4 loopback port by opening `"ipab.web/v1"` with
  strict `IpabWebChannelMetadata` (`{ readonly port: number }`), validated by
  `isIpabWebChannelMetadata` (plain object, only own key `port`, safe integer
  `1..65535`).
- The host constructs only `http://127.0.0.1:<port>/`, rejects the daemon's own
  port, claims Web as the session's single primary interface once, and rejects
  duplicate or competing Web/MCP announcements.
- After open acknowledgement, the App closes the one-shot channel handle;
  closing `"ipab.web/v1"` does not disconnect the managed Web session.
