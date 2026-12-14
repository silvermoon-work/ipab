# TC-E29：受限宿主降级卡片清晰引导与子 App 崩溃/故障局部隔离

> 所属模块：System
> Console 宿主端口与前端嵌入式渲染面板（Console 后端工具与前端双落点集成）
> 建议测试落点：`bundles/system-console/test/embedded-session-frame.test.tsx`

## 前置条件

1. 在 jsdom + React Testing Library 环境中渲染包含侧边导航、会话列表与
   `<EmbeddedSessionFrame>` 的 `ConsoleApp`。
2. 准备 5 种可触发的降级/异常夹具：`blocked-by-host-csp`、`mount-timeout`、`init-timeout`、`web-app-only`、`child-crashed`。

## 测试步骤

1. 依次触发上述 5 种状态并检查 `<EmbeddedSessionFrame>`
   渲染的降级卡片内容与操作按钮：
   - `blocked-by-host-csp`：检查明确 CSP 提示、「在 Daemon Web UI 中打开」（绑定
     `handle.webUrl`）与「复制链接」；
   - `mount-timeout`：检查 3 秒客观超时提示（**不**误报为 CSP 拦截）、「重试嵌入」与「在 Daemon
     Web UI 中打开」；
   - `init-timeout`：检查 8 秒握手超时提示、「重试嵌入」与「在 Daemon Web
     UI 中打开」；
   - `web-app-only`：检查独立 Web App 提示与「在 Daemon Web UI 中打开」（绑定
     `reason.webUrl`）；
   - `child-crashed`：检查进程异常退出提示（含退出原因）与「重新打开」/「查看日志」。
2. 在 `mount-timeout` 状态下点击「重试嵌入」，验证触发新一轮 `open`
   / 挂载流程并能成功恢复至 `ready`。
3. 在 `child-crashed` 或子 iframe 抛错/加载失败状态下，点击 System
   Console 的其余页面导航（如切换到 Runs / Storage /
   Connections 标签页）与列表项，验证宿主完全可用。

## 预期结果

1. 5 种降级原因各自呈现精确、无误导的诊断文案与对应的恢复/跳转按钮；所有包含
   `webUrl` 的降级卡片均提供可用的「在 Daemon Web UI 中打开」链接（绝不出现无效
   `#` 或 `undefined` URL）。
2. `mount-timeout`
   卡片绝不声称「已被宿主 CSP 拦截」，点击「重试嵌入」后重新发起挂载并成功进入
   `ready` 态。
3. 子 App 加载失败、RPC 异常或进程 `crashed` 严格收敛在 `<EmbeddedSessionFrame>`
   面板内部，System
   Console 的导航、搜索、其他抽屉和列表交互 100% 保持响应无白屏或报错。
