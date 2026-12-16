# UT-AGG-03：多名称指向同 `appCid` 去重

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

在同一 Swarm 的 `ipab/apps/`
下登记三个名称：`zeta-app`、`alpha-app`、`mid-app`，三者均指向同一个
`appCid`（声明支持 `S1`）。

## 操作步骤

1. 运行 `swarm-directory` 聚合器获取 App 列表与 `S1` 的 Binding 条目。
2. 检查结果条目数、`appName`、`appNames` 与 `candidateApps` 长度。

## 预期结果

1. App 列表中仅包含 1 条该 `appCid` 的记录（不重复计数）。
2. `appNames` 为字典序升序 `["alpha-app", "mid-app", "zeta-app"]`，主名称
   `appName` 为 `"alpha-app"`。
3. `S1` 的 `candidateApps` 中同样仅出现 1 次该 `appCid` 且携带一致的 `appName`
   与 `appNames`。
