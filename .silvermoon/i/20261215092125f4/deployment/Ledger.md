# 部署记录（Ledger）

## 部署内容（部署了哪些东西）

- 候选版本 / commit：`bab8c2c1`（分支
  `agents/agentsopen-app-session-embed-permission-continue`，基于最新
  `origin/main` `ffa5a774`）。
- 目标环境：本机隔离构建与回环 Daemon（`node .\apps\cli\dist\main.js`，独立空
  `IPAB_STATE_DIR`，`IPAB_DAEMON_UI_PORT=0`，不影响日常 Daemon、线上 Swarm 或全局安装）。
- 关键变更：
  - 支持普通第三方 Open App 通过 `ipab.yaml` 顶层
    `capabilities: [session.embed]` 声明嵌入能力，宿主经
    `IPAB_SESSION_EMBED_ALLOWLIST` 按精确 App CID 授权并需重启 Daemon 生效。
  - 统一打通 Daemon 托管路径与 CLI/prepared HTTP 运行通道路径的
    `ipab.embed/v1`、作用域视图 `frame-src`
    CSP 隔离与子 Editor 保存交接（`retainedBundleCid`）。
  - 规范化 System
    Console 四项内部权限命名（`daemon.observe`、`session.close`、`session.embed`、`session.note.edit`）。
- 回滚说明：清空或移除 `IPAB_SESSION_EMBED_ALLOWLIST`
  并重启 Daemon 即可立即关闭全部普通第三方 App 的嵌入能力（fail-closed）；代码级回滚直接切回
  `origin/main` `ffa5a774`。

## Agent 自测记录（验了哪些东西）

使用当前工作树 `pnpm build`
产物（`node .\apps\cli\dist\main.js`）和真实无头 Microsoft Edge
`159.0.4402.55`（开启浏览器 HTTP 缓存、独立用户配置目录）逐项完成 D-01、D-02、D-03 自测：

- **D-01 策略切换（PASS）**：
  - 无名单启动：`P`、`P0`、`legacy` 均正常运行但尝试嵌入返回
    `CHANNEL_FORBIDDEN`，视图响应头均为 `frame-src 'none'`。
  - 仅在客户端环境设置 `IPAB_SESSION_EMBED_ALLOWLIST` 而不重启 Daemon：仍返回
    `CHANNEL_FORBIDDEN` 与 `frame-src 'none'`。
  - 以 `IPAB_SESSION_EMBED_ALLOWLIST=<P>` 重启 Daemon：`P`
    获授放行 CSP（`frame-src http://127.0.0.1:<port>/ui/r/ http://localhost:<port>/ui/r/`）并成功在沙箱 iframe 中渲染子 Editor
    `E`；`P0` 与 `legacy` 仍被拒绝。
  - 以含非法项的混合名单（`<P>,not-a-valid-cid`）重启 Daemon：整表失效，`P`
    被拒绝且保持 `frame-src 'none'`。
  - 仅核准升级版 `P'` 重启 Daemon：`P'` 获授能力，旧版 `P` 不继承权限并被拒绝。
- **D-02 双路径保存（PASS）**：
  - **托管路径**（`ipab open <X> --app <P> --new --no-open` →
    `ipab session view <ID> --no-open`）：完成保存闭环 S，`update_note` + `save`
    产出新
    `bundleCid`（`bafybeifmmt35slm4ivjtcueizulykierbkiuuykva52kzlk45js73vcbpu`），`events.snapshot.retainedBundleCid`
    一致；父容器在子 detach 与临时子会话回收前后均通过自身 `ctx.get`
    读回新正文及一致的附属文件 SHA-256（`796a14647c92b48b0e5ad34acfefc9ac41d537a8ad7b0c31d5c890082b97d0dd`）。
  - **Prepared HTTP 通道路径**（真实 `DaemonClient` +
    `client.runs.prepare({ origin: "exec", appCid: P, enableChannels: true })` +
    `runPreparedApp`）：分别验证 `ipab.mcp` 先开（产出
    `bafybeibvnt6b3qjivvxptynw56xqqxlrn5pjszhpcaufjetukhlluahoue`）与
    `ipab.embed/v1` 先开（产出
    `bafybeic422rpx46uoj5eypfkul2frukhmtjhv6nfe2ommzyqlvky6x6voq`）两种开流顺序，均完成保存闭环 S；仅关闭
    `ipab.embed/v1` 后 `ipab.mcp` 仍可正常调用 `read_bundle`；未授权负向组 `P0`
    返回 `CHANNEL_FORBIDDEN` 且不创建子会话。
- **D-03 嵌套与缓存（PASS）**：
  - 共享同一视图资产 CID（`/ui/r/bafybeig76g4vbqk552j7nkr6x4o4ghn6ohcdbnjzt4m5mzgot4izivlndy/index.html`）的
    `M0`（未列入）与 `M`（已列入），在开启 HTTP 缓存的浏览器中完成 `M0 -> M`
    与全新配置反向 `M -> M0` 两轮预热：两种顺序下 `M0` 始终获得
    `frame-src 'none'` 且开通道 `CHANNEL_FORBIDDEN`，`M` 始终获得回环
    `frame-src` 放行并成功嵌入 `E`（4 层帧树，全部 iframe 均满足
    `sandbox="allow-scripts allow-forms"`、无 `allow-same-origin`、无
    `frame-ancestors *`）。
  - 卸载 `M` 后对旧 `frameUrl` 发起强制请求返回
    `404`、`Cache-Control: no-store`、`Content-Security-Policy: default-src 'none'; frame-src 'none';`，兄弟视图
    `M0` 不受影响。
  - 重新挂载 `M -> E` 后关闭父会话
    `P`，全部下级临时会话级联回收、零孤立会话，`builtin://console` 保持健康。

## 用户验收指引

1. 在本工作树执行 `pnpm build`，使用独立状态目录（如
   `$env:IPAB_STATE_DIR = "<新空目录>"`）和 `node .\apps\cli\dist\main.js`
   启动候选 Daemon。
2. 准备一个在 `ipab.yaml` 顶层声明 `capabilities: [session.embed]` 的容器 App
   Bundle：
   - 未设置 `IPAB_SESSION_EMBED_ALLOWLIST` 启动 Daemon，运行容器并尝试打开
     `ipab.embed/v1`，确认返回 `CHANNEL_FORBIDDEN` 且视图响应头为
     `frame-src 'none'`。
   - 将该 App 的精确 CID 写入 `IPAB_SESSION_EMBED_ALLOWLIST` 并执行
     `daemon restart`，再次打开容器视图，确认可正常嵌入子 Open
     App，子 Editor 保存后的新 `bundleCid` 在子会话回收后仍可被父会话读取。
3. 验证完成后可执行 `ipab daemon stop`
   关闭隔离 Daemon，并按 Silvermoon 流程确认接受 `deployment`。
