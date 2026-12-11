# 部署记录（Ledger）：将自托管 Hub 服务端拆分为独立 App（`@ipab/hub`）

## 部署内容（部署了哪些东西）

- **交付 commit**：`2cbe058`（核心拆分：`@ipab/hub-protocol` + `@ipab/hub` +
  `@ipab/cli` 重构）、`08dee6b`（交付矩阵、`package-smoke`、`publish-npm.yaml`
  与自托管文档）、`ac624a3`（合并 Phase
  3 对齐 10 包交付矩阵）、`a2846dbe`（验收期间修复 Hub `fs cat`
  路由、点开头单文件发布与 `stateDir` 诊断库白名单）。
- **核心交付包（合并 Phase 3 后共 10 个）**：
  - 新增 `@ipab/hub-protocol@0.1.0-rc.0`（`packages/hub-protocol`）
  - 新增 `@ipab/hub@0.1.0-rc.0`（`apps/hub`，可执行命令 `ipab-hub`）
  - 更新 `@ipab/cli`（移除 `ipab hub init` /
    `ipab hub serve`，保留全部客户端与 Owner 远程管理命令）
- **自托管文档入口**：`docs/self-hosted-hub.md`、`apps/hub/README.md`、`docs/reference.md`、`README.md`、`skills/ipab/references/USAGE.md`。
- **回滚说明**：既有 Hub 数据目录（`hub-identity.json`、`hub-state.json`、`blocks/`）保持 100% 字节级兼容，可随时无缝切换。

## Agent 自测与双机真实部署验收记录

1. **打包产物与独立安装运行自测（`pnpm run test-package-smoke`）**：
   - 将全部 10 个交付包通过 `npm pack`
     打包并安装至全新临时目录，验证所有包导出与 `bin --version` 正常；
   - 在独立隔离临时目录（不依赖 `@ipab/cli`）运行
     `ipab-hub init --dir <hubDir> --name smoke-hub --json`，成功返回有效
     `swarmId` / `headCid` / `hubPublicKey` / `owner`；
   - 启动
     `ipab-hub serve --dir <hubDir> --listen 127.0.0.1:0 --json`，通过签名请求
     `GET /v1/info` 验证 HTTP `200` 且 `swarmId` 匹配，随后优雅停止进程。
2. **包规范与全仓门禁自测**：
   - `pnpm run lint-package`：全部 10 个交付包 `publint --strict` 通过；
   - `pnpm check`：根 `format-check`、`build`、`typecheck`、`lint`、`test-ci`
     全绿通过。
3. **跨机真实部署验证（`office-ubuntu` ↔ Windows 本机）**：
   - 在 `office-ubuntu`（Ubuntu Linux, Node
     `v26.13.1`）的隔离目录独立安装打包产物 `@ipab/hub@0.1.0-rc.0`，确认
     `node_modules/@ipab/` 仅包含
     `bundle`、`hub`、`hub-protocol`、`ipfs-store`（**无 `@ipab/cli`**）；
   - 通过 `ipab-hub init` 与
     `ipab-hub serve --listen 127.0.0.1:18787 --join-code acceptance-2026`
     启动独立服务端，经 SSH 端口转发与本机 Windows `@ipab/cli` 完成 `swarm join`
     → Owner 审批 → `swarm connect` → `swarm status` / `hub member list` →
     `publish` → `fs ls` / `get` / `fs cat` 全链路实测；
   - 验收过程中发现并修复 3 项既有 CLI 缺陷（`a2846dbe`：Hub Swarm `fs cat`
     路由缺失、点开头单文件发布误杀、`console-diagnostics.sqlite` 触发
     `stateDir` 校验报错），用户已亲手验收通过，远端与本机临时测试环境已清理。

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
