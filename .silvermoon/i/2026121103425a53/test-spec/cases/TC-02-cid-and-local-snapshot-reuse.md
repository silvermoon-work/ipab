# TC-02-cid-and-local-snapshot-reuse：裸 CID 与未变更本地路径快照自动复用

## 对应需求/技术规格

- 需求规格：目标一（裸 Content Bundle CID 目标、本地目录 / `.car`
  文件目标匹配键）；验收标准 1
- 技术规格：`technical-spec/Supplemental.md`
  Q1（`cid:${canonicalBundleCid}::app:${appCid}` 与
  `local:${canonicalAbsPath}::snapshot:${snapshotBundleCid}::app:${appCid}`）

## 前置条件

1. 临时本地 Daemon 与 `SessionRegistry` 已初始化。
2. 本地 Store 中存在有效 Content Bundle（其规范化 CID 为
   `baseCid`）及关联的 Open App（`appCid`）。
3. 临时磁盘目录中存在一个有效本地 Bundle 目录 `localDir`（以及一个 `.car` 文件
   `localCar`），两者内容保持不变。

## 操作步骤

1. 调用 `openSession({ target: baseCid })` 打开裸 CID 目标，记录返回的
   `sessionIdA` 与 `reused`。
2. 使用同一 `baseCid`（或等价 CID 编码写法，若适用）再次调用
   `openSession({ target: baseCid })`。
3. 调用 `openSession({ target: localDir })` 打开本地目录，记录返回的
   `sessionIdB`、`snapshotCid` 与 `reused`。
4. 在不修改 `localDir`
   内容的前提下，传入指向同一目录的相对路径或带末尾分隔符路径再次调用
   `openSession`。
5. 对 `localCar` 重复步骤 3~4（首次打开后以等价路径再次打开）。

## 预期结果

1. 裸 CID 首次打开返回 `reused === false`；第二次打开返回 `reused === true` 且
   `session.sessionId === sessionIdA`。
2. 本地目录 `localDir` 首次打开返回
   `reused === false`；内容未变更的二次打开（经路径规范化且快照 CID 仍等于
   `snapshotCid`）返回 `reused === true` 且 `session.sessionId === sessionIdB`。
3. `.car` 文件 `localCar` 二次打开同样返回 `reused === true` 且命中同一
   `sessionId`。
4. 上述三类目标互不串扰，`sessionIdA`、`sessionIdB` 与 `.car` 会话彼此独立。
