# 测试规格（索引）：App SDK Hierarchy 总追踪验收

## 公共测试环境与前置条件

- 仓库 `main` 分支已合入 Phase 1（`202612090906ae07`）、Phase
  2（`202612090906962a`）与 Phase 3（`2026120909067f73`）全部提交。
- 使用仓库 `.node-version` 指定的 Node 版本与 `packageManager` 指定的 `pnpm`。

## 实现测试（自动化）

- **三层 App SDK Hierarchy 与依赖单向性**
  - [TC-01：三层 SDK 依赖单向性与已下线包零残留校验](./cases/TC-01.md)
  - [TC-02：整仓 `pnpm check` 与 8 包交付校验回归](./cases/TC-02.md)

## 部署测试（端到端／手工）

- **三阶段子 Idea 闭环与真实运行验证**
  - [TC-03：Phase 1–3 子 Idea 闭环与三类 App 端到端验收核对](./cases/TC-03.md)
