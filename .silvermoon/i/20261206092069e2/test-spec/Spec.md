# 测试规格（索引）：面向 Swarm Owner 的 Hub 运维 Web UI

本测试规格承接
[test-scope/Spec.md](../test-scope/Spec.md)、[technical-spec/Spec.md](../technical-spec/Spec.md)
与 [technical-spec/Supplemental.md](../technical-spec/Supplemental.md)，严格对齐
`hub-client-mvp`（`202612060348e87a`）的 12 端点 `/v1/*`
协议与统一状态根模型；全部实现与自动化测试严格内聚于核心包
`apps/cli`，不依赖外部前端 SDK 包或构建链。

## 公共测试环境与前置条件

- Node.js 版本符合仓库 `.node-version`
  要求，通过 Vitest 单次运行（`pnpm --filter @ipab/cli test` 或根
  `pnpm test`）。
- 自动化测试全部在隔离临时目录中启动真实
  `HubServer`（`127.0.0.1:0`）与真实回环 BFF
  `HubOwnerUiServer`（`127.0.0.1:0`），全程不启动 Kubo、不依赖公网或外部 Variables 服务。
- 使用真实 Ed25519 密钥对（Owner、Hub A / Hub B / 未授权 Hub
  C、已批准成员 M1、待加入申请人 U1 / U2、非成员外部身份）及真实
  `@ipab/ipfs-store` / DAG-CBOR / CARv1 编解码。

## 实现测试（自动化）

- **回环安全与零私钥边界**
  - [TC-01：回环绑定与 Host／Origin／Sec-Fetch-Site 防重绑定校验](./cases/TC-01.md)
  - [TC-02：CSRF 令牌、Nonce 级严格 CSP、XSS 防护与零私钥外泄](./cases/TC-02.md)
  - [TC-03：--read-only 只读模式强制拦截全部写接口](./cases/TC-03.md)
- **Overview 聚合快照与多模式观测**
  - [TC-04：Overview 聚合 API、2 跳信任链验签、历史窗口与邀请命令生成](./cases/TC-04.md)
  - [TC-05：同机 --hub-dir 只读存储统计与远端模式作用域诚实标注](./cases/TC-05.md)
- **Owner 治理流程（BFF 代理对接真实 HubServer）**
  - [TC-06：待审加入请求审批／驳回闭环与 REQUEST_NOT_FOUND 并发冲突恢复](./cases/TC-06.md)
  - [TC-07：成员列表、添加／改权／移除闭环与 Owner 不可变保护](./cases/TC-07.md)
  - [TC-08：HubAuthority 授权／原子轮换／吊销、防 0 密钥自锁与 Epoch 冲突处理](./cases/TC-08.md)
- **身份护栏与降级**
  - [TC-09：远程非 Owner 本机身份识别与写操作拒绝保护](./cases/TC-09.md)

## 部署测试（端到端／手工）

- **远程 `tuanzi` 自托管 Hub 真实浏览器运维**
  - [TC-10：真实浏览器 ipab hub ui --open 运维 tuanzi 远程 Hub 端到端闭环](./cases/TC-10.md)
