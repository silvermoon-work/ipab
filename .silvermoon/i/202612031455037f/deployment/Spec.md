# 部署交付物台账

## 1. 发布版本与准确提交

- **准确发布提交 SHA**：`1f7adf8e19f7900f52ca16868a1fee0f340810c0`（由
  `release/0.1.0-rc.13` fast-forward 合并回 `origin/main`）
- **发布包与通道（仅更新 `rc`，`latest` 未变）**：
  1. `@ipab/ipfs-store@0.1.0-rc.7`（`0.1.0-rc.6` → `0.1.0-rc.7`）
  2. `@ipab/bundle@0.1.0-rc.11`（`0.1.0-rc.10` → `0.1.0-rc.11`）
  3. `@ipab/bundle-builder@0.1.0-rc.11`（`0.1.0-rc.10` → `0.1.0-rc.11`）
  4. `@ipab/cli@0.1.0-rc.13`（`0.1.0-rc.12` → `0.1.0-rc.13`）
  - `@ipab/web-app@0.1.0-rc.7` 未变更，保持复用。

## 2. CI、三环境验证与 Trusted Publishing 证据

- `ci.yaml`（`release/0.1.0-rc.13`）：`success` —
  https://github.com/silvermoon-work/ipab/actions/runs/47480013937
- `release-validation.yaml`（`release/0.1.0-rc.13`，Node 22.20.0 / 24.11.1 /
  26.14.0 三环境全量测试、90% 覆盖率、E2E 与 tarball 安装 smoke）：`success` —
  https://github.com/silvermoon-work/ipab/actions/runs/47480016726
- `ci.yaml`（`main` push）：`success` —
  https://github.com/silvermoon-work/ipab/actions/runs/47481132843
- `publish-npm.yaml`（Trusted Publishing）：
  1. `@ipab/ipfs-store@0.1.0-rc.7`：`success` —
     https://github.com/silvermoon-work/ipab/actions/runs/47481720436
  2. `@ipab/bundle@0.1.0-rc.11`：`success` —
     https://github.com/silvermoon-work/ipab/actions/runs/47481934361
  3. `@ipab/bundle-builder@0.1.0-rc.11`：`success` —
     https://github.com/silvermoon-work/ipab/actions/runs/47482157896
  4. `@ipab/cli@0.1.0-rc.13`：`success` —
     https://github.com/silvermoon-work/ipab/actions/runs/47482472754

## 3. `tuanzi` 真实设备端到端自测（对应 `TC-E2E-01` & `TC-E2E-02`）

- **设备环境**：`scottwei@tuanzi`（Linux x86_64，Node `v26.14.0`，保留设备自身
  `https://registry.npmjs.org/` 配置）。
- **安装与平滑切换**：
  - 执行 `npm install --global @ipab/cli@0.1.0-rc.13`，`ipab --version` 返回
    `0.1.0-rc.13`。
  - 优雅停止旧版 `0.1.0-rc.12`
    daemon（`PID 44070`），两个托管 Kubo 进程（`PID 44098`、`44243`）保持运行未受影响。
- **按需拉起与基础业务验证**：
  - `ipab doctor` 正常执行（未篡改状态，保留既有本机提示）。
  - `ipab config get` 自动按需拉起新版 v1 Daemon（`PID 47567`，UI
    `http://127.0.0.1:45189/`），`pointers.apiKey` 正确脱敏为 `<redacted>`。
  - `ipab pin list`（6 个 ready
    pins）、`ipab history list`（2 条运行记录）、`ipab swarm list`（`local`、`shazhou-family`、`ai-adventists`）均经新版 Daemon 成功返回。
  - `ipab --swarm local fs ls`（`.silvermoon`、`ipab`）、`ipab --swarm local search "test"`（7 条命中）以及
    `ipab --swarm ai-adventists swarm status`（Pivot
    `self`、`READINESS: ready`、`receiptRpc.active: true`）与 `fs ls` 全部通过。
- **并发响应验证（`TC-E2E-01`）**：
  - 在 `shazhou-family`
    远端 Pivot 离线持续重连的后台负载下，6 路并发调用（`pin list`、`config get`、`history list`、`swarm list`、`--swarm local fs ls`、`--swarm ai-adventists fs ls`）全部以退出码
    `0` 在 **372–472ms** 内完成，无 30 秒等锁或
    `Retention coordination is unavailable.`。
- **Daemon 自带观测 UI 与脱敏审计（`TC-E2E-02`）**：
  - `ipab --json daemon ui` 返回
    `{"pid":47567,"port":45189,"url":"http://127.0.0.1:45189/","stateDir":"/home/scottwei/.local/share/ipab","opened":false}`。
  - `GET http://127.0.0.1:45189/api/status` 返回 `v: 1` 且包含
    `observability`（`activeTasks`、`recentRequests: 12`、`slowEvents: 2`、`sqlStats: 46`
    条 `state`/`retention` SQL 指纹且 0 错误、`thresholds`）。
  - 对 `/api/status`、`daemon.log`（`473840` bytes）与 `telemetry.log`（`2638`
    bytes，7 条 JSONL）执行密钥与 Token 泄漏审计，均未发现当前 Bearer
    Token、Bearer 头模式或密钥明文泄漏。

## 4. 待用户亲手验收

请用户在目标设备或本机安装并操作验证
`@ipab/cli@0.1.0-rc.13`（包括并发打开与 Daemon 自带 WebUI 观测），确认满意后再记录
`deployment` 的 `accept`（`authority: "user"`）。
