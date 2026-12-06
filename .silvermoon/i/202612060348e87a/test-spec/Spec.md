# 测试规格（索引）：Swarm 单中心自托管 Hub 与去 Kubo 客户端（MVP）

本测试规格承接 [test-scope/Spec.md](../test-scope/Spec.md) 与
[technical-spec/Spec.md](../technical-spec/Spec.md)，所有改动与自动化测试均收口于核心包（`apps/cli`，及按需的
`@ipab/ipfs-store`、`@ipab/bundle`），不涉及拆库中的非核心包。

## 公共测试环境与前置条件

- Node.js 版本符合仓库 `.node-version`
  要求，通过 Vitest 单次运行（`pnpm --filter @ipab/cli test` 或根
  `pnpm test`）。
- 自动化测试全部在隔离临时状态目录与 `127.0.0.1:0`
  随机回环端口运行，**全程不启动、不下载 Kubo**，不依赖外部 Variables 服务或公网网络。
- 使用真实 Ed25519 密钥对（Owner、Hub、Member A/B、未授权外部调用方）以及真实
  `@ipab/ipfs-store` / UnixFS / DAG-CBOR / CARv1 编解码。

## 实现测试（自动化）

- **Hub 信任链与统一状态根**
  - [TC-01：Hub 元信息与 2 跳信任链验真](./cases/TC-01.md)
  - [TC-02：headCid 有界历史窗口与自动滑动剪枝](./cases/TC-02.md)
  - [TC-03：HubAuthority 递增更新与旧 Hub 吊销](./cases/TC-03.md)
- **成员治理、Profile 解耦与防 DoS**
  - [TC-04：成员申请审批闭环与成员增删即时生效](./cases/TC-04.md)
  - [TC-05：加入申请入口限流与反滥用保护](./cases/TC-05.md)
  - [TC-06：成员 Profile 自签名更新与文件系统解耦](./cases/TC-06.md)
- **对称批量块层（CARv1）与按需自验证读取**
  - [TC-07：批量 blocks/has、blocks/put 与 blocks/get 契约与边界](./cases/TC-07.md)
  - [TC-08：HubBlockClient 按需拉块、本地缓存与 CID 自验证](./cases/TC-08.md)
- **路径级乐观锁与无冲突自动合并**
  - [TC-09：POST /v1/fs/mutate 不同路径并发合并、幂等与缺块保护](./cases/TC-09.md)
  - [TC-10：POST /v1/fs/mutate 同路径冲突原子拒绝](./cases/TC-10.md)
- **统一鉴权与去 Kubo CLI 闭环**
  - [TC-11：Ed25519 请求头鉴权防重放与零 Kubo CLI 全流程闭环](./cases/TC-11.md)

## 部署测试（端到端／手工）

- **自托管 `tuanzi` HTTPS 接入与多设备协同**
  - [TC-12：tuanzi 自托管 Hub（Tunnel/Tailscale）与零 Kubo 客户端实网闭环](./cases/TC-12.md)
