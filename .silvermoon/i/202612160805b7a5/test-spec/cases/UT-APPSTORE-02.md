# UT-APPSTORE-02：`node-app.v1` 强校验

- 目标测试文件：`apps/cli/test/swarm.test.ts`、`apps/cli/test/daemon-hub.test.ts`

## 前置条件

在 Local 与 Hub Swarm 环境中准备四类 CID：已校验合法的直连 `node-app.v1` App
Bundle、包裹 App 的 Artifact Bundle、普通数据 Bundle（非 `node-app.v1`
Schema）以及 `app.json` 损坏／未通过校验的 Bundle。

## 操作步骤

1. 分别将上述四类 CID 作为目标调用 `app_set` 写入 `${meta.appPath}/test-app`。
2. 检查写入结果、返回错误码与 exitCode，并核查 `${meta.appPath}` 目录内容。

## 预期结果

1. 仅直连且通过 `node-app.v1` 校验及 `appDescription` 解析的 App Bundle
   CID 写入成功。
2. Artifact 外壳、非 App Schema Bundle 与损坏 Bundle 均被拒绝，返回错误码
   `INVALID_APP_BUNDLE` 与 exitCode `2`，且不产生脏写入。
