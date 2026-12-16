# 测试规格：Swarm Bundle 类型与 App 精准发现（N:M 双视角 + Swarm `v: 8` 四目录规范）

> Idea：`202612160805b7a5`（alias：`swarm-bundle-discovery`）
> 承接[测试范围](../test-scope/Spec.md)、[核心技术规格（Q1–Q6）](../technical-spec/Spec.md)与[补充技术规格（Q7–Q10）](../technical-spec/Supplemental.md)。下列是待执行的规格，不是通过记录。

## 共用测试环境与前置条件

- **自动化实现测试**：通过对应包的 Vitest 测试文件执行，最终在仓库根目录以
  `pnpm check` 全量验收；涉及 `node-app.v1` 与 `v: 7` Swarm Root
  Schema 的不变性校验以既有 canonical CID 为基线。
- **端到端／部署冒烟测试**：使用当前工作树构建产物（`pnpm build`），独立且空的仓内忽略目录作为每轮
  `IPAB_STATE_DIR`，本地回环端口与隔离 Daemon／本地 `@ipab/hub`
  实例；不得复用日常 Daemon、线上 Swarm 或全局安装。测试结束后停止本轮 Daemon 与 Hub 进程并清理自建目录。
- **静态红线**：全部发现路径（`app_list`、`app_inspect`、`binding_list`、`binding_inspect`、`app_resolve`）须保持纯静态只读、零子进程派生、无写副作用。

## 实现测试（自动化）

- **1. Swarm `v: 8` 四目录规范与 `v: 7` 零迁移兼容**
  - `@ipab/bundle` Root State 契约（`packages/bundle/test/swarm-state.test.ts`）
    - [UT-ROOT-01：`v: 8` 序列化与严格校验](./cases/UT-ROOT-01.md)
    - [UT-ROOT-02：`v: 7` Schema CID 不变性与联合解析](./cases/UT-ROOT-02.md)
    - [UT-ROOT-03：`resolveSwarmRootPaths` 路径归一化](./cases/UT-ROOT-03.md)
  - `@ipab/hub` 初始化与根文件保护（`apps/hub/test/server.test.ts`）
    - [UT-ROOT-04：Hub `v: 8` 初始化](./cases/UT-ROOT-04.md)
    - [UT-ROOT-05：Hub 受保护根文件不可覆盖](./cases/UT-ROOT-05.md)
  - Local 与 Hub
    CLI 兼容及元数据透出（`apps/cli/test/swarm-meta.test.ts`、`apps/cli/test/swarm.test.ts`、`apps/cli/test/daemon-hub.test.ts`）
    - [UT-ROOT-06：新建 Local Swarm `v: 8` 行为](./cases/UT-ROOT-06.md)
    - [UT-ROOT-07：存量 `v: 7` Local Swarm 零迁移读写](./cases/UT-ROOT-07.md)
    - [UT-ROOT-08：Hub 在线／离线 `entry.json` 元数据读取](./cases/UT-ROOT-08.md)

- **2.
  App 静态发现 Sidecar（`resources/ipab-discovery.v1.json`）**（`apps/cli/test/app-discovery.test.ts`）
  - [UT-DISC-01：`node-app.v1` Schema CID 不变性](./cases/UT-DISC-01.md)
  - [UT-DISC-02：`ipab.yaml` `discovery` 校验与编译](./cases/UT-DISC-02.md)
  - [UT-DISC-03：资源路径冲突检测](./cases/UT-DISC-03.md)
  - [UT-DISC-04：`readDiscoveryDeclaration` 三态解析](./cases/UT-DISC-04.md)

- **3. `ipab/apps/<name>`
  存储语义**（`apps/cli/test/swarm.test.ts`、`apps/cli/test/daemon-hub.test.ts`）
  - [UT-APPSTORE-01：`appName` 校验与 `<APP>` 解析优先级](./cases/UT-APPSTORE-01.md)
  - [UT-APPSTORE-02：`node-app.v1` 强校验](./cases/UT-APPSTORE-02.md)
  - [UT-APPSTORE-03：幂等、`--replace` 与 `--expect` CAS 控制](./cases/UT-APPSTORE-03.md)
  - [UT-APPSTORE-04：`app_rm` 绑定引用提示](./cases/UT-APPSTORE-04.md)

- **4. Daemon
  N:M 目录聚合器（`swarm-directory`）**（`apps/cli/test/swarm-directory.test.ts`）
  - [UT-AGG-01：多对多关系完整聚合](./cases/UT-AGG-01.md)
  - [UT-AGG-02：来源标识 `both` / `apps` / `registry-only`](./cases/UT-AGG-02.md)
  - [UT-AGG-03：多名称指向同 `appCid` 去重](./cases/UT-AGG-03.md)
  - [UT-AGG-04：Type Skill 关联与显示名回退](./cases/UT-AGG-04.md)
  - [UT-AGG-05：`query` 离线多词元 AND 过滤](./cases/UT-AGG-05.md)
  - [UT-AGG-06：代码点稳定排序](./cases/UT-AGG-06.md)
  - [UT-AGG-07：渐进披露载荷边界](./cases/UT-AGG-07.md)
  - [UT-AGG-08：离线／缺块降级隔离](./cases/UT-AGG-08.md)
  - [UT-AGG-09：残缺元数据平滑降级](./cases/UT-AGG-09.md)
  - [UT-AGG-10：纯静态零子进程保证](./cases/UT-AGG-10.md)
  - [UT-AGG-11：Tier 1 缓存与缺块自愈](./cases/UT-AGG-11.md)
  - [UT-AGG-12：Tier 2 快照缓存、写后失效与 `--refresh`](./cases/UT-AGG-12.md)

- **5. MCP Tools 接口契约**（`apps/cli/test/daemon-mcp-tools.test.ts`）
  - [UT-MCP-01：`app_list` 增强与向后兼容](./cases/UT-MCP-01.md)
  - [UT-MCP-02：`app_inspect` 详查](./cases/UT-MCP-02.md)
  - [UT-MCP-03：`app_set` 与 `app_rm` 管理闭环](./cases/UT-MCP-03.md)
  - [UT-MCP-04：`binding_list` N:M 列表](./cases/UT-MCP-04.md)
  - [UT-MCP-05：`binding_inspect` 渐进披露详查](./cases/UT-MCP-05.md)
  - [UT-MCP-06：`app_resolve` 与 `app_associate` 兼容增强](./cases/UT-MCP-06.md)
  - [UT-MCP-07：Local / Hub 对称性与 `readOnlyHint`](./cases/UT-MCP-07.md)

- **6.
  CLI 子命令与向后兼容**（`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`）
  - [UT-CLI-01：`ipab app list`](./cases/UT-CLI-01.md)
  - [UT-CLI-02：`ipab app inspect <APP>`](./cases/UT-CLI-02.md)
  - [UT-CLI-03：`ipab app set` 与 `ipab app rm`](./cases/UT-CLI-03.md)
  - [UT-CLI-04：`ipab binding list` 兼容与增强](./cases/UT-CLI-04.md)
  - [UT-CLI-05：`ipab binding resolve` 兼容增强](./cases/UT-CLI-05.md)
  - [UT-CLI-06：`ipab binding inspect`](./cases/UT-CLI-06.md)
  - [UT-CLI-07：`ipab binding set` 名称引用](./cases/UT-CLI-07.md)
  - [UT-CLI-08：`--help` 命令树与选项快照](./cases/UT-CLI-08.md)

## 部署测试（端到端／手工）

- **1. Local Swarm 端到端发现与协作冒烟**（隔离构建 + Local Daemon
  CLI／MCP 端到端验证）
  - [E2E-LOCAL-01：CLI 全链路发现与管理](./cases/E2E-LOCAL-01.md)
  - [E2E-LOCAL-02：MCP Agent 渐进披露闭环](./cases/E2E-LOCAL-02.md)
  - [E2E-LOCAL-03：`v: 7` 零迁移升级兼容](./cases/E2E-LOCAL-03.md)

- **2. Hub Swarm 端到端协作与离线降级冒烟**（隔离构建 + 本地 `@ipab/hub` +
  Daemon CLI／MCP 端到端验证）
  - [E2E-HUB-01：Hub `v: 8` 在线 CLI + MCP 闭环](./cases/E2E-HUB-01.md)
  - [E2E-HUB-02：Hub 离线降级与 `--refresh` 自愈](./cases/E2E-HUB-02.md)
