# E2E-HUB-01：Hub `v: 8` 在线 CLI + MCP 闭环

- 目标验证流程：本地 `@ipab/hub` 实例在线 CLI 与 MCP 端到端冒烟

## 前置条件

在隔离目录中使用当前工作树构建启动本地回环 `@ipab/hub` 实例（`v: 8`
初始化）与隔离 Daemon，将 CLI／MCP 客户端连接至该 Hub Swarm；准备合法 App
Bundle 与 Type Skill Bundle。

## 操作步骤

1. 通过 `ipab swarm status --json` 确认 Hub 元数据优先读取自 `entry.json`，返回
   `rootVersion: 8`、`appPath: "ipab/apps"`、`bindingPath: "ipab/bindings"`。
2. 通过 CLI 或 MCP 完成 `app_set` 登记 App、写入 `ipab/skills/types/<schemaCid>`
   Type Skill、使用 `ipab binding set <schemaCid> <appName>` 按名绑定默认 App。
3. 通过 CLI 与 MCP 分别执行 `app_list`、`binding_list`（带
   `query`）、`app_inspect` 与 `binding_inspect`，验证两端行为对称。
4. 执行 `ipab app rm <appName>`（或 MCP `app_rm`）移除仍被默认绑定引用的 App。

## 预期结果

1. Hub `v: 8` 元数据、App 登记、按名绑定、Type
   Skill 关联与关键词检索均正常运行，CLI 与 MCP 响应结构一致。
2. `app_rm` 成功移除 `ipab/apps/<appName>`，保留
   `ipab/bindings/<schemaCid>`，并返回非空 `referencedByBindings` 与明确
   `warning`（CLI 打印 `Warning:`）。
