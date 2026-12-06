# 部署记录（Ledger）

> 本文件是 `deployment`
> 阶段的主入口台账模板（非机器强制），用于记录“部署了哪些东西、验了哪些东西”，可按需调整或在本目录增设支撑文档。默认
> `consensus`：先在既有运维授权下由 Agent
> 自测实际部署结果，提交后由用户亲手操作验证并明确接受，再记录 `deployment` 的
> `accept`（`authority: "user"`）。Check 不会判断部署报告或运行结果的真实性。

## 当前状态（2026-12-06）

**本轮已完成 D01/D02 本机与 Linux Release validation 自测验证；尚未执行 npm
RC 发布、tuanzi 远端部署或 D03 远端夹具测试，暂不接受 `deployment`。**

- Idea `202612050208f4a6` 实现提交已落入 `origin/main`：
  准确实现与验证 SHA 为 `42120ac7a7a3f7844a8b77eecb7e6afb8e7f0291`
  （详见 [实现台账](../implementation/Ledger.md)）。
- 该准确 SHA 的远端验证均已通过：
  - Main CI（Run `47603785691`）：`Quality default`、`Node.js 24.11.1`、
    `Node.js 22.20.0`、`CI verification (v2)` 全通过。
  - Release validation（Run `47603804995`）：`Exact-SHA validation target`、
    `Full release / default`、`Full release / Node.js 24.11.1`、
    `Full release / Node.js 22.20.0`、`Release verification (v2)` 全通过
    （含全部 `release-e2e`、D01/D02、四项 90% 覆盖率与 `test-package-smoke`）。
- 尚未执行 npm 发布或 `tuanzi` 部署：
  - npm 发布需要用户对**准确包名、目标版本与冻结 SHA**的明确独立授权；
    `deployment: delegated` 不自动授予 npm 发布或远端设备修改权限。
  - D03 远端 Kubo / Linux Docker 夹具在本机 Windows 环境缺失，明确标记
    **blocked/unverified**。
  - `tuanzi` SSH 认证此前失败（`Permission denied`），尚未解除。

## 部署内容（实际发生与候选计划分开）

### 实际发生

- `apps/cli/package.json` 当前版本仍为 `@ipab/cli@0.1.0-rc.13`，未修改。
- 未尝试 npm 发布；未创建／移动／推送 release tag，未修改 registry／dist-tag。
- 未连接或修改 `tuanzi` 的程序、daemon、Swarm、身份、服务或配置。

### 仅候选计划，待用户明确授权后执行

1. **候选包与版本**：`@ipab/cli@0.1.0-rc.14`（以及若需同步发布的 `silvermoon`
   或其他内部包，须逐包核对并分别取得明确授权，绝不递归自动发布）。
2. 明确授权准确包、版本与冻结 commit 后，通过既有 `publish-npm.yaml` Trusted
   Publishing workflow 在 `rc` 通道发布；发布前确认目标 SHA 已在 `origin/main`
   上通过完整 Main CI 与 Release validation。
3. 发布成功后，在 `tuanzi` SSH 认证就绪并获得独立设备运维授权后，先只读记录设备
   现状与回滚基线，再安装验证并记录实际部署证据。

## Agent 自测记录（2026-12-06 实测）

### D01 / D02：已通过（Windows 本机 + Linux Release validation）

- **D01（built CLI → Daemon 隔离 local smoke）**：
  - Windows 本机：`pnpm --dir apps/cli test test/daemon-api.test.ts` 中
    `D01` 通过，验证 `publish --snapshot` 早期拒绝（exit 2）、`fs set --source`
    原始直接绑定、`publish` 对 App/Meta 生成 Artifact 版本、stderr 迁移提示、
    `exec` opaque 尾部透传、`register set` + `open`、旧 direct target 迭代为
    `previous`、stale expect 退出 3、同 PID daemon 复用及鉴权
    `/v1/daemon/shutdown`。
  - Linux 三 Node 矩阵：Release validation Run `47603804995` 全通过。
- **D02（built Silvermoon 离线注入与检查 smoke）**：
  - Windows 本机：`pnpm --dir silvermoon/cli test test/cli.test.ts` 14/14 通过
    （32.37s），验证自包含 built Silvermoon 离线 direct 资产注入、重复幂等、
    旧 raw/Artifact 基线升级、用户冲突保护、真实 `check-project`
    执行及鉴权关闭。
  - Linux 三 Node 矩阵：Release validation Run `47603804995` 全通过。

### D03（已准备远端夹具）：blocked/unverified

- 受影响 8 个包（`@ipab/variables-worker` 及 7 个 `@ipab/test-*`）的源码
  `build`、`typecheck`、`test-ci` 已通过（退出 0）；这仅证明源码/断言合法，
  不替代真实远端/Docker 执行。
- 本机 Windows 只读前提检查（2026-12-06）：
  - `IPAB_TEST_KUBO_ARCHIVE` 为空（未准备本地 Kubo 归档）。
  - `docker version` 失败（`npipe:////./pipe/dockerDesktopLinuxEngine` 不存在，
    Linux Docker Engine 未运行）。
  - 按 `D03.md` 纪律未擅自下载/安装/拉取镜像，明确标记 **blocked/unverified**。

### `tuanzi` SSH（先前只读尝试，待解除）

- 先前只读探测：
  `ssh -o BatchMode=yes -o ConnectTimeout=10 tuanzi 'uname -s; command -v node; node --version; command -v ipab; ipab --version'`
  返回退出 255（`Permission denied (publickey,password)`）。本次未重试或改动认证配置。

## 下一步阻塞解除条件

请用户确认以下任一推进路径后继续完成 `deployment` 接受：

1. 明确授权发布目标包与版本（如 `@ipab/cli@0.1.0-rc.14`）及对应冻结 SHA，并解除
   `tuanzi` SSH 认证阻塞，完成实际发布与 `tuanzi` 部署验证后记录 `deployment`
   `submit` 与 `accept`；或
2. 若本轮仅以本机与三环境 CI 的 D01/D02 验证作为交付范围、暂不执行 npm 发布与
   `tuanzi`/D03 远端部署，请用户明确确认该裁定后再记录 `deployment` 接受。
