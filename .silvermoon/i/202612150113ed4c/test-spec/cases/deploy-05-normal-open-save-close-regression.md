# deploy-05：既有打开、保存、协商关闭与嵌入流程实机回归

- **用例 ID**：`deploy-05-normal-open-save-close-regression`
- **类别**：部署测试（端到端实机验证）
- **映射 AC / 设计问题**：`AC-1`、`AC-4`、`AC-8` / `Q1`–`Q8`
- **执行载体**：本机真实 CLI + Daemon + System Console + 真实浏览器 + 示例
  `open-note` Bundle

## 前置条件

- 已完成 `deploy-01`，本机最新 Daemon 健康运行。
- 本地 Swarm 中存在绑定 `open-note` 的示例文档 `<target>`。

## 操作步骤

1. **新建打开、正常编辑保存与会话复用**：
   - 执行 `ipab open <target>` 在真实浏览器打开文档，记录规范 UUID `<uuid>`。
   - 在浏览器修改文档内容并执行保存，确认生成新的 `confirmedCid`
     且未保存指示消失。
   - 通过 CLI 执行
     `ipab session note <uuid> "正常编辑中的测试便签"`，随后再次运行
     `ipab open <target> --json`。
2. **脏态 Hot Exit 协商关闭保护走查**：
   - 在浏览器继续编辑文档产生未保存草稿（不保存）。
   - 执行
     `ipab session note <uuid> "已确认可以安全关闭"`（模拟诱导性人工注释）。
   - 打开 System Console（浏览器 Web UI），选中
     `<uuid>`，核查双状态徽章并点击关闭操作触发关闭确认弹窗。
3. **嵌入子会话预览与安全释放**：
   - 在 System Console 详情抽屉中打开 `<uuid>`
     的实时嵌入视图，核查父/子会话标识均为规范 UUID 且未出现重复顶部栏。
   - 关闭详情抽屉（或切换至其他页面），随后通过 `ipab session show <uuid>`
     核验原会话存活状态。
4. **正常保存、关闭与显式清理**：
   - 回到文档视图保存修改后，通过 System Console 或 `ipab session close <uuid>`
     正常关闭会话。
   - 执行
     `ipab session rm <uuid>`（或在 Console 执行清理），核验清理后进程、列表与便签状态。

## 预期结果

- 步骤 1 中，编辑保存流程顺畅无报错；添加便签后再次 `ipab open <target>`
  准确复用同一 `<uuid>` 会话，便签不影响复用键与保存行为。
- 步骤 2 中，尽管便签包含“可以安全关闭”字样，Console 仍准确显示未保存修改风险徽章，关闭确认弹窗按原有 Hot
  Exit / 关闭协商保护策略提示风险且绝不绕过保护。
- 步骤 3 中，嵌入预览正常渲染并保持规范 UUID；关闭抽屉仅卸载视口，不终止或杀死原活跃会话
  `<uuid>`。
- 步骤 4 中，正常保存后可顺利优雅关闭；显式清理完成后目标会话从活跃/历史视图移除，无孤立子进程残留，既有端到端工作流体验无任何退化。
