# 部署记录（Ledger）：Windows ACL 预检提速、多目录 Bundle 启动优化与嵌入超时契约修复

> Idea：`2026121610212a4e`（alias：`windows-acl-startup-embed-timeout`）。
> 上游：`implementation`（`f69c52831c8b045a5b6fb6f2413bd0f2c4fe5aac`）。
> 接受模式：`consensus`（默认；需用户亲手验收或明确确认后方可记录 `accept`）。

## 部署内容（部署了哪些东西）

- **代码与构建产物**：
  - 核心实现 commit：`85ba301de9f64120b41703589c9e9855a26b9b94`（`fix(bundle,cli): eliminate Windows ACL/startup bottlenecks and separate embed init timeout`）；
  - 集成并同步至 `origin/main`
    的构建基线 commit：`103c2bd36ecbd815d8ed36cfbc08f1de28084f17`；
  - 涉及包：`@ipab/bundle`（`packages/bundle/dist/`）与
    `@ipab/cli`（`apps/cli/dist/main.js`），及同步文档 `docs/open-app.md`。
- **当前部署边界（未触碰外部发布与全局安装）**：
  - 本阶段仅完成了**本机隔离构建与隔离 `--state-dir` 运行时验证**；
  - **尚未执行** `npm publish`（如 `@ipab/bundle@0.1.0-rc.16` /
    `@ipab/cli@0.1.0-rc.26`）也**未替换本机全局 `ipab`
    CLI**；任何正式 npm 发版、打 release
    tag 或全局安装须另行获得用户独立明确授权后，按仓库 Release 流程执行。
- **回滚说明**：
  - 因尚未发布至 npm 或覆盖全局安装，本机隔离构建零侵入；如需回退代码变更，直接通过标准 Git
    `revert` 撤销对应 commit 即可。

## Agent 自测记录（验了哪些东西）

### 1. `D-01` 本机隔离 CLI Daemon 启停、无孤儿进程与大型多目录自闭环 Bundle 验收

- **测试环境**：Windows 开发机（Node `v26.13.1`），运行本仓构建产物
  `apps/cli/dist/main.js` 指向全新隔离临时 `--state-dir`。
- **CLI 启停与退出清理实测**：
  - `node apps/cli/dist/main.js --state-dir <tmp>/state daemon start --json`：**`3,835 ms`**（`status: "started"`，成功启动隔离 Daemon）；
  - `daemon status --json`：**`546 ms`**（`running: true`）；
  - `daemon stop --json`：**`676 ms`**（`stopped: true`，`exitCode: 0`）；
  - 进程退出前后 `powershell.exe` 进程数均为 `11`（**零新增孤儿
    `powershell.exe`**）；
  - `rmSync(<tmp>, { recursive: true, force: true })`
    无重试一次删除成功（**零 Windows `EBUSY` 目录占用**）。
- **大型多目录自闭环 Content Bundle 启动实测**：
  - `apps/cli/test/bundle-startup-perf.test.ts`（`TC-12`）与独立基准验证 12.7 MB
    / 46 目录 / 140 文件单根自闭环 Bundle 经真实 `DaemonService` + Open
    App 全量目录遍历启动仅耗时 **`1,936 ms`**（远低于
    `DEFAULT_STARTUP_TIMEOUT_MS = 15_000 ms`，优化前 >15s 超时失败）。

### 2. `D-02` Windows 第三方 `IPAB_SESSION_EMBED_ALLOWLIST` 跨仓端到端验收与文档核验

- **仓内专项端到端回归（`TC-13` + 真实 Windows NTFS ACL）**：
  - `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/state-storage.test.ts test/bundle-startup-perf.test.ts`：**2
    files / 20 tests passed**；
  - 隔离 `--state-dir` + `IPAB_SESSION_EMBED_ALLOWLIST` 下第三方父 App 冷启动
    `embed_open` 耗时 **`228 ms`**（二次命中缓存 **`182 ms`**），完整验证
    `embed_rpc` → 子 Editor `save` 产出 `retainedBundleCid` → `detach`
    后父会话回读，以及真实超时返回 `EMBED_INIT_TIMEOUT`（非
    `EMBED_REVOKED`）与真实吊销返回 `EMBED_REVOKED`。
- **跨仓真实业务验收（`silvermoon-work/ipab-incubator` 主控 Session 使用本仓
  `apps/cli/dist/main.js` 复验）**：
  - 环境：Windows 本机隔离 `--state-dir`，仅导入单根 `app.car` + 12.5 MB /
    46 目录 / 140 文件单根自闭环 `tower-hetero-demo.car`，配置
    `IPAB_SESSION_EMBED_ALLOWLIST`；
  - 打开 Tower 会话：**`4.96s–5.40s`**（从原 >15s 启动超时彻底修复）；
  - 三层异构子 App 依次 `embed_open` 全部成功：
    - `l1-brief`（`@ipab/open-note`）：**`2,113 ms`**；
    - `l2-architecture`（`@ipab/uml-editor`）：**`6,798 ms`**；
    - `l3-delivery`（`@ipab/weekly-draft-editor`）：**`2,253 ms`**；
  - `l1-brief` 经 `embed_rpc` 执行 `update_note` + `save`
    成功产出裸 CID 新版本，回写 Tower 触发 L2/L3 `base_changed` 重估，Tower
    `save` 生成新版自闭环 CAR；`session close` 与 `daemon stop` 全部以
    `exitCode=0` 优雅退出。
- **文档与仓库门禁**：
  - `docs/open-app.md` 已补充 `EMBED_INIT_TIMEOUT`
    错误码语义与冷启动预算分层说明；
  - `origin/main` 基线 `103c2bd3` 已完整通过根级 `pnpm check`（14/14 Turbo
    tasks 全绿，`@ipab/cli` 89 passed files / 992 passed tests / 0 failed）。

## 用户验收指引

1. **隔离验证本仓构建产物（不改动全局 CLI）**：
   - 在本仓执行 `pnpm build`，使用
     `node apps/cli/dist/main.js --state-dir <隔离目录> daemon start`
     启动隔离 Daemon（如需验证第三方嵌入，配置
     `IPAB_SESSION_EMBED_ALLOWLIST=<parentAppCid>`）；
   - 打开多目录自闭环 Bundle（如
     `tower-hetero-demo.car`）并依次拉起嵌入式子 App（`@ipab/open-note` /
     `@ipab/uml-editor` /
     `@ipab/weekly-draft-editor`），核对不再触发 15s 启动超时或 8s
     `EMBED_REVOKED` 误报，且完成 `embed_rpc` + `save` 回流闭环。
2. **确认验收与独立发布授权**：
   - 若验收通过，请明确确认接受 Idea `2026121610212a4e` 的 `deployment`
     阶段（`consensus`）；
   - 如需将本修复发布为新的 npm 预发布版本（如
     `@ipab/bundle@0.1.0-rc.16`、`@ipab/cli@0.1.0-rc.26`）并更新全局 CLI，请另行下达明确发布授权。
