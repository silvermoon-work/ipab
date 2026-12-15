# 测试规格（索引）

> Idea：`20261215071789b2`；alias：`bundle-preview-snapshots`。
> 本索引承接 [test-scope/Spec.md](../test-scope/Spec.md)
> 的分组结构，逐条链接到独立用例文件 `cases/TC-01.md` .. `cases/TC-09.md`。

## 公共测试环境与前置条件

- 工作区已完成 `pnpm install`，Node.js 与 `pnpm` 版本符合根目录 `.node-version`
  与 `package.json`（`packageManager`）。
- 自动化测试基于各包既有的 Vitest 单次运行配置执行（并最终以仓库根 `pnpm check`
  验证全量 typecheck、lint、format-check、测试与覆盖率门禁）。
- 部署端到端手工测试需要本地运行 `@ipab/cli` Daemon 与 `bundles/system-console`
  Web UI，并准备两个测试 Bundle：
  1. 包含合法 `thumbnail`（光栅）+ 至少 2 条 `snapshots`（至少 1 条 Safe Static
     SVG + 1 条静态光栅图）的多视图 Bundle；
  2. 仅包含 `thumbnail`、不含 `snapshots` 字段的存量 Bundle。

## 实现测试（自动化）

| 用例编号 | 所属模块                                 | 覆盖的 `test-scope` 叶子节点    | 摘要                                                                            |
| -------- | ---------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------- |
| TC-01    | `@ipab/bundle`                           | `TC-01.1`、`TC-01.2`、`TC-01.3` | `snapshots` 清单 Schema 校验、存量向后兼容、`strict` 与 `graceful` 降级语义     |
| TC-02    | `@ipab/bundle`                           | `TC-02.1` ~ `TC-02.4`           | Safe Static SVG 静态安全校验器（合法矢量正例 + 各类脚本/实体/外链/DoS 负例）    |
| TC-03    | `@ipab/bundle`                           | `TC-03.1`、`TC-03.2`、`TC-03.3` | 列表浅读零快照字节读取隔离、`readBundleSnapshot` 按需单条浅读与故障隔离         |
| TC-04    | `@ipab/bundle-builder`、`@ipab/open-sdk` | `TC-04.1` ~ `TC-04.4`           | `withBundleCardPreview` 与 `createCardPreviewPatch` 的 `snapshotFiles` 正反例   |
| TC-05    | `@ipab/cli`                              | `TC-05.1`、`TC-05.2`、`TC-05.3` | Daemon `/ui/preview/snapshot/<cid>/<id>` 作用域鉴权、安全响应头、`304` 与错误码 |
| TC-06    | `@ipab/cli`                              | `TC-06.1`、`TC-06.2`            | `authoring.ts` 快照路径保护与 `system-console-fs.ts` 元数据投影                 |
| TC-07    | `@ipab/bundle-preview-ui`                | `TC-07.1`、`TC-07.2`、`TC-07.3` | `<ipab-bundle-snapshots>` 与 `<BundleSnapshotsView />` 三模式、安全渲染与回退   |
| TC-08    | `bundles/system-console`                 | `TC-08.1`、`TC-08.2`            | `ArtifactCard` 保持仅用 `thumbnail` 与 `FileInspector` 多快照切换集成           |

- **`@ipab/bundle`：协议 Schema、Safe Static SVG 校验与按需浅读**
  - [TC-01：`snapshots` 清单 Schema 校验、向后兼容与降级语义](./cases/TC-01.md)
  - [TC-02：Safe Static SVG 静态安全校验器正反例](./cases/TC-02.md)
  - [TC-03：按需浅读隔离与 `readBundleSnapshot` 单条读取](./cases/TC-03.md)
- **`@ipab/bundle-builder` 与 `@ipab/open-sdk`：构建期与运行期预览产出**
  - [TC-04：`withBundleCardPreview` 与 `createCardPreviewPatch` 支持 `snapshotFiles`](./cases/TC-04.md)
- **`@ipab/cli`：Daemon 快照安全交付、Authoring 保护与投影**
  - [TC-05：Daemon `/ui/preview/snapshot/<cid>/<id>` 鉴权、安全响应头与错误码](./cases/TC-05.md)
  - [TC-06：`authoring.ts` 路径保护与 `system-console-fs.ts` 快照投影](./cases/TC-06.md)
- **`@ipab/bundle-preview-ui`：跨消费端公共快照渲染组件**
  - [TC-07：`<ipab-bundle-snapshots>` 与 `<BundleSnapshotsView />` 三模式、懒加载与回退](./cases/TC-07.md)
- **`bundles/system-console`：列表卡片隔离与详情检查器集成**
  - [TC-08：`ArtifactCard` 列表隔离与 `FileInspector` 多快照切换集成](./cases/TC-08.md)

## 部署测试（端到端／手工）

| 用例编号 | 所属模块                            | 覆盖的 `test-scope` 叶子节点    | 摘要                                                                       |
| -------- | ----------------------------------- | ------------------------------- | -------------------------------------------------------------------------- |
| TC-09    | 本地 Daemon + System Console（E2E） | `TC-09.1`、`TC-09.2`、`TC-09.3` | 多视图 SVG + 光栅 Bundle 列表隔离、详情切换清晰度/安全头与存量 Bundle 回退 |

- **本地 Daemon + System Console 多视图 Bundle 端到端验证**
  - [TC-09：本地 Daemon + System Console 多视图 Bundle 与存量 Bundle 端到端验收](./cases/TC-09.md)
