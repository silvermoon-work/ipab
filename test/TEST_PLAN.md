# E2E Test Plan

顶层 `test/` 目录存放项目级 E2E 测试源码 workspace packages。

- **定位**：这些用例用于手工触发运行（基于 `@ipab/testlab`
  离线 Node + `@ipab/cli` Docker 容器环境），**不作为任何自动 CI 或 release
  gate**。
- **结构**：每个子目录是一个由
  [bundles/testcase-template](../bundles/testcase-template/README.md)
  渲染生成的 private workspace
  package；源码受版本管理，构建产物（`dist/`）与运行报告（`.test-work/`）不提交 Git。
- **时限边界**：各业务步骤的合理超时在用例源码（`src/testcase.ts`）中按 step 声明；Docker 启动与健康就绪时限由 Testlab 命令默认（120s）及
  `--startup-timeout` 控制，不写进用例 YAML。

## 进度总览

- [x] **基线验证**：[`shell-smoke`](./shell-smoke/README.md)
      — 单节点基础 Shell 状态保持与断言链路（当前保留的基线用例）

## 已退役的旧用例

随 `variables-worker` 与 CLI 旧 P2P / Kubo / Scope
Variable 路径退役，以下 7 个旧 Kubo/Pivot Docker 用例目录已移除：

- `swarm-onboarding-publish`
- `pivot-bridge-overlap`
- `pivot-search-incremental`
- `member-role-and-exclude`
- `publish-cas-conflict`
- `daemon-sync-assets`
- `bundle-app-roundtrip`

后续针对自托管 Hub 与内置 `local` Swarm 的新 E2E 用例将在需要时按
`testcase-template` 单独补充。

## 现存用例

### 基线

#### 1. `shell-smoke`（保留）

- **拓扑**：单节点 `a`，无额外数据网络。
- **验证点**：验证模板渲染、Test Case
  Bundle 构建、原生 Shell 会话状态保持、宿主断言执行与自动清理全链路。

## 手工构建与运行

从仓库根目录执行：

```powershell
# 1. 构建测试包（生成 dist/case/ 与 dist/testcase.car）
pnpm exec turbo run build --filter=@ipab/test-<name>

# 2. 手工运行（需已准备 ipab-testlab:local 镜像）
node packages\testlab\dist\bin.js run test\<name>\dist\case --trust --json
```

如宿主机 Docker 冷启动较慢，可附加 `--startup-timeout 180000`
仅放宽基础设施启动阶段时限。
