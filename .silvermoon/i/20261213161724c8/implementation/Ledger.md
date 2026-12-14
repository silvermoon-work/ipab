# 实现记录：Open SDK 原生多模态输入输出

## 交付基线

- 实现及全部源码测试变更：
  `99c12de8682e1d2cd7c324a1950622398663cc7c`，
  已普通推送到 `silvermoon-work/ipab` 的 `main`。
- 开发及验证环境：Windows、Node `26.14.0`、pnpm `12.29.0`。
- 对应已接受测试规格：
  `bc9c383c2b5912aa0109dad00c6605591dc7ea8a`。
- 本台账记录本地源码交付与验证，不宣称 npm 发布、生产部署或用户视觉验收。

## 实现内容

1. Query 返回原生 `CallToolResult`，取消旧 Output 泛型；Operator 返回
   `{ model, result? }`；Node Session 返回 `{ state, result }`。
   省略 Operator result 时得到 `{ content: [] }`。
2. Node 入口复用并导出原生 `ImageContentSchema` / `ImageContent` /
   `CallToolResult`。图片作为普通 JSON arguments 的属性传入，不新增 incoming
   content 通道、URI 获取或图片解码服务。
3. Session 提交前校验候选 Model、原生结果、JSON 安全及 UTF-8 大小。
   arguments 与完整 result 各使用 786,432 字节预算；保留实际通道的
   1,048,576 字节整帧限制。原生 `isError: true` 不提交 Model；
   非法结果、抛错或提交前取消也不提交。
4. 浏览器 query/apply 保留完整原生结果；成功 apply 单独读取 app-only
   session_state，并与本地 save 有序执行。刷新失败通过携带 result/cause 的
   `OpenViewSyncError` 呈现，不自动重放写入。
5. Layer 1、Daemon、Shell 保留图片等内容块及 metadata，移除文本过滤与旧
   structuredContent.result 包装猜测。domain 工具结果不自动附加完整 Model。
6. 同步迁移 Open Note、两个 Viewer、open-app 模板及依赖原生结果类型的
   Swarm Explorer / System Console fixtures；更新 SDK README 和 Open App 文档。
   保留 assetRoot / renderHtml、只读、关闭排空、保存与 draft 原有保护。

### 经协调者评审的实现细化

Shell 原有系统结果也按业务 sessionId 字段猜测路由。为落实技术规格要求的
“系统工具按明确系统契约处理”，除 domain 的
`_meta["io.ipab/session-call"]` 外，内置系统工具使用明确版本化的
`_meta["io.ipab/session-view"]` 标记。两个键均为 SDK 保留键，作者碰撞在
Layer 2 提交前拒绝；Daemon 对其他来源碰撞也不覆盖。typed 与 inline
Shell 同步处理，不把未标记业务对象当成系统结果。

## 测试用例变更记录

以下全部测试源码变更均包含于实现 commit
`99c12de8682e1d2cd7c324a1950622398663cc7c`。

| 类别                  | 用例与落点                                                                                                                                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新增 TC-01～05、TC-10 | Open SDK `session.test.ts` / `mcp-apps-server.test.ts`：类型迁移、真实 PNG JSON 输入与原生混排输出、完整 metadata、数据-only、错误／取消不提交、精确 UTF-8 预算及保留键冲突。共享合法夹具在 `tool-fixtures.ts`。                         |
| 新增 TC-06～08        | Open SDK `mcp-apps-view.test.ts` / `viewer-view.test.ts`：完整原生结果、原生工具错误、独立状态刷新、保存／刷新竞态与 `OpenViewSyncError`。                                                                                               |
| 新增 TC-05/09         | CLI `daemon-api.test.ts` 的 `TC-05/09: connects a real zero-port image MCP App through the cli run channel` 及 daemon 参数化实例：真实子进程图片往返；cli 实例双向验证 1 MiB / 超一字节。                                                |
| 新增 TC-09            | CLI `daemon-mcp-apps-phase2.test.ts` 的 `TC-09: Host-initiated zero-port viewer PNG through Daemon, UI RPC, and raw result metadata` 及 editor 实例；`daemon-mcp-shell.test.ts` 覆盖 typed/inline 明确路由、原生结果与业务字段不误解包。 |
| 新增 TC-01            | CLI `template-bundles.test.ts` 的 `TC-01: compiles rendered Open App server and browser against current workspace declarations`，真实编译渲染后的模板两端。                                                                              |
| 修改现有 SDK 用例     | Open SDK 的 drain、embedded-view、report-session、run-lifecycle、run、save-target、session、viewer 及 View tests，迁移裸 Model／业务 Output 断言；Layer 1 的 embedded-view / view tests 显式使用完整原生结果。                           |
| 修改现有应用用例      | Open Note 的 interfaces / mcp-view / note，template-viewer 的 browser，testcase-viewer 的 mcp-view，以及 Swarm Explorer / System Console 的 mcp-view fixtures，适配 required content 与新返回值。                                        |
| 修改现有 CLI 用例     | daemon-mcp-branches、daemon-session-lifecycle、open-session-reuse-and-sync 的旧 wrapper／系统结果 fixtures；保留 revision、checkpoint、通知同步断言。                                                                                    |
| 既有保护              | TC-10 / TC-11 由迁移后的既有只读、队列、save/close/draft、assetRoot / renderHtml 回归继续覆盖，未降低门槛或排除源码。                                                                                                                    |
| 删除                  | 未删除测试文件；旧 API 断言显式迁移为新契约断言，不用成功兼容层保留旧语义。                                                                                                                                                              |

真实子进程、通道与模板编译用例为 release-e2e；日常 unit/mock 与实际视觉验收分开。

## 验证记录

### 协调者对已提交基线的验证

1. 根 `pnpm check` 最终通过，包含格式、构建、包检查、全仓 typecheck、
   type-aware lint 与日常测试；CLI 为 758 passed / 386 skipped，
   日常测试任务 38/38 成功。源码提交时的 main pre-push 再次执行并通过根检查，
   因此不是仅在未提交草稿上验证。
2. 在准确实现 commit 上执行：

   ```powershell
   pnpm --filter @ipab/cli test test\daemon-api.test.ts test\daemon-mcp-apps-phase2.test.ts test\template-bundles.test.ts -t 'TC-05/09|TC-09: Host-initiated zero-port|TC-01: compiles' --tags-filter release-e2e
   ```

   3 个文件、5 passed / 63 skipped；包括真实 CLI/Daemon 图片通道、
   Viewer/Editor Host 主动握手与 UI RPC、双向整帧边界及模板真实编译。

3. 在同一 commit 上执行：

   ```powershell
   pnpm --filter @ipab/open-sdk --filter @ipab/mcp-apps-sdk test-coverage
   ```

   Open SDK 96 passed，Layer 1 38 passed；两包四项全局 90% 门槛全部通过。

   | 包           | Statements | Branches | Functions | Lines  |
   | ------------ | ---------- | -------- | --------- | ------ |
   | Open SDK     | 96.09%     | 91.55%   | 95.16%    | 96.45% |
   | MCP Apps SDK | 97.64%     | 91.52%   | 98.57%    | 98.87% |

### 实现阶段补充检查与评审

- 实现 Agent 的 SDK/app/CLI 定向测试、应用构建、publint、类型与 lint 检查通过；
  相关回归也由最终根检查覆盖。Swarm Explorer 54 passed，System Console 37
  passed；两个旧 CLI fixture 文件合计 36 passed。
- 独立只读 code review 对原生结果、事务、JSON/大小边界、浏览器竞态和
  typed/inline 路由审阅，未报告显著问题。
- 全量检查曾先后发现漏迁移的 Swarm Explorer required-content fixtures，
  及 daemon-session-lifecycle / open-session-reuse-and-sync 两处旧协议断言。
  已按新契约修复并定向及全量复验；不把这些失败隐藏为首次即通过。
- `git diff --check`、改动文件格式与 type-aware lint 通过。未改依赖版本、
  Node pin、覆盖率门槛或测试排除规则。

## 剩余边界

TC-12 的真实 Host 图片输入方式、实际图片渲染和视觉模型识别尚未由用户亲验。
协议测试不等同于视觉验收；后续 Deployment 保留用户 consensus。
未发布 npm 包、替换全局 CLI、重启用户 Daemon或修改生产环境。
