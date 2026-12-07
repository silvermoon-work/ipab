# 需求规格：自托管 Hub 文件系统与检索 API 层（FS API）

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` / Post-GA）。

## 问题背景

在单中心自托管 Hub 与去 Kubo 客户端 MVP（Idea
`202612060348e87a`）中，Hub 的数据面仅暴露极简的批量块层（`POST /v1/blocks/has`、`POST /v1/blocks/get`、`POST /v1/blocks/put`）与路径级写入接口（`POST /v1/fs/mutate`），由 CLI 客户端在本地按需拉块并解析 UnixFS 目录树。

当后续需要支持纯浏览器前端 Web
UI、轻量化第三方客户端，或希望在深层路径列举／状态查询与全文检索场景下减少多跳块拉取 RTT 时，仅靠底层块接口会让前端和轻量客户端承担过重的 UnixFS 解析与索引负担。

因此，本 Idea 独立跟踪在自托管 Hub 上新增面向路径与检索的 **FS API 层**（例如
`/v1/fs/ls`、`/v1/fs/stat`、`/v1/fs/search`
及按需的批量／CAR 读优化），与底层块层形成清晰分层。

## 目标与预期结果

1. **提供面向路径的聚合只读 FS API**：
   - 在 Hub `/v1/`
     接口体系下补充路径级目录列举（`ls`）与路径元信息查询（`stat`），一次 RTT 即可返回目标路径下的条目名称、类型、大小与对应
     `cid`，同时附带当前 `rootCid` 以便需要强校验的客户端随时回溯块树验证。
2. **提供 Hub 侧结构化与全文检索 API**：
   - 复用既有搜索索引与参数语义（`q`、`prefix`、`kind`、`schemaCid`、`limit`、`offset`），在 Hub 上暴露统一的搜索接口，支持 Web
     UI 与无 Kubo 客户端直接检索 Swarm 内容。
3. **服务纯浏览器 Web UI 与轻客户端接入**：
   - 使纯前端 Web
     UI 无需在浏览器内完整实现 UnixFS 目录遍历或维护全量本地索引，即可流畅浏览目录树、查看元信息与发起检索；实际读取内容仍可按
     `cid` 经块层拉取并自验证。

## 范围与非目标

### 范围

- Hub 路径级只读接口（目录列举 `ls`、路径元信息 `stat` 等）。
- Hub 搜索接口（复用并对齐现有 `search` 参数与返回结构）。
- 与 `hub-client-mvp` 既有成员 Ed25519 鉴权、统一错误格式及 `/v1/info`
  `capabilities` 能力协商的衔接。
- 面向 Web UI / 轻客户端的读性能与可选批量／CAR 读优化调研。

### 非目标

- 不替代或破坏 `hub-client-mvp`（Idea
  `202612060348e87a`）已确立的批量块层（`POST /v1/blocks/has|get|put`）与路径级写入接口（`POST /v1/fs/mutate`）。
- 不涉及骨干网多节点 P2P 同步与中心切换（由 Idea `2026120604142a25` 独立跟进）。
- 本阶段不锁定具体分页参数、索引持久化引擎或浏览器端认证交互细节（留待
  `research-scope` 与 `technical-spec` 调研定稿）。

## 验收标准

1. **单 RTT 路径浏览**：已授权客户端调用 Hub 的 FS `ls` / `stat`
   接口，可在单次 HTTP 请求内获取深层目录列表或节点元信息及对应
   `cid`，结果与基于同一 `fsRootCid` 本地解析 UnixFS 树的结果一致。
2. **服务端检索可用**：已授权客户端可通过 Hub 搜索接口按关键字、路径前缀、类型或
   `schemaCid` 检索 Swarm 内容，并在 `POST /v1/fs/mutate` 推进 `HEAD`
   后检索结果及时更新。
3. **鉴权与能力协商一致**：新增 FS 端点沿用 Hub 统一的成员 Ed25519 鉴权与统一错误体，并通过
   `GET /v1/info` 的 `capabilities`
   显式宣告，未启用或旧版 Hub 上客户端可识别能力边界。
