# 测试范围：退役 `variables-worker` 与清理 CLI 旧 P2P / Kubo / Scope Variable 路径

## 实现测试（自动化）

- **工作区退役与根级配置一致性**
  - `TC-01 workspace-retirement-and-no-dangling-refs`：验证
    `bundles/variables-worker`、`bundles/cf-tools`
    及 7 个旧 Docker 用例目录已移除，根配置、`pnpm-lock.yaml`、`packages/bundle`
    与 `release-validation.yaml` 无悬空引用且全仓构建与类型检查通过。
- **CLI 旧路径清理与迁移错误提示**
  - `TC-02 legacy-config-and-commands-rejected-cleanly`：验证 `pointers.service`
    / `pointers.apiKey` 已从 `config`
    键集移除、残留旧配置字段不导致正常命令崩溃，且调用已退役的旧 Scope/Pivot 命令（如
    `swarm create`/`approve`/`exclude`/`pivot`/`replicate`/`request`）返回清晰非零迁移错误。
  - `TC-03 doctor-zero-kubo`：验证 `ipab doctor`
    完全零 Kubo 依赖，不再检查或安装托管 Kubo，同时保留身份、存储权限、`local`
    Swarm 与 Hub 健康诊断。
- **核心能力回归（`local` Swarm / 自托管 Hub / Daemon / Swarm Explorer）**
  - `TC-04 local-swarm-and-daemon-regression`：验证 `local`
    Swarm 的发布、搜索、读取、Daemon IPC/MCP、模板/Skill 同步与
    `swarm-explorer`（`local` 与 Hub 模式）全部通过自动化测试。
  - `TC-05 hub-mvp-and-ui-regression`：验证自托管 Hub
    v1 服务端、客户端接入（`swarm join`/`connect`）、读写冲突与 Hub
    UI 自动化测试全部通过。
- **Testlab 解耦与保留用例**
  - `TC-06 testlab-and-shell-smoke`：验证 `packages/testlab` 解除
    `variables-worker`/Kubo 依赖后自身全部单测与 `test/shell-smoke` 完整通过。

## 部署测试（端到端／手工）

- **全仓门禁与包交付验证**
  - `TC-07 full-repo-check-and-coverage`：验证在当前工作区执行根
    `pnpm check`（含
    `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）与
    `pnpm test-coverage` 全绿。
  - `TC-08 cli-smoke-zero-kubo`：验证构建后的真实 CLI 产物在隔离状态目录下运行
    `ipab doctor --json`、`ipab swarm list`、`ipab hub --help`
    及已退役旧命令的真实输出符合零 Kubo 与迁移指引预期。
