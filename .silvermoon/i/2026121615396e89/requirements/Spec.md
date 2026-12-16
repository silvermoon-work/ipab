# 需求规格：单父会话并发嵌入上限（`maxEmbedsPerParent`）可配置且支持关闭

> Idea：`2026121615396e89`；alias：`configurable-embed-limit`。
> 发现来源：在 `silvermoon-work/ipab-incubator` 中验收 `@ipab/tower-app`
> 切层保活（Keep-Alive）时，超过 4 层即触发 `EMBED_QUOTA_EXCEEDED`。

## 问题背景

当前 IPAB Daemon 对单个父会话可同时挂载的嵌入子会话数量采用硬编码上限：

- `apps/cli/src/daemon-embed-session.ts` 第 191–192 行将
  `DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedsPerParent` 硬编码为 `4`；
- 第 747–754 行的 `resolveEmbedLimitsConfig` 使用 `assertPositiveInteger`
  强制要求其为正整数，且目前未暴露给 `ipab config` 或 Daemon 运行期配置；
- 第 1091–1097 行在挂载新子会话时检查
  `parent.childEmbedIds.size + pending >= this.limits.maxEmbedsPerParent`，超出即直接以
  `EMBED_QUOTA_EXCEEDED` 拒绝。

当多层级容器型 Open App（如 Tower）对已访问层级做 Keep-Alive
保活时（例如包含 5 层以上的项目），用户无法在不修改源码的情况下调高或关闭该上限。

## 目标与预期结果

1. **将 `maxEmbedsPerParent` 变为宿主可配置项**：
   - 支持通过 IPAB 宿主配置（如 `ipab config` /
     Daemon 配置，具体键名、来源优先级与是否支持免重启生效在 `research-scope` /
     `technical-spec` 中对齐）调整单个父会话的最大并发嵌入子会话数；
   - 保留合理的默认保护值（默认仍为正整数，不改变未显式配置时的保守保护基线）。
2. **支持显式关闭该并发数量限制**：
   - 允许宿主机用户显式配置为“无上限 / 关闭限制”（具体表示方式如 `0`、`null`
     或 `"unlimited"` 在技术规格中统一确定）；
   - 关闭后，Daemon 不再因并发嵌入数量触发
     `EMBED_QUOTA_EXCEEDED`，由宿主机实际资源承载，同时防环、防自嵌入与会话生命周期清理机制继续生效。
3. **严格的输入校验与清晰的诊断行为**：
   - 非法配置值（如负数、非整数字符串等）应被明确拒绝，不静默放开；
   - 当配置为有限上限且触及上限时，继续返回 `EMBED_QUOTA_EXCEEDED`
     并附带当前生效的 `maxEmbedsPerParent` 诊断信息。

## 范围与非目标

- **包含**：
  - `apps/cli/src/daemon-embed-session.ts`（`EmbedLimitsConfig`、`resolveEmbedLimitsConfig`
    及配额检查逻辑）支持可配置上限与显式关闭上限；
  - 宿主配置透传、校验与对应文档更新；
  - 覆盖默认上限、自定义正整数上限、显式关闭上限（超过 4 个并发挂载成功）以及非法配置拒绝的自动化测试。
- **非目标**：
  - 不改变 `session.embed` 权限授权模型、防环/防自嵌入规则或只读附件隔离边界；
  - 不在本 Idea 中引入跨父会话全局配额调度或自动 LRU 驱逐策略（保活/淘汰策略由宿主 App 自行决策）。

## 验收标准

1. 未修改配置时，默认行为保持兼容，单父会话并发嵌入达到默认上限仍返回
   `EMBED_QUOTA_EXCEEDED`。
2. 宿主将上限配置为自定义正整数 `N` 后，单父会话可并发挂载最多 `N` 个子会话，第
   `N + 1` 个返回 `EMBED_QUOTA_EXCEEDED` 且错误信息反映实际配置值 `N`。
3. 宿主显式关闭该限制后，单父会话可并发挂载超过默认上限（如 `>= 5`
   个）的子会话而不再触发 `EMBED_QUOTA_EXCEEDED`，且 `detach`
   与父会话关闭时的级联清理仍正常生效。
4. 非法配置值被明确拒绝；相关文档更新到位，仓库根检查通过。
