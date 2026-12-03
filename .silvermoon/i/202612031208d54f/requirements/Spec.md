# 需求规格：将现有领域命令映射到 Swarm UnixFS 操作层

## 问题背景

在 `swarm-unixfs-layer` 沉淀了独立的 Swarm UnixFS 操作层之后，现有的核心领域
命令——`publish`、`register`、`templates` 与 `skills`（除面向本机 Agent 安装的
`skills sync` 外）——在底层本质上都是对 Swarm UnixFS 路径的读写与提交，但目前
仍各自维护独立的快照遍历、路径拼装、目录更新与 HEAD CAS 逻辑，导致：

- 同一套路径提交与并发重试逻辑在多处重复实现；
- 后续在 `skills` 或其他领域扩展新路径操作（如多路径原子写入）成本高、易出现
  行为不一致。

## 预期目标

1. 将现有的 `publish`、`register`、`templates` 与 `skills`（读取／发现侧）统一
   重构为构建在 Swarm UnixFS 操作层之上的**领域薄封装**：
   - **`publish`**：保留本地来源解析、普通内容 Artifact 版本链包装（`value`／
     `previous`／`timestamp`）与 App／Meta 直连判定，底层路径读取、冲突校验与
     HEAD 提交委托给 UnixFS 操作层。
   - **`register`**：保留 `meta.registryPath` 解析、canonical `schemaCid` 与精确
     App Bundle 类型校验，底层列举、读取、写入与删除委托给 UnixFS 操作层。
   - **`templates`**：保留 `meta.templatePath` 解析、模板类型校验与 Artifact 发
     布逻辑，底层路径读写与删除委托给 UnixFS 操作层。
   - **`skills`**：保留 `meta.skillPath` 解析、Skill 类型与 `SKILL.md` 校验及本
     机安装状态关联，底层快照路径枚举委托给 UnixFS 操作层；`skills sync` 的本机
     安装逻辑保持独立。
2. 消除各领域命令中重复的 UnixFS 路径更新、浅 CAR 提供、Pivot Receipt 与 HEAD
   CAS 样板代码。

## 范围边界

- **前置依赖**：依赖 `swarm-unixfs-layer`（`202612031208301a`）完成。
- **纳入范围**：
  - `publish`、`register`、`templates`、`skills` 的内部实现迁移至 Swarm UnixFS
    操作层；
  - 清理已被统一抽象替代的重复底层辅助函数；
  - 补齐必要的回归测试，验证映射前后外部行为完全等价。

## 非目标

- 不改变 `publish`、`register`、`templates`、`skills` 的现有 CLI 语法、参数、
  退出码、JSON 输出契约或存储路径布局。
- 不在本 Idea 中引入 `ipab/skills/global/` 与 `ipab/skills/types/` 目录拆分或
  Bundle 类型 Skill 关联（由 `bundle-type-skill-association` 承接）。
- 不调整 `skills sync` 的本机安装机制与安全边界。

## 验收标准

1. `publish`、`register`、`templates` 与 `skills` 全部通过 Swarm UnixFS 操作层完
   成路径读写与提交，消除重复的 HEAD CAS／UnixFS 路径拼装实现。
2. 所有现有 CLI 行为（含 v7 UnixFS 根、旧版快照兼容、`local` Swarm、Pivot
   Receipt、冲突错误码与 `--json` 输出）保持 100% 兼容，无行为回归。
3. 仓库全量单测与 `pnpm check` 全部通过。
