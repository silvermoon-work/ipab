# 调研范围

## 待调研关键问题

| 用户关注 | 调研问题 |
| -------- | -------- |
| [x] | **中心化 Hub 服务的发现机制**：Hub 的 HTTPS 地址如何记录与发布在 Swarm 元信息（如 Variables / Config）中供普通客户端自动发现，且确保后续切换到新中心节点时客户端无需修改 Swarm 身份即可无缝切换？ |
| [x] | **中心化 Hub 的 HTTP/HTTPS 接口定义方式**：Hub 对外暴露哪些标准接口（Trustless Gateway 按需读块／CAR、增量块上传、路径级乐观锁与无冲突自动合并的签名 Mutation 提交、HEAD／元信息与搜索接口），其请求／响应结构、错误与冲突返回格式及版本演进规范如何定义？ |
| [x] | **对现有 Client 的用户可见影响**：客户端去 Kubo 化并切至中心 Hub 接入后，对现有 CLI 命令与参数、安装与首次配置流程、后台 Daemon／状态目录、离线／缓存行为、错误与冲突提示以及 Web App 使用体验有哪些用户可见变化？ |
| [ ] | **Hub 服务形态与自托管部署方式**：中心 Hub 是作为现有 `ipab` CLI/Daemon 的运行模式（复用本机 Kubo 或内置 Blockstore），还是独立服务进程；如何在 `tuanzi` 上运行并通过 Cloudflare Tunnel / Tailscale 暴露标准 HTTPS？ |
| [ ] | **客户端去 Kubo 后的按需读取与 `@ipab/ipfs-store` 适配**：普通客户端在无本地 Kubo 的情况下，如何通过 Hub 的 Trustless Gateway 按需拉取 UnixFS 数据并在本地完成 CID 自验证？ |
| [ ] | **增量块／CAR 上传与大文件传输边界**：无 Kubo 客户端发布或更新大文件时，如何执行缺失块探测（去重）与分片／流式上传，以适配 Cloudflare Tunnel 等反向代理的请求体大小与超时限制？ |
| [ ] | **HTTP 接入层的成员认证与私有内容鉴权**：在普通客户端不再使用 P2P PSK / PeerID 建连的前提下，Hub 的读接口与写接口如何校验 Swarm 成员身份、写权限以及成员被 `exclude` 后的失效边界？ |
| [ ] | **与现有 Swarm 及旧版 Pivot 模式的兼容边界**：MVP 阶段 Hub 模式如何与现有本地／P2P Swarm 共存，是否需要支持存量 Swarm 启用 Hub，以及 MVP 首批需要覆盖的最小 CLI 基础操作清单是什么？ |
