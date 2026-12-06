# 测试范围：面向 Swarm Owner 的 Hub 运维 Web UI

## 实现测试（自动化）

- **回环安全与零私钥边界**
  - **DNS-Rebinding、跨站来源与请求体护栏**
    - `TC-01：回环绑定与 Host／Origin／Sec-Fetch-Site 防重绑定校验`：验证 BFF 仅监听
      `127.0.0.1`，拒绝非回环 `Host`、跨站 `Origin`、写请求缺失
      `Origin`、跨站／跨端口 `Sec-Fetch-Site`、非 JSON `Content-Type` 及超 32
      KiB 请求体
  - **CSRF、CSP Nonce 与零私钥外泄**
    - `TC-02：CSRF 令牌、Nonce 级严格 CSP、XSS 防护与零私钥外泄`：验证写接口强制恒定时间校验进程级
      `X-IPAB-CSRF-Token`，页面下发每请求随机 `script-src 'nonce-...'`
      严格 CSP 与安全头，HTML／API／错误响应零私钥字节外泄，且不可信申请与 Profile 文本纯文本防 XSS 渲染
  - **只读模式与写操作阻断**
    - `TC-03：--read-only 只读模式强制拦截全部写接口`：验证显式 `--read-only`
      启动后，即使本机持有 Owner 私钥也标记
      `writable: false`，全部 BFF 写路由返回 `403 READ_ONLY_MODE`
      且前端禁用写操作
- **Overview 聚合快照与多模式观测**
  - **2 跳信任链验签与快照缓存**
    - `TC-04：Overview 聚合 API、2 跳信任链验签、历史窗口与邀请命令生成`：验证
      `GET /api/snapshot` 完成 9 字段 `info` 与
      `headCid -> snapshotCid -> authorityCid`
      2 跳验签、不可变块 LRU 缓存复用、有界 `history[]` 变更派生、`limits`
      与邀请命令生成，并在背书篡改或未授权 Hub 时阻断写操作
  - **同机本地存储可观测性与远端边界**
    - `TC-05：同机 --hub-dir 只读存储统计与远端模式作用域诚实标注`：验证
      `--hub-dir` 模式只读采集 `hub-state.json`（`maxHistory`）与
      `blocks/blocks/` 块数／磁盘字节且不读取 `hub-identity.json`
      私钥，远端模式诚实标注本地存储指标不可达而不捏造数值
- **Owner 治理流程（BFF 代理对接真实 HubServer）**
  - **待审加入请求队列**
    - `TC-06：待审加入请求审批／驳回闭环与 REQUEST_NOT_FOUND 并发冲突恢复`：验证经 BFF 代理拉取真实
      `HubServer` 待审队列，完成按权限（`read+write` /
      `read`）批准、驳回及重复处理返回 `404 REQUEST_NOT_FOUND` 的完整闭环
  - **成员与权限管理**
    - `TC-07：成员列表、添加／改权／移除闭环与 Owner 不可变保护`：验证经 BFF 代理查看成员及自签名 Profile、添加成员并自动清理同名待审项、切换读写／只读权限、移除成员即时生效（`403 MEMBER_EXCLUDED`），以及 Owner 行不可修改／移除保护
  - **Hub 授权密钥治理**
    - `TC-08：HubAuthority 授权／原子轮换／吊销、防 0 密钥自锁与 Epoch 冲突处理`：验证 BFF 本机以 Owner 私钥签发
      `authorityEpoch + 1` 的新 `HubAuthority` 并经 `POST /v1/authority/update`
      完成新增授权、吊销备用键、单键防清空自锁拦截、原子轮换与
      `409 INVALID_AUTHORITY_EPOCH` 冲突恢复
- **身份护栏与降级**
  - **非 Owner 本机身份拦截**
    - `TC-09：远程非 Owner 本机身份识别与写操作拒绝保护`：验证当本机
      `identity.json` 公钥与目标 Swarm `owner`
      不一致时，BFF 明确降级为只读并拒绝全部写请求（`403 OWNER_REQUIRED`），面对非成员身份准确回传
      `403 MEMBER_EXCLUDED` 诊断信息

## 部署测试（端到端／手工）

- **远程 `tuanzi` 自托管 Hub 真实浏览器运维**
  - **零私钥跨机端到端验收**
    - `TC-10：真实浏览器 ipab hub ui --open 运维 tuanzi 远程 Hub 端到端闭环`：在 Owner 本机通过
      `ipab hub ui --open` 连接无 Owner 私钥的 `tuanzi` 远程 HTTPS
      Hub，在真实浏览器中完整验证 4 大治理视图、安全响应头与零私钥外泄边界，并确认
      `ipab hub serve` 公网端口未暴露管理页面
