# TC-E11：Layer 2 "ipab.embed/v1" KernelChannel 能力门禁与普通容器 App 最小权限约束

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（权限隔离、环路与嵌套深度防护）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`、`apps/cli/test/ipc-embed-channel.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon（通过 `ContextServer` 注册 `"ipab.embed/v1"`
   KernelChannel，`requiredCapability: "session.embed"`）。
2. 准备两个普通 App 会话和一个外部活跃会话：
   - `unprivilegedApp`：默认普通 App，`grantedCapabilities` 不含
     `"session.embed"`。
   - `containerApp`：受控普通容器 App，`grantedCapabilities` 显式包含
     `"session.embed"`，仅拥有 `swarmA` 内 `authorizedBundleUri`
     的读取作用域，无权读取 `restrictedBundleUri`。
   - `externalSession`：运行中的外部 Active Session。

## 测试步骤

1. `unprivilegedApp` 尝试调用 `channelOpen("ipab.embed/v1")`。
2. `containerApp` 打开 `"ipab.embed/v1"` 通道后，分别发送以下请求帧：
   - `{ op: "open", request: { kind: "session", sessionId: externalSession.id } }`；
   - `{ op: "open", request: { kind: "target", target: restrictedBundleUri } }`；
   - `{ op: "open", request: { kind: "target", target: authorizedBundleUri } }`（附加伪造字段
     `parentSessionId: "s_other"` 验证服务端忽略伪造身份）。
3. 模拟 `containerApp` 的 KernelChannel 意外断开（触发
   `onClose`），检查名下已打开的临时子会话与 `embedId`。

## 预期结果

1. `unprivilegedApp` 打开 `"ipab.embed/v1"` 被立即拒绝（`403`
   / 能力缺失错误），无法进入 `EmbedSessionManager`。
2. `containerApp`：
   - 调用 `kind: "session"` 恒被拒绝，返回错误码 `EMBED_FORBIDDEN`，无法按任意
     `sessionId` Attach 或探测全局会话；
   - 访问越权目标 `restrictedBundleUri` 被拒绝，返回
     `EMBED_FORBIDDEN`（不启动子进程）；
   - 访问授权范围内 `authorizedBundleUri` 成功返回
     `EmbedSessionHandle`，且服务端绑定不可伪造的
     `parentSessionId === containerApp.id`（完全忽略帧内伪造的
     `parentSessionId`）。
3. 通道 `onClose` 时，Daemon 自动对该 `containerApp.id` 名下全部活跃 `embedId`
   执行级联 `detachEmbed`，关联的干净临时子会话按回收策略清理，无泄漏句柄。
