# 需求规格：Swarm Explorer 适配自托管 Hub 发现与 FS API

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` /
> M3-d）；依赖前置：`202612060348e87a`（`hub-client-mvp`）与
> `2026120607228415`（`hub-fs-api`）。

## 问题背景

现有 `bundles/swarm-explorer` 支持浏览 v7
UnixFS 根目录快照，并在用户显式触发后通过快照中记录的 `configUrl`（旧 Variables
/ Scope 服务）查询远端最新 State。

随着 M1（`hub-client-mvp`）引入单中心自托管 Hub 与去 Kubo 客户端，以及
`2026120607228415`（`hub-fs-api`）规划在 Hub 上提供路径级 `ls` / `stat` /
`search` 能力，Swarm Explorer 需要同步演进以适配新网络拓扑和最新 FS binding /
Artifact
publication 分层语义，同时坚守其核心原则：**不可变快照浏览与远端最新状态查询严格区分，不静默切换版本，不自动联网。**

## 目标与预期结果

1. **适配单中心自托管 Hub 发现与只读浏览**：
   - 支持在零 Kubo 环境下浏览来自自托管 Hub 的 Swarm 快照与目录树；
   - 在获得用户显式触发后，可通过自托管 Hub 发现与检查当前远端最新 HEAD，并清晰展示“当前查看的不可变 State
     CID”与“最近检查到的远端最新 HEAD CID”的差异；
   - 在 Hub 宣告支持 FS
     API（`2026120607228415`）时，利用其单 RTT 目录列举与服务端检索能力提升大树浏览与搜索体验，同时保留本地 CID 自验证能力。
2. **对齐最新对象与保留语义**：
   - 清晰区分普通 FS binding（direct path）与版本化 Artifact（含 `value` /
     `previous` 版本链）；
   - 展示目标内容在本机的可用性与保留（retention）状态，避免把“存在 CID 引用”误示为“本机已持久化保留”。
3. **支持 MCP Apps 与 Web UI 双形态**：
   - 在保持现有独立 Web UI 体验的同时，适配 `@ipab/open-sdk` 的 MCP
     Apps 展示能力（若 M2 已就绪），方便用户在 Agent 对话中直接浏览 Swarm 内容。

## 范围与非目标

### 范围

- `bundles/swarm-explorer`
  对单中心自托管 Hub 元信息发现与远端最新 HEAD 显式检查的适配。
- 对接 `hub-fs-api` 的目录浏览与检索（带能力协商与块层回退）。
- 在详情面板中明确区分 FS binding / Artifact 版本链及本机保留状态。
- 保持对历史 v5/v6/v7 不可变快照的兼容浏览。

### 非目标

- 不将 Swarm Explorer 改造成自动轮询或静默切换版本的实时管理后台。
- 不在浏览器中自动向未确认的远端地址发起网络请求。
- 不在本 Idea 中引入成员审批、权限修改或破坏性写操作（Hub 运维归
  `ipab hub ui`）。

## 验收标准

1. **零 Kubo + 自托管 Hub 浏览闭环**：在零 Kubo 环境中打开自托管 Hub 的 Swarm
   State 快照，可流畅浏览目录、Bundle 与嵌套文件；用户显式点击检查远端状态时，可准确识别是否落后于 Hub 当前 HEAD 并允许手动切换查看。
2. **语义展示准确**：界面明确区分当前快照 CID 与远端 HEAD CID、区分 direct FS
   binding 与 Artifact 版本链、区分本机是否已保留，无误导性绿色状态。
3. **向后兼容与安全边界**：旧不可变快照与内置 `local`
   Swarm 快照仍可正常只读浏览；未获用户显式操作不触发远端检查。
