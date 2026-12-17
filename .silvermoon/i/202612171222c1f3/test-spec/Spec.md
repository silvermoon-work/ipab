# 测试规格（索引）：System Console 回归普通 App（移除 `builtin://console` 与 `builtin://<app>`，支持裸 `<name>` 解析）

> Idea：`202612171222c1f3`（`console-as-normal-app`）；阶段：`test-spec`。

## 公共测试环境与前置条件

- Node.js 版本符合仓库根目录 `.node-version`，使用 `package.json` 指定的 `pnpm`
  与既有 Vitest 配置运行测试；
- 自动化测试均使用隔离临时 `IPAB_DATA_DIR` / `IPAB_CONFIG_DIR`
  与独立测试夹具，不依赖宿主机真实配置或网络；
- 除非用例显式说明，测试环境中默认**不设置** `IPAB_CONSOLE_CID` 或远程 Hub
  凭据；
- 自动化测试通过 `pnpm --filter @ipab/cli exec vitest run <test-file>`
  或仓库根级 `node scripts/check.mjs` 执行；
- 部署测试（`E2E-01`–`E2E-05`）基于构建后的 `apps/cli`
  产物、真实本地 Daemon 进程与真实 `app.console.car` / 普通测试 `.car`
  夹具执行。

## 实现测试（自动化）

### `builtin://` 命名空间收敛与废弃基础设施清理

| 用例编号 | 用例名称                                | 详细规格                           | 建议自动化归属测试文件                                                                                                      |
| -------- | --------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `BU-01`  | 保留内置 Schema URI                     | [cases/BU-01.md](./cases/BU-01.md) | `apps/cli/test/builtin-apps.test.ts`                                                                                        |
| `BU-02`  | 拒绝 `builtin://console`                | [cases/BU-02.md](./cases/BU-02.md) | `apps/cli/test/builtin-apps.test.ts`                                                                                        |
| `BU-03`  | 拒绝任意 `builtin://<app>`              | [cases/BU-03.md](./cases/BU-03.md) | `apps/cli/test/builtin-apps.test.ts`                                                                                        |
| `BU-04`  | `builtins` 仅暴露内核 Schema 块         | [cases/BU-04.md](./cases/BU-04.md) | `apps/cli/test/builtin-apps.test.ts`                                                                                        |
| `BU-05`  | 启动与目录入口拒绝 `builtin://<app>`    | [cases/BU-05.md](./cases/BU-05.md) | `apps/cli/test/builtin-apps.test.ts`、`apps/cli/test/cli-daemon-branches.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts` |
| `BU-06`  | 非 App 入口拒绝 `builtin://<app>`       | [cases/BU-06.md](./cases/BU-06.md) | `apps/cli/test/builtin-apps.test.ts`、`apps/cli/test/daemon-api-branches.test.ts`、`apps/cli/test/get.test.ts`              |
| `BU-07`  | 绑定检视与解析不再返回 `builtinDefault` | [cases/BU-07.md](./cases/BU-07.md) | `apps/cli/test/swarm-directory.test.ts`、`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`     |

### 统一 App 引用分类与全入口裸 `<name>` 解析

| 用例编号 | 用例名称                                          | 详细规格                           | 建议自动化归属测试文件                                                                                                                          |
| -------- | ------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `AR-01`  | 显式形态优先于裸短名                              | [cases/AR-01.md](./cases/AR-01.md) | `apps/cli/test/app-reference.test.ts`                                                                                                           |
| `AR-02`  | 非法裸名拒绝                                      | [cases/AR-02.md](./cases/AR-02.md) | `apps/cli/test/app-reference.test.ts`、`apps/cli/test/cli-daemon-branches.test.ts`                                                              |
| `AR-03`  | 启动入口裸短名解析                                | [cases/AR-03.md](./cases/AR-03.md) | `apps/cli/test/open.test.ts`、`apps/cli/test/daemon-session-integration.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`                      |
| `AR-04`  | 目录与绑定入口裸短名解析                          | [cases/AR-04.md](./cases/AR-04.md) | `apps/cli/test/swarm-directory.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/cli-redesign.test.ts`                         |
| `AR-05`  | 自定义 `meta.appPath` 适配                        | [cases/AR-05.md](./cases/AR-05.md) | `apps/cli/test/swarm-directory.test.ts`、`apps/cli/test/daemon-api.test.ts`、`apps/cli/test/daemon-hub.test.ts`                                 |
| `AR-06`  | 单例会话复用与裸短名兼容                          | [cases/AR-06.md](./cases/AR-06.md) | `apps/cli/test/console-singleton-session.test.ts`、`apps/cli/test/daemon-session-registry-branches.test.ts`                                     |
| `AR-07`  | CLI cwd 同名目录不劫持已安装 App                  | [cases/AR-07.md](./cases/AR-07.md) | `apps/cli/test/cli-daemon-branches.test.ts`、`apps/cli/test/open.test.ts`、`apps/cli/test/swarm-directory.test.ts`                              |
| `AR-08`  | Daemon cwd 同名目录不劫持或污染 MCP               | [cases/AR-08.md](./cases/AR-08.md) | `apps/cli/test/daemon-session-registry-branches.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/daemon-api-branches.test.ts` |
| `AR-09`  | CLI 未命中 `ipab/apps/<name>` 时回退 cwd 普通目录 | [cases/AR-09.md](./cases/AR-09.md) | `apps/cli/test/cli-daemon-branches.test.ts`、`apps/cli/test/open.test.ts`、`apps/cli/test/swarm-directory.test.ts`                              |
| `AR-10`  | 均未命中返回清晰 `NOT_FOUND`                      | [cases/AR-10.md](./cases/AR-10.md) | `apps/cli/test/daemon-api-branches.test.ts`、`apps/cli/test/cli-daemon-branches.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`              |

### Swarm 作用域与默认 Swarm 非 `local` 回退策略

| 用例编号 | 用例名称                              | 详细规格                           | 建议自动化归属测试文件                                                                                                          |
| -------- | ------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `SW-01`  | 目录与绑定入口不跨 Swarm 回退         | [cases/SW-01.md](./cases/SW-01.md) | `apps/cli/test/daemon-hub.test.ts`、`apps/cli/test/swarm-directory.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`           |
| `SW-02`  | 未显式 `--swarm` 时回退 `local` Swarm | [cases/SW-02.md](./cases/SW-02.md) | `apps/cli/test/daemon-hub.test.ts`、`apps/cli/test/console-singleton-session.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts` |
| `SW-03`  | 默认 Swarm 优先于 `local` Swarm       | [cases/SW-03.md](./cases/SW-03.md) | `apps/cli/test/daemon-hub.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`                                                    |
| `SW-04`  | 显式指定 Swarm 严格不回退             | [cases/SW-04.md](./cases/SW-04.md) | `apps/cli/test/daemon-hub.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/daemon-api-branches.test.ts`       |
| `SW-05`  | 默认 Hub 故障不静默回退               | [cases/SW-05.md](./cases/SW-05.md) | `apps/cli/test/daemon-hub.test.ts`、`apps/cli/test/daemon-api-branches.test.ts`                                                 |

### System Console 特权信任锚与去哨兵嵌入图防护

| 用例编号 | 用例名称                                 | 详细规格                           | 建议自动化归属测试文件                                                                                                                              |
| -------- | ---------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CS-01`  | 匹配 `console.cid` 授予全部宿主特权      | [cases/CS-01.md](./cases/CS-01.md) | `apps/cli/test/system-console.test.ts`、`apps/cli/test/daemon-api.test.ts`                                                                          |
| `CS-02`  | 未配置 `console.cid` 时作为普通 App 运行 | [cases/CS-02.md](./cases/CS-02.md) | `apps/cli/test/system-console.test.ts`、`apps/cli/test/daemon-api.test.ts`                                                                          |
| `CS-03`  | 篡改 `ipab/apps/console` 绝不可提权      | [cases/CS-03.md](./cases/CS-03.md) | `apps/cli/test/system-console.test.ts`、`apps/cli/test/daemon-api.test.ts`                                                                          |
| `CS-04`  | 普通 App 禁止嵌入已配置 Console CID      | [cases/CS-04.md](./cases/CS-04.md) | `apps/cli/test/daemon-embed-session.test.ts`、`apps/cli/test/daemon-embed-session-boundaries.test.ts`、`apps/cli/test/qa-track3-boundaries.test.ts` |
| `CS-05`  | Console 禁止自嵌入与成环嵌套             | [cases/CS-05.md](./cases/CS-05.md) | `apps/cli/test/daemon-embed-session.test.ts`、`apps/cli/test/daemon-embed-session-boundaries.test.ts`                                               |

### `ipab doctor` 诊断与 MCP／CLI 元数据对齐

| 用例编号 | 用例名称                                      | 详细规格                           | 建议自动化归属测试文件                                                                                             |
| -------- | --------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `DR-01`  | 未配置且未安装                                | [cases/DR-01.md](./cases/DR-01.md) | `apps/cli/test/doctor.test.ts`                                                                                     |
| `DR-02`  | 已安装但未配置 `console.cid`                  | [cases/DR-02.md](./cases/DR-02.md) | `apps/cli/test/doctor.test.ts`                                                                                     |
| `DR-03`  | 已配置但本地 Store 缺块                       | [cases/DR-03.md](./cases/DR-03.md) | `apps/cli/test/doctor.test.ts`                                                                                     |
| `DR-04`  | 已配置且与 `local` `ipab/apps/console` 一致   | [cases/DR-04.md](./cases/DR-04.md) | `apps/cli/test/doctor.test.ts`                                                                                     |
| `DR-05`  | 已配置但与 `local` `ipab/apps/console` 不一致 | [cases/DR-05.md](./cases/DR-05.md) | `apps/cli/test/doctor.test.ts`                                                                                     |
| `DR-06`  | 已配置且有块但未注册短名                      | [cases/DR-06.md](./cases/DR-06.md) | `apps/cli/test/doctor.test.ts`                                                                                     |
| `DR-07`  | 帮助文案与 MCP 描述无 `builtin://<app>` 残留  | [cases/DR-07.md](./cases/DR-07.md) | `apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/mcp-bridge.test.ts` |

## 部署测试（端到端／手工）

| 用例编号 | 用例名称                                         | 详细规格                             | 部署环境与验证方式                                               |
| -------- | ------------------------------------------------ | ------------------------------------ | ---------------------------------------------------------------- |
| `E2E-01` | 安装并运行真实 System Console CAR                | [cases/E2E-01.md](./cases/E2E-01.md) | 构建后 `apps/cli` + 本地 Daemon + 真实 `app.console.car`         |
| `E2E-02` | 验证 `builtin://console` 明确拒绝与引导          | [cases/E2E-02.md](./cases/E2E-02.md) | 构建后 `apps/cli` + 本地 Daemon + 真实 MCP 客户端                |
| `E2E-03` | 本地同名目录防劫持实测                           | [cases/E2E-03.md](./cases/E2E-03.md) | 构建后 `apps/cli` + 本地 Daemon + 含 `./console` 目录的工作区    |
| `E2E-04` | 切换默认 Swarm 至 Hub 后裸短名回退实测           | [cases/E2E-04.md](./cases/E2E-04.md) | 构建后 `apps/cli` + 本地 Daemon + 可达 Hub Swarm                 |
| `E2E-05` | 替换 `ipab/apps/console` 指向普通 App 验证零提权 | [cases/E2E-05.md](./cases/E2E-05.md) | 构建后 `apps/cli` + 本地 Daemon + 真实 Console 与普通测试 `.car` |
