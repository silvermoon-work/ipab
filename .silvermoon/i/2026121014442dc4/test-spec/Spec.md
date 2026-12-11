# 测试规格（索引）：退役 `variables-worker` 与清理 CLI 旧 P2P / Kubo / Scope Variable 路径

## 公共测试环境与前置条件

- Node.js 版本匹配根 `.node-version`，依赖已通过 `pnpm install` 同步且
  `pnpm-lock.yaml` 与清理后的工作区一致。
- 所有自动化命令在仓库根目录
  `d:\Code\ipab.worktrees\retire-variables-worker-cleanup`
  执行，不依赖任何在线 Swarm 或外网 Kubo 下载。

## 实现测试（自动化）

- **工作区退役与根级配置一致性**
  - [TC-01：工作区退役与无悬空引用验证](./cases/TC-01.md)
- **CLI 旧路径清理与迁移错误提示**
  - [TC-02：旧配置项与已退役旧命令的显式处理](./cases/TC-02.md)
  - [TC-03：`ipab doctor` 零 Kubo 诊断验证](./cases/TC-03.md)
- **核心能力回归（`local` Swarm / 自托管 Hub / Daemon / Swarm Explorer）**
  - [TC-04：`local` Swarm、Daemon 与 Swarm Explorer 回归](./cases/TC-04.md)
  - [TC-05：自托管 Hub v1 协议与控制面 UI 回归](./cases/TC-05.md)
- **Testlab 解耦与保留用例**
  - [TC-06：`packages/testlab` 解耦与 `test/shell-smoke` 验证](./cases/TC-06.md)

## 部署测试（端到端／手工）

- **全仓门禁与包交付验证**
  - [TC-07：全仓 `pnpm check` 与四项覆盖率门槛验收](./cases/TC-07.md)
  - [TC-08：构建后真实 CLI 产物零 Kubo 冒烟验证](./cases/TC-08.md)
