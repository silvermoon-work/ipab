---
name: ipab
description: >-
  IPAB（InterPlanetary Artifact Bench）是面向人与多个 Agents
  共同创作的内容寻址工作台。基于 L0 ipab-kernel（单机单树内容面与 Trust 权威）与
  L1 宿主壳（本地 UDS / Named Pipe 控制面），以不可变 Bundle
  承载文档、知识与应用，并提供 CLI 与 stdio MCP 控制接口。
license: MIT
compatibility: Requires the IPAB CLI.
---

# IPAB（0.3.0）

IPAB（**InterPlanetary Artifact
Bench**）是面向人与 Agents 共同创作的内容寻址工作台，采用 **L0 `ipab-kernel` +
L1 宿主壳** 双层架构：

- **L0 内容树与 Bundle（`ipab-kernel`）**：通过 `fs`、`bundle`、`app`、
  `binding` 管理单机单树内容、确定性 ABI §4.1 Content Bundle 与 Schema-to-App
  绑定；通过 `trust` 查询与评估 L0 Trust 权威裁决。
- **L1 宿主壳（本地 UDS / Windows Named Pipe，零 TCP）**：通过 `host`、
  `service`、`open`、`exec`、`session`（含版本 CAS `session note`）与 `mcp`
  提供常驻服务编排、交互式无 UI 会话治理与 stdio MCP 控制桥。

## 核心规则

- **直接路径绑定与 CAS 写入**：`ipab fs set PATH SOURCE_OR_CID` 支持本地文件、
  目录、`.car` 或已有 CID；覆写已有路径须传 `--expect OLD_CID`（精确路径
  CAS）或 `--replace`，亦可传 `--expected-head HEAD_CID` 校验树头（CAS 冲突
  返回 `CONFLICT` / 退出码 `3`）。
- **全局选项**：`--state-dir PATH`（或环境变量 `IPAB_STATE_DIR`）、
  `--remote NAME`（与 `--state-dir` 互斥，指向已配置远端工作台）、`--json`
  （`fs cat` 与 `mcp` 除外）、`-h/--help`、`-V/--version`。
- **MCP 控制壳（`ipab mcp`）**：默认暴露全部 **21 个静态工具**（16 个 L1 控制
  工具 `host_status`、`service_*`、`session_*`、`trust_*` + 5 个 L0 内容/应用工
  具 `app_list`、`fs_ls`、`fs_stat`、`fs_set`、`fs_get`），并在 Host 具备
  `activityExpectedSessionId` 能力时自动桥接运行中 MCP App 的动态工具与
  `ui://` Resource（含 `list_changed` 变更通知）；客户端关闭 `stdin`（EOF）后自
  动清理并退出。
- **常见错误恢复**：
  - `TRUST_DENIED`：先用 `ipab trust evaluate APP_CID --json` 核查裁决，通过
    `ipab trust apply` 安装决策并按需执行 `ipab service authorize SERVICE_ID`。
  - `CONFLICT`（退出码 `3`）：先 `ipab fs stat PATH --json` 读取最新 CID，再
    携带新 `--expect` 或 `--replace` 重试。
  - `note_conflict`：先 `ipab session note get ACTIVITY_ID --json`（或
    `session_note_get`）读取最新 `version`，更新 `--expected-version` /
    `expectedVersion` 后重试。

详细命令、MCP 工具参数与错误恢复示例见[操作参考](references/USAGE.md)。
