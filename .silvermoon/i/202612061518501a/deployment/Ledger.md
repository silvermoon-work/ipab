# 部署记录（Ledger）

## 部署内容（部署了哪些东西）

- **当前已验证 RC 基线**：`e23eb24da818b568ed5db174905d77beaa2e7d29`（`rc.23`
  组合，仅 `rc` dist-tag，`latest` 尚未发布）
  - **门禁记录**：[CI #49227300066](https://github.com/silvermoon-work/ipab/actions/runs/49227300066)（`success`）、[Release validation #49227303801](https://github.com/silvermoon-work/ipab/actions/runs/49227303801)（`success`，含四项 90% 覆盖率与 10 包安装 smoke）
  - **10 个核心 RC 包组合**：
    - `rc.23`
      批次：`@ipab/mcp-apps-sdk@0.1.0-rc.2`、`@ipab/open-sdk@0.1.0-rc.5`、`@ipab/cli@0.1.0-rc.23`
    - 复用既有：`@ipab/ipfs-store@0.1.0-rc.9`、`@ipab/bundle@0.1.0-rc.13`、`@ipab/bundle-builder@0.1.0-rc.13`、`@ipab/hub-protocol@0.1.0-rc.1`、`@ipab/hub@0.1.0-rc.1`、`@ipab/app-sdk@0.1.0-rc.0`、`@ipab/web-app-sdk@0.1.0-rc.1`
- **待最终冻结与发布项**：`0.1.0` GA 正式版逐包授权 Trusted
  Publishing（`latest`）及三个外部仓库（`silvermoon`、`ipab-slides`、`ipab-incubator`）升级至
  `0.1.0` 后 CI 验绿。

## Agent 自测记录（验了哪些东西）

### 2026-12-14 `rc.23` 零 Kubo 双设备跨机终验（11/11 PASS，零缺陷）

- **测试拓扑与安全隔离**：
  - **独立 Hub + 设备 B 主机**：`office-ubuntu`（Linux x86_64，安装
    `@ipab/hub@0.1.0-rc.1` 与 `@ipab/cli@0.1.0-rc.23`
    至临时隔离目录，`ipab-hub serve --listen 127.0.0.1:18797`，Owner 私钥在
    `ipab-hub init` 后立即删除）；
  - **设备 A（Owner）主机**：Windows 开发机（安装 `@ipab/cli@0.1.0-rc.23`
    至临时隔离目录，经 SSH 端口转发访问 `http://127.0.0.1:18797`）；
  - **零 Kubo 与隔离确认**：双端全程使用独立临时 `--state-dir` 与
    `HOME`/`USERPROFILE`，未运行或依赖 Kubo；测试结束后已停止全部临时进程与隧道并清理临时目录，双端
    `~/.ipab` 与代码仓库均未受影响。
  - **Swarm 与身份**：`swarmId: 5a69524d708316ca`（`m4-rc23-e2e-swarm`）；Owner 公钥
    `E4N95PI9EkI7ac7Ej4wTQVBe0bFwfhFI5pI5rnohc6g`；Hub 公钥
    `acMTbZpfstc727zEc0AGxM5ipeBlo9E8aIB04hd_854`；Device B 公钥
    `0RY_NugqWTkgqeW-kuWes1iK7WFNk2xcpFGahHR1rFo`。

#### 主链路验证（5/5 PASS）

| #   | 场景                                                | 结果     | 关键证据（CID / 退出码）                                                                                                                                                                                                                                                                                                                                                                   |
| --- | --------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 独立 Hub 初始化、双设备入群与审批                   | **PASS** | `ipab-hub init`（`seq: 1`, `headCid: bafyreibk6rbl...`）→ Device B `swarm join`（`requestId: f8177d26-741e-4fee-a3ff-76507662be15`）→ Device A `swarm request approve --permissions read,write`（`seq: 2`, `headCid: bafyreic2uwzc...`）→ Device B `swarm connect` & `swarm status`（exit `0`）。                                                                                          |
| 2   | 按名定位、按需拉块与本地 CID 自校验                 | **PASS** | Device A 发布 `apps/open-note`（`bafybeiczkmcw...`, `seq: 3`）与 `notes/welcome`（`bafybeievheah...`, `seq: 4`）；冷缓存 Device B `fs stat`/`fs get`/`bundle inspect` 全部 exit `0`（`definition: "valid"`, `storage: "verified"`, `entry.status: "validated"`）。                                                                                                                         |
| 3   | Remote Hub `binding` + 统一 `save`/`close` 生命周期 | **PASS** | `binding set`（`seq: 5`）→ 无 `--app` 直接 `open ipab://m4hub/notes/welcome` 自动解析打开 `s3` → `update_note` → `save` 返回 `confirmedCid: bafybeid6cnij...` 并直接 CAS 写回远端 `notes/welcome`（`seq: 7`）→ `fs publish notes/from-cid <confirmedCid>`（`seq: 8`, exit `0`）→ `session close s3`（无 `--save`）返回 `status: "finished"`, `saved: true`, `outputCid === confirmedCid`。 |
| 4   | 路径级并发发布（自动合并 + `PATH_CONFLICT --json`） | **PASS** | 基于 `seq: 8` 并发发布 `notes/path-y`（`seq: 9`）与 `notes/path-x`（`seq: 10`）自动合并无损；同路径 `notes/path-z` 冲突返回 **exit `3`** 且 stdout 输出合法 JSON：`code: "PATH_CONFLICT"`, `baseCid: bafybeievheah...`, `oursCid: bafybeid6cnij...`, `theirsCid: bafybeidfg5o3...`。                                                                                                       |
| 5   | 冷缓存设备 B 取回与逐字节校验                       | **PASS** | 全新冷缓存 `--state-dir` 连接后 `fs get notes/welcome` 取回精确 `confirmedCid`（`bafybeid6cnij...`），`note.json` SHA256 `22ee3ab9716f8982e0cd44318c9a9a671f1ec90ee0df77b1fb9152e90a25578f` 双端完全一致，`bundle inspect` 通过。                                                                                                                                                          |

#### 6 项异常路径验证（6/6 PASS）

| #   | 异常路径                      | 结果     | 关键证据                                                                                                                                                                             |
| --- | ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Hub 离线/不可达               | **PASS** | 停止 `ipab-hub` 后，已验证缓存 `fs stat`/`fs get` 返回 `offline: true`（exit `0`）；远端写 `fs publish`/`fs rm` 明确拒收（`HUB_UNAVAILABLE`, exit `1`）。                            |
| 2   | CID 损坏拒收不入缓存          | **PASS** | 篡改 Hub 块文件 1 字节后，冷缓存 `fs cat notes/corrupt-test.txt` 报 `Content hash verification failed`（exit `1`）且未落本地缓存；恢复后立即读取成功（exit `0`）。                   |
| 3   | 同路径冲突原子性              | **PASS** | `PATH_CONFLICT` 后远端 `notes/path-z` 保持先到者完整原子提交（`seq: 12`, `bafybeidfg5o3...`），无部分覆盖。                                                                          |
| 4   | `save` CAS 冲突保草稿可重试   | **PASS** | 远端抢先更新至 `seq: 13` 后，Device A `save` 返回 `status: "conflict"`（含 `baseCid`/`remoteCid`/`localCid`），内存草稿完整保留；带新 `expectCid` 重试 `save` 成功推进至 `seq: 14`。 |
| 5   | 未保存草稿直接 `close` 不泄漏 | **PASS** | 修改草稿未 `save` 直接 `session close` 返回 `saved: false`，`outputCid` 保持上一 `confirmedCid`（未泄漏脏草稿），远端仍停留在 `seq: 14`。                                            |
| 6   | 非 MCP Apps Host 无损降级     | **PASS** | 无 MCP Apps 宿主连接时，本地 `webUrl` 返回 `HTTP 200 text/html`（29,791 字节），`session call show_note --json` 返回清晰纯文本 `content` 与 `structuredContent`（exit `0`）。        |

### 前序里程碑记录（已归档）

- `2026-12-12`：基于 `a577b130`（`hub@0.1.0-rc.0` +
  `cli@0.1.0-rc.21`）初测抓出 4 项跨设备缺陷，已在 `f3050911`
  修复并通过 4/4 跨设备复测，随后全部合入 `rc.22`/`rc.23`。

## 用户验收指引

1. 审阅核心仓 [README.md](../../../../README.md) 与
   [docs/release-roadmap.md](../../../../docs/release-roadmap.md)
   正式版定位与命令示例；
2. 确认三个外部仓库（`silvermoon`、`ipab-slides`、`ipab-incubator`）最新 RC 升级与 CI 状态；
3. 授权进入 `0.1.0` GA 冻结分支（`release/0.1.0`）→ 精确 SHA 通过 `CI` +
   `Release validation` → 合入 `main` → 按依赖顺序逐包授权 Trusted
   Publishing（`latest`），最终由用户亲手验证 `0.1.0` 安装并记录本总 Idea 的
   `deployment` 接受。
