# 补充设计：面向 Swarm Owner 的 Hub 运维 Web UI

本文档记录 `research-scope`
中未勾选为「用户关注」、但为确保安全落地与可维护性必须明确定义的 4 个补充工程问题；核心架构、视图与协议映射见
[Spec.md](./Spec.md)。

---

## 其他补充问题（调研结果）

### 补充问题 1：前端在核心 `apps/cli` 内的零构建交付与样式复用策略

#### 架构边界：严格内聚于 `apps/cli`，零非核心包依赖

主干已完成领域扩展（Check/Silvermoon、Slides、Incubator 等）向独立仓库的拆分，并将剩余前端 SDK 重命名为
`@ipab/web-app-sdk` 与 `@ipab/bundle-viewer-sdk`。因此，Hub Owner Web
UI 必须**严格内聚在核心 `apps/cli` 内**，**不依赖或修改**
`@ipab/web-app-sdk`、`@ipab/bundle-viewer-sdk` 或 `templates/*`，也**不引入**
React/Vue/Vite 等额外前端构建流水线，完全沿用 `apps/cli/src/daemon-ui.ts`
已验证的零构建交付模式：

1. **模块划分（全部位于 `apps/cli/src/`）**：
   - `apps/cli/src/hub-owner-ui.ts`：导出
     `renderHubOwnerUiHtml({ csrfToken, scriptNonce, mode, writable })`
     以及可单测的前端纯数据辅助类型（快照聚合接口
     `HubOwnerUiSnapshot`、脱敏辅助函数）；
   - `apps/cli/src/hub-owner-ui-server.ts`：实现本地回环 BFF
     HTTP 服务、安全中间件（DNS-Rebinding / CSRF / CSP）、上游 Hub
     v1 客户端封装、不可变 DAG 块 LRU 缓存以及同机本地只读统计采集；
   - `apps/cli/src/cli.ts`：在 `ipab hub` 子命令族下挂载 `ipab hub ui`。
2. **编译与产物一致性**：
   - 仅依赖 `apps/cli` 既有的 `tsc --project tsconfig.build.json`（见
     `apps/cli/scripts/build.mjs`），产出的 `dist/hub-owner-ui.js` 与
     `dist/hub-owner-ui-server.js` 随 `@ipab/cli` 的 `files: ["dist", "src"]`
     自然打包，零额外 npm 运行时依赖，不增加包体积负担。
3. **视觉与 CSS Token 复用**：
   - 复用 `apps/cli/src/daemon-ui.ts`
     的整套基础 CSS 变量（`--bg`、`--surface`、`--surface-2`、`--border`、`--text`、`--muted`、`--ok`/`--ok-bg`、`--warn`/`--warn-bg`、`--err`/`--err-bg`、`--accent`/`--accent-bg`、`--mono`、`--sans`）与
     `@media (prefers-color-scheme: dark)` 暗色自适应规则；
   - 新增极少量 Owner 运维专用样式原语：`.btn-primary`、`.btn-danger`、`.modal-backdrop`
     /
     `dialog.confirm-dialog`、`.progress-bar`（队列水位条）、`.copy-btn`、`.toast-stack`；
   - **纯 DOM API 渲染（禁止 `innerHTML`）**：沿用 `daemon-ui.ts` 的
     `el(tag, cls, text)` + `textContent`
     模式构造全部界面节点，彻底杜绝将不可信文本拼接为 HTML 字符串。

---

### 补充问题 2：有状态回环服务的深度安全加固（DNS-Rebinding、CSRF、CSP 与 XSS）

`apps/cli/src/daemon.ts` 中的 Daemon Status UI 是**纯只读**的，因此仅做 `Host` +
`Origin` 检查与 `GET`/`HEAD` 方法限制即可。而 Hub Owner Web UI 掌握
**Owner 级写权限**（审批成员、移除成员、签发新
`HubAuthority`），若本机浏览器同时访问了恶意外部网页，必须防御 DNS-Rebinding、跨站 POST（CSRF）与来自非成员申请字段的 XSS。系统部署
**五层纵深防线**：

#### 防线 1：严格回环监听

- HTTP Server 强制绑定 `host: "127.0.0.1"`，拒绝 `0.0.0.0`、`::` 或局域网地址；
- `--open` 复用 `apps/cli/src/daemon.ts` 中的 `openLoopbackUrl`，正则强校验
  `/^http:\/\/127\.0\.0\.1:\d+\/$/`，且 `spawn(..., { shell: false })`
  杜绝命令注入。

#### 防线 2：DNS-Rebinding 与跨站来源校验（`Host` + `Origin` + `Sec-Fetch-Site`）

- **`Host` 白名单**：严格要求 `request.headers.host`（小写）精确等于
  `127.0.0.1:${boundPort}` 或 `localhost:${boundPort}`（与 `daemon.ts` 的
  `allowedLoopbackHost` 一致），拦截 DNS-Rebinding 将攻击者域名解析至
  `127.0.0.1` 的请求；
- **`Origin` 强校验**：
  - 对所有 `GET / HEAD`：若携带 `Origin`，必须精确等于
    `http://127.0.0.1:${boundPort}` 或 `http://localhost:${boundPort}`；
  - 对所有状态变更 `POST /api/*`：**必须携带 `Origin` 头**（缺失 `Origin`
    直接返回 `403`）且精确匹配上述两个回环 Origin；
- **`Sec-Fetch-Site`
  附加防线**：现代浏览器自动注入且 JS 无法伪造；若存在该头，仅放行 `same-origin`
  或 `none`（地址栏直接打开），拒绝 `cross-site` 与
  `same-site`（不同端口的本机其他 Web 服务也会被拦截，避免本机其他开发服务器跨端口发起调用）。

#### 防线 3：进程级临时 CSRF Token + 严格 Content-Type

- BFF 每次启动时生成 32 字节加密随机
  `uiSessionToken = randomBytes(32).toString("hex")`（仅驻留进程内存，绝不写盘、绝不进 URL
  query）；
- 服务端在响应 `GET /` 的 HTML 文档 `<head>` 中注入
  `<meta name="ipab-csrf-token" content="<uiSessionToken>">`；
- 前端脚本读取该 `<meta>` 并在每个写请求 `POST /api/*` 中附加自定义请求头：
  - `X-IPAB-CSRF-Token: <uiSessionToken>`
  - `Content-Type: application/json`
- BFF 对每个 `POST /api/*` 校验：
  1. `Content-Type` 媒体类型必须为 `application/json`（允许附带
     `; charset=utf-8` 参数，阻止 HTML `<form>` 跨站简单请求）；
  2. `X-IPAB-CSRF-Token` 通过 `crypto.timingSafeEqual`
     与内存令牌恒定时间比对，不匹配返回 `403 INVALID_CSRF_TOKEN`。
- **为什么不依赖 Cookie**：Cookie 会被浏览器自动附带，且无法区分本机不同端口；基于
  `<meta>` + 自定义 Header 既免除了 Cookie 管理，又在同源策略（SOP）下保证其他 Origin 无法读取 HTML 中的令牌。

#### 防线 4：Nonce 级严格 CSP 与安全响应头

- 对所有响应附加：`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`；
- 对 `GET /` 升级 `daemon.ts` 的 CSP，为每次页面响应生成独立 16 字节随机
  `scriptNonce`：
  ```text
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-<scriptNonce>'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
  ```
- 相比
  `script-src 'unsafe-inline'`，Nonce 策略可阻止任何注入的内联事件处理器（如
  `onclick=`）或 `<script>` 标签执行。

#### 防线 5：输入限流、不可信内容防御与敏感信息脱敏

- **攻击者可控字段防 XSS**：来自非成员的加入请求 `name`（≤ 64 字符）与 `note`（≤
  256 字符）、成员自签名 Profile 的 `name` 与 `description`
  均视为不可信外部数据，**全链路仅通过 `textContent` 渲染**，并保留
  `overflow-wrap: anywhere` 防止超长无空格串撑爆布局；
- **BFF 请求体与超时限制**：所有 `/api/*` 请求体硬上限
  `32 KiB`（远大于任意管理操作 JSON 载荷），单次本地 HTTP 超时与上游 Hub 请求超时分离（上游默认 15s，避免远端高延迟导致本地误杀，同时限制并发请求数防止前端风暴）；
- **脱敏纪律**：BFF 响应与诊断日志绝不回传
  `identity.privateKey`、签名原文、`Authorization` 头或 `uiSessionToken`（复用
  `redactDaemonText` 脱敏模式）。

---

### 补充问题 3：无障碍访问（a11y）、键盘快捷键与交互稳定性

#### 语义结构与屏幕阅读器支持

- **Landmark 布局**：明确使用
  `<header>`（顶栏）、`<aside><nav aria-label="Hub owner navigation">`（左侧导航）与
  `<main>`（主工作区）；
- **状态同步**：当前选中导航项设置 `aria-current="page"`；顶部全局错误横幅使用
  `role="alert"`；操作结果 Toast 容器使用 `aria-live="polite"`；
- **原生对话框焦点陷阱**：Remove 成员与 Revoke Hub
  Key 的高危确认弹窗优先使用 HTML 原生
  `<dialog>`（`showModal()`），天然提供焦点陷阱、`Esc`
  关闭、背景惰化（inert）与关闭后焦点自动回还触发按钮；
- **对比度与数字对齐**：亮／暗两套主题的文字、徽章与边框对比度满足 WCAG 2.1
  AA（正文 ≥ 4.5:1）；`seq`、时间戳、字节数、队列占比统一启用
  `font-variant-numeric: tabular-nums` 防止轮询刷新时数字横向抖动。

#### 键盘快捷键（仅当焦点不在输入框／弹窗内时生效）

| 快捷键                | 动作                                                        |
| --------------------- | ----------------------------------------------------------- |
| `1` / `2` / `3` / `4` | 快速切换 Overview / Join Requests / Members / Hub Authority |
| `r`                   | 立即手动刷新快照                                            |
| `p`                   | 暂停／恢复 5 秒自动轮询                                     |
| `/`                   | 聚焦当前视图的搜索过滤框（Join Requests 或 Members）        |
| `Esc`                 | 关闭当前确认弹窗、Add Member 抽屉或清空搜索框               |
| `?`                   | 打开／关闭快捷键速查浮层                                    |

#### 轮询刷新与交互稳定性

- 承袭并强化 `apps/cli/src/daemon-ui.ts`
  的焦点保持思路：采用**按视图分区差分更新**（顶栏时间／徽章、侧边栏角标、主内容区分离更新），当确认弹窗打开、或焦点位于表单输入／权限下拉框内时，新拉取的快照暂存为
  `pendingSnapshot` 并在顶栏提示
  `New update ready`（或待交互结束后立即应用），绝不粗暴 `replaceChildren()`
  冲掉用户正在填写的公钥或权限选择。

---

### 补充问题 4：面向 `backbone-hub-failover` 与 `hub-fs-api` 的演进预留钩子

为确保本 Owner Web
UI 在后续两个核心 Idea 落地时可以平滑扩展、零重构返工，在架构与数据结构层面预留如下 3 个轻量钩子：

1. **目标解析器抽象（对接 `backbone-hub-failover` `2026120604142a25`）**：
   - 本机 BFF 不将「静态单 URL」写死在请求链路中，而是抽象出 `HubTargetResolver`
     接口（`resolve(): Promise<{ hubUrl: string; expectedOwner: string; source: "static" | "swarm-config" | "variable-service" }>`）；
   - MVP 阶段仅提供静态 URL 与本地 Swarm 配置实现；当 `backbone-hub-failover`
     引入可选的 Variable
     Service 二级动态指针发现时，只需新增一个 resolver 实现，UI 与鉴权代码零改动即可自动跟随切主后的新 Hub。
2. **Hub Authority 节点状态扩展槽位（对接 `backbone-hub-failover`）**：
   - `HubOwnerUiSnapshot.authority.keys`
     中的每条记录以结构化对象呈现：`{ publicKey: string; active: boolean; role?: "primary" | "standby"; syncLagSeq?: number | null; health?: "ok" | "lagging" | "unreachable" | "unknown" }`；
   - MVP 阶段仅填充 `publicKey` 与 `active`（其余可选字段为 `undefined`
     不渲染）；后续多骨干节点同步协议就绪后，Hub
     Authority 视图可原位升级出各备用骨干节点的在线状态、`lagSeq`
     与“安全切主”按钮，无需改变导航结构；
   - 此外，MVP 的 Hub Authority 表单已支持**原子轮换（同一次
     `authorityEpoch + 1` 中同时增新删旧）**，与骨干节点计划迁移操作天然契合。
3. **可选能力协商边界（对接 `hub-fs-api` `2026120607228415`）**：
   - BFF 在解析 `GET /v1/info` 时宽容保留可选的 `capabilities` 对象（若存在）；
   - 保持严格的产品定位边界：即便未来 Hub 启用了 `hub-fs-api`，Owner Web
     UI 依然**不**演变为成员文件浏览器／编辑器，最多仅在 Overview 中以只读摘要形式展示受
     `capabilities`
     门控的只读运维指标（如顶层目录条目总数或索引健康度），普通成员的内容浏览与协作仍归属独立前端或本地 Daemon
     Web UI。
