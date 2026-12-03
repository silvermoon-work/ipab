# 需求规格：Bundle 类型关联 Skill

## 问题背景

目前 IPAB 已支持在 Swarm 中为特定 Bundle 类型（`schemaCid`）注册默认打开的 App
Bundle（`ipab/registry/<schemaCid>`），让人与 Agent 可以通过 `ipab open` 打开内
容；同时也支持通过 `ipab/skills/` 在 Swarm 内共享和同步通用 Agent Skills。

但两者尚未在“内容类型”层面建立连接：当 Agent 拿到一个特定类型的 Bundle 时，
无法从 Swarm 中按类型发现用于理解、编辑或消费该类型内容的专用 Skill；同时将
Skill 直接写死在 `.bundle-type.yaml` 中会导致每次 Skill 迭代都改变类型 CID，
破坏历史内容与类型契约的稳定性。

## 预期目标

1. **拆分 `skillPath` 目录结构**（不改动 `registryPath`，不升级 Swarm Root
   Schema）：
   - `<skillPath>/global/<skill-name>`：随 `skills sync` 与 daemon 同步安装到本
     机 Agent 的全局通用 Skill（新建 Swarm 与 `local` Swarm 的内置 seed 路径改
     为 `ipab/skills/global/ipab`）。
   - `<skillPath>/types/<schemaCid>`：按 Bundle 类型 **1:1** 关联的专用 Skill
     Bundle CID（直接链接，要求目标为精确 Skill 类型且含合法 `SKILL.md`）。
   - **空目录兼容**：读取 `global/` 或 `types/` 时，若对应子目录不存在则视为空
     列表，不报错；不编写旧平铺路径的自动迁移代码（现有设备手工迁移即可）。
2. **扩展 `ipab skills` 命令族**（风格与 `register`／`templates` 对齐，底层复用
   Swarm UnixFS 操作层的多路径原子提交）：
   - `ipab skills set <SKILL> [--global] [--type <SCHEMA>]... [--replace]`：校验
     Skill Bundle（支持 CID、Swarm URI、本地 `.car` 或 Skill 目录），支持一条命
     令原子写入 `global/<name>` 与一个或多个 `types/<schemaCid>`（至少指定一个
     目标；已存在不同 CID 时需 `--replace`，相同 CID 幂等）。
   - `ipab skills remove [--global <NAME>] [--type <SCHEMA>]...`：在同一次 HEAD
     提交中原子移除指定目标（至少指定一个目标；缺失时报错，不删除底层内容与本
     机已安装文件）。
   - `ipab skills list [--refresh | --no-refresh]`：同时展示当前 Swarm 的 Global
     Skills（含安装状态）与 Type Skills（`TYPE CID → SKILL NAME / SKILL CID`）。
   - `ipab skills show <SCHEMA_OR_CONTENT> [--refresh | --no-refresh]`：支持传入
     类型 CID 或内容 Bundle 引用（自动解析其 `schemaCid`），查询并返回关联的
     Skill 名称、CID 与描述，供 Agent 按类型一键发现。
   - `ipab skills sync`：仅扫描并同步安装 `<skillPath>/global/*`。
3. **Daemon 与状态同步**：
   - `ipab daemon` 继续同步安装 `<skillPath>/global/*` 到本机 universal；
   - 对 `<skillPath>/types/*` 仅校验并 retain 到本地 Store，不全局安装到本机
     Agent 目录，保证 Agent 按类型查到后可随时离线读取。
   - 更新 `swarm status` 的计数逻辑以准确反映新目录结构。
4. **文档与内置 Skill**：
   - 同步更新 `docs/swarm-meta.md` 与内置 `skills/ipab/references/USAGE.md`，说
     明新的目录结构与 `ipab skills` 完整用法。

## 范围边界

- **前置依赖**：依赖 `swarm-unixfs-layer`（`202612031208301a`）与
  `commands-on-unixfs`（`202612031208d54f`）完成。
- **纳入范围**：
  - `<skillPath>/global/` 与 `<skillPath>/types/` 读写与校验逻辑；
  - 新 Swarm／`local` Swarm 内置 `ipab` Skill seed 路径更新；
  - `ipab skills list/show/set/remove/sync` CLI 能力与 `--json` 输出；
  - Daemon 同步与本地 Store retain；
  - 对应单元测试与文档更新。

## 非目标

- 不修改 `ipab/registry/` 路径结构或 `ipab register`／`ipab open` 行为。
- 不修改 `.bundle-type.yaml` 协议，不将 Skill 打入 Bundle 类型定义。
- 不在本 Idea 中实现“Bundle Type 分享包（Type Kit）”打包与导入能力（留待后续
  独立 Idea）。
- 不为单个 `schemaCid` 支持 1:N 多 Skill 绑定。
- 不自动把 `types/` 下的 Skill 安装到本机全局 Agent 目录，也不执行 Skill hooks。

## 验收标准

1. 可通过单条 `ipab skills set` 命令同时或分别将 Skill 写入 `global/` 与
   `types/<schemaCid>`，并可通过 `ipab skills remove` 原子移除；冲突与幂等行为
   符合预期。
2. `ipab skills list` 与
   `ipab skills show`（含传入内容 Bundle 引用自动解出类型）
   能准确返回关联 Skill 信息；当 `global/` 或 `types/` 目录不存在时按空处理不报
   错。
3. `ipab skills sync` 与 daemon 仅将 `global/*` 安装到本机 Agent，同时将
   `types/*` 校验并 retain 到本地 Store。
4. 新建 Swarm 与 `local` Swarm 的 seed 使用
   `ipab/skills/global/ipab`；相关单测、
   文档与 `pnpm check` 全部通过。
