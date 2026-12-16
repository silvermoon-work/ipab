# UT-AGG-01：多对多关系完整聚合

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

准备 3 个合法 App Bundle 与 3 个 Schema（`S1`、`S2`、`S3`）：

- `app-multi` 声明支持 `[S1, S2]`，且为 `S1` 的默认绑定；
- `app-alt` 声明支持 `[S1, S3]`，未设为任何默认绑定；
- `app-only-s2` 声明支持 `[S2]`，且为 `S2` 的默认绑定；
- `S3` 无默认绑定。

## 操作步骤

1. 将 3 个 App 登记至 `ipab/apps/*`，在 `ipab/bindings/*` 设置
   `S1 -> app-multi`、`S2 -> app-only-s2`。
2. 调用 `swarm-directory` 聚合器分别生成 App 视角列表与 Binding 视角列表。

## 预期结果

1. App 视角：`app-multi` 的 `supportedTypes` 含 `S1`（`isDefault: true`）与
   `S2`（`isDefault: false`），`defaultForSchemas` 为 `[S1]`；`app-alt` 的
   `supportedTypes` 含 `S1`、`S3` 且 `defaultForSchemas` 为 `[]`。
2. Binding 视角：`S1` 的 `defaultApp` 为 `app-multi`，`candidateApps` 包含
   `app-multi`（`isDefault: true`）与 `app-alt`（`isDefault: false`）；`S2` 的
   `defaultApp` 为 `app-only-s2`，`candidateApps` 包含 `app-only-s2` 与
   `app-multi`；`S3` 的 `defaultApp` 为 `null`，`candidateApps` 包含 `app-alt`。
