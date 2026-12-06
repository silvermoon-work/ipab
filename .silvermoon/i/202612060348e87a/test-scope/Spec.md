# 测试范围：Swarm 单中心自托管 Hub 与去 Kubo 客户端（MVP）

## 实现测试（自动化）

- **Hub 信任链与统一状态根**
  - **身份发现与实时背书**
    - `TC-01：Hub 元信息与 2 跳信任链验真`：验证 `GET /v1/info`
      返回最简 9 字段与有效 `headSignature`，客户端经
      `Owner -> authorityCid -> headSignature`
      验签通过，并拒绝未授权或签名篡改的 Hub
  - **版本包络与有界历史**
    - `TC-02：headCid 有界历史窗口与自动滑动剪枝`：验证
      `headCid`（`{ current, history[] }`）不含宿主密钥／签名、`snapshotCid`
      不含历史链式 Link，且写入超过 `maxHistory`
      后自动滑出最旧快照并可被 GC 回收
  - **Hub 节点授权轮换与吊销**
    - `TC-03：HubAuthority 递增更新与旧 Hub 吊销`：验证
      `POST /v1/authority/update` 强制 Owner 签名与 `authorityEpoch` 严格
      `+1`，吊销旧 Hub 公钥后客户端拒绝被吊销 Hub 的背书
- **成员治理、Profile 解耦与防 DoS**
  - **在线申请、审批与成员增删**
    - `TC-04：成员申请审批闭环与成员增删即时生效`：验证 `requests/create` →
      `requests` → `requests/review`（批准／驳回）以及
      `members/mutate`（添加／改权／移除），被移除成员立即返回
      `403 MEMBER_EXCLUDED` 且不影响其他在线成员
  - **公开申请入口防 DoS**
    - `TC-05：加入申请入口限流与反滥用保护`：验证 `requests/create`
      按 IP 滑动窗口限流（默认忽略未开启 `--trust-proxy`
      时的伪造代理头）、队列容量硬上限、同公钥幂等覆写、可选 `joinCode` 校验及 4
      KiB 请求体上限
  - **成员 Profile 自助更新**
    - `TC-06：成员 Profile 自签名更新与文件系统解耦`：验证
      `POST /v1/profile/update` 校验本人签名与严格递增 `seq`，写入 `profilesCid`
      并在 `GET /v1/membership/members` 可见，且不改动 `fsRootCid`
- **对称批量块层（CARv1）与按需自验证读取**
  - **批量探测、CAR 上传与 CAR 下载**
    - `TC-07：批量 blocks/has、blocks/put 与 blocks/get 契约与边界`：验证 CARv1 批量幂等上传、SHA-256 哈希不匹配拒绝（`400 BLOCK_HASH_MISMATCH`）、单块／整批超限拒绝（`413`）及
      `blocks/get` 达字节上限在完整块边界停止
  - **无 Kubo 按需局部读取**
    - `TC-08：HubBlockClient 按需拉块、本地缓存与 CID 自验证`：验证客户端读取指定路径时仅拉取目标路径缺失块、绝不下载无关子树、本地缓存命中不触发远端请求，且篡改块被
      `verifyBlock` 拒绝
- **路径级乐观锁与无冲突自动合并**
  - **不同路径并发自动合并与幂等**
    - `TC-09：POST /v1/fs/mutate 不同路径并发合并、幂等与缺块保护`：验证不同路径并发提交由 Hub 自动合入最新
      `fsRootCid` 并返回 `{ seq, headCid }`，重复 `idempotencyKey`
      幂等返回，引用缺失块返回 `422 MISSING_BLOCKS`
  - **同路径写写冲突检测**
    - `TC-10：POST /v1/fs/mutate 同路径冲突原子拒绝`：验证并发修改同一路径且
      `expectedCid` 不匹配时整批原子拒绝并返回 `409 PATH_CONFLICT`（含最新
      `seq`、`headCid` 与冲突项），不发生静默覆盖
- **统一鉴权与去 Kubo CLI 闭环**
  - **请求头鉴权与端到端 CLI 操作**
    - `TC-11：Ed25519 请求头鉴权防重放与零 Kubo CLI 全流程闭环`：验证
      `Authorization: IPAB-Ed25519`
      防篡改、时间窗过期与 nonce 重放（`401 UNAUTHORIZED`），以及在未安装／未启动 Kubo 环境下跑通
      `hub init/serve`、`swarm join/connect/profile`、`publish/ls/read/cat/rm`
      基础操作

## 部署测试（端到端／手工）

- **自托管 `tuanzi` HTTPS 接入与多设备协同**
  - **跨设备实网验证**
    - `TC-12：tuanzi 自托管 Hub（Tunnel/Tailscale）与零 Kubo 客户端实网闭环`：在
      `tuanzi` 启动 `ipab hub serve` 并通过 Cloudflare
      Tunnel 或 Tailscale 暴露稳定 HTTPS 域名，在无 Kubo 客户机上验证在线申请、Owner 远程审批、大文件按需读写与多设备并发无冲突写入
