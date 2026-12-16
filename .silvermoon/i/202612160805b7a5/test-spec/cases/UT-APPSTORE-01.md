# UT-APPSTORE-01：`appName` 校验与 `<APP>` 解析优先级

- 目标测试文件：`apps/cli/test/swarm.test.ts`、`apps/cli/test/daemon-hub.test.ts`

## 前置条件

准备已登记 `ipab/apps/note-editor` 的 Local 与 Hub
Swarm、一个内建 App（`builtin://...`）、一个 `ipab://` URI、一个合法 App
CIDv1 以及一个本地 App 目录／`.car` 文件。

## 操作步骤

1. 参数化调用 `appName(raw)` 校验合法单段标识符（如
   `a`、`note-editor`、`app_v1.2`）与非法输入（含 `/`、`:`、`..`、大写字母、首尾
   `-`/`.`、空白、超 64 字符、合法 CIDv1 字符串、`builtin://...`、`ipab://...`）。
2. 构造 `<APP>` 解析冲突与正常场景，依次按
   `builtin://`、`ipab://`、精确 CIDv1、本地存在路径（仅 CLI 本地输入）与
   `ipab/apps/<name>` 顺序调用引用解析器；同时测试不存在的合法 `appName`。

## 预期结果

1. 合法单段安全标识符通过校验且完整路径 `${meta.appPath}/${name}` ≤
   256；所有非法字符、CIDv1 与 URI 均被拒绝。
2. `<APP>` 解析严格遵循 `builtin://` -> `ipab://` -> CIDv1 -> 本地路径 ->
   `ipab/apps/<name>` 优先级。
3. 未找到的合法 `appName` 抛出 `HostError`（exitCode `1`、错误码 `NOT_FOUND`）。
