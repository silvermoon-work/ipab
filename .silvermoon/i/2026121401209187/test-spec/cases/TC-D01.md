# TC-D01：真实 Swarm 发布 ≥30 条多形态 Bundle 并在 System Console 卡片视图验证流畅展示与零子进程/零 iframe

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  验收标准 2、验收标准 3（高密度数十张卡片零 iframe、零子进程流畅浏览）。
- **覆盖规格**：`technical-spec/Spec.md`
  整体架构、问题 1、问题 4、问题 6；`technical-spec/Supplemental.md`
  补充问题 8、补充问题 11。
- **测试类型**：部署测试（端到端／手工）。

## 前置条件与测试数据

1. 使用独立临时 `stateDir` 启动本地 IPAB Daemon 与内置 System
   Console（`builtin://console`），在浏览器打开 System Console Web UI。
2. 提前构造并发布 **≥ 30 个** Artifact Bundle 到本地 Swarm 目录 `/demo-cards/`
   下，覆盖 4 种形态：
   - ≥ 15 个含真实 PNG / JPEG / WebP / AVIF 静态缩略图且 `.bundle.yaml` 声明
     `preview: .bundle-preview.yaml` 的 Bundle（混合 `large` 与 `compact`
     版式）；
   - ≥ 5 个使用自定义预览路径（如 `preview: meta/card.yaml`）的 Bundle；
   - ≥ 8 个存量无 `preview` 字段的 Bundle（含内置 `bundles/open-note/content`
     示例）；
   - ≥ 2 个未在 `.bundle.yaml` 声明 `preview` 但根目录存在
     `.bundle-preview.yaml` 的对照 Bundle。

## 操作步骤

1. 在浏览器 System Console 文件浏览器中进入 `/demo-cards/` 目录。
2. 点击顶部工具栏将视图从「列表」切换为「卡片（网格）」。
3. 上下滚动浏览全部 ≥ 30 张卡片，观察排版稳定性、图片懒加载与无破图表现。
4. 打开浏览器 DevTools Console / Elements 面板，执行
   `document.querySelectorAll('iframe').length` 检查卡片区域是否产生嵌套
   `<iframe>`。
5. 在另一终端执行 `ipab daemon status` / 查看 System
   Console「会话（Sessions）」面板，检查当前活跃子 App Session 进程数量。

## 预期结果

1. 全部 ≥ 30 张卡片在卡片网格视图中流畅呈现，无布局卡顿或控制台报错：
   - 带 PNG/JPEG/WebP/AVIF 缩略图及自定义 `meta/card.yaml`
     的 Bundle 正确展示预览标题、描述与对应缩略图；
   - 存量无 `preview` 的 Bundle 优雅回退为紧凑默认卡片（类型图标 +
     `.bundle.yaml` 的 `title`/`description`）；
   - 未声明 `manifest.preview` 但根目录存在 `.bundle-preview.yaml` 的对照 Bundle
     **不加载**该未引用预览文件，仍按存量默认卡片展示。
2. 卡片网格区域中嵌套 **`<iframe>` 数量为 `0`**。
3. 浏览整个 `/demo-cards/` 期间，**未启动任何新的 Artifact
   App 子进程**（除 System Console 本身外，活跃 Artifact Session 数为 `0`）。
