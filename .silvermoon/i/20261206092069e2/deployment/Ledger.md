# 部署记录（Ledger）

## 部署版本与环境

- **核心实现提交**：`6189de0d8fed10a3ee1b5ff4458b54312da18c3e`（在初始实现
  `322fdde75327557f6b97f6052888c9b30b23c3dd` 与组件库升级
  `fb0423036bf8a6f6a2e2bb3e4714ed9cad5abe0f` 基础上应用 Option A
  UI 精简，主表面以授权 Hub 数量与活跃状态替代 Epoch 术语并保留底层
  `authorityEpoch` 并发保护，产出 `@ipab/cli@0.1.0-rc.16`
  的 `apps/cli/dist/main.js`、`apps/cli/dist/hub-ui/hub-ui.js`（408,264 B）与
  `apps/cli/dist/hub-ui/hub-ui.css`（59,077 B））
- **边界与发布状态**：改动严格收口在 `apps/cli`（所有前端 UI 依赖仅列于
  `devDependencies`），`ipab hub serve` 零 UI 路由，零外部 CDN/字体请求，未向
  npm 发布。

## 自动化与包校验

| 校验项                                              | 结果                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| `pnpm --filter @ipab/cli build`                     | 通过（生成 `dist/hub-ui/hub-ui.js` 408,264 B + `hub-ui.css` 59,077 B）    |
| `pnpm --filter @ipab/cli lint-package`（publint）   | 通过（0 warnings / 0 errors）                                             |
| `pnpm --filter @ipab/cli test test/hub-ui.test.ts`  | 14/14 通过（覆盖 `TC-01`–`TC-09`、静态资源安全头及 7 项代码审查回归）     |
| `pnpm --filter @ipab/cli test test/hub-mvp.test.ts` | 12/12 通过                                                                |
| `pnpm check`（全仓 format/build/static/lint/test）  | 通过（48/48 tasks；`@ipab/cli:test-ci` 51 files / 688 passed / 0 failed） |

## 真实构建产物端到端实测（`TC-10` Agent 自测证据）

### 本地实测

启动
`node apps/cli/dist/main.js hub ui <hub-url> --owner <owner> --port 0`（严格绑定
`127.0.0.1`）：

- 连续两次 `GET /` 返回 `200` HTML 且每次 CSP nonce 独立（`18202450…` ≠
  `4d63b5e6…`），响应中零私钥泄露。
- `GET /api/snapshot` 返回
  `trust.verified=true`、`session.writable=true`、`members`、`requests`、`authority`
  与可复制 `invites.joinCommand`。
- 携带 CSRF Token + `Origin` + `Sec-Fetch-Site: same-origin` 依次执行：
  - `POST /api/requests/review`：批准 Client C，`seq=10`；
  - `POST /api/members/mutate`：降级只读 `seq=11` 并移除 `seq=12`；
  - `POST /api/authority/update`：授权第 2 个 Hub 公钥，`authorityEpoch=2`、`seq=13`，并经独立客户端
    `swarm status` 确认。
- 核实 `hub serve` 的 `GET /` 持续返回 `401`（无 UI 暴露）。

### 跨机 `tuanzi` 联调

- Windows 本地启动 `ipab hub ui` 连接通过 SSH 转发的 `tuanzi` 隔离 Hub，验证
  `trust.verified=true`。
- 在 BFF 中批准 Windows 零 Kubo 客户端加入（`seq=2`），并观察到后续发布推进至
  `seq=3`。

## 待用户最终验收事项

请用户在浏览器亲自运行 `ipab hub ui --open`
体验 4 个 Owner 视图交互并确认是否接受 `deployment`。
