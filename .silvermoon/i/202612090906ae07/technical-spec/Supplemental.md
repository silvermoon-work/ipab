# 补充设计：Phase 1 — `@ipab/app-sdk` 版本协商、兼容性与包边界

> **状态**：补充技术规格草案，配套 [Spec.md](./Spec.md)。
>
> 本文回应 [research-scope/Spec.md](../research-scope/Spec.md) 中未勾选 `[ ]`
> 的 2 项工程落地问题：ABI 版本协商与向后兼容、`@ipab/app-sdk`
> 包边界与开发者入口。

---

## 一、ABI 版本协商与向后兼容

### 1.1 初始化握手与降级探测

现状 [child.ts](../../../../apps/cli/src/child.ts) 在用户代码加载前调用
`initialize()`，向内核发送 `rpc("identity", null)` 并期望返回字符串 `appCid`。

升级后的握手流程保持完全向后兼容：

1. **新内核同时支持 `handshake` 与 `identity`**：
   - `handshake` RPC 返回结构化元信息：
     ```ts
     export interface KernelHandshakeResult {
       readonly abiVersion: 1;
       readonly appCid: string;
       readonly capabilities: readonly string[]; // 如 ["vfs", "output", "channels", "open-session"]
     }
     ```
   - `identity` RPC 继续保留并返回 `appCid` 字符串，确保任何旧版 `child.js`
     仍可正常工作。
2. **新 `child.ts` 初始化策略**：
   - 优先调用 `rpc("handshake", { clientAbiVersion: 1 })`；
   - 若遇到旧内核返回 `"Unknown context operation."` 错误，则优雅降级调用
     `rpc("identity", null)`，并在构造出的 `globalThis.ipab` 上设置
     `abiVersion: 0`、`capabilities: new Set(["vfs", "output", "open-session"])`（不含
     `"channels"`），调用 `openChannel` 时抛出
     `IpabAbiError("ABI_UNSUPPORTED")`。
3. **主版本不兼容保护**：
   - 若内核返回的 `abiVersion` 高于当前 `@ipab/app-sdk` 支持的主版本（当前支持
     `1`），`getAppContext({ minAbiVersion })` 或 `openChannel` 明确抛出
     `IpabAbiError("ABI_UNSUPPORTED")`，不静默降级，也不向 `stdout`
     写入诊断信息。

### 1.2 2×2 向后兼容矩阵

| 运行时 \ App                                       | 老 App（直接读 `globalThis.ipab`）                            | 新 App（通过 `@ipab/app-sdk`）                                                                                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **旧运行时**（无 `abiVersion` / 无 `openChannel`） | 原样工作                                                      | `getAppContext()` 可识别旧上下文（视为 `abiVersion: 0`），基础 VFS/Output/Open 方法可用；调用 `openChannel` 或要求 `minAbiVersion >= 1` 时明确抛出 `ABI_UNSUPPORTED`。 |
| **新运行时**（`abiVersion: 1`）                    | 零破坏，既有 VFS / Output / Open 顶层方法签名与行为完全不变。 | 完整支持 `abiVersion: 1`、`capabilities`、`openChannel` 与结构化 `IpabAbiError`。                                                                                      |

---

## 二、`@ipab/app-sdk` 包边界与开发者入口

### 2.1 包定位与依赖约束

- **工作区路径**：`packages/app-sdk`
- **包名**：`@ipab/app-sdk`（具体 npm 发布权限与名称可用性确认遵循项目发布规范，不在本阶段自动发布）
- **运行时依赖**：**零第三方运行时依赖**（`dependencies`
  为空），仅在类型层面依赖标准 Web Streams（`ReadableStream` /
  `AbortSignal`）与 TypeScript 内置类型，避免 Node 私有类型泄漏到公共 ABI 签名中。
- **Node 引擎要求**：`engines.node: ">=22.20.0"`，与仓库所有既有代码包保持一致。

### 2.2 无环依赖图（DAG）

```text
@ipab/app-sdk  (Layer 0：权威 ABI 类型 + 极薄运行时入口，零外部依赖)
   ▲
   ├── apps/cli                  (内核侧实现 ContextServer / child.ts，引用权威契约)
   ├── @ipab/mcp-apps-sdk        (Phase 2，Layer 1：复用 openChannel("mcp") 与 VFS)
   └── @ipab/open-sdk            (Phase 3，Layer 2：复用 IpabAppContext + IpabOpenSessionExtension)
```

`apps/cli` 依赖 `@ipab/app-sdk`，`@ipab/app-sdk` **绝不**反向依赖
`apps/cli`、`@ipab/bundle`、`@ipab/ipfs-store`、`@modelcontextprotocol/sdk`、`@ipab/open-sdk`
或 `@ipab/web-app-sdk`。

### 2.3 导出清单（`exports`）

主入口 `.`（`./dist/index.js` + `./dist/index.d.ts`）与 `./package.json`：

1. **权威类型导出**：
   - `IpabAppContext`、`IpabOutputSpace`、`BundleInspection`
   - `IpabOpenSessionExtension`
   - `IpabChannel`、`IpabChannelPayload`、`OpenChannelOptions`
   - `IpabAbiErrorCode`、`IPAB_ABI_VERSION`（常量
     `1`）、`IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES`（常量 `1_048_576`）
   - 全局声明增强（`declare global { var ipab: IpabAppContext | undefined; }`，可选通过独立类型导出避免污染非 IPAB 进程全局类型，或明确标为可选
     `IpabAppContext | undefined` 以强制经由 `getAppContext()` 校验）
2. **错误类**：
   - `IpabAbiError`（含 `code: IpabAbiErrorCode`）
3. **运行时辅助函数**（极薄、纯客户端侧，无 I/O 副作用）：
   - `hasAppContext(): boolean`：检测当前进程是否注入了有效的 `globalThis.ipab`
     上下文。
   - `getAppContext(options?: { minAbiVersion?: number }): IpabAppContext`：读取并校验
     `globalThis.ipab`；缺失或版本低于 `minAbiVersion` 时抛出
     `IpabAbiError("ABI_UNSUPPORTED")`。
   - `hasOpenExtension(context: IpabAppContext): context is IpabAppContext & IpabOpenSessionExtension`
   - `requireOpenExtension(context: IpabAppContext): IpabAppContext & IpabOpenSessionExtension`
   - `readBoundedStream(stream: ReadableStream<Uint8Array>, maxBytes: number, options?: { signal?: AbortSignal }): Promise<Uint8Array>`：统一有界、可取消的流读取辅助，消除
     `apps/cli` 与各上层 SDK 重复手写流读取逻辑。
4. **内部/运行时共享协议契约（供 `apps/cli` 复用）**：
   - 若需要与 `apps/cli` 共享帧类型判别与常量（如通道名正则
     `isValidChannelName`、载荷字节大小估算），可放在独立子路径（如
     `./protocol`）或内部共享导出，保持主入口 `.` 对 App 开发者极度简洁。
