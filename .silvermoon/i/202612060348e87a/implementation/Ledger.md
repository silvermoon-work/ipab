# 实现记录（Ledger）

## 实现改动

以下实现文件均包含在提交
`70351e19c77eeb54688add7840e652c1cc2862d8`（`feat(cli): implement self-hosted Hub v1 server and zero-Kubo Hub client (MVP)`）中：

- `apps/cli/src/hub-protocol.ts`：Hub v1 协议类型、编码与校验。
- `apps/cli/src/hub-server.ts`：自托管 Hub v1 HTTP 服务。
- `apps/cli/src/hub-store.ts`：Hub 状态与块存储实现。
- `apps/cli/src/hub-client.ts`：零 Kubo Hub 客户端。
- `apps/cli/src/hub-cli.ts`：Hub CLI 命令实现。
- `apps/cli/src/cli.ts`：注册 Hub CLI 入口与帮助索引。
- `apps/cli/src/state-storage.ts`、`apps/cli/src/state-storage-windows.ts`：跨平台状态存储适配。

## 测试用例变更

- 新增 `apps/cli/test/hub-mvp.test.ts`：覆盖
  `TC-01`–`TC-11`；另包含 13 项代码审查安全／耐久性回归验证，相关发现均已闭环修复。
- 修改 `apps/cli/test/management.test.ts`：将 `hub` 纳入根命令帮助索引。
- 上述测试变更与实现一并提交于 `70351e19c77eeb54688add7840e652c1cc2862d8`。

## 真实验证记录

以下验证在包含 `70351e19c77eeb54688add7840e652c1cc2862d8`
实现的工作区实际运行并通过：

| 命令                                                | 结果                                                  |
| --------------------------------------------------- | ----------------------------------------------------- |
| `pnpm --filter @ipab/cli typecheck`                 | 通过                                                  |
| `pnpm --filter @ipab/cli build`                     | 通过                                                  |
| `pnpm --filter @ipab/cli test test/hub-mvp.test.ts` | 12/12 passed                                          |
| `pnpm --filter @ipab/cli test-ci`                   | 50 个测试文件通过；674 passed，0 failed（另有跳过项） |
| `pnpm lint`                                         | 通过，0 errors / warnings                             |
| `pnpm exec prettier --check apps/cli`               | 通过                                                  |

代码审查提出的 13 项安全／耐久性发现均已修复，并由新增回归覆盖。
