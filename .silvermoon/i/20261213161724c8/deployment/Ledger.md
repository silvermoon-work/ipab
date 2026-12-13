# 部署交付与最终用户验收

> **等待用户 consensus，尚未接受。**
> 前六个阶段已接受；这里只提交本地构建／隔离执行证据及最终验收说明。
> 没有 npm 发布、生产部署或已完成视觉验收的声明。

## 交付版本与环境

- Idea：`20261213161724c8`，别名 `open-sdk-multimodal-io`。
- 实现基线：`99c12de8682e1d2cd7c324a1950622398663cc7c`，
  已同步核心仓 `main`；后续本 Idea 提交仅补充台账和阶段事件。
- 本地试验环境：Windows，Node `26.14.0`、pnpm `12.29.0`，
  当前 worktree 的源码构建及 workspace SDK，不是 registry 已发布版本。
- 实际执行过隔离的 CLI / Daemon / App 子进程与回环 UI RPC；用例结束后
  回收自己的 Session、状态目录与服务，没有留下常驻 demo。
- 未发布 npm 包、替换全局 CLI、切换全局 Node、重启用户 Daemon或修改生产配置。
  不需要回滚生产环境；如需比较旧行为，使用独立 checkout，不重置共享分支。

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
| 人类 Host 图片渲染、视觉模型识别                      | **尚未验证，留给用户**                                                    |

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
