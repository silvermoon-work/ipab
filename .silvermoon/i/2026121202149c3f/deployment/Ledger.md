# 部署与用户验收记录（Ledger）

> **当前状态：已由用户（@wewei）实测验收通过（`consensus` /
> `authority: "user"`）。**
>
> - **验收日期**：`2026-12-12`
> - **已验证分支 / 提交**：`agents/esm-viewer-native-support-implementation` @
>   `cd43228f`
> - **后续授权边界**：合并至 `main` 分支与 npm
>   发包仍需另行明确授权，本阶段闭环不执行合并、PR 或发包操作。

## 部署内容（本地验收环境）

- **交付 commit**：`e9630fbf9c2d036c11d7d82c898e4e94f6261251`（验收基线 commit
  `cd43228f`，分支 `agents/esm-viewer-native-support-implementation`；未合并至
  `main`、未发布 npm 包）
- **一键启动本地实测 Demo**（首次运行前请确保根目录已执行 `pnpm build`）：

```bash
node examples/embedded-view-demo/run-demo.mjs
```

- **详细说明与 Craft 迁移指南**：参见
  `examples/embedded-view-demo/README.md`（包含启动选项、`bundles/craft-app` 从
  `@ipab/web-app-sdk` 迁移至零端口 MCP Apps 嵌入式视图的完整对接指引）。

## Agent 自测记录（验了哪些东西）

- 已使用真实无头 Google Chrome（CDP）连接
  `node examples/embedded-view-demo/run-demo.mjs`
  完成全部 6 项端到端验收场景（6/6 通过，控制台 `0` 错误），详见证据记录于
  `../implementation/Ledger.md`。

## 用户验收指引（6 步对照 AC-01..AC-10）

启动 `node examples/embedded-view-demo/run-demo.mjs`
后，浏览器会自动打开本地 Web UI，请按以下 6 步逐项确认：

1. **宿主能力探测（AC-01）**
   - 确认侧边栏状态徽章显示 `embeddedViews: supported`。
2. **Level 0 —
   HTML 视图、样式隔离、热更新与沙箱/CSP 自检（AC-02、AC-04、AC-05、AC-07）**
   - 确认卡片正常渲染且 iframe 内部背景样式未泄漏至侧边栏。
   - 在顶部栏切换 **Sample** / **Content**，确认 `renders` 递增且 `boot`
     保持不变（零 iframe 重载热更新）。
   - 点击 iframe 内的 **Run Sandbox & CSP Self-Test**，确认
     `window.parent.document`（opaque sandbox `SecurityError`）与
     `fetch('https://example.com')`（`connect-src 'none'`）均被拦截。
3. **Level 1 — 原生 ESM 模块、top-level `await`
   与状态保留热更新（AC-03、AC-04）**
   - 切换至 **Level 1 — Architecture (ESM)**，确认通过原生
     `<script type="module">` 启动且 `bootTimestamp` 由 top-level `await`
     异步填充。
   - 输入过滤关键词并递增 **Local State Counter**，再切换 **Content** /
     **Sample**，确认 `renderCount` 递增的同时
     `bootTimestamp`、过滤词与计数器状态均保留（零重载热更新）。
4. **Level 2 — 故障视图隔离与错误提示（AC-08）**
   - 切换至 **Level 2 — Broken Viewer**，确认状态栏展示清晰的 top-level `await`
     崩溃隔离提示，同时宿主侧边栏与切回 Level 0 / Level 1 保持流畅响应。
5. **缓存命中与快速切换竞态保护（AC-06、AC-08）**
   - 切回 Level 0 与 Level 1，确认 **Host Telemetry** 显示 `cache: HIT`。
   - 点击 **Rapid-Switch Stress Test (0→1→2→0)**，确认最终稳定挂载在 Level 0 且
     `mountSeq` 单调递增。
6. **安全自检面板（AC-09、AC-10）**
   - 点击 **Test Unauthorized CID**：调用 `ipab_embedded_view_load`
     读取已导入 Store 但不在白名单中的真实 CID，确认返回 `DENIED`。
   - 点击 **Test Path Traversal**：探测 `../secret.txt` 与
     `%2e%2e%2fsecret.txt`，确认均返回 `DENIED`。

> **用户验收结论**：用户（@wewei）已于 `2026-12-12` 在
> `agents/esm-viewer-native-support-implementation` @ `cd43228f`
> 上亲手完成本地 Demo 实测并明确确认验收通过（`consensus` /
> `authority: "user"`）。合并至 `main` 与 npm 发包仍保持独立明确授权边界。
