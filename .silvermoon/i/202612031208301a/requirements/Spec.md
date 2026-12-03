# 需求规格：Swarm UnixFS 操作层与 `ipab fs` 命令

## 问题背景

自 State v7 起，Swarm HEAD 已直接指向 IPFS UnixFS 根目录（`dag-pb`），所有共享
Names、Templates、Registry 与 Skills 均作为该目录树下的真实路径挂载。然而当前
CLI 尚未抽象出独立的 Swarm UnixFS 操作层：

- 路径解析、子树列举、路径写入、路径删除（含空父目录裁剪）、浅 CAR 提供、
  Pivot Receipt 获取与 HEAD CAS 提交散落在 `publish`、`templates`、`register` 等
  多个业务流程中，存在重复与耦合；
- 缺少多路径同次 HEAD CAS 原子提交的原语；
- 用户与 Agent 也缺少直接检视与操作 Swarm UnixFS 路径的正式 CLI 命令族。

## 预期目标

1. 在 CLI 内抽象一层独立、干净的 **Swarm UnixFS 操作层**，统一封装基于当前已
   验证快照的路径读取、子树列举、单路径／多路径原子写入与删除（自动裁剪空父
   目录但不删除 `/`）、冲突校验、内容提供、Pivot Receipt 与 HEAD CAS 提交流程。
2. 对外暴露正式的 **`ipab fs`** 命令族（涵盖路径列举、读取／解析、写入／链接、
   删除等基础文件树操作，支持 `--json`、全局 `--swarm` 及 `--refresh`／
   `--no-refresh`），使人与 Agent 可直接按路径操作 Swarm UnixFS 树。
3. 明确区分 FS 层与上层领域逻辑：FS 层只负责路径、CID 链接、根元数据保护与
   原子提交，不耦合具体业务 Bundle 类型校验或 Artifact 版本链包装。

## 范围边界

- **前置依赖**：无（本 Idea 是 `commands-on-unixfs` 与
  `bundle-type-skill-association` 的前置基础）。
- **纳入范围**：
  - Swarm UnixFS 操作层的内部抽象与类型契约（覆盖 v7 UnixFS 根、`local` Swarm
    及现有旧版快照的读取／兼容边界）；
  - `ipab fs` 正式 CLI 子命令、帮助信息与结构化 `--json` 输出；
  - 根级元数据文件（如 `.bundle.yaml`、`.bundle-type.yaml`、根 entry
    JSON）保护，
    防止通过 FS 写入或删除破坏 Swarm Root Bundle 结构；
  - 对应单元测试与使用文档。

## 非目标

- 不在本 Idea 中重构现有的 `publish`、`register`、`templates`、`skills` 实现（由
  `commands-on-unixfs` 承接）。
- 不在本 Idea 中引入 `ipab/skills/global/` 与 `ipab/skills/types/` 目录拆分或
  Bundle 类型 Skill 关联（由 `bundle-type-skill-association` 承接）。
- 不对已有旧版 Swarm（v2–v6）执行隐式数据迁移。

## 验收标准

1. Swarm UnixFS 操作层支持单路径与多路径同次 HEAD CAS 原子提交（写入与删除），
   冲突时按明确条件失败且不静默覆盖。
2. `ipab fs` 命令可在 `local` Swarm 与联网 Swarm（含 Pivot Receipt）下完成路径
   列举、解析、写入、删除及空父目录自动裁剪，且保护根级元数据不可被误改或误删。
3. 不破坏现有任何 Swarm、Pivot、Registry、Templates 或 Skills 行为；新增能力均
   有完整单测覆盖并通过仓库 `pnpm check`。
