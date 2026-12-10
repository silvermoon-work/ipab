# @ipab/app-sdk

Layer 0 minimal kernel ABI types and thin runtime entry for IPAB applications.

## Exports

- `@ipab/app-sdk`: authoritative Layer 0 ABI types (`IpabAppContext`, `VfsNode`,
  `DirEntry`, `OutputContent`, `IpabChannel`, `JsonRpcMessage`,
  `OpenChannelOptions`, `IpabOpenSessionExtension`, `IpabRawBlockExtension`),
  structured error class (`IpabAbiError`), constants (`IPAB_ABI_VERSION`,
  `IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES`), context/extension guards, and
  `readBoundedStream`.
- `@ipab/app-sdk/protocol`: shared IPC channel naming, payload validation, wire
  frame guards, and kernel channel handler interfaces for IPAB runtime hosts.
