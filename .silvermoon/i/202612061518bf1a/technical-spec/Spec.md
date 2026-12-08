# 核心设计：Hub Explorer 与宿主内置 App

本阶段依据已接受的 requirements 与 research-scope；按本 Idea 的显式授权进行
委托评审，deployment 仍为用户共识验收。[补充设计](./Supplemental.md)
回答其余四个工程问题。

## 1. Hub 来源与信任

M1 的本机登记在 `hub-swarms.json`，而根内 `configUrl` 是占位地址。
新增最小宿主只读桥接：列出登记、验证 HEAD、读取准确块、查询本机状态。
Explorer 只接收 URL、Owner、Swarm ID 和验证后的观测，私钥与签名留在宿主。
用户选择登记或输入 HTTPS URL 与 Owner 后明确确认；HTTP 只允许 loopback，
沿用 `normalizeHubUrl`、`HubClient.fetchVerifiedInfo` 和成员 read 鉴权。
没有来源时仍浏览本机块，界面显示来源未知；不推断默认 Swarm 或扫描网络。

## 2. 准确根、HEAD 与版本关系

沿用 M1 的 `headCid -> HubHead.current -> HubSnapshot.fsRootCid`。
检查结果记录 source、Owner、Swarm ID、HEAD CID、Snapshot CID、fsRootCid、
seq、authorityEpoch 与本机检查时间。比较文件树只比较 fsRootCid；
相同树的元数据更新不显示内容落后，不同树默认先后未知。
只有同一已确认来源的验证观测能建立版本关系；拒绝已知 seq 或 Authority epoch
回退及同 seq 不同 HEAD。HubHead.history 不当作 Artifact 历史或永久存档。

检查只保存观测，不修改正在查看的根。取回检查根的目录元数据与切换分别操作；
切换只接收当前有效观测的准确 fsRootCid，不重新读取最新 HEAD。
切换、目录请求与来源更换使用 Session 内的串行状态或代际校验；
过期、失败与取消的结果不能覆盖有效视图。

## 3. 显式 I/O 授权

初始加载、目录浏览、状态与元数据查询使用本地限定块源，不能透传到
Store 的 gateway、Kubo、Hub 或其他上游。旧宿主未提供此能力时明确报不支持，
不能假装离线安全。旧 Scope 的远端检查仍须显式确认。

提供独立的来源选择、HEAD 检查、取回目录／目标与切换 Actions。
每次远端检查或内容取回都要求明确授权参数，说明目标服务和范围；
元信息验证块属于 HEAD 检查授权，不包含目录子树或历史的无限下载。
取回只对该次操作建立受限远端块读取上下文，结束即失效；后续点击仍默认本地读。
UI 勾选和 Agent 工具参数走同一验证入口，readOnlyHint 不代表联网同意。
取消须传播至 IPC、签名请求和块读取。已授权缓存允许保留，但不隐式持久 pin。

## 4. direct binding 与 Artifact

目录 link 的目标 CID 是 binding。普通文件／目录先按 UnixFS 类型展示；
有 manifest 只意味着可检查 Bundle，不意味着 Artifact。
复用准确 Artifact 类型定义，必要时将现有定义提取为共享契约并保持 CID 不变，
不在浏览器按 value／previous 字段形状猜类型。

检查结果分别包含 binding CID、准确类型、value、timestamp、previous。
读取一个 previous 节点需按需触发；沿原始绑定检查，不用只沿 value 的通用
artifactValue 代替历史。旧 direct Bundle 是合法终点，缺块、循环和深度上限
显式报错。payload 和历史不自动执行，也不修正 M1 发布端语义。

## 5. 可用性与 retention

使用宿主实际本地 Store 和独立 hub-cache 的只读查询，不通过尝试远端下载判断可用。
完整可用只在有界本地闭包验证完成后成立；仅有根块显示部分缓存，根块缺失显示缺块，
不支持或预算不足显示未知及原因。

retention 独立展示：宿主内置资源、持久保留记录、执行期归属、未保留或未知。
本机 State 的 pin／hold 声明需要显示对应后端、owner 与生命周期，不能把 hub-cache
算入普通 Store 的持久保留。当前 Store 没有公开的只读保留确认 API：
只查到元数据声明时展示“记录／待确认”，不调用会改变保留的 confirmRetained，
不把根存在或读成功升级为持久确认。App CAR 的随包内置归属不等于用户 pin。

## 6. 独立 App、MCP Apps 与共享 Session

Explorer 接入 `@ipab/open-sdk` 的只读 Format／Actions 与
`@ipab/open-sdk/mcp-apps`，声明 App 自身的 `ui://` 视图和领域工具。
Web 与 MCP 工具复用一份进程内 Explorer Session 服务；快照、来源、观测、
授权与已知目录由该服务管理，不由前端各自重新解析 HEAD。
不可变内容 model 与可变浏览导航状态分离；只读 Action 可以更新导航服务，
不能触发内容 save／finish。两种视图均从同一服务读状态，不维护独立业务状态机。

MCP HTML 自包含 React、CSS 与桥接脚本，通过 SDK 的
connectMcpAppView 和 toolMap 调用工具；默认离线 CSP，不从 CDN 加载依赖。
独立 Web 使用既有回环连接，SSR 与交互共用 Explorer 组件。
领域工具提供可用文本和 structuredContent，不支持 UI 的 Host 也能浏览、
检查、取回和切换，并获得 Web 入口。

## 7. 生命周期与入口

Daemon 的 session_open 与 session_exec 都启动同一独立 App；
session-host 仅转接 App 视图／工具，不承载 Explorer UI。
支持明确内容 CID，exec 的业务参数仍为准确快照 CID，不新增顶层 Daemon 工具。
视图 teardown、Web tab 关闭不结束托管 Session；显式 session_close 才释放。
不暴露内容 checkpoint／finish／发布按钮；取消请求不等于关闭 Session。
旧 v5/v6/v7 与 local 仍可读，local 不自动远端检查。

## 8. 通用 Built-in App CAR 管线与 Registry 优先级

建立宿主内置 App 声明清单，首项为 swarm-explorer；
后续 system-console 只需增加声明，不复制一套打包或块源逻辑。
CLI 构建显式调用已有 prepareApp 与 Bundle CAR 构建器，生成
`dist/builtins/app.<name>.car`；校验单根自足 CAR、准确 Node App 类型、
supportedSchemas 与内容身份，缺失或损坏使构建／加载失败。
模板和 Skill CAR 继续 seed-only，不因为 Explorer 加入运行时内置而改变。

运行时 builtins.ts 从随包 CAR 暴露只读 Pin `builtin:app.swarm-explorer`
与经 CID 验证的内置块源；不依赖仓库源码或运行时构建，不写入远端 Swarm。
复用 State 既有 builtin 名解析，在 Store 读取路径接入本地块源并保留原有
非内置内容行为；CAR 随 CLI 升级，自身准确 CID 与已启动进程版本固定。
构建输入与依赖顺序必须包含 App／SDK 源码，避免 CLI 与 Explorer 的构建循环。

按类型 open Swarm State 时，先读取所选不可变 Swarm 快照自身的 Registry
显式关联，无关联才选本机内置默认；缺块／无权限／损坏不能解释成“无关联”。
显式定制 App 不可用时明确失败，不静默换回内置。用户直接指定 builtin 名不受
Registry 覆盖。类型兜底仅涵盖 Explorer 实际声明的准确四种 State 类型。

## 委托评审结论

已逐项对照八个关注问题与七条验收：零 Kubo 不依赖未来 FS API，离线 App 与
远端内容可用性分离，默认兜底不写 Swarm，MCP／Web／文本共享授权，
没有把“只读”当作执行沙箱或保留确认。实现阶段须以真实回归及端到端证据验证，
本设计评审不代表实现或 deployment 已通过。
