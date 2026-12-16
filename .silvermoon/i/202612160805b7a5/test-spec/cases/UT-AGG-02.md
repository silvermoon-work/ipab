# UT-AGG-02：来源标识 `both` / `apps` / `registry-only`

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

在同一 Swarm 中准备 3 个 App：

- `cidBoth`：既登记于 `ipab/apps/both-app`，又被 `bindingPath/S1` 引用；
- `cidAppsOnly`：仅登记于 `ipab/apps/apps-only`，无任何绑定引用；
- `cidLegacy`：未在 `ipab/apps/*` 登记，仅被存量 `bindingPath/S2` 引用（且未在
  `supported-schemas.car` 声明 `S2` 的对照情形）。

## 操作步骤

1. 运行 `swarm-directory` 聚合器获取 App 列表与 Binding 列表。
2. 分别检查 3 个 App 的 `source`、`appName`、`appNames` 及在 `S2`
   `candidateApps` 中的呈现。

## 预期结果

1. `cidBoth` 的 `source === "both"`、`appName === "both-app"`；`cidAppsOnly` 的
   `source === "apps"`、`appName === "apps-only"`。
2. `cidLegacy` 的
   `source === "registry-only"`、`appName === null`、`appNames === []`。
3. `S2` 的 `defaultApp` 为 `cidLegacy`，且 `candidateApps` 亦包含
   `cidLegacy`（标注 `isDefault: true`、`declaredSupport: false`）。
