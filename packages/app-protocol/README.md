# @ipab/app-protocol

> **0.3.0 仓库边界与退役计划说明**：`@ipab/app-protocol` 描述的是旧版 Daemon ↔
> App ABI v1 契约，既非当前 L1 Host
> API（`packages/host-client/src/host-api.ts`），
> 亦非当前 L0 `ipab-kernel` 子进程传输 ABI（`ipab-kernel@0.3.0`
> 仅提供透明 NDJSON
> 通道），且主仓内已无服务端实现与直接调用。本包在 0.3.0 期间暂留于
> `packages/app-protocol` 原位以保持发布链路与下游兼容，**计划在 0.3.0 发布后
> 确认下游兼容性并直接退役（不迁往 `silvermoon-work/ipab-sdk`）**——遵循“协议
> 跟随能力提供方”原则：`ipab-sdk` 只消费契约，不拥有协议定义。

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
