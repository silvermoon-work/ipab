# UT-AGG-06：代码点稳定排序

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

构造包含不同来源（`both`、`apps`、`registry-only`）、大小写与非 ASCII 名称、相同显示名不同 CID 的 App 集合，以及包含已绑定／未绑定类型、含默认／声明支持／未声明支持多候选 App 的 Binding 集合。

## 操作步骤

1. 以乱序输入运行聚合器，获取 `app_list`、`binding_list` 与单类型内的
   `candidateApps`。
2. 校验各列表的排序顺序是否与规范优先级及代码点序（`<` / `>`）一致。

## 预期结果

1. `app_list` 严格按：`source`（`both` < `apps` < `registry-only`）->
   `appName ?? title ?? cid` 小写代码点序 -> `cid` 代码点序升序排列。
2. `binding_list` 严格按：已设默认绑定（`defaultApp !== null`）优先 ->
   `schemaTitle ?? contentType ?? schemaCid` 小写代码点序 -> `schemaCid`
   代码点序升序排列。
3. `candidateApps` 严格按：`isDefault === true` -> `declaredSupport === true` ->
   `appName ?? title ?? cid` 小写代码点序 -> `cid` 代码点序升序排列。
