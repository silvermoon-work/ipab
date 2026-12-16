# 需求规格：修复 Artifact 路径 `session_open` 后 `save` 触发虚假 CAS 冲突

> Idea：`2026121613429d15`；alias：`artifact-open-save-cas`。
> 发现来源：在 `local` Swarm 通过 `ipab fs publish` 建立 Artifact 路径
> `ipab://local/towers/hetero-reeval` 后，经 `session_open` 打开并调用 `save`
> 复现。

## 问题背景

在真实验收中，通过 `ipab fs publish` 在 Swarm 路径建立 Artifact（例如
`ipab://local/towers/hetero-reeval`）后，使用 `session_open` 打开该路径并调用
`save` 时，即使路径没有任何并发修改，也会必然报 CAS 冲突：

- 实测现象：
  - `baseCid`：`bafybeicxy6xhri7mmw2f2umqwjr2mvohbuxsh6ka3ktmovr3zfftwafa3u`（解包后的内部 Content
    Bundle CID）
  - `remoteCid`：`bafybeigqghwv3rs3k4oes5esu2vvie7qotbwfcx7hv3h6iakbpcdbojaqm`（路径上实际挂载的原 Artifact
    CID）
  - `localCid`：`bafybeiamtdq74dtwr3hw7uegy74bm4df3hkhdaw34w5lnm76att7dn6gqi`（Editor 保存派生的新 Content
    Bundle CID）
- 源码根因定位（`apps/cli/src/daemon-api.ts`）：
  - `session_open` 解析 Swarm
    URI 指向的 Artifact 节点时，会将 Artifact 解包为内部 Content Bundle
    CID（`canonicalBundleCid`），并在构造 `openTarget` 时直接把该 Content
    CID 填作 `openTarget.initialCid`（即运行期 `liveOpenTarget.baseCid`）；
  - 当会话调用 `saveOpenTarget` 执行 `handleSwarmFsSet({ path, cid, expect })`
    时，CAS 使用 `expect = Content CID` 去比对路径树上的实际节点（Artifact
    CID），导致在无并发修改的情况下必然报虚假 `conflict`；
  - 此外，若直接将裸 Content
    CID 写回原 Artifact 路径，还会破坏该路径原有的 Artifact 包装（元信息、历史链等）。

## 目标与预期结果

1. **消除 Artifact 路径 `session_open` → `save` 的虚假 CAS 冲突**：
   - 明确界定通过 Swarm URI 打开 Artifact 路径时的 `openTarget`
     绑定与保存语义（例如：打开 Artifact 路径时保留外层 Artifact 身份与原 Artifact
     CID 作为 CAS 基线，在 `save` 写回时基于新 Content
     CID 正确派生/更新 Artifact 版本；或明确 Artifact 路径在何种条件下只读/可写，具体方案在
     `research-scope` / `technical-spec` 中与用户对齐）。
2. **保护 Artifact 包装完整性与真实并发冲突检测**：
   - 写回后不得将带 Artifact 包装的路径静默降级覆盖为裸 Content Bundle；
   - 存在真实并发修改（远端 Artifact CID 已变化）时，仍能准确触发 CAS `conflict`
     并返回正确的远端状态，供用户/Agent 处理。
3. **覆盖 `local` Swarm 与 Hub Swarm 路径一致性**：
   - 确保 `local` Swarm 与 Hub Swarm 上的 Artifact 路径及普通 Content
     Bundle 路径在 `session_open`、`save`、Hot
     Exit 草稿恢复等链路下语义一致、不回归。

## 范围与非目标

- **包含**：
  - 梳理并修复
    `apps/cli/src/daemon-api.ts`（及相关 Swarm/Artifact 辅助模块）中 Artifact 路径的
    `openTarget` 构造、`saveOpenTarget` CAS 校验与写回逻辑；
  - 补齐覆盖 Artifact 路径 `session_open` → 无并发 `save` 成功、真实并发 `save`
    冲突、以及普通 Content Bundle 路径回归的自动化测试；
  - 同步更新相关 Open App / Swarm 文档说明。
- **非目标**：
  - 不改变普通非 Artifact（裸 Content Bundle）路径既有的 `save` 与 CAS 语义；
  - 不修改 `@ipab/app-sdk` Layer 0 契约或引入与本问题无关的 Artifact
    Schema 破坏性变更。

## 验收标准

1. 通过 `fs publish` 在 `local` Swarm 创建的 Artifact 路径，经 `session_open`
   打开并修改内容后调用
   `save`，在无并发修改时不再报虚假 CAS 冲突，返回预期结果且路径状态符合技术规格定义（不丢失 Artifact 包装）。
2. 在会话打开后若该 Artifact 路径被外部并发更新，调用 `save`
   能准确检测到真实 CAS 冲突并按约定返回冲突信息。
3. 普通 Content Bundle 路径的 `session_open` → `save`
   与 CAS 冲突测试保持全部通过。
4. 新增自动化测试用例覆盖上述正负向场景，仓库根检查通过。
