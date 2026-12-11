# TC-03-no-reuse-mismatch-and-terminal：不匹配条件与终态/关闭中会话不复用

## 对应需求/技术规格

- 需求规格：目标一（复用匹配键排除不同 App、本地内容变更及
  `finished`/`crashed`/`closing` 会话）；验收标准 1
- 技术规格：`technical-spec/Supplemental.md` Q1（匹配候选仅限 `active` /
  `detached` 且进程存活、未进入 `closing`）

## 前置条件

1. 临时本地 Daemon 与 `SessionRegistry` 已初始化。
2. 存在两个不同 CID 的可执行 Open App：`appCidA` 与 `appCidB`。
3. 存在可打开的 URI `ipab://local/demo/note`（指向 `baseCid`）以及本地目录
   `localDir`。

## 操作步骤

1. 使用 `appCidA` 打开 `ipab://local/demo/note`，得到活跃会话 `s1`；随后显式指定
   `app: appCidB` 打开同一 URI，记录返回结果 `s2`。
2. 使用 `appCidA` 打开本地目录 `localDir`，得到活跃会话 `s3`（快照 CID 为
   `snap1`）；修改 `localDir` 中的文件内容使其快照 CID 变为
   `snap2`（`snap2 !== snap1`），再次打开 `localDir`，记录返回结果 `s4`。
3. 将 `s1` 正常关闭（进入 `finished` 终态），再次以 `appCidA` 打开
   `ipab://local/demo/note`，记录返回结果 `s5`。
4. 使 `s5` 子进程异常退出（进入 `crashed` 状态），再次以 `appCidA`
   打开同一 URI，记录返回结果 `s6`。
5. 触发 `s6` 进入 `closing` 状态（尚未完全退出期间），立即再次以 `appCidA`
   打开同一 URI，记录返回结果 `s7`。

## 预期结果

1. 步骤 1：`s2.reused === false` 且
   `s2.session.sessionId !== s1.session.sessionId`（不同 App 不复用）。
2. 步骤 2：`s4.reused === false`、`s4.session.sessionId !== s3.session.sessionId`
   且 `s4.session.bundleCid === snap2`（本地内容变化不误附着旧快照）。
3. 步骤 3：`s5.reused === false` 且
   `s5.session.sessionId !== s1.session.sessionId`（`finished` 会话不复用）。
4. 步骤 4：`s6.reused === false` 且
   `s6.session.sessionId !== s5.session.sessionId`（`crashed` 会话不复用）。
5. 步骤 5：`s7.reused === false` 且
   `s7.session.sessionId !== s6.session.sessionId`（`closing` 会话不复用）。
