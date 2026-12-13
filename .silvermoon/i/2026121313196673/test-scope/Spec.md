# 测试范围：US-01 在选定 Swarm 中找到内容

> **Idea ID**：`2026121313196673`
>
> **关联文档**：[需求规格](../requirements/Spec.md) ·
> [核心设计](../technical-spec/Spec.md) ·
> [补充设计](../technical-spec/Supplemental.md)

## 实现测试（自动化）

- **宿主层（`apps/cli`：`SystemConsoleHost` 与只读查询端口）**
  - **Profile 与目录／详情只读查询契约**
    - `TC-01：profile 只读查询、未配置降级与最小脱敏契约`：验证
      `query({ kind: "profile" })` 返回当前用户
      `displayName`，空白或未配置时规范化为 `null`
      且不暴露私钥或多余凭据，未注入可选端口时安全降级（AC-01、AC-08）。
    - `TC-02：fsLs 单层按需列举、Bundle 元数据提取、分页截断与缺块保留`：验证
      `fsLs` 仅拉取当前目录单层内容，正确识别 Bundle 并提取
      `title`/`description`、按目录/Bundle 优先排序、进入 Bundle 内部时隐藏
      `.bundle.yaml`/`.bundle-type.yaml`，如实返回 `truncated`/`nextCursor`
      并在缺块时保留 `available: false` 条目（AC-02、AC-03、AC-06）。
    - `TC-03：fsStat 对象详情查询与名称记录存在但内容不可用语义`：验证 `fsStat`
      返回规范 `ipfs://<CID>`
      链接与 Bundle 元数据，在目标内容块或 manifest 缺失时通过
      `available: false` 与 `unavailableReason`
      区分「找到记录」与「可取得内容」（AC-03、AC-05、AC-06）。
  - **全 Swarm 搜索与安全授权边界**
    - `TC-04：fsSearch 全 Swarm 搜索、多空间适配与截断／失败语义`：验证
      `fsSearch` 在 `local`、`hub` 与 `legacy`
      空间下默认搜索整个所选 Swarm，覆盖 Bundle 名称/简介与普通文件路径（含 Bundle 内文件）且不承诺正文全文，准确输出
      `scope: "entire-swarm"`、`total`/`hasMore`/`nextOffset`，离线缺块无法建索引时返回结构化错误而不伪造空结果（AC-04、AC-06）。
    - `TC-05：宿主安全授权、Swarm 作用域约束与非法输入拒绝`：验证非法或已消失
      `identityKey` 返回
      `CONSOLE_STALE_TARGET`，拒绝路径穿越（`..`）、控制字符、越界参数与多余字段，拒绝未授权或非内置
      `ConsoleGrant` 调用，且不暴露 Daemon token 或扩大 Explorer 权限（AC-08）。
- **服务与 MCP 适配层（`bundles/system-console` Server / Client Port）**
  - **只读 MCP 工具注册与双入口转发**
    - `TC-06：console_profile、console_fs_ls、console_fs_stat 与 console_fs_search 工具注册及严格参数校验`：验证 4 个新增 MCP 工具的只读注解、strict
      Zod 白名单校验与 `structuredContent` 输出契约（AC-01..AC-08）。
    - `TC-07：createMcpConsoleClient 双入口转发与既有 Fixture 兼容性`：验证
      `createMcpConsoleClient` 正确透传上述 4 个只读工具参数与返回值，且兼容旧
      `defaultTab: "overview"` 配置与既有单测桩实现（AC-08）。
- **前端顶栏导航与空间衔接层（`bundles/system-console` `TopBar` /
  `SwarmProfileMenu` / `GlobalSystemView`）**
  - **三段式顶栏与合并「Swarm & Profile」菜单**
    - `TC-08：三段式顶栏布局与合并「Swarm & Profile」下拉菜单交互`：验证左
      `Files`/`Sessions`、中 Spotlight 触发框、右合并下拉入口的布局与键盘可用性，收起态同时展示当前 Swarm 与 Profile（未配置名称时降级显示
      `Profile`），展开态只读显示当前身份并直接切换已登记 Swarm（AC-01、AC-07）。
    - `TC-09：本机全局视图替代主视图切换与 Files 原路径保留`：验证从右上角菜单进入
      `Overview`、`Swarms`、`Storage`、`Diagnostics`
      时替代主视图并明确标示「本机全局范围」及提供子视图快捷切换，切回 `Files`
      时无损保留原浏览目录与选中项（AC-01、AC-02）。
    - `TC-10：US-02 视口级 Swarm 切换语义与保护回归`：验证整合后的切换入口完整保留视口隔离、零 CLI 默认值修改、零 Session 干扰、无有效 Swarm 时禁用 Spotlight 与状态引导，以及外部登记刷新对账不退化（AC-07）。
- **前端内容浏览与详情层（`bundles/system-console` `FileExplorerView` /
  `FileInspector`）**
  - **目录按需浏览与 Bundle 双态交互**
    - `TC-11：File Explorer 目录按需浏览、返回上级与面包屑跳转`：验证 `Files`
      视图持续展示所属 Swarm 与完整面包屑，支持逐层进入目录、返回上级与点击任意上级路径段跳转，不递归拉取整个 Swarm（AC-02）。
    - `TC-12：列表对象辨认优先与 Bundle 选中看详情／进入内部文件双态交互`：验证列表清晰区分 Bundle、目录与普通文件，优先展示名称、类型与简介摘要且完整 CID 收在详情区；单击 Bundle 选中查看详情，双击／行内入口／详情按钮／键盘可进入其内部目录与文件，同名对象凭路径区分且缺元数据时如实回退（AC-03）。
    - `TC-13：FileInspector 详情展示与非目标操作克制边界`：验证详情区完整呈现所属 Swarm、名称、类型、完整路径、已有简介、完整 CID 与
      `ipfs://<CID>`
      交接说明，且不出现打开应用、编辑、发布或删除等未实现按钮（AC-05）。
- **前端全局搜索与剪贴板层（`bundles/system-console` `SpotlightSearchModal` /
  `clipboard`）**
  - **Spotlight 全局搜索浮层**
    - `TC-14：Spotlight 浮层唤出、全 Swarm 作用域搜索与键盘预览导航`：验证点击顶栏搜索框或按
      `⌘K`/`Ctrl+K`
      唤出浮层，明确声明搜索整个当前所选 Swarm（不含正文全文），匹配并区分 Bundle 名称/简介与普通文件路径（含 Bundle 内文件），支持宽屏右栏同步预览与键盘
      `↑`/`↓`/`Enter` 导航（AC-04、AC-05、AC-08）。
    - `TC-15：Spotlight 直接复制链接、定位到所在目录与 Esc 无损返回`：验证浮层内可直接复制
      `ipfs://<CID>`
      并获得即时反馈、选择「定位到所在目录」跳转至父目录并高亮目标，按 `Esc`
      或点击外部关闭后原 `Files` 目录与选中状态保持不变（AC-04、AC-05）。
  - **剪贴板三级复制与诚实失败反馈**
    - `TC-16：剪贴板三级复制降级与绝不假报成功反馈`：验证优先调用标准 Clipboard
      API，受限时降级至 `execCommand("copy")` 并仅在返回 `true`
      时报成功，两级均失败时显式提示失败并展开自动全选的只读 `ipfs://<CID>`
      手动复制框（AC-05、AC-08）。
- **前端边界状态与异步竞态隔离层**
  - **五类边界状态互斥呈现**
    - `TC-17：空目录与搜索无匹配互斥空态呈现`：验证空目录展示「此目录没有内容」（含返回上级），搜索无匹配展示「没有匹配结果」（注明不含正文全文并提供一键清空关键词），两类空态文案不混用（AC-06）。
    - `TC-18：目录、详情与搜索读取失败显式报错与重试恢复`：验证读取失败在各自区域呈现明确错误原因与「重试」按钮，绝不以空列表冒充成功（AC-06）。
    - `TC-19：目录与搜索结果上限截断提示与分页加载`：验证触及 `truncated` 或
      `hasMore`
      时明确告知仅展示了部分结果而非全部，并在存在游标／偏移时提供加载更多引导（AC-06）。
    - `TC-20：名称记录存在但内容不可用状态区分呈现`：验证条目 `available: false`
      时仍保留名称、路径与已知 CID，并以明确警示区分「找到该名称记录」与「当前无法取得内容」（AC-06）。
  - **切域、翻页与连续搜索竞态隔离**
    - `TC-21：Swarm 切换、快速翻页与连续搜索异步竞态隔离`：验证切换 Swarm 立即中止在途请求、重置到新空间根目录并清理旧列表、详情、Spotlight 与错误状态；迟到的旧
      `fsLs`/`fsStat`/`fsSearch`
      响应与异常均被单调轮次守卫丢弃，绝不污染新上下文（AC-07）。

## 部署测试（端到端／手工）

- **内置打包、质量门禁与真实双入口验收**
  - **构建验证与独立隔离实例端到端验收**
    - `TC-22：内置 System Console CAR 联动构建、体积核查与根 pnpm check 全量校验`：验证按序构建
      `@ipab/cli`、`@ipab/system-console` 并重新嵌入
      `app.system-console.car`，核查离线单文件产物无异常膨胀，并通过针对性测试与根级
      `pnpm check`（AC-08）。
    - `TC-23：独立临时 --state-dir 实例 Web UI 与 MCP Apps 双入口真实界面验收`：验证在独立临时
      `--state-dir` Daemon 实例中，分别通过 Web 浏览器与 MCP
      Apps 宿主完成三段式顶栏、本机全局视图往返、按需目录浏览、Bundle 详情与内部进入、Spotlight 搜索定位与
      `ipfs://<CID>`
      复制、各类边界态及窄屏/键盘交互验证，且不触碰既有用户 Sessions（AC-01..AC-08）。
