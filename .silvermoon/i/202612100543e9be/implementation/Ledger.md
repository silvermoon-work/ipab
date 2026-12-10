# 实现记录（Ledger）：执行结果的便捷访问

> **Idea ID**：`202612100543e9be`
> **工作分支**：`agents/exec-output-access`（独立 worktree
> `D:\Code\ipab.worktrees\exec-output-access`）

## 实现内容（做了哪些东西）

- **主实现 commit**：`322ed4804cbd8b79501d46833d56a5f8ad4efcdb`（`feat(cli): add ipab fs cat, ipfs:// direct read, local runs mount, and MCP fs symmetry`）
- **改动文件**：
  - `apps/cli/src/swarm-fs-path.ts`：新增 `parseFsReadTarget`（统一解析
    `ipab://`、`ipfs://<CID>[/<subpath>]`
    与普通 Swarm 路径）、`tryExtractBareCidPath`、`BINARY_SNIFF_BYTES` 与
    `isBinaryBuffer`。
  - `apps/cli/src/swarm-fs-core.ts`、`apps/cli/src/swarm-fs.ts`：导出
    `inspectBlockMetadata`、`readCatStream`、`statDirectCidPath`、`listDirectCidPath`；补齐直接 CID 模式的
    `swarm: null` / `headCid: null` /
    `snapshotVersion: "cid"`；对普通路径未命中且形如裸 CID 时附加 `ipfs://`
    引导提示。
  - `apps/cli/src/state.ts`、`apps/cli/src/history.ts`：为 `RunRecord` 与
    `listHistory` 增设 `outputPath?: string | null`。
  - `apps/cli/src/runtime.ts`、`apps/cli/src/daemon-api.ts`：
    - `exec` / `open` 收尾在释放 `run:<runId>` 临时 owner 前将 `outputCid`
      实挂载至 `local` `runs/<runId>/output`（经 `KeyedMutex` 进程内串行化 +
      `commitSwarmPaths` CAS 重试），并将新记录改为 SQLite 弱引用（不再新建
      `history:<runId>` hold，保留存量 `retention.owned === true`
      记录释放兼容）；输出 `Mounted:` 诊断及挂载失败告警。
    - 新增流式端点 `POST /v1/swarms/fs/cat`（`application/octet-stream` +
      `X-Ipab-*` 响应头，支持 `{ signal }` 背压中断与流中途错误
      `response.destroy`）。
    - 扩展 `/v1/swarms/fs/ls`、`/v1/swarms/fs/stat` 支持 `target`；扩展
      `/v1/runs/remove` 支持 `deleteOutput` 原子批量卸载及 `missing`/`modified`
      防误删守卫。
    - 增强 MCP 后端：新增 `fsCat`，增强 `fsLs`、`fsStat`（兼容非 Bundle
      CID 并保持 Bundle `kind: "bundle"` 向后兼容）与 `fsHistory`（附带
      `outputPath`），修复省略 `swarm` 时普通路径与 `ipab:///` 回落默认 Swarm。
  - `apps/cli/src/daemon-mcp.ts`：注册 `fs_cat` 只读工具，更新
    `fs_ls`/`fs_stat`/`fs_get` Schema 与说明。
  - `apps/cli/src/daemon-client.ts`：新增 `requestStream` 与
    `swarms.fsCat`，扩展 `fsLs`/`fsStat`/`runs.remove` 类型定义。
  - `apps/cli/src/cli.ts`：新增 `ipab fs cat`（禁
    `--json`、`--offset`/`--limit`/`--raw`、`io.outBytes` 纯流式输出、TTY
    8192 字节二进制保护）、统一 `fs ls`/`fs stat`/`fs cat` 目标解析与 `--swarm`
    冲突检查、`history list`/`show` 展示
    `Mount:`、`history remove --delete-output`。

## 测试用例变更记录

- **新增**：
  - `apps/cli/test/exec-output-access.test.ts`：覆盖 `TC-01`–`TC-07`（含
    `ipab://` 与 `--swarm` 冲突、`ipfs://<CID>[/<subpath>]`
    与裸 CID 提示、`fs cat` 切片/禁 `--json`/TTY 二进制保护/目录与
    `dag-cbor`、`exec` 并发实挂载与 SQLite 弱引用、`history remove` 默认保留与
    `--delete-output` 守卫及旧记录兼容、MCP
    `fs_cat`/`fs_ls`/`fs_stat`/`fs_history` 及流背压取消/中途错误处理）。
- **修改**：
  - `apps/cli/test/helpers.ts`（增加 `outBytes` 与 `stdoutIsTty` 桩）
  - `apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/daemon-mcp-branches.test.ts`（同步新增
    `fs_cat` 工具与桩）
  - `apps/cli/test/history.test.ts`、`apps/cli/test/runtime.test.ts`（适配
    `outputPath` 字段）
- **删除**：无
- **提交 commit**：`322ed4804cbd8b79501d46833d56a5f8ad4efcdb`

## 验证记录（验了哪些东西）

1. **静态检查与构建**：
   - `eslint`（全部 16 个变更文件）：PASS（0 errors, 0 warnings）
   - `prettier --check`（全部 16 个变更文件）：PASS
   - `pnpm --filter @ipab/cli typecheck`：PASS
   - `pnpm --filter @ipab/cli build`：PASS
2. **自动化测试（Vitest）**：
   - 针对性回归（`test/exec-output-access.test.ts`、`test/daemon-api-branches.test.ts`、`test/daemon-mcp-tools.test.ts`、`test/daemon-mcp-branches.test.ts`、`test/fs-cli.test.ts`、`test/swarm-fs.test.ts`、`test/history.test.ts`、`test/daemon-api.test.ts`）：PASS
   - `pnpm --filter @ipab/cli test-ci`（83 files）：66 passed / 16 skipped，912
     passed；单例并行负载超时的 `test/hub-mvp.test.ts` 独立复跑 22/22 PASS。
3. **端到端自测（`TC-08`）**：
   - 使用构建产物 `apps/cli/dist/main.js` + 隔离 `--state-dir` 实跑
     `fs set --source` → `exec ipab://local/demo/tc08-app` →
     `Mounted: ipab://local/runs/<runId>/output` →
     `fs ls`/`fs stat`/`fs cat`（本地路径与
     `ipfs://<outputCid>/report.txt --offset 6 --limit 4`）→ `--json fs cat`
     返回 `exit 2` → 裸 CID 提示 `ipfs://` → `history show` → `history remove`
     默认保留与 `--delete-output` 原子卸载：全部 PASS。
