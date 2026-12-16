# 调研范围

| 用户关注 | 编号 / 主题 | 调研问题 |
| --- | --- | --- |
| [x] | Q1 / Swarm `v: 8` 四目录与 `v: 7` 兼容 | `SwarmRootState` 升级至 `v: 8` 引入 `appPath`（默认 `ipab/apps`）与 `bindingPath`（默认 `ipab/bindings`）时，序列化格式、默认值解析以及对存量 `v: 7`（`registryPath`、无 `appPath`）Swarm 的零迁移读写与 `swarm_meta` / `swarm status` 字段映射契约应如何定义？ |
| [x] | Q2 / `ipab/apps/<name>` 存储语义 | `ipab/apps/<name>` 应采用直连 App Bundle CID 还是 Artifact 版本链存储，其在命名规范、合法性校验（`node-app.v1`）、CAS／覆盖语义、以及 `app_rm` 与存量默认绑定引用提示之间应遵循什么契约？ |
| [x] | Q3 / N:M 目录聚合与 `registry-only` 兼容 | Daemon 层统一只读聚合器如何汇总 `appPath/*`、`bindingPath`/`registryPath/*`、App `.bundle.yaml`、`resources/supported-schemas.car` 与 `skillPath/types/<schemaCid>` 以构造 App 视角与 Binding 视角的 N:M 视图，并处理 `registry-only` 存量 App 归并、来源标识与多 App／多路径指向同一 CID 的去重规则？ |
| [x] | Q4 / App 静态协作元数据载体 | 在严格保持 `builtin://schema/node-app.v1` 精确 Schema CID 不变且 `additionalProperties: false` 强校验的前提下，App 用于表达只读 Viewer／可编辑 Editor 能力与场景标签的可选静态发现元数据应采用何种载体、校验与读取契约，且保证存量 App 100% 兼容？ |
| [x] | Q5 / MCP 与 CLI 对称契约及兼容边界 | MCP（`app_list`/`app_inspect`/`app_set`/`app_rm`/`binding_list`/`binding_inspect`/`app_resolve`/`app_associate`）、CLI（`ipab app` / `ipab binding`）与 Daemon HTTP API 之间如何保持模型同构、参数与退出码对称（含按 `ipab/apps/<name>` 引用 App），并确保既有字段与 `--json` 输出向后兼容？ |
| [x] | Q6 / 渐进披露与离线降级语义 | 列表级紧凑摘要与详查级完整 JSON Schema / Type Skill 摘要的渐进披露边界应如何划定，离线、部分块缺失、Schema 缺少 `title`/`description` 或无 Type Skill 关联时如何按 `metadataAvailable` 平滑降级且全程保持纯静态零子进程？ |
| [ ] | Q7 / Hub 与 Local Swarm 一致性 | `@ipab/hub` 与 Local Swarm 在 `v: 8` 初始化、根目录路径字段校验、同步协议及 `v: 7` 兼容读写行为上存在哪些需要对齐的细节？ |
| [ ] | Q8 / 关键词过滤与排序策略 | 离线确定性 `query` 过滤的分词方式、大小写处理、跨字段匹配范围（App 元数据、类型 Schema、Type Skill 摘要）以及结果稳定排序规则应如何设计？ |
| [ ] | Q9 / 聚合缓存与刷新性能 | Daemon 层重复解码 App manifest、`resources/supported-schemas.car` 与 Type Skill 元数据的开销如何控制，内存缓存粒度、写后失效及 `--refresh` 强制刷新机制应如何实现？ |
| [ ] | Q10 / 帮助文案、规范文档与测试矩阵 | 哪些 CLI `--help`、文档（含 Schema `title`/`description` 推荐规范与 `@ipab/open-sdk` 跨仓衔接说明）及覆盖 `v: 8`/`v: 7` 兼容、N:M 聚合、降级与双端契约的自动化测试用例需要联动更新？ |
