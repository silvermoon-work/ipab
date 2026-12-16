# UT-DISC-02：`ipab.yaml` `discovery` 校验与编译

- 目标测试文件：`apps/cli/test/app-discovery.test.ts`

## 前置条件

导入 `buildDiscoveryDeclaration` 与 `buildApp`，准备可构建的 App 源码夹具。

## 操作步骤

1. 传入 `discovery: undefined` 调用 `buildDiscoveryDeclaration` 与 `buildApp`。
2. 传入合法 `discovery`（含未排序及重复的 `capabilities` 与 `tags`、带首尾空白的
   `summary`、合法 `mode`）执行构建并读取产出文件
   `resources/ipab-discovery.v1.json`。
3. 参数化传入非法输入：非法 `mode`（非 `viewer`/`editor`/`tool`）、非法
   `capabilities` 项、超 16 项或非法格式
   `tags`（大写/超 32 字符/非法符号）、超 280 字符或纯空白
   `summary`、未知顶层字段。

## 预期结果

1. `discovery` 省略时不生成 `resources/ipab-discovery.v1.json`。
2. 合法输入产出确定性 JSON（含 `version: 1` 及尾换行），`capabilities` 与 `tags`
   自动去重并按字典序排序，`summary` 去除首尾空白；重复构建字节完全一致。
3. 所有非法输入与未知字段均在构建期被严格拒绝并抛出校验错误。
