# 部署记录（Ledger）

> 本文件是 `deployment`
> 阶段的主入口台账模板（非机器强制），用于记录“部署了哪些东西、验了哪些东西”，可按需调整或在本目录增设支撑文档。默认
> `consensus`：先在既有运维授权下由 Agent
> 自测实际部署结果，提交后由用户亲手操作验证并明确接受，再记录 `deployment` 的
> `accept`（`authority: "user"`）。Check 不会判断部署报告或运行结果的真实性。

## 当前状态（2026-12-05）

**本轮未发布、未部署、未接受 deployment。** 本台账是后续计划及阻塞记录，
不是远端测试通过或运维完成报告。

- Idea `202612050208f4a6` 当前归属 implementation，前五阶段已有接受记录。
  `events.jsonl` 尚无 implementation／deployment submit/accept。
  deployment 默认 consensus，但已有 Idea 级事件设为 delegated；
  该已有策略不自动授权 npm 发布、设备修改或推送，本次不改策略／事件。
- 当前 `HEAD` 为
  `56bf63dacd60cae8e8bccf002555e395840f8c69`（已接受测试规格基线）；
  实现仍未提交／未推送，没有部署源码 SHA。详见
  [实现台账](../implementation/Ledger.md)。
- 用户提出“完成后发布新 RC，再连接 tuanzi 测试”的后续目标；
  当前准确包／版本／冻结 SHA 发布授权尚未确认，且仍有实现验证与 SSH 认证阻塞。
- 两份 Ledger 已通过正常读取及写入；仅记录这两份文件的访问结果，
  先前笼统组织策略报告不是当前观察到的阻塞，不推断其他路径均可访问。

## 部署内容（实际发生与候选计划分开）

### 实际发生

- 本次直接读取 `apps/cli/package.json`：
  包名 `@ipab/cli`，当前 manifest 版本 **`0.1.0-rc.13`**，未修改。
  这不是本次 registry 查询，也不是 tuanzi 上已安装版本证据。
- 未尝试 npm 发布；没有创建／移动／推送 release tag，
  没有 registry／dist-tag 修改或远端产物上传。
- 未连接成功或更改 tuanzi 的程序、daemon、Swarm、身份、服务、配置或内容；
  无部署版本、访问入口或回滚操作可报告。
- 本台账编辑不 stage／commit／push，不追加 submit／accept／策略事件。

### 仅候选计划，尚未执行

1. **候选仅为 `@ipab/cli@0.1.0-rc.14`**，不能视为已授权版本或已存在 release。
   先完成最终实现评审、构建及根 check／完整发布验证，冻结准确 SHA。
2. 按仓库既有发布流程准备／冻结获授权候选，保留 main
   ancestry；本任务不创建或推送。
   发布前确认唯一 tag/package 映射、目标版本／RC 连续性、
   非 private 交付资格与全部 runtime/peer 内部依赖的实际 registry 可用性。
   Registry 查询失败不证明目标版本不存在。
3. 必须取得该**最终准确 SHA** 的 main ancestry、
   成功 main-push 日常 CI 及所有必需矩阵／聚合检查，
   同 SHA 的三环境完整 Release validation（含完整 coverage／E2E／安装 smoke）。
   较早 CI、局部测试或本地重跑不替代准确 SHA 的远端证据。
4. 明确授权准确包、版本和冻结 commit 后，逐包通过现有
   `publish-npm.yaml` Trusted Publishing
   workflow 及其已配置的 environment／id-token，
   仅 `rc` 通道；手动 dispatch 只 dry-run，不修改 `latest`。
   **一次只批准一个映射包，不递归或自动发布依赖**；若依赖也需新版本，
   逐一检查并取得独立授权，否则阻塞该候选。
5. 发布成功并确认实际 package/version/SHA 后，才在独立设备运维授权及 SSH
   认证满足时开展 tuanzi 部署／测试；先只读记录设备现状与回滚基线，
   不覆盖已有用户数据／daemon／Swarm，不自动安装依赖或重置环境。

## Agent 自测记录（事实与未验证项）

### 父会话实际只读 SSH 尝试

父会话提供的准确命令：

```sh
ssh -o BatchMode=yes -o ConnectTimeout=10 tuanzi 'uname -s; command -v node; node --version; command -v ipab; ipab --version'
```

结果：**退出 255，`Permission denied (publickey,password)`**。
认证失败，远端命令未执行；无法确定 tuanzi OS、Node、IPAB 版本或受测环境。
本次台账任务没有重试 SSH、尝试密码／其他密钥或更改认证配置。

### 本地／部署测试证据边界

- 实现 Agent 先前报告较早 D01/D02 built smoke 通过；
  **当前台账记录尚未复验／完整执行记录待补**，原始命令、输出与构建 SHA 未提供。
  本次不把它们记作最新源码的通过，更不作为 tuanzi／npm 安装验收证据。
- 最新 built CLI/Silvermoon、最终根 check、完整 coverage／E2E 尚未验证；
  当前工作区没有已提交的实现 SHA 可供发布 CI 绑定。
- D03 remote Kubo／Linux Docker／可信 TLS-Variables、
  含本次源码 SHA 的准确 image 与隔离 fixtures 未准备／未验证，
  真实远端受影响配方没有完成记录，状态 **blocked/unverified**。
  不以旧镜像、README 或 mock/assertions replay 当作真实部署完成。
- 台账格式与 Silvermoon worktree legality 检查若通过，也只证明文档／快照协议，
  不证明 D01/D02/D03、发布、设备自测或部署语义接受。
- 本次两份台账的 Prettier／限定路径 diff-check 已通过；
  专属隔离 runtime 的 worktree legality 重试通过，`pass: true`、无 problems。
  准确命令、首次隔离布局失败及成功结果见实现台账；核对准确 stateDir/PID
  后已鉴权关闭并清理本任务专属 runtime，不是 tuanzi 部署。

## 后续验证指引（尚未执行）

解除上述阻塞并具备实际安装／隔离授权后，记录真实命令、退出码、
stdout/stderr、package/version/SHA、image／fixture、准确 stateDir／Store／HOME，
以及所属进程清理证据。重点按既有 D01–D03 规格验证：

- 对象分组 help 含 daemon，既有入口不改名；单域重复 swarm 拒绝，
  register 多目标和 exec opaque 尾部保持。
- source FS 直接返回内容 `cid`，raw FS 不解包／包装；snapshot 提前失败；
  same-target no-op 与准确 expect／冲突符合既有规格。
- App／Meta／普通 Bundle publish 得 Artifact，raw／解包读取可区分；
  准确旧 direct／Artifact target 成为 previous，相同 payload 也迭代。
- 验证当前 payload pin 与 previous 历史归属边界；
  Silvermoon 资产准确 direct 注入、旧基线及用户冲突保护。
- D03 只运行实际迁移的既有配方及原断言，不扩大为全网络／NAT／中继验收；
  缺 fixtures 时仍明确 blocked，不擅自 prepare/pull/download 或修改生产。

已有 delegated 策略下也须完成真实部署验证并保留证据后才能提出接受；
不从用户后续测试意愿、沉默、候选版本、Git 提交或 Check 通过推断 deployment
accept。
本次仅记账，发布／连接／部署／接受均留待阻塞解除后的独立步骤。
