# Hub Owner-facing Loopback Hub Web UI 实现台账

## 实现改动

- `apps/cli/src/hub-ui.ts`：实现 Owner-facing loopback Hub UI 服务与 API。
- `apps/cli/src/hub-ui-html.ts`：实现内嵌 UI 页面资源。
- `apps/cli/src/hub-cli.ts`：接入 `ipab hub ui` 命令及其参数处理。
- `apps/cli/src/cli.ts`：注册 CLI 命令入口及帮助信息。
- 上述改动对应实现提交：`322fdde75327557f6b97f6052888c9b30b23c3dd`。
- 范围严格收口于核心包 `apps/cli`。`ipab hub serve`
  未挂载任何 UI 路由；TC-01 对此有回归断言。

## 测试用例变更记录

新增 `apps/cli/test/hub-ui.test.ts`，14 个测试均随实现提交
`322fdde75327557f6b97f6052888c9b30b23c3dd` 提交：

- `TC-01`：loopback 绑定、Host/Origin/Sec-Fetch-Site、JSON Content-Type、32
  KiB 限制；确认 `hub serve` 不提供 UI。
- `TC-02`：CSRF token、逐响应 nonce CSP、XSS 安全 DOM 渲染及不泄露私钥。
- `TC-03`：只读模式阻止所有写入 BFF endpoint，同时保留读取视图。
- `TC-04`：Overview 两跳信任链、历史变化、重复轮询缓存，以及对不可信／篡改 Hub 写入的阻止。
- `TC-05`：无 `--hub-dir` 时准确呈现 remote-only 范围；有 `--hub-dir`
  时准确呈现只读存储统计。
- `TC-06`：处理加入请求（批准 RW、批准 RO、拒绝且不递增 seq）及 404
  `REQUEST_NOT_FOUND`。
- `TC-07`：成员管理、Owner 不可变约束、加入成员时清除待处理请求、晋升／移除及拒绝修改 Owner。
- `TC-08`：HubAuthority 授权／撤销／原子替换、阻止零密钥自锁、提示活动 Hub 撤销及处理 epoch 冲突。
- `TC-09`：区分非 Owner 已批准成员（M1）与未加入成员（X1），读取降级及写入返回 403
  `OWNER_REQUIRED`。
- 另有 5 个测试覆盖 7 项代码审查安全／交互回归：CLI 参数解析与帮助；完整 IPAB-Ed25519
  Authorization
  header（含 key、ts、nonce、sig）脱敏；阻止跨 swarm 签名请求 oracle；对不可信 Hub 跳过 members/requests/history 并阻断写入；校验上游
  `info.limits`；畸形 HubAuthority 数据不导致崩溃；拒绝 `--hub-dir`
  元数据及本地存储遥测中的 symlink。

## 验证记录

以下命令均已在包含实现提交内容的工作树中实际运行：

- `pnpm exec prettier --check apps/cli`：通过，所有匹配文件符合 Prettier 格式。
- `pnpm --filter @ipab/cli typecheck`：通过。
- `pnpm --filter @ipab/cli build`：通过。
- `pnpm --filter @ipab/cli test test/hub-ui.test.ts`：14/14 passed。
- `pnpm --filter @ipab/cli test-ci`：51 个测试文件通过，688 passed、0
  failed；另有 15 个文件／383 个用例按套件配置跳过。
- `pnpm lint`：通过，0 个 lint errors、0 个 lint
  warnings（Turbo 报告任务缓存命中）。
- 代码审查列出的 7 项安全／交互问题均已修复，并由上述新增回归覆盖。

注：pnpm 命令输出了全局配置中 `globalPackagesConfig`
未识别的提示；上述命令均以退出码 0 完成，该提示不是 lint 诊断。
