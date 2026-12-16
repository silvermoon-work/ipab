# E2E-LOCAL-01：CLI 全链路发现与管理

- 目标验证流程：Local Swarm 隔离构建与 CLI 端到端冒烟

## 前置条件

按[共用测试环境与前置条件](../Spec.md#共用测试环境与前置条件)完成当前工作树构建并启动隔离 Daemon（独立
`IPAB_STATE_DIR`）。准备两份携带 `discovery`
字段的 App 源码（Editor 与 Viewer，共同支持至少一个自定义 Schema，Editor 额外支持第二个 Schema）。

## 操作步骤

1. 初始化全新 Local Swarm，执行 `ipab swarm status --json` 确认 `rootVersion: 8`
   及四目录（`ipab/apps`、`ipab/bindings`、`ipab/skills`、`ipab/templates`）。
2. 使用当前 CLI 构建 Editor 与 Viewer App Bundle，并通过
   `ipab app set md-editor <editorCid>`、`ipab app set md-viewer <viewerCid>`
   登记至 Swarm。
3. 执行 `ipab binding set <schemaCid> md-editor` 按名称绑定默认 App。
4. 依次执行
   `ipab app list`、`ipab app list -q "editor" --json`、`ipab app inspect md-editor`、`ipab binding list`、`ipab binding list --all --json`、`ipab binding resolve <schemaCid>`
   与 `ipab binding inspect <schemaCid> --json`。

## 预期结果

1. 新建 Local Swarm 正确生成 `v: 8` 四目录，`app set` 与按名称 `binding set`
   均成功提交。
2. `ipab app list` 与 `ipab binding list --all`
   准确展现 N:M 关系（含未绑定类型、备选 App 与静态 `discovery`
   信息），人类表格列对齐可读，`--json` 与 Daemon API 同构。
3. `ipab binding inspect` 返回完整 JSON Schema，`ipab app inspect`
   返回完整 App 静态元数据，全程退出码为 `0`。
