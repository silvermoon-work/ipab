# 补充设计：共享协议层、存储兼容、依赖隔离、CI/Smoke 与自托管文档

> 本文件回应 `research-scope` 中标记为
> `[ ]`（Agent 补充调研与决策）的 6 项工程问题，与核心设计 [Spec.md](./Spec.md)
> 配套。

## 补充问题 1：共享协议与 UnixFS mutation 核心层的归属形态

### 决策结论

新增独立的轻量共享包
**`packages/hub-protocol`（`@ipab/hub-protocol`，`private: false`）**，承载
`@ipab/hub` 与 `@ipab/cli` 之间的全部共享协议与路径级 UnixFS 核心，不膨胀
`@ipab/bundle`，也不引入 App 间运行时耦合。

### 分层与导出边界

- **`@ipab/hub-protocol`（主入口 `.`）**：
  - 原 `apps/cli/src/hub-protocol.ts`
    完整迁入：协议常量（`DEFAULT_HUB_LIMITS`、`DEFAULT_MAX_HISTORY`
    等）、类型定义（`HubAuthority`、`HubMembership`、`HubSnapshot`、`HubHead`、`HubFsMutationOp`、`HubPathConflict`、`HubInfoResponse`
    等）、`HubError`、`NonceReplayCache`、Ed25519 签名与验签辅助、DAG-CBOR 与 CAR 编解码、URL 规范化与权限解析、`Identity`
    接口。
- **`@ipab/hub-protocol/unixfs`（子路径 `./unixfs`）**：
  - `normalizeSwarmFsPath`（原 `apps/cli/src/swarm-fs-path.ts`
    中的纯路径规范化，剥离对 `cli`
    配置的依赖）、`applyUnixfsMutations`、`resolveUnixfsPath`、`listUnixfsDirectory`（原
    `apps/cli/src/unixfs-tree.ts`，错误类型统一使用 `HubError`
    或通用错误回调以脱离 `HostError`），以及供 `initHub` 创建初始 v7 Root
    Bundle 的轻量 `createJsonBundle`。
- **运行时依赖图（严格单向无环）**：
  - `@ipab/hub-protocol` →
    `@ipab/bundle`、`@ipab/ipfs-store`、`@ipld/car`、`@ipld/dag-cbor`、`@ipld/dag-pb`、`ipfs-unixfs`、`multiformats`
  - `@ipab/hub` →
    `@ipab/hub-protocol`、`@ipab/bundle`、`@ipab/ipfs-store`、`@ipld/car`、`@ipld/dag-cbor`、`@ipld/dag-pb`、`multiformats`
  - `@ipab/cli` → `@ipab/hub-protocol` + 既有客户端依赖（**运行期不依赖
    `@ipab/hub`**）

---

## 补充问题 2：Hub 存储布局与既有实例兼容性

- `apps/hub` 完整保留既有数据目录布局，与拆分前 **100% 字节级兼容**：
  - `<hubDir>/hub-identity.json`：Hub 自身 Ed25519 密钥对（受账户独占权限保护，调用
    `@ipab/bundle/pointer/protected-files` 的 `protectAccountOnly`）。
  - `<hubDir>/hub-state.json`：`PersistedHubState`（`v: 1`、`swarmId`、`name`、`owner`、`hubPublicKey`、`seq`、`headCid`、`maxHistory`、`pendingRequests`、`idempotency`），仍通过临时文件 + 原子
    `rename` 落盘。
  - `<hubDir>/blocks/`：`IpfsStore` 块存储目录。
- 已使用旧版 `ipab hub init`
  初始化并运行的数据目录，升级后无需任何数据迁移即可直接通过
  `ipab-hub serve --dir <hubDir>` 启动。
- `apps/cli/src/hub-store.ts`（客户端本机已连接 Hub 列表登记表
  `hub-swarms.json`）属于客户端状态，继续留在 `apps/cli`，不迁入 `apps/hub`。

---

## 补充问题 3：`@ipab/hub` 与 `@ipab/hub-protocol` 的依赖隔离与 npm Trusted Publishing 配置

- **最小依赖约束**：
  - `@ipab/hub` 与 `@ipab/hub-protocol` 的 `dependencies` 绝不包含
    `@modelcontextprotocol/sdk`、`esbuild`、`liquidjs`、`skills`、`@ipab/app-sdk`、`@ipab/web-app-sdk`、`@ipab/bundle-builder`、`react`、`vite`
    等客户端/构建宿主重依赖。
  - `engines.node` 严格保持 `">=22.20.0"`，与 monorepo 全部代码包一致。
- **包元数据与可编程导出**：
  - `apps/hub/package.json`：
    - `bin: { "ipab-hub": "dist/main.js" }`
    - `exports: { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" }, "./package.json": "./package.json" }`
    - 主入口导出 `initHub`、`startHubServer`、`HubEngine`、`runHubCli`
      及相关类型，方便嵌入或测试。
    - `files: ["dist", "src"]`、`license: "MIT"`、`publishConfig: { registry: "https://registry.npmjs.org/", access: "public" }`。
  - 两个新包均配备
    `deliverable.yaml`、`tsconfig.json`、`tsconfig.build.json`、colon-free 脚本（`build`、`lint-package`、`typecheck`、`test`、`test-ci`、`test-coverage`、`prepublishOnly`
    接入 `publish-gate`）。
- **Trusted Publishing 与交付清单**：
  - `.github/workflows/publish-npm.yaml` 新增
    `@ipab/hub-protocol@*`、`@ipab/hub@*` tag 触发规则及 `workflow_dispatch`
    包选项。
  - 核心仓 npm 交付包由 9 个扩展为 **11 个**（原有 9 包 + `@ipab/hub-protocol` +
    `@ipab/hub`）。

---

## 补充问题 4：核心仓构建、门禁与 Package Smoke 接入

- **Workspace / Turbo / ESLint / Vitest**：
  - `pnpm-workspace.yaml` 已包含 `apps/*` 与 `packages/*`，新包自动纳入。
  - 为 `packages/hub-protocol` 与 `apps/hub` 配置 `scripts/`（遵循
    `node scripts/<name>.mjs` 约定或既有包一致脚本风格）与
    `turbo.json`（按需声明依赖 `^build`）。
  - 严格 TypeScript + type-aware ESLint + Prettier +
    Vitest 单次运行与四项覆盖率门槛全覆盖。
- **Package Smoke（`scripts/package-smoke.mjs`）**：
  - 交付包数量断言由 `9` 更新为 `11`。
  - 针对 `@ipab/hub` 新增独立运行验证（在仅安装打包产物的干净环境中验证，无需
    `@ipab/cli`）：
    1. `ipab-hub --version` 输出精确版本号；
    2. `ipab-hub init --dir <tmp>/hub --name smoke-hub --json`
       成功生成目录并返回有效 `swarmId` / `headCid`；
    3. 拉起
       `ipab-hub serve --dir <tmp>/hub --listen 127.0.0.1:0 --json`，读取就绪 JSON 后请求
       `GET <url>/v1/info` 验证 `200` 且 `swarmId`
       匹配，再发送退出信号验证优雅关闭。
- **CI 与 Release Validation**：
  - `.github/workflows/ci.yaml` 与 `.github/workflows/release-validation.yaml`
    自动覆盖所有 workspace 构建/lint/typecheck/test 与 package-smoke；核查
    `release-validation.yaml` 中是否存在硬编码包列表并同步更新。

---

## 补充问题 5：CLI 与 Hub 跨包集成测试的依赖组织

- **`packages/hub-protocol/test/`**：协议签名与验签、重放保护、CAR 编解码、路径规范化与 UnixFS 并发 mutation/冲突测试。
- **`apps/hub/test/`**：`initHub` / `startHubServer` / `HubEngine`
  单元与 HTTP 集成测试，以及 `ipab-hub`
  CLI 参数解析、环境变量兜底、错误退出码与信号关闭测试。
- **`apps/cli` 跨包联调**：
  - 在 `apps/cli/package.json` 的 **`devDependencies`**（而非
    `dependencies`）中声明 `"@ipab/hub": "workspace:*"`。
  - `apps/cli/test/hub-mvp.test.ts` 与 `apps/cli/test/hub-ui.test.ts` 改为从
    `@ipab/hub` 导入 `initHub` / `startHubServer`，直接验证真实独立 `@ipab/hub`
    与 `@ipab/cli` 的端到端协同（`join` / Owner 审批 / `publish` / `get`
    / 并发路径合并 / `PATH_CONFLICT` / Owner Web UI）。
  - 新增 `apps/cli` 测试覆盖 `ipab hub init` / `ipab hub serve` 返回退出码 `2`
    的清晰迁移提示，且不再出现在 `ipab hub --help` 中。

---

## 补充问题 6：单人多设备（Agent Team）自托管 Hub 文档与 Skill 同步

- 新增 **`docs/self-hosted-hub.md`** 与 **`apps/hub/README.md`**：
  - 面向“单人 2–3 台设备（Agent Team）”场景，提供从安装
    `@ipab/hub`、`ipab-hub init`、`ipab-hub serve`
    到 Owner 私钥移回个人设备、客户端 `ipab swarm join` / `connect` /
    `ipab hub ui` 远程审批的端到端指南；
  - 给出 3 种推荐 HTTPS 接入方案及配置示例：
    1. **Cloudflare Tunnel**（零公网 IP、配合 `--trust-proxy`）；
    2. **Tailscale Serve / Funnel**（内网/私网零端口暴露）；
    3. **Caddy / Nginx 反向代理**（自有域名自动 TLS、配合 `--trust-proxy`）。
  - 提供基础保活建议（`systemd` 服务单元示例与环境变量配置说明）。
- 同步更新 **`packages/hub-protocol/README.md`**、根
  **`README.md`**、**`docs/reference.md`**、**`docs/release-roadmap.md`**、**`docs/agent-project.md`**
  以及 **`skills/ipab/SKILL.md`** 中的命令引用（将 `ipab hub init/serve` 更新为
  `ipab-hub init/serve`）。
