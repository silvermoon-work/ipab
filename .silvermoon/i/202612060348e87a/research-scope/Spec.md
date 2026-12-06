# 调研范围

## 待调研关键问题

| 用户关注 | 调研问题 |
| -------- | -------- |
| [x] | **Hub 服务形态与自托管部署方式**：中心 Hub 是作为现有 `ipab` CLI/Daemon 的运行模式（复用本机 Kubo 或内置 Blockstore），还是独立服务进程；如何在 `tuanzi` 上运行并通过 Cloudflare Tunnel / Tailscale 暴露标准 HTTPS？ |
| [x] | **客户端去 Kubo 后的按需读取链路**：普通客户端在无本地 Kubo 的情况下，如何通过 Hub 的 Trustless Gateway（raw block / CAR）按需拉取 UnixFS 数据并在本地完成 CID 自验证，以及 `@ipab/ipfs-store` 需要如何适配？ |
| [x] | **路径级乐观锁与无冲突自动合并协议**：客户端提交单路径／多路径原子 Mutation（含 `expectedCid` 与 `newCid`）的请求格式、签名内容如何定义；Hub 如何在全局 Root 推进时自动合并互不重叠的路径更新，并在同路径冲突时返回精确冲突信息？ |
| [x] | **Hub 地址发现与后续切中心演进接口**：Hub 的 HTTPS 地址如何记录在 Swarm 元信息（如 Variables / Config）中供普通客户端自动发现，且确保底层 UnixFS / CID 存储格式与后续 `backbone-hub-failover` 无缝衔接？ |
| [ ] | **增量块／CAR 上传与大文件传输边界**：无 Kubo 客户端发布或更新大文件时，如何执行缺失块探测（去重）与分片／流式上传，以适配 Cloudflare Tunnel 等反向代理的请求体大小与超时限制？ |
| [ ] | **HTTP 接入层的成员认证与私有内容鉴权**：在普通客户端不再使用 P2P PSK / PeerID 建连的前提下，Hub 的读接口（Trustless Gateway / 搜索）与写接口如何校验 Swarm 成员身份、写权限以及成员被 `exclude` 后的失效边界？ |
| [ ] | **CLI / Daemon / 本地缓存的轻量化改造范围**：去除普通客户端对 Kubo 的强依赖后，CLI 命令集、本地块缓存策略、后台 Daemon 生命周期与 Web App 接入方式分别需要哪些调整？ |
| [ ] | **与现有 Swarm 及旧版 Pivot 模式的兼容边界**：MVP 阶段 Hub 模式如何与现有本地／P2P Swarm 共存，是否需要支持存量 Swarm 启用 Hub，以及 MVP 首批需要覆盖的最小 CLI 基础操作清单是什么？ |
