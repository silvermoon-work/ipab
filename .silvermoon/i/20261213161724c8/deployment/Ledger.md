# 部署交付与最终用户验收

> **已由用户亲手验收并明确接受（consensus）。**
> 本台账记录本地构建／隔离执行证据、post-review 修复及真实 Host／视觉模型
> TC-12 实测结果；未发布 npm 包或修改生产环境。

## 交付版本与环境

- Idea：`20261213161724c8`，别名 `open-sdk-multimodal-io`。
- 核心实现基线：`99c12de8682e1d2cd7c324a1950622398663cc7c`；
  独立复审后补充修复：`44ca8481e293dc2d620b00b6d195b9490422c5f4`
  （恢复 `bootEditorView` 在 `fallbackPollIntervalMs > 0`
  时未变化轮询的去重并补单元测试）。
- 本地试验环境：Windows，Node `26.14.0`、pnpm `12.29.0`，
  本 worktree `pnpm link-cli` 链接后的本地 Daemon 与 VS Code Copilot Agents MCP
  Apps UI。
- 临时示例 App（Multimodal Canvas Editor）构建在会话临时目录，不污染仓库源码；
  验收结束后已关闭示例 Session `s38`。
- 未发布 npm 包或修改生产配置。

## 先看什么

- [核心 TS 签名与图片输入输出设计](../technical-spec/Spec.md)
- [SDK 实际 API、迁移示例与协议演示](../../../../packages/open-sdk/README.md)
- [实现 commit、测试变更与验证台账](../implementation/Ledger.md)
- [TC-12：真实 Host／模型最终验收](../test-spec/cases/TC-12.md)

关键契约：

```ts
// Viewer / Editor Query
type QueryResult = CallToolResult;

// Editor Operator handler
interface OperatorApplyResult<Model> {
  readonly model: Model;
  readonly result?: CallToolResult;
}
```

图片输入是 JSON 参数中的原生形状：
`{ image: { type: "image", data: "<bare-base64>", mimeType: "image/png" } }`。
图片输出是 `CallToolResult.content` 中的原生 image 块。
Operator 的 Model 与工具结果分离；浏览器通过独立状态通道同步 current。

## Agent 对实际构建的自测

以下均已对准确实现基线验证，不仅是静态设计或 fake downstream：

| 项目                                                  | 实际结果                                                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| 根 `pnpm check` 与 main pre-push 检查                 | 通过；包含格式、构建、包检查、全仓类型／lint、日常测试                    |
| SDK 覆盖率验证                                        | Open SDK 96 passed，Layer 1 38 passed；各自四项 90% 门槛通过              |
| 真实 CLI / Daemon 图片通道与模板编译                  | 3 个文件、5 passed / 63 skipped                                           |
| 双向完整通道 payload                                  | 1,048,576 字节边界可达，超一字节被拒绝                                    |
| Host 主动初始化、Viewer / Editor PNG、UI RPC 与 Shell | 已由真实 App／通道及对应 Shell 驱动验证，不是把图片对象 JSON 化后匹配文本 |
| 人类 Host 图片渲染、视觉模型识别                      | **已由用户亲手验收通过（TC-12）**                                         |

### TC-12 真实 Host 与视觉模型验收记录（2026-12-14）

- **Host 与运行环境**：VS Code Copilot Agents（MCP
  Apps 原生 UI）+ 本 worktree 链接的本地 IPAB Daemon（`pid 26972`）。
- **图片输出与盲测识别（Query）**：用户在示例 Session `s38` 的 MCP Apps
  UI 中将画布改为“纯黑背景 + 浅青色向上正三角形”并点击 Apply；Agent 调用
  `render_preview({ blind: true })`（文本仅返回
  `Blind canvas preview rendered.`，无形状／颜色提示与
  `structuredContent`），直接从原生 `image/png`
  块准确识别出居中浅青色正三角形、黑色背景与暗青灰边框。
- **Operator 实时预览（`update_canvas`）**：调用 `update_canvas`
  修改为绿色圆形后，单次调用完成提交并直接返回更新后的原生 PNG 预览。
- **图片输入（Browser → App 与 Agent → App）**：
  - 用户在 `s38` UI 中上传本地图片触发 `stamp_image` Operator，会话 `revision`
    由 `1` 推进至 `2`（`dirty: true`），Model 元数据更新并回传原生图片块；
  - Agent 侧通过 `ImageContentSchema` JSON 参数向 `inspect_image`
    Query 传入 69 字节有效红色 PNG，服务端解码确认
    `image/png (69 bytes, header: PNG)`
    并原样返回原生图片块，模型直接观察到红色图块。
- **用户决定**：用户已明确确认接受本 Idea 的 `deployment`
  阶段（`authority: "user"`）。

### 可直接复现的本地协议冒烟

从本 worktree 根目录执行；不会安装全局包或重启已有 Daemon：

```powershell
$env:PATH = (Join-Path $env:NVM_HOME 'v26.14.0') + ';' + $env:PATH
pnpm exec turbo run build --filter=@ipab/cli...
pnpm --filter @ipab/cli test test\daemon-api.test.ts test\daemon-mcp-apps-phase2.test.ts test\template-bundles.test.ts -t 'TC-05/09|TC-09: Host-initiated zero-port|TC-01: compiles' --tags-filter release-e2e
```

最后一条已实际执行，结果为 5 passed / 63 skipped。
这条命令验证图片字节／原生块、真实进程桥接和模板编译，不会打开可供人浏览的
图片编辑器，也不能证明模型看懂图片。

## 用户最终验收步骤

1. 先阅读上面的实际 API／迁移示例，确认具体数据类型及输入输出方式符合预期。
2. 选定获授权的隔离试验环境和支持 MCP 原生图片结果的 Host／视觉模型。
   记录 Host／模型版本及受测实现 commit。当前未指定这一真实 Host 环境；
   不能声称已有通用附件映射或现成的常驻 UI 入口。
3. 按 SDK README 的 manual integration，将现有 open-app 模板接入文档中的
   inspect / annotate 示例，按文档 Model 调整候选状态并构建试验 App。
   输入一张已授权、内容明确的真实图片；确认 Host 使用显式 JSON 图片参数
   或其实际支持的附件映射，SDK 不自动提取聊天附件或下载 URI。
4. 分别执行 Viewer Query、Editor Query 与 Operator：
   确认 handler 收到本次图片；Host 真正显示原生图片；Operator 后状态及显式保存
   与应用预览相符，domain 返回值没有 SDK 自动附加的完整 Model。
5. 让视觉模型描述输出图片的可辨识颜色／形状／内容，与独立真值比较；
   工具文字、文件名及结构化输出不提前透露答案，避免只是在复述文本。
6. 用户亲手确认后明确接受或指出问题，再按准确 Deployment revision / upstream
   记录 `authority: "user"`。当前没有该接受事件，也不会由 Agent 代签。

若 Host 不支持附件到 JSON 参数、图片渲染或视觉识别，分别记录具体限制及
未验证项；不以协议自动化通过替代视觉验收。真实环境接入、包发布或生产变更
仍须各自的明确运维授权。
