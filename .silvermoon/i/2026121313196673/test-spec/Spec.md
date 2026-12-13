# 测试规格（索引）：US-01 在选定 Swarm 中找到内容

> **Idea ID**：`2026121313196673`
>
> **关联文档**：[测试范围](../test-scope/Spec.md) ·
> [需求规格](../requirements/Spec.md) · [核心设计](../technical-spec/Spec.md) ·
> [补充设计](../technical-spec/Supplemental.md)

## 公共测试环境与前置条件

- 运行环境符合仓库根 `.node-version` 与 `package.json` 的
  `packageManager`（pnpm），已完成 `pnpm install`。
- 自动化单测与组件测通过 `apps/cli` 与 `bundles/system-console`
  的 Vitest 套件执行，不依赖外部真实互联网 Hub。
- 端到端与手工 GUI 验收必须使用独立临时 `--state-dir`
  与独立端口启动测试 Daemon，严禁复用、修改或关闭用户及其他会话已有的 IPAB App
  Sessions。

## 测试用例索引

| 编号  | 用例名称                                                                                    | 类型   | 对应 AC             | 用例文件                           |
| ----- | ------------------------------------------------------------------------------------------- | ------ | ------------------- | ---------------------------------- |
| TC-01 | profile 只读查询、未配置降级与最小脱敏契约                                                  | 自动化 | AC-01、AC-08        | [cases/TC-01.md](./cases/TC-01.md) |
| TC-02 | fsLs 单层按需列举、Bundle 元数据提取、分页截断与缺块保留                                    | 自动化 | AC-02、AC-03、AC-06 | [cases/TC-02.md](./cases/TC-02.md) |
| TC-03 | fsStat 对象详情查询与名称记录存在但内容不可用语义                                           | 自动化 | AC-03、AC-05、AC-06 | [cases/TC-03.md](./cases/TC-03.md) |
| TC-04 | fsSearch 全 Swarm 搜索、多空间适配与截断／失败语义                                          | 自动化 | AC-04、AC-06        | [cases/TC-04.md](./cases/TC-04.md) |
| TC-05 | 宿主安全授权、Swarm 作用域约束与非法输入拒绝                                                | 自动化 | AC-08               | [cases/TC-05.md](./cases/TC-05.md) |
| TC-06 | console_profile、console_fs_ls、console_fs_stat 与 console_fs_search 工具注册及严格参数校验 | 自动化 | AC-01..AC-08        | [cases/TC-06.md](./cases/TC-06.md) |
| TC-07 | createMcpConsoleClient 双入口转发与既有 Fixture 兼容性                                      | 自动化 | AC-08               | [cases/TC-07.md](./cases/TC-07.md) |
| TC-08 | 三段式顶栏布局与合并「Swarm & Profile」下拉菜单交互                                         | 自动化 | AC-01、AC-07        | [cases/TC-08.md](./cases/TC-08.md) |
| TC-09 | 本机全局视图替代主视图切换与 Files 原路径保留                                               | 自动化 | AC-01、AC-02        | [cases/TC-09.md](./cases/TC-09.md) |
| TC-10 | US-02 视口级 Swarm 切换语义与保护回归                                                       | 自动化 | AC-07               | [cases/TC-10.md](./cases/TC-10.md) |
| TC-11 | File Explorer 目录按需浏览、返回上级与面包屑跳转                                            | 自动化 | AC-02               | [cases/TC-11.md](./cases/TC-11.md) |
| TC-12 | 列表对象辨认优先与 Bundle 选中看详情／进入内部文件双态交互                                  | 自动化 | AC-03               | [cases/TC-12.md](./cases/TC-12.md) |
| TC-13 | FileInspector 详情展示与非目标操作克制边界                                                  | 自动化 | AC-05               | [cases/TC-13.md](./cases/TC-13.md) |
| TC-14 | Spotlight 浮层唤出、全 Swarm 作用域搜索与键盘预览导航                                       | 自动化 | AC-04、AC-05、AC-08 | [cases/TC-14.md](./cases/TC-14.md) |
| TC-15 | Spotlight 直接复制链接、定位到所在目录与 Esc 无损返回                                       | 自动化 | AC-04、AC-05        | [cases/TC-15.md](./cases/TC-15.md) |
| TC-16 | 剪贴板三级复制降级与绝不假报成功反馈                                                        | 自动化 | AC-05、AC-08        | [cases/TC-16.md](./cases/TC-16.md) |
| TC-17 | 空目录与搜索无匹配互斥空态呈现                                                              | 自动化 | AC-06               | [cases/TC-17.md](./cases/TC-17.md) |
| TC-18 | 目录、详情与搜索读取失败显式报错与重试恢复                                                  | 自动化 | AC-06               | [cases/TC-18.md](./cases/TC-18.md) |
| TC-19 | 目录与搜索结果上限截断提示与分页加载                                                        | 自动化 | AC-06               | [cases/TC-19.md](./cases/TC-19.md) |
| TC-20 | 名称记录存在但内容不可用状态区分呈现                                                        | 自动化 | AC-06               | [cases/TC-20.md](./cases/TC-20.md) |
| TC-21 | Swarm 切换、快速翻页与连续搜索异步竞态隔离                                                  | 自动化 | AC-07               | [cases/TC-21.md](./cases/TC-21.md) |
| TC-22 | 内置 System Console CAR 联动构建、体积核查与根 pnpm check 全量校验                          | 部署   | AC-08               | [cases/TC-22.md](./cases/TC-22.md) |
| TC-23 | 独立临时 --state-dir 实例 Web UI 与 MCP Apps 双入口真实界面验收                             | 部署   | AC-01..AC-08        | [cases/TC-23.md](./cases/TC-23.md) |
