# 部署记录（Ledger）：将自托管 Hub 服务端拆分为独立 App（`@ipab/hub`）

## 部署内容（部署了哪些东西）

- **交付 commit**：`2cbe058`（核心拆分：`@ipab/hub-protocol` + `@ipab/hub` +
  `@ipab/cli` 重构）、`08dee6b`（交付矩阵、`package-smoke`、`publish-npm.yaml`
  与自托管文档）。
- **核心交付包（扩展为 11 个）**：
  - 新增 `@ipab/hub-protocol@0.1.0-rc.0`（`packages/hub-protocol`）
  - 新增 `@ipab/hub@0.1.0-rc.0`（`apps/hub`，可执行命令 `ipab-hub`）
  - 更新 `@ipab/cli`（移除 `ipab hub init` /
    `ipab hub serve`，保留全部客户端与 Owner 远程管理命令）
- **自托管文档入口**：`docs/self-hosted-hub.md`、`apps/hub/README.md`、`docs/reference.md`、`README.md`、`skills/ipab/references/USAGE.md`。
- **回滚说明**：既有 Hub 数据目录（`hub-identity.json`、`hub-state.json`、`blocks/`）保持 100% 字节级兼容，可随时无缝切换。

## Agent 自测记录（验了哪些东西）

1. **打包产物与独立安装运行自测（`pnpm run test-package-smoke`）**：
   - 将全部 11 个交付包通过 `npm pack`
     打包并安装至全新临时目录，验证所有包导出与 `bin --version` 正常；
   - 在独立隔离临时目录（不依赖 `@ipab/cli`）运行
     `ipab-hub init --dir <hubDir> --name smoke-hub --json`，成功返回有效
     `swarmId` / `headCid` / `hubPublicKey` / `owner`；
   - 启动
     `ipab-hub serve --dir <hubDir> --listen 127.0.0.1:0 --json`，通过签名请求
     `GET /v1/info` 验证 HTTP `200` 且 `swarmId` 匹配，随后优雅停止进程。
2. **包规范与全仓门禁自测**：
   - `pnpm run lint-package`：全部 11 个交付包 `publint --strict` 通过；
   - `pnpm check`：根 `format-check`、`build`、`typecheck`、`lint`、`test-ci`
     全绿通过。
3. **跨包联调自测**：
   - `apps/cli/test/hub-mvp.test.ts` 与 `apps/cli/test/hub-ui.test.ts` 通过独立
     `@ipab/hub` 完成 `join` / Owner 审批 / `publish` / `get` / 并发路径合并 /
     `PATH_CONFLICT` / Owner Web UI 闭环；
   - `ipab hub init` / `ipab hub serve` 返回退出码 `2` 的清晰迁移提示。

## 用户验收指引

1. 在本地或目标服务器上运行 `ipab-hub --help`、`ipab-hub init --name "My Team"`
   与 `ipab-hub serve`（可选搭配 `--trust-proxy` / `--join-code` 或 `IPAB_HUB_*`
   环境变量），确认精简参数与启动体验符合预期。
2. 在客户端执行 `ipab hub --help`，确认 `init` / `serve` 已移除且
   `ipab hub init` 返回明确迁移引导；确认
   `ipab hub ui`、`ipab hub request`、`ipab hub member`、`ipab hub authority`
   正常可用。
3. 走查 `docs/self-hosted-hub.md`（Cloudflare Tunnel / Tailscale / Caddy & Nginx
   HTTPS 接入文档），确认满足单人多设备（Agent Team）自托管上线需要。
4. 如需发布 `@ipab/hub-protocol` 与 `@ipab/hub`
   到 npm，请先在 npmjs.org 为两新包配置 Trusted
   Publishing（`silvermoon-work/ipab` / `publish-npm.yaml` / environment
   `npm`），再经独立发布授权打 tag 发布。
