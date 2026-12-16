# UT-MCP-07：Local / Hub 对称性与 `readOnlyHint`

- 目标测试文件：`apps/cli/test/daemon-mcp-tools.test.ts`

## 前置条件

准备同时挂载 1 个 Local Swarm 与 1 个 Hub Swarm（包含相同测试 App、绑定与 Type
Skill）的 Daemon MCP 测试宿主。

## 操作步骤

1. 调用 MCP `tools/list` 检查所有发现相关工具的 `annotations` 元数据。
2. 分别指定 Local Swarm 与 Hub Swarm，依次调用
   `app_list`、`app_inspect`、`app_set`、`app_rm`、`binding_list`、`binding_inspect`、`app_resolve`、`app_associate`。

## 预期结果

1. 全部只读发现工具（`app_list`、`app_inspect`、`binding_list`、`binding_inspect`、`app_resolve`）均显式标注
   `annotations: { readOnlyHint: true }`；写工具（`app_set`、`app_rm`、`app_associate`）不标注只读。
2. Local Swarm 与 Hub
   Swarm 上各工具的输入校验、响应结构、排序、过滤与错误语义保持 100% 对称一致。
