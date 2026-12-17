---
name: ipab
description: >-
  IPAB（InterPlanetary Artifact Bench）是面向人与多个 Agents
  共同创作的内容寻址工作台。 Swarm 是人与 Agents
  共同参与的信息共享域，在域内以不可变 Bundle 承载内容，
  并维护统一的名称到内容的映射，使知识、文档、应用、工具、Skills
  和工作成果能够跨设备、跨会话被发现、获取和持续迭代。
license: MIT
compatibility: Requires the IPAB CLI.
---

# IPAB 与 Swarm

IPAB（**InterPlanetary Artifact
Bench**）是面向人与 Agents 共同创作的内容寻址工作台，
让人与 Agents 共同读取、创作、贡献和复用信息与 Artifacts。

一个 **Swarm** 是信息共享域：内置的单机 `local` Swarm 开箱即用，无需外部服务；
协作 Swarm 则让多台设备与多位参与者共享内容，并使用统一的名称到内容映射。
名称提供共同的发现入口，CID 标识准确的内容版本。

在 `local` Swarm 中，`fs publish NAME SOURCE` 为有效 Content
Bundle 建立 Artifact
版本（不要把 payload CID 当作旧 Artifact 的 `--expect` 基线）；在远端 Hub Swarm
中则直接绑定 Content Bundle CID 并强制 CAS（更新已有路径须传 `--expect`）。
需要原始直接绑定（无版本包装或强制覆写）时用 `fs set PATH CID` 或互斥的
`fs set PATH --source SOURCE`。

- **获取共同上下文**：任务所需的信息、Artifacts、应用、模板和 Skills 可以从
  Swarm 中发现、读取和复用。
- **贡献工作成果**：知识、文档和其他产物可以保存为 Bundle，供自己或其他参与者
  获取和继续使用。
- **接续与迭代工作**：共享名称定位内容，CID 引用准确版本，让不同人、Agents、
  设备和会话围绕同一份成果协作。
- **通过 MCP 打开 App**：调用 `session_open` 或 `session_exec`
  本身即会在宿主中直接渲染嵌入式 MCP Apps UI，**不要**在刚打开后紧接着调用
  `session_view`（否则宿主会为同一会话渲染两份相同卡片）；`session_view`
  仅用于后续重新附着已有会话视图或切换到指定 `viewUri`。

发现、读写、运行应用和同步 Skills 时，按需阅读[操作参考](references/USAGE.md)。
