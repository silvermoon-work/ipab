# 部署记录（Ledger）：执行结果的便捷访问

> **Idea ID**：`202612100543e9be`
> **状态**：已完成本地部署、CLI 手工验收与真实宿主 MCP 验收，并获用户明确接受（`authority: "user"`）。

## 部署内容（部署了哪些东西）

- **部署基线**：`main` @ `c527625`（已包含主实现 commit
  `322ed4804cbd8b79501d46833d56a5f8ad4efcdb` 及后续主干合入）。
- **部署环境**：本机开发环境，已执行 `pnpm link-cli` 链接最新 `@ipab/cli`
  并运行最新 IPAB Daemon 与 MCP 服务。
- **关键变更**：
  - 新增 `ipab fs cat`（流式读取、`--offset`/`--limit`/`--raw`、禁 `--json`、TTY
    8192 字节二进制保护）；
  - 统一 `fs ls` / `fs stat` / `fs cat` 对 `ipab://`、`ipfs://<CID>[/<subpath>]`
    与 Swarm 路径的解析，并对未命中的裸 CID 给出 `ipfs://` 引导提示；
  - `exec` / `open` 产物自动挂载至
    `ipab://local/runs/<runId>/output`（SQLite 弱引用 + `local-swarm-head`
    单一 GC 根），`history list` / `show` 展示
    `Mount:`，`history remove --delete-output` 支持带防误删守卫的连带卸载；
  - MCP `fs_*` 对称能力：新增 `fs_cat`，增强 `fs_ls` / `fs_stat`（支持 `ipfs://`
    与非 Bundle 块）及 `fs_history`（返回 `outputPath`）。
- **验证素材**：Demo App 挂载于
  `ipab://local/demo/exec-output-demo`（CID：`bafybeic35yndsucvr4zyn37mbbsqezjzjr72mlpgeplppfpimhzpaz7wf4`），执行后向输出空间写入
  `report.txt`（43B 文本）、`nested/meta.json`（170B JSON）与
  `binary.bin`（含 NUL 字节的 9B 二进制）。
- **回滚说明**：如需回滚本机部署，可切换至合入前的 `main`
  commit 后重新构建并执行 `pnpm link-cli`、重启 Daemon。

## Agent 自测记录（验了哪些东西）

### 真实宿主 MCP 验收（2026-12-10）

1. **生成可查执行记录**：
   - 执行 `ipab exec ipab://local/demo/exec-output-demo`：
     - `RUN_ID`：`41545888-223a-4948-b87b-8433ce76f22b`
     - `OUTPUT_CID`：`bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm`
     - `Mounted`：`ipab://local/runs/41545888-223a-4948-b87b-8433ce76f22b/output`
2. **`fs_history` 验证**：
   - 调用 `ipab-fs_history({ limit: 5 })`，首条记录返回
     `runId: "41545888-223a-4948-b87b-8433ce76f22b"`、`outputCid: "bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm"`、`outputPath: "ipab://local/runs/41545888-223a-4948-b87b-8433ce76f22b/output"`、`status: "succeeded"`。
3. **`fs_ls` 对称验证**：
   - `ipab://local/runs/41545888-223a-4948-b87b-8433ce76f22b/output`：列出 3 项（`binary.bin`
     9B、`nested` 228B、`report.txt` 43B）。
   - `ipfs://bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm`：`swarm: null`，`path: ""`，列出完全一致的 3 项。
   - `ipfs://bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm/nested`：`swarm: null`，`path: "nested"`，列出
     `meta.json`（170B，`bafkreiejheepi7e64hgqjjbibom3twbynmarzwsh35jzjrneq7oyoyl7xq`）。
4. **`fs_stat` 对称验证**：
   - `ipab://local/runs/41545888-223a-4948-b87b-8433ce76f22b/output/report.txt`：`exists: true`，`kind: "raw"`，`size: 43`，`cid: "bafkreidicob32ie3a5cg3ygie6e3nhzsnqf6zyqnoq2sleuiry2vcy2mhe"`。
   - `ipfs://bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm/nested/meta.json`：`exists: true`，`kind: "raw"`，`size: 170`，`swarm: null`，`cid: "bafkreiejheepi7e64hgqjjbibom3twbynmarzwsh35jzjrneq7oyoyl7xq"`。
   - `ipfs://bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm`：`exists: true`，`kind: "directory"`，`size: 443`，`entryCount: 3`，`isBundle: false`，`swarm: null`。
5. **`fs_cat` 对称验证与边界检查**：
   - `ipab://local/runs/41545888-223a-4948-b87b-8433ce76f22b/output/report.txt`：`encoding: "utf8"`，`bytesRead: 43`，`truncated: false`，返回全文
     `"Hello IPAB exec output!\nLine 2: 0123456789\n"`。
   - `ipfs://bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm/nested/meta.json`：`encoding: "utf8"`，`bytesRead: 170`，`truncated: false`，返回完整 JSON。
   - `ipfs://bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm/report.txt`（`offset: 6, maxBytes: 4`）：`encoding: "utf8"`，`bytesRead: 4`，`truncated: true`，返回
     `"IPAB"`。
   - `ipab://local/runs/41545888-223a-4948-b87b-8433ce76f22b/output/binary.bin`：`encoding: "base64"`，`size: 9`，`bytesRead: 9`，`truncated: false`，返回
     `"AAECiVBORwD/"`（符合 `technical-spec/Supplemental.md`
     二进制 base64 编码约定）。
   - 裸 CID 路径错误（`target: "bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm"`）：返回
     `[PATH_NOT_FOUND]` 及引导提示
     `To read a CID directly, use ipfs://bafybeighmtwy5l6nbz5d2tnkrspaklyibnxnfmt4dlcf2xv6himem42qpm.`。
6. **测试数据清理**：
   - 执行
     `ipab history remove 41545888-223a-4948-b87b-8433ce76f22b --delete-output --yes`，成功删除 1 条历史记录并卸载 1 个本地输出挂载。

## 用户验收指引与结论

- **CLI 手工验收**：用户已在本机最新 `ipab`
  CLI 与 Daemon 环境下亲手完成并确认通过。
- **MCP 真实宿主验收**：上述 6 项实测证据已向用户汇总汇报，用户已明确确认接受
  `deployment` 阶段（`authority: "user"`）。
