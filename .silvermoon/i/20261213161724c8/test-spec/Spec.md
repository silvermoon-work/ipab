# 测试规格（索引）

承接已接受的 [测试范围](../test-scope/Spec.md) 与技术规格
[Spec.md](../technical-spec/Spec.md)／[Supplemental.md](../technical-spec/Supplemental.md)。
以下是待实施的测试设计，不是执行报告或 Deployment 接受记录。

## 公共环境与执行约定

- 使用已有 workspace 依赖、Vitest／jsdom、测试夹具和 CLI 通道 harness；
  不新增 runner、图片解码依赖或自动安装。根目录 PowerShell 环境：

  ```powershell
  $env:PATH=(Join-Path $env:NVM_HOME 'v26.14.0')+';'+$env:PATH
  node --version
  pnpm --version
  ```

  应分别为 `v26.14.0` 与 `12.29.0`。以下命令均从仓库根执行，
  成员脚本在各自 cwd 运行，并使用已有显式 root／config。

- TC-01 的静态类型检查与 TC-02～TC-11 的隔离行为回归使用现有测试文件。
  测试名称带本 Idea 的 TC 编号；一个规格用例可对应少量参数化测试，
  不与现有其他 Idea 的同号标题混淆。
- `unit` 用于纯函数、内存 Session／适配器和模拟 DOM；
  替换外部 RPC／应用端口的测试标 `mock`，不启动真实服务。
  日常命令 `test-ci` 只选 `(unit or mock) and !release-e2e`。
- TC-05 的真实整帧部分、TC-09 真实握手／子进程／服务链，以及 TC-01
  的真实模板编译部分，必须显式标 `release-e2e`，通过成员 `test`
  加标签选择执行，不因所在旧 suite 的名称或继承标签而混入日常检查。
  同文件允许分组；模拟桥接不能替代真实通道证据。
- CLI 真实测试需对应依赖和 CLI 已构建；准备命令为
  `pnpm exec turbo run build --filter=@ipab/cli...`。
  仅使用本次测试拥有的隔离 state-dir、Store 与回环服务，不访问用户默认 Daemon，
  清理前取消并等待本次在途任务、子进程和服务退出；不发布或修改生产环境。
- 本阶段只编写文档并检查格式，不运行这些待实施测试。实施阶段按各用例定向验证，
  最后执行仓库既有根 `pnpm check`；根日常检查不包含完整真实 E2E，
  不能用其成功代替 TC-05／TC-09 或 TC-12。

## 公共图片与状态夹具

- 使用技术规格中的有效 1 × 1 红色 PNG：69 字节、`image/png`，裸 base64 为：

  ```text
  iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC
  ```

  文档编写时已用标准库核对 PNG 签名、IHDR 尺寸、各 chunk CRC 与 IDAT
  解压数据 `00ff0000`；这不代表 SDK 链路或 Host 已通过测试。

- 输入为普通对象 `{ image: { type: "image", data, mimeType }, title }`，
  Schema 使用真实 `z.object` 与 `ImageContentSchema`，不使用 loose fallback。
- 原生输出主夹具为 `text/image/text`，同时带 `structuredContent`、
  显式 `isError: false`、合法 annotations、块级／结果级业务 `_meta`。
  另用原生 Schema 接受的 resource link 等非图片块检查不按类型白名单过滤。
- Model 初态为 revision `r`，包含不应自动外泄的唯一哨兵字段
  `privateSentinel`（仅测试字符串，不是真实秘密）；成功候选改变一个业务字段。
  输出正文、结构化数据与业务元数据不主动包含该哨兵。
  复用现有 Session fixture 的状态、通知与保存记录观察点。
- 不通过把任意字节标成 `image/png` 冒充有效图片；非法编码仅用于负例。
  SDK 不承担通用 PNG 解码或像素语义证明，视觉内容验证属于 TC-12。

## 实现测试（自动化）

- `describe` TypeScript 契约与原生多模态
  - [TC-01：精确类型变更与显式迁移](./cases/TC-01.md)
  - [TC-02：有效 PNG 原生形状输入](./cases/TC-02.md)
  - [TC-03：完整原生结果与无图片退化场景](./cases/TC-03.md)
- `describe` Session 事务与有界传输
  - [TC-04：错误与取消不提交候选状态](./cases/TC-04.md)
  - [TC-05：UTF-8 业务预算与真实整帧边界](./cases/TC-05.md)
- `describe` 浏览器结果、状态与竞态
  - [TC-06：原生返回与提交后状态刷新](./cases/TC-06.md)
  - [TC-07：刷新竞态与保存顺序](./cases/TC-07.md)
  - [TC-08：已提交但刷新失败可辨识](./cases/TC-08.md)
- `describe` 真实桥接与既有行为
  - [TC-09：CLI／Daemon／Shell 原生图片往返](./cases/TC-09.md)
  - [TC-10：只读、队列、保存与关闭保护](./cases/TC-10.md)
  - [TC-11：assetRoot 与 View 加载兼容](./cases/TC-11.md)

## 部署测试（端到端／手工）

- `describe` 真实 Host／模型与用户共识
  - [TC-12：真实图片输入、渲染与内容识别](./cases/TC-12.md)

TC-12 必须由用户在实际具备相应能力的 Host／模型上验收；
环境缺失、识别失败或尚未亲验均记为未通过／未验证，
不得由 Agent 的协议测试结论代替最终 Deployment 共识。
