# 部署记录（Ledger）

> 本文件是 `deployment`
> 阶段的主入口台账模板（非机器强制），用于记录“部署了哪些东西、验了哪些东西”，可按需调整或在本目录增设支撑文档。默认
> `consensus`：先在既有运维授权下由 Agent
> 自测实际部署结果，提交后由用户亲手操作验证并明确接受，再记录 `deployment` 的
> `accept`（`authority: "user"`）。Check 不会判断部署报告或运行结果的真实性。

## 当前状态（2026-12-06）

**已完成 `@ipab/cli@0.1.0-rc.15` 与 `silvermoon@0.5.0-rc.2` 的 npm `rc`
通道正式发布（Trusted Publishing），并在 `scottwei@tuanzi`
完成真实安装包隔离端到端验证。**

- 冻结发布提交 SHA：`86fde192af7fbe509d6c0af435e4a46bc1a15234`
  （由独立发布分支 `release/0.1.0-rc.15` 校验通过后 fast-forward 合并回
  `origin/main`）。
- 准确发布 SHA 门禁全通过：
  - `release/0.1.0-rc.15` CI（Run `47607263318`）：全通过。
  - `release/0.1.0-rc.15` Release validation（Run `47607264127`）：
    `Exact-SHA validation target`、`Full release / default`、
    `Full release / Node.js 24.11.1`、`Full release / Node.js 22.20.0`、
    `Release verification (v2)` 全通过（含全部 `release-e2e`、D01/D02、
    四项 90% 覆盖率门槛与 `test-package-smoke`）。
  - `main` push CI（Run `47608685875`）：全通过。
- 已有 Idea 级 `setCheckpointAcceptance` 事件将 `deployment` 设为 `delegated`，
  本次在用户明确授权发布最新 RC 与访问 `scottwei@tuanzi` 后完成实际发布、
  远端安装验证与证据留存。

## 部署内容（实际发生）

通过 `publish-npm.yaml`（GitHub Actions Trusted Publishing，`environment: npm`，
`rc` dist-tag，`provenance: true`）逐包发布以下两个改动包（4 个内部依赖包
`@ipab/ipfs-store@0.1.0-rc.7`、`@ipab/bundle@0.1.0-rc.11`、
`@ipab/bundle-builder@0.1.0-rc.11`、`@ipab/web-app@0.1.0-rc.7`
无源码改动且已发布，不重复发布）：

| 包名         | 发布版本      | Dist-tag | Git Tag                 | 冻结 SHA                                   | Trusted Publishing Run    | 结果 |
| ------------ | ------------- | -------- | ----------------------- | ------------------------------------------ | ------------------------- | ---- |
| `@ipab/cli`  | `0.1.0-rc.15` | `rc`     | `@ipab/cli@0.1.0-rc.15` | `86fde192af7fbe509d6c0af435e4a46bc1a15234` | `47609224346`             | 通过 |
| `silvermoon` | `0.5.0-rc.2`  | `rc`     | `silvermoon@0.5.0-rc.2` | `86fde192af7fbe509d6c0af435e4a46bc1a15234` | `47609341995`（重试通过） | 通过 |

说明：`silvermoon@0.5.0-rc.2` 首次触发时因 npm CDN 300s 缓存尚未刷新新发布的
`@ipab/cli@0.1.0-rc.15` 被 `publish-gate` 阻断；待 CDN 刷新确认
`@ipab/cli@0.1.0-rc.15` 可见后，重跑 Run `47609341995` 通过并完成发布。
未修改 `tuanzi`
上用户既有全局安装（`ipab@0.1.0-rc.14`、`silvermoon@0.5.0-rc.0`）
或用户既有默认 state-dir / Swarms（`shazhou-family`、`ai-adventists`）。

## Agent 自测记录（2026-12-06 实测）

### 1. `scottwei@tuanzi` 真实 npm 安装包隔离验证（Linux x86_64，Node v26.14.0）

环境基线（只读核对）：`Linux tuanzi 7.0.0-38-generic x86_64`、`node v26.14.0`、
`npm 11.21.3`、registry `https://registry.npmjs.org/`。所有测试在独立 `/tmp`
临时前缀与隔离 `HOME`、`IPAB_STATE_DIR`、`TASK_CONTENT_CONFIG` 中执行，
结束后验证专属进程退出并清理临时目录。

- **`@ipab/cli@0.1.0-rc.15` 隔离端到端验证**（`/tmp/ipab-rc15-smoke-oopGYc`）：
  - `npm --prefix ... install @ipab/cli@0.1.0-rc.15` 成功，`ipab --version` =
    `0.1.0-rc.15`；`ipab --help` 含 `daemon` 等对象分组入口。
  - `publish reject missing.car --snapshot` 早期拒绝（exit 2），stderr 含
    `fs set NAME --source SOURCE` 迁移指引，且未初始化 `stateDir`。
  - `fs ls --swarm local --swarm local` 拒绝单域重复 `--swarm`（exit 2）。
  - `fs set notes/hello --source sample.md` 直接绑定原始 CID
    `bafybeialed7ybfjinycxd6qval7fxmeu7sv3hhi3juwgmyoux3c4rck554`（`changed: true`）；
    重复同目标 `fs set` 返回 `changed: false`（no-op）。
  - `publish notes/hello sample.md --expect <direct CID>` 生成 Artifact 版本
    `bafybeicf6lqkrqwrpzfi2k4jtj7prek2jyjyonuj57yvhnagi2fwulbixq`
    （`contentCid` 为原 CID）；`get --raw` 的 `entry.json` 确认
    `previous === bafybeialed7ybfjinycxd6qval7fxmeu7sv3hhi3juwgmyoux3c4rck554`。
  - 使用过期 `--expect` 再次 `publish` 返回 exit 3。
  - 验证专属后台 daemon（PID `59365`）已停止退出并删除临时目录。
- **`silvermoon@0.5.0-rc.2` 隔离端到端验证**（`/tmp/sm-rc2-smoke-sjIMV7`）：
  - `npm --prefix ... install silvermoon@0.5.0-rc.2`
    成功，`silvermoon --version` = `0.5.0-rc.2`。
  - 在一次性临时 Git repo（故意缺 `.silvermoon/config.yaml`）运行
    `silvermoon check-project --repo ... --state-dir ... --json`，完成自包含
    direct 资产注入并执行真实离线 Check，返回预期业务失败
    `silvermoon-folder-config-file-valid`（exit 1，`outputCid`:
    `bafybeihz2yh3zcqod4xj7xi5yb7xppiesvwmcwj5gc3i7kdj4och3psrei`）。
  - 通过 `swarm-daemon/endpoint.json` Bearer 鉴权核对 `stateDir`/`pid=59766`
    后调用 `POST /v1/daemon/shutdown`（HTTP 200 `{"ok":true}`），确认 PID
    `59766` 退出并删除临时目录。

### 2. D01 / D02：已通过（Windows 本机 + Linux 三环境 Release validation）

- **D01（built CLI → Daemon 隔离 local smoke）**：Windows 本机与 Linux Release
  validation Run `47607264127`（及前序 `47603804995`）三 Node 矩阵全通过。
- **D02（built Silvermoon 离线注入与检查 smoke）**：Windows 本机（14/14）与
  Linux Release validation Run `47607264127` 三 Node 矩阵全通过。

### 3. D03（已准备远端 Kubo / Linux Docker 夹具）：未在本次环境准备（显式记录）

- 受影响 8 个包（`@ipab/variables-worker` 及 7 个 `@ipab/test-*`）的源码
  `build`、`typecheck`、`test-ci` 已通过（退出 0）。
- 本机 Windows 缺少 `IPAB_TEST_KUBO_ARCHIVE` 且 Docker Desktop Linux Engine
  未运行，本次未额外下载/准备 Testlab Docker 镜像或 Kubo 归档，按 `D03.md`
  纪律明确记录为未执行，不冒充已运行。
