# 测试范围

本测试范围服务于 IPAB 首个正式版（预期
`0.1.0`）的 M4 跨设备端到端验收、正式版冻结门禁与外部三仓生态同步验证。细节（前置条件、操作步骤与预期结果）留到
`test-spec` 阶段按单用例文件展开。

## 实现测试（自动化）

- **核心仓精确 SHA 发布门禁**
  - **三矩阵日常与发布前完整校验**
    - `ci-matrix-green`：冻结前及冻结精确 SHA 在默认 Node 与支持矩阵通过 `CI`
      全部类型检查、lint、格式化与单元测试。
    - `release-validation-green`：冻结精确 SHA 通过 `Release validation`
      三环境及聚合检查，满足四项 90% 覆盖率门槛与全部 10 个交付包安装 smoke。
- **单机多设备协议与 CLI 回归基线**
  - **自托管 Hub 与远程 Swarm 协议**
    - `hub-on-demand-and-cid-verify`：单机回环 Hub 下按需拉块、本地 CID 自校验与损坏块拒收回归通过。
    - `hub-path-merge-and-conflict-cid`：不同路径并发发布自动合并、同路径原子
      `PATH_CONFLICT`
      及三方合并 CID（`baseCid`/`oursCid`/`theirsCid`）透传回归通过。
    - `hub-offline-readonly-cache`：Hub 不可达时已验证缓存只读回退与写入拒绝回归通过。
  - **15 顶层 CLI 与 Session 生命周期**
    - `cli-15-command-surface`：15 个顶层命令入口、全局选项与退出码回归通过。
    - `session-save-cancel-fallback`：Session 保存/Finish 失败保留状态、取消无终态提交与非 MCP
      Apps 纯文本/Web 降级回归通过。
- **外部三仓集成基线**
  - **RC 组合与正式版升级 CI**
    - `external-repos-rc-upgrade`：`silvermoon`、`ipab-slides`、`ipab-incubator`
      升级至核心仓最新 10 包 RC 后锁文件一致且 CI 全绿。
    - `external-repos-ga-upgrade`：三个外部仓库升级至 `0.1.0`
      正式版核心包后锁文件一致且 CI 全绿。

## 部署测试（端到端／手工）

- **零 Kubo 双设备跨机主链路（统一基线 `@ipab/hub@0.1.0-rc.1` +
  `@ipab/cli@0.1.0-rc.23` @ `e23eb24d`，隔离 `--state-dir`）**
  - **独立 Hub 运维与双设备接入**
    - `e2e-hub-init-serve-and-join`：在独立主机启动
      `@ipab/hub@0.1.0-rc.1`，两台零 Kubo、独立密钥、冷缓存设备完成 `join` →
      Owner 审批 `request approve` → `connect` 并进入可读可写状态。
  - **按名定位、按需拉块与本地 CID 校验**
    - `e2e-resolve-ondemand-fetch-verify`：冷缓存设备按 Swarm 名称定位目标版本，按需拉取所需数据块并通过本地 CID 自校验。
  - **Remote Hub 绑定解析、协作编辑 `save`/`close` 与路径级并发发布**
    - `e2e-edit-save-close-and-publish`：通过 Remote Hub `binding`
      自动解析打开 Open App，经 MCP Apps 或 Web 协作编辑后显式
      `save`（验证 CAS 写回远端或本地
      Checkpoint + `fs publish` 直接发布本地 CID / `ipab://local/...`
      URI）并优雅 `close`。
    - `e2e-concurrent-disjoint-merge`：两台设备基于同一父状态并发发布互不重叠路径，Hub 自动合并且两路径均完整可见。
    - `e2e-concurrent-same-path-conflict`：两台设备基于同一父状态并发发布同一路径，后到者触发
      `PATH_CONFLICT`（退出码 `3`）并在 `--json` stdout 返回
      `baseCid`/`oursCid`/`theirsCid` 三方合并信息。
  - **另一设备冷缓存取回与一致性校验**
    - `e2e-device-b-cold-get-verify`：设备 B 在冷缓存状态按正式名称取回最新产物，核对 CID、字节内容与 Bundle/格式完全一致。
- **跨设备 6 项异常路径验证**
  - **网络与数据完整性异常**
    - `e2e-err-hub-offline-readonly`：断开或停止 Hub 后，已验证缓存支持离线只读回退，而任何远端写入操作被明确拒绝。
    - `e2e-err-corrupted-cid-reject`：拉取到内容与 CID 不匹配的损坏块时，客户端立即拒收且不污染本地缓存。
  - **并发、会话与宿主兼容性异常**
    - `e2e-err-same-path-no-partial-overwrite`：同路径冲突发生后，远端状态保持先到者的完整原子提交，不出现部分覆盖。
    - `e2e-err-save-failure-retryable`：`save` 遇到 CAS 冲突或保存失败时不推进
      `confirmedCid`、保留当前编辑状态并允许重试。
    - `e2e-err-dirty-close-no-leak`：存在未保存修改时直接 `close`
      或强制关闭会话，未确认草稿不泄漏为 `outputCid` 且不污染远端路径。
    - `e2e-err-non-mcp-apps-host-fallback`：在不支持 MCP
      Apps 的宿主环境下，核心编辑/查看流程无损降级为纯文本或本地 Web UI。
- **正式版（`0.1.0`）冻结、对外文案与逐包发布验收**
  - **文档与对外宣传文案定稿**
    - `e2e-readme-and-launch-copy-review`：核心仓 `README.md`
      与对外发布宣传文案完成定稿并获用户确认，安装与快速上手示例与 `0.1.0`
      实测命令完全一致。
  - **npm `latest` 发布与真实安装校验**
    - `e2e-ga-trusted-publish-10-packages`：在精确 `main`
      SHA 全量门禁通过后，按依赖顺序完成 10 个核心包的逐包授权 Trusted
      Publishing（`latest`），并在干净环境验证 `@ipab/hub@0.1.0` 与
      `@ipab/cli@0.1.0` 安装及基础命令可用。
