# IPAB Design Overview

## 当前实现与规范优先级

以 [命令参考](reference.md) 和 [Open App 指南](open-app.md) 为 0.3 用户契约。
本仓交付 L1 Host、Host API 客户端和 CLI；内容和子进程 ABI 由 L0 `ipab-kernel`
定义。`@ipab/bundle` 与 `@ipab/bundle-builder` 提供离线校验与
构建；应用脚手架和上层 SDK 不由核心 CLI 交付。

- **L0 内容与 Trust**：每个工作台使用一棵内容树，树路径可变，CID 标识不可变内容。
  `/ipab/apps/<name>` 登记 App，`/ipab/bindings/<schemaCid>` 关联精确类型，
  `/ipab/open/fallback` 是未匹配时的可选只读路由。App 注册与路由不授予执行权限；
  L0 Trust 才是授权权威。
- **L1 宿主**：`ipab host run` 管理 L0，通过本地 Unix domain socket 或 Windows
  named pipe 提供控制面。CLI 和 stdio MCP 连接已运行的宿主。L1 编排常驻服务与
  交互活动，监控失信并止损；活动挂起使用单次五秒停止窗口，不代管草稿或自动写回。
- **浏览器与远端入口**：独立回环 Web Host 托管 MCP Apps 的沙箱 UI，不隔离
  App 的 Node 进程。可选 mTLS Gateway 默认关闭；`--remote` 显式选择远端工作台，
  不是跨设备同步。授权边界见 [Trust Model](../SECURITY.md#trust-model)。

### App SDK 分层

- [`@ipab/app-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/app-sdk)
  提供面向 L0 子进程 ABI 的 App 侧运行时原语。
- [`@ipab/mcp-apps-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/mcp-apps-sdk)
  提供 MCP Apps 服务端与浏览器 `ui://` View 支持。
- [`@ipab/open-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/open-sdk)
  在前两层之上提供文档模型、查看与编辑工作流；SDK 能力不等于 Host 持久化保证。
- [`@ipab/web-app-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/web-app-sdk)
  面向独立本地 Web App，不是 L1 Web Host 的另一套控制面。

<a id="node-app-profile"></a>

Node App Profile 是可执行 Bundle 的格式，不是用户配置或成员身份。App 的构建
与声明见 [Node Profile 参考](reference.md#app-开发上层-node-profile)；执行前须
经过授信，进程使用当前 OS 用户权限，不是安全沙箱。

## CLI 路径绑定与版本发布

`ipab fs set PATH SOURCE_OR_CID` 将本地输入或已有 CID 直接绑定到树路径。覆盖时
用 `--expect OLD_CID` 或 `--replace`，也可用 `--expected-head HEAD_CID`
检查树头；
CAS 冲突退出 `3`。内核不会生成、展开或遍历
[Version Bundle](../wiki/version-bundle.md) 链。

## 历史档案（非 0.3 契约）

<details>
<summary>早期实现记录与原始设计讨论（包括已退役的 Swarm、seed、命名及路由）</summary>

下文保留记录当时的实现、命令、路径、配置和授权模型，不可作为 0.3 操作指引。
旧 Hub 的退役与迁移边界见 [迁移说明](self-hosted-hub.md)。

早期 `apps/cli` 实现曾包含 CLI：exec/open、pin、register、config、
history、通用 Template init／上层 App build，以及 Node 子进程运行时。Content
Bundle 校验已由公开包 `@ipab/bundle`（离线、零 `@ipab/ipfs-store` 依赖）承载；
旧 TypeScript `@ipab/ipfs-store`（连同 `@ipab/hub`、`@ipab/hub-protocol`）已
退出主仓源码与交付，0.3.0 线改由托管 L0 `ipab-kernel`（Rust `ipab-store`）承担
本地内容存储（Host 可选 Gateway 尚未在此实现）。CLI 的用户确认规范和后续
Node／Store 决定取代下文历史草案的单 CID 输入、apps 命令及临时 Open With。

上层 App 构建新增显式 `ipab-prebuild` 项目脚本策略：本地严格类型检查后执行
指定 npm/pnpm script，从本次 `IPAB_BUILD_DIR` 取得自包含 Node 程序和明确资源，
再校验、组装 CAR。默认 Node 编译流程不变；两种编译策略互斥，不根据脚本存在猜测。
脚本模式执行可信项目代码，禁止隐式安装及额外 lifecycle hooks，并检测同项目递归。
Swarm 内 `node`／`web-app`
等普通模板及显式本地模板只负责 Init 脚手架，不改变 App 协议。

### 历史 App SDK 分层

IPAB App SDK 按清晰职责分为三层与一个独立本地 Web App SDK：

- **Layer 0
  [`@ipab/app-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/app-sdk)**：最小内核 ABI
  原语（`IpabAppContext`、`get`、`output`、`openChannel`、扩展守卫与有界流读取），
  无业务逻辑与传输耦合。
- **Layer 1
  [`@ipab/mcp-apps-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/mcp-apps-sdk)**：基于
  `openChannel("ipab.mcp")` 的零端口标准 MCP Apps 服务端与零依赖浏览器 `ui://`
  View 客户端（`/view`），严格不依赖 Open / Web / Bundle 领域包。
- **Layer 2
  [`@ipab/open-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/open-sdk)**：构建在
  `@ipab/app-sdk` + `@ipab/mcp-apps-sdk` 之上的纯单轨 Open 文档领域框架（模型、
  事务、原格式保存、Checkpoint、Finish、Cancel），不再自建 Web UI 或回环 HTTP
  `/mcp`；CLI `ipab open` 通过 Daemon 本地浏览器伪 Agent Host（Standalone MCP
  App Host）在浏览器中渲染同一套 `ui://` View，与 MCP Agent Host 共享会话状态。
- **独立本地 Web App SDK
  [`@ipab/web-app-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/web-app-sdk)**：
  面向与 MCP / Open 无关的独立本地 Web App，在 App 子进程内提供本机 HTTP、
  宿主页／opaque iframe、受限业务 RPC、事件及连接生命周期，并平滑对齐 Layer 0
  `@ipab/app-sdk`；不把 Node context 暴露给浏览器，也不是沙箱。

完整构建契约、模板扩展和使用方式见 [命令与应用开发参考](reference.md)、
[Open App 协议](open-app.md) 及各 SDK README。

上述 SDK 均由 `silvermoon-work/ipab-sdk` 维护。L0 Kernel ↔ App 子进程
stdin/stdout 线型、常量、`AppProtocolError`、NDJSON 帧编解码与运行环境校验由
`@ipab/app-protocol`（零运行期依赖，按当时的规划
暂留本仓，后续计划迁入 `ipab-kernel`）提供；App 侧薄 runtime 与上层业务协议
（MCP / Open Target / UI 桥）归属对应上层 SDK，协议包不反向依赖 CLI 或 SDK。

**Space 是 UnixFS 目录及其原始字节文件树；Bundle 是通过对应描述／profile
验证的 Space。** 普通 Space 不需要 `.bundle.yaml` 或 Schema。
Content Bundle 校验存储完整性、路径、`.bundle.yaml`
完整类型定义和实际入口内容。
其他资源及子 Bundle 的业务语义、
引用格式与依赖校验完全交给 App，不通过 `x-content-ref` 递归验证。当前协议详见
[Bundle runtime](https://github.com/silvermoon-work/ipab-kernel/blob/main/packages/bundle/README.md)。旧 Schema
Bundle 目录及 builtin
注册键已移除，无兼容或注册表自动迁移；当前 `builtin://schema/node-app.v1`
只是本地完整类型定义的快捷解析；`binding set/rm` 可接受它，
但注册状态永远保存准确 CID，builtin 字符串不成为协议身份。

.bundle.yaml 是实例 manifest：必填非空 title、缺省为空字符串的 description，
以及必填安全相对文件路径 entry/type。type 引用通常为 .bundle-type.yaml 的纯类型文件：
只允许必填合法 MIME contentType 和可选标准 JSON Schema Draft 2020-12 schema。
旧完整定义与 defaultValue 均拒绝，不从 Schema 生成或补全数据。
纯类型对象直接编码为
CIDv1/DAG-CBOR/SHA-256 block，准确 CID 是 register 键，编码后最多 1 MiB。
只有 MIME、Schema 变化影响该 CID；实例 title、description、entry/type 路径和
实际入口数据均不影响它。原始 manifest/类型文件排版仍参与内容根 CID。
$schema 缺省表示 Draft 2020-12，不注入声明或改写 Schema 字面值；
省略 schema 与显式 true 的身份不同。Schema 引用在纯类型 schema 文档内封闭。
构建和打开内容根无需读取外部 Schema；保留内容根即可从文件再生类型 block。

标准 Draft 2020-12 关键字、无数据变换的入口校验、
共享预算、确定性 Builder 规则以上述 runtime 文档为准。未知扩展仅作 annotation，
`x-content-ref` 不会触发资源读取或验证。统一 runtime 提供 encodeSchema，
private Bundle Builder 支持 repeatable VFS、独立 Node 本地适配器和固定
UnixFS/CAR；不上传或 pin，已移除 Schema Bundle Builder。
CLI 的 bundle build/inspect/import 覆盖两种 CAR 构建、检查和显式导入；bundle
init 已移除，
初始化通过 `templates render TEMPLATE NAME [DIR]` 的通用 Template Bundle；
build
--schema-only 复用同一命令，输出 dist/schema.car，完整构建输出 dist/bundle.car。
根 .bundle-ignore 默认 /dist/，不按 CAR 扩展名一概排除；源码不被覆盖，产物替换
须显式 --replace，失败只回收本次临时文件。完整离线示例见
[Bundle 工具](reference.md#bundle-开发底层)。
`bundle import FILE.car` 先离线验证单根 CAR 的 block、完整 DAG 和 Bundle／类型，
再使用已配置 Store 的 put 写入原始 block，不 pin／retain，重复导入幂等。
根 build 和 bundle build 默认导入结果；--no-import 关闭写入，保持纯离线构建。
导入失败命令非零但保留 CAR，可显式重试。导入不执行 App、不自动启动 daemon，
不切换后端或 GC，不删除共享 block／已有保留；未 pin 内容可能被外部 GC 回收。

`ipab template render TEMPLATE NAME [-o|--output DIR]` 使用显式通用 Template
Bundle，
`ipab bundle assemble [DIR]`
仍是 App-first 上层，不改变上述通用工具的编译自由。默认 Node 模板创建普通 private
TypeScript npm 项目，
默认 src/main.ts、严格 tsconfig 与注释式数据文件 ipab.yaml，无隐式安装。
模板展示 icon 的 assets/ 源路径和 resources/assets/ Bundle 路径、元数据覆盖、
name/description i18n、完整 Bundle 定义的 supportedSchemas；未启用功能不生成
虚构资源或空目录占位文件。旧 ipab.json 仅在 YAML 不存在时读取，二者并存拒绝；
严格解析数据，拒绝重复键、未知字段与 JS 标签，不执行配置。
build 显式执行项目本地严格 tsc（入口必须参与检查），再由 CLI 自带 esbuild
生成自包含 Node CommonJS，使用全新自有 staging 中的准确 App 定义、
app.json、resources/app.cjs 与显式 assets 文件，最后直接复用内部
Bundle Builder 生成默认 dist/app.car／CID。不调用自身 CLI，不执行任意 npm
hooks／JS 配置，不执行 App 或 pin，不创建 watch／任务系统。上述为默认 Node 编译路径；显式项目钩子策略允许可信构建代码，
并与默认编译互斥，不改变底层 Bundle Builder 的纯构建接口。
CLI 默认在生成 CAR 后将其导入当前 Store；--no-import 可关闭，不改变 Builder 的纯构建接口。
未知配置、动态外部依赖、源文件输出与覆盖都明确失败；覆盖已有普通 CAR
仅由 --replace 授权。staging 与 CAR 临时文件都仅删除本次拥有的路径。

## 内容 pin 与 Swarm Names

Swarm Names 是唯一可变用户命名权威；在当前直接绑定内核中通过
`fs set NAME CID` / `fs set NAME --source SOURCE` 配合 `--expect` / `--replace`
更新路径（早期设计中的 `publish NAME SOURCE` 与 Artifact 版本链自动包装已在
0.2.0 内核中移除）。
新建 v7 Swarm 的 HEAD 直接指向 UnixFS 根目录 CID（`dag-pb`，`0x70`，无外层
DAG-CBOR publication 块），Names 直接作为该目录树下的真实 UnixFS 路径挂载，
路径读写与删除（自动裁剪空父目录）均为 $O(\text{depth})$ 浅操作；既有 v2–v6
Swarm（`dag-cbor`，`0x71`）保持原格式兼容，不隐式迁移。
本机 `pin CID` 固定版本，`pin ipab://SWARM/NAME` 跟随该共享名称；
`unpin REF` 释放保存的实际 roots 而不重新解析、修改 Name 或自动 GC。
`pin list/show` 只读记录；只读 `builtin:` Bundle 引用仍随安装包交付。
详见 [使用说明](reference.md#pin-与共享名称)。

`content_pins` 和 holds 持久保存 canonical 配置 URL／准确 Name 或 CID、
独立稳定 owner、原 Store、已保留版本与 current/stale/missing 状态。
相关 HEAD 刷新或缓存复用都检查 target CID；下载校验、retain、confirm 成功后
才提交新版本并减少订阅旧 roots。失败保留最后成功版本；删除 Name 只标 missing。
不自动保留 Artifact previous 字符串历史、不执行 App、不新增持续跟随 daemon。
删除先持久登记 deleting／空 roots，recoverOwner/reconcile 成功后删除登记／hold；
中断保留恢复数据，显式重复 pin/unpin 可重试，活跃操作不能抢占。
临时执行／历史恢复跳过活动 pin 与归档 pin owner。发布使用普通 CID pin 保护当前
payload，独立保留发布元数据和以前版本合法历史闭包，避免隐形永久重复当前 payload
owner。
旧 `named_pins` 原样归档为 `legacy_named_pins`，保留原 owner／Store／恢复责任，
不提供活动别名；list 可发现，用 `unpin EXACT_CID` 释放相应归档 holders。

旧 aliases 表在打开状态库时删除，不兼容、解析、展示或迁移旧数据；
本机内容别名不再恢复。register 和历史保存准确 CID，
不随 pin 改名重写。

包内 IPAB Skill 仅用于新 Swarm 首个 HEAD 的普通 `ipab/skills/global/ipab` seed；
运行时通过 Meta.skillPath（`global/` 与 `types/`）与
`skills list/show/set/remove/sync` 发现／管理／显式安装，不再暴露 builtin pin。
App／Template 的准确类型 alias 仍用于类型检查，不是可运行 Bundle pin。
默认模板 CAR 仅是新 Swarm 的初始化 seed，模板没有 builtin pin 或运行时回退。
安装内容按相同协议计算并验证 CID，已缓存的准确 Skill CID 支持离线读取；
不在用户 SQLite 伪造 Store owner，也不联网确认 Kubo pin。
SOURCE 与 JSON `builtin:true` 区分其来源；保留 builtin 命名空间，
add/delete/rename 均拒绝修改。普通用户 pin 的 retain／恢复规则不变。
Meta、模板与单一 Names 注册表契约见
[Swarm Meta（已归档）](archive/swarm-meta.md)。

## 历史 Node App profile v1

App 是一个 **可执行 Content Bundle profile**。入口为 JSON 的结构化描述，
不是直接把任意 `.bundle.yaml` 文件的存在当作有效 App：

运行仍使用普通 Node 子进程：初始化独立 IPC Context 后 require 自包含
CommonJS 入口，不调用导出的 main(context)，不 override Console，也不提供沙箱。
默认继承 stdio；exec --log APP / open --log CONTENT 时宿主分流 stdout/stderr
至原输出和状态目录中的执行日志，stdin 继续继承且不记录。
日志要求 History 开启，随历史删除；show 关联仍存在的日志，不将日志作为
Output Space 或 Store pin。日志模式 stdout/stderr 不再是 TTY。

```yaml
title: IPAB Node App
description: Self-contained Node CommonJS application and declarative metadata.
entry: app.json
type: .bundle-type.yaml
```

The referenced pure type (the App descriptor path is not part of its identity):

```yaml
contentType: application/json
schema:
  $id: urn:ipab:node-app.v1
  type: object
  additionalProperties: false
  required: [name, version, entry]
  properties:
    name:
      type: string
    version:
      type: string
    description:
      type: string
    entry:
      type: string
    source:
      type: object
      additionalProperties: false
      required: [cid]
      properties:
        cid:
          type: string
    supportedSchemas:
      type: string
    author:
      type: object
      additionalProperties: false
      required: [name]
      properties:
        name:
          type: string
        email:
          type: string
    license:
      type: string
    icon:
      type: string
    i18n:
      type: object
      additionalProperties:
        type: object
        additionalProperties: false
        properties:
          name:
            type: string
          description:
            type: string
```

`app.json` 的最小形状（不允许其他字段）：

```json
{
  "name": "Untitled App",
  "version": "0.0.0",
  "description": "",
  "entry": "resources/app.cjs"
}
```

上述完整定义通过 encodeSchema 生成单个 DAG-CBOR block；
准确 CID 为 `bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`。
CLI 的 app-definition.ts 集中保存完整定义与固定 CID，authoring 重新编码核对身份；
runtime 不在启动时构造 VFS/CAR。`builtin://schema/node-app.v1`
离线映射到此完整定义／CID，
不是另一套协议身份，也不能作为任意 App 执行目标。

可选 app.json supportedSchemas 是安全、存在的 resources/ 普通文件路径，
不得碰撞 entry／控制文件。声明时在所有执行前校验单个嵌套 CAR，省略意味着
没有 open 支持类型。CAR 非空，roots 恰好定义支持的完整 Bundle Schema CIDs：
每 root 为 CIDv1/DAG-CBOR/SHA-256 的纯类型对象，单 block 最多 1 MiB，
校验所有 hash、canonical 编码和 Schema。拒绝缺 root、重复 root／record、
额外 block；Schema CAR 解析保留 64 MiB 字节、2048 个 Schema 及 100000 聚合
work／深度预算。这些是类型声明的解析保护，不是 Bundle 内容容量限制。
上层 build 从显式 schemas/ 非隐藏 .json 文件构建，按实际 CID 去重与排序，
生成 resources/supported-schemas.car 和 app.json 路径；空源列表（含旧配置省略）
不写字段／文件，已声明的空 CAR 则拒绝。不允许 app 元数据手工覆盖生成字段。
通用 Builder 和 bundle import 对嵌套字节保持不透明，不 graft 类型依赖；
不自动导入、注册、pin 或 retain 嵌套 roots。外层 App 保留嵌套文件字节，
不意味着其内部 block 成为 Store 可独立寻址内容。
open 在 execute 的唯一 App load 后、materialize／spawn 前按输入 schemaKey
准确匹配 roots；遗漏／不匹配显式失败，无成功回退。register 仅操作 Swarm，
无显式目标时使用保存的默认 Swarm，无选择则报错。Open 仅查询 URI 的 Swarm >
显式 --swarm > 保存默认，不使用本机关联；旧 User 注册表原样归档为
legacy_user_registrations，不自动上传或删除。
关联不等于支持声明。exec 保留原 argv，不根据声明解析参数或做类型匹配。
新增字段有意改变完整 App 类型 CID；旧身份不自动接受或迁移，须重建并更新 pin/register。

可选 source 为严格 `{cid:string}` 对象，仅接受 canonical CIDv1 UnixFS SHA-256
CID。字段本身不是 IPLD link；带源码构建还在 App 的 `source/` 建立 UnixFS 链接，
将同一源码 DAG 纳入最终 CAR，递归 pin App 会保留源码。仍生成独立的
`<output-name>.source.car` 供单独使用，不需为了发布再导入它。项目内嵌套
`.gitignore`
选择当前工作树文件，排除依赖、Git 元数据、输出和 staging；前后快照变化失败。
源码 `.bundle.yaml` 与最终 App 的类型定义独立。配置 `build.includeSource`
默认为 true；关闭不生成源码、不写关联、不清理旧产物。
完整文件选择、结果形状、两产物提交边界与可复现性限制见
[源码包参考](reference.md#app-car-中的源码)。

app.json 的 name/version 描述具体 App；.bundle.yaml 的 title/description 描述实例，
.bundle-type.yaml 定义共享纯类型，不包含名称或路径。
实际 App 元数据变动不修改共享类型 CID。description 缺省为空，
author{name,email?}、license、icon 和 i18n 可选。专用 App 校验要求非空白名称、
准确 SemVer 2.0、简单 email、Intl 接受的语言 tag（规范化重复也失败），
翻译对象仅 name/description 字符串，缺字段逐一回退 base。无语言选择 UI。
icon 必须是 Bundle 根相对 resources/ 安全普通文件并存在。
license 只声明，不控制读／复制／执行，不实现 DRM；CAS 不消除权限或许可证责任。
具体数据配置、长度限制及资源选择见
[应用开发参考](reference.md#app-开发上层-node-profile)。
原 profile/runtime 两字段已删除，
准确完整类型 CID 唯一确定 Node 执行合约；旧类型包须重建和显式更新注册，
不自动迁移，也不将项目元数据写入共享类型定义。

完整类型定义必须可读且派生 CID 准确。宿主 runtime 另行强制 app.json 的 entry
为安全 `resources/` 下的 `.cjs` 相对路径；文件存在性仍须专用校验。entry 是
普通 JS 文件，最大 8 MiB；程序是自包含 CommonJS bundle，可使用普通 Node
builtins，不自动安装外部依赖。作者可用上层 ipab build，或在外部构建程序；
底层 Bundle Builder 和 bundle build 不编译 JS。
宿主先完整校验内容和 App profile，再将唯一 JS entry materialize 到本次
状态目录的私有运行目录，启动 Node bootstrap，设置普通
`process.argv = [node, materializedEntry, ...actualArguments]` 后加载 entry。
运行结束只删除本次创建的 entry 和空运行目录。

早期 Task SDK／Protocol／Engine 的 Space 分层、字节流和 ACK 生命周期可参考，
但 Task 的固定参数、result/message Schema 与 worker binding 不适合普通
App argv/stdio，因此不强制使用 `runTask`，也不复制 Engine。
此 profile 没有固定业务输入或输出 Schema；应用可以直接执行普通 Node 代码。

### App context 与 stdio

宿主预置只读绑定 `globalThis.ipab`，类型接口见 `src/context.ts`：

```ts
interface AppContext {
  readonly appCid: string; // 本次准确 App Bundle 根 CID，由 IPC 初始化，不占用 argv
  inspectBundle(
    reference: string,
    options?: { signal?: AbortSignal; swarm?: string },
  ): Promise<BundleInspection>;
  readFile(
    rootCid: string,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
  output: {
    writeFile(
      path: string,
      stream: ReadableStream<Uint8Array>,
      options?: { signal?: AbortSignal },
    ): Promise<string>; // 文件 CID，不是最终输出目录 CID
    link(
      path: string,
      unixfsCid: string,
      options?: { signal?: AbortSignal },
    ): Promise<void>;
  };
}
```

例如自包含 `.cjs` entry：

```js
(async () => {
  const input = await ipab.readFile(process.argv[2], "data/input.bin");
  await ipab.output.writeFile("result.bin", input);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
```

rootCid 必须是有效 UnixFS 目录；路径以 `/` 分隔，拒绝绝对路径、穿越、
空段、编码路径、反斜杠和有歧义的字符。普通 read 不强制 Bundle 校验。
`inspectBundle` 是显式有界只读发现：通过现有名称／Artifact 解析返回准确
targetCid／cid、实例标题／描述、entry、contentType、schemaCid、已验证文件列表
和选定 Swarm。可指定上下文 Swarm；显式 IPAB authority 优先。读取 CID 优先本地，
缺块才按需接入选定 Swarm；不会关闭运行中 App 的 Store 或切换其内容源。
宿主验证完整 Bundle 并为运行保留目标及内容，响应上限 1 MiB，不 pin、发布、
注册或执行目标。旧宿主缺少该能力时 App 必须明确报错。
这个 Node profile 允许应用通过 context 按 CID 请求任意可读 Space；
没有声明 CID whitelist 或操作系统隔离。

stdin/stdout/stderr 完全继承，不捕获、不编码成 RPC、不放入输出 Space。
context 使用第 4 个专用 Node IPC channel 的 version-1 request/reply，
启动时先取得准确 `appCid` 再加载程序，可用它读取自身 Bundle 的资源，
advanced byte serialization、pull 和逐 chunk ACK；最多 32 个请求／stream、
64 KiB chunk。读取取消关闭对应 iterator，写入取消／破损永久标记本次输出
失败；吞掉错误不能制造提交成功。断连／退出时停止未完成请求。

**不是安全沙箱或远程执行协议**：应用具有当前用户的文件系统、网络、
环境及进程权限，内存预算仅约束合作式 context，不限制任意恶意 Node
代码或 IPC 分配。不要运行不可信 App；路径验证保护宿主 Space 操作，
不是阻止应用调用 Node 文件系统。IPAB 不把节点管理 RPC 当作 context 方法。

### 输出与结束

输出是运行时没有 root CID 的可写 Space。最多 4096 个不重叠的路径、
新文件字节没有固定总量上限；链接 DAG 保留 Store 单块／深度保护和调用者显式
指定的 blocks/byte budget，不再以默认总字节数或文件数限制 Bundle 容量。
重复／重叠路径失败，不隐式替换。writeFile 流式导入 UnixFS，每个构造 block
都经 `stageBlock` 从第一次写入起保护；链接的已有有效 UnixFS 目标及依赖
先 retain 并 staged，不允许非 UnixFS DAG 伪装成文件。

App 退出 0 且所有流完整成功后，构造嵌套 UnixFS 目录并 `finishImport`。
**空输出也生成真实空目录 root**。非零退出、取消、破损流或未结束写入
不固化部分输出，outputCid 为 null。App 非零退出码保留；零退出后提交或
清理失败返回 1。SIGINT/SIGTERM 转发给当前子进程，给 2 秒结束机会后仅
终止该进程；取消结果 130/143。没有后台任务、重跑或自动 watch。

输出已经固化后才发生的历史保存／清理错误不会把真实 outputCid 改成 null，
但整体状态和退出码仍表示失败；这不是将部分输出伪装成成功。

outputCid 始终是整个输出 Space 的目录 root，不是单文件 CID、App CID、
输入 CID 或 stdout 解析值。输出不要求 Bundle manifest／Schema。
运行 ID 与真实输出 CID 只通过宿主 stderr 提示及历史查询报告。

## 配置、历史与所有权

命令、JSON 字段、优先级及隐私说明见 [命令参考](reference.md)。
默认 `store.gateway=null` 在历史 `@ipab/ipfs-store` 阶段使用其 `/node`
公共配置及本地默认数据目录（`@ipab/ipfs-store`
现已退出主仓交付，保留此处说明作历史对照）；
显式 URL 只覆盖 HTTP Gateway，不改变本地保留责任，不使用 Kubo RPC。
默认状态为平台用户数据目录下的 ipab；SQLite 元数据使用 WAL 与短事务，
与内容 blocks 分离。不忽略 malformed config，不保存 URL 凭据。

历史默认开启；`output.retention=history` 默认由记录 owner 保留输出，
`none` 不保留，关闭历史也没有隐藏永久保留。输入及构建输出由运行 owner
保护；历史记录拥有自己的独立 owner。先 retain，再提交记录引用，随后
confirmRetained，保留 backend/coordination 身份以防配置改变时误释放。

删除先将记录标记 releasing 并清空其持久引用，再 recover/reconcile：
callback 在 Store participant mutex 内重新读持久根，不捕获旧数组。
释放成功才删除记录和 owner 元数据；失败仍可查询并重试，
批量明确报告 completed/remaining。正在提交的活跃 owner 不能恢复／删除。
原进程已不存在的遗留构造 owner 可在下次执行恢复；仍活跃的进程不恢复。
这不是后台 GC，也不解除其他记录、外部用户或活跃运行的保护。

历史时间筛选按 endedAt 的 `[since,until)` 匹配。RFC3339 参数必须有时区，
最多三位小数秒，与记录的毫秒精度一致；更高精度明确报错，不截断后继续删除。

下列内容是原始讨论档案，保留协议说明及设计来由，**不是当前实现状态**。
其中“当前只有脚手架”“App 唯一业务输入 CID”“apps”“Open With 覆盖”
和“迁移公共库”均已被上述实现及确认决定取代。当前仍用单 block DAG-CBOR，
但 .bundle.yaml 只描述实例，引用的 .bundle-type.yaml 才定义纯类型；
下文 schemaCid manifest、旧完整命名类型定义、完整方言、
旧外部 $ref 及 content refs 均是历史协议，不用于当前构建。

## 历史设计草案（实现前）

## 1. 定位与当前状态

IPAB 是 InterPlanetary Artifact Bench（面向人与 Agent 共同创作的内容寻址工作
台）：以不可变内容包为输入、通过应用包处理内容的通用启动器与协作环境。

最初讨论源于 ipfsaw 的渲染对象改造，后来扩展为统一的“打开内容包”模型：
查看文档和执行任务可以由不同 App 实现，不必在宿主中分别维护 Viewer
和 Executor 两套业务概念。希望由这一模型统一类似 ipfsaw、ipfspawn 的入口能力，
而不是简单拼接两套 CLI。

已确认的方向：

- 在 `silvermoon-work/ipab` 新仓库独立开发，不直接把原仓库的 ipfsaw 改名。
- 内容包与应用包分离，分别使用 CID 标识。
- App 尽量作为现有 Task Bundle 的约定 profile，复用 Task 基础设施。
- App 的业务输入只有一个 Content Bundle 根 CID。
- 用 `open` 表达打开内容，用 `apps` 表达默认应用管理。
- 仿照操作系统 Default Apps，直接关联 Schema CID 和默认 App CID，
  不再同时维护 alias 注册和 binding 两层模型。

当前本仓库只有工程脚手架，尚未迁入包或实现上述能力。
公共 `@silvermoon-work/content-bundle@0.1.0-rc.0` 已在原仓库完成首个功能 RC
发布；将它迁入本仓库是后续工作，本轮没有迁移。

此前为 ipfsaw 生成的 view/watch/viewer CLI 草案未获最终批准。
它只可作为需求讨论的历史参考，不能当作 IPAB 的有效命令规范。

## 2. 为什么从文件变成 bundle

依赖业务 JSON 内的 `$schema` 或显式 Viewer 参数来识别渲染对象，存在局限：

1. JSONL 整体没有可以承载顶层 `$schema` 的单一对象。
2. JSON/YAML 即使不带 `$schema` 也可以是合法业务数据；
   为了工具识别而修改数据具有侵入性。
3. 一个文件无法完整表达入口数据、附件、图片及关联内容组成的对象。

因此，把被处理对象定义为一个 UnixFS 目录 bundle：
业务数据保持原样，类型信息放入独立 manifest，资源与数据共同形成内容快照。

本地 folder、zip、tar、单根 CAR 和 CID 是不同的输入或分发载体，
不是不同的内容协议。它们最终需要得到满足协议的 UnixFS 目录根 CID。
仅有“单根 CAR”并不够，根还必须是符合要求的目录。
具体归档格式范围、导入参数及包装目录规则需要在来源适配设计中确定。

## 3. 三类对象及其关系

| 对象               | 标识               | 职责                               |
| ------------------ | ------------------ | ---------------------------------- |
| Content Bundle     | UnixFS 目录根 CID  | 被打开的数据及其配套资源           |
| JSON Schema        | DAG-CBOR block CID | 约束结构化数据，识别准确的数据契约 |
| Application Bundle | App 根 CID         | 接收内容根 CID，展示或处理内容     |

```text
Content Bundle
  .bundle.yaml
    entry.path ────────> 结构化数据文件
    entry.schemaCid ──> DAG-CBOR JSON Schema

Schema CID ── 用户默认应用关联 ──> App CID

宿主启动 App
  唯一业务输入：Content Bundle 根 CID
```

Schema 标识数据契约，不指定唯一 UI 或执行程序。
同一份契约可以有多个处理应用；用户选择其中一个作为默认。
CID 只证明内容身份，不证明程序可信、数据业务正确或执行已经得到授权。

## 4. Content Bundle 协议

### 4.1 唯一的描述文件

每个 bundle 根目录必须存在准确命名的 `.bundle.yaml` 普通文件：

- 文件名大小写严格匹配。
- UTF-8、单文档 YAML。
- 不搜索 `.bundle.yml` 或 `.bundle.json`。
- 不拒绝 YAML 中合法的 JSON 风格语法。

manifest 只描述入口：

```yaml
entry:
  path: data/events.jsonl
  schemaCid: "<Schema CID>"
  contentType: application/jsonl
```

三个字段都必需：

- `path`：相对于当前 bundle 根的文件路径。
- `schemaCid`：该文件解码结果对应的 JSON Schema CID。
- `contentType`：决定数据如何解码，不从扩展名或数据内部 `$schema` 猜测。

### 4.2 结构化数据格式

支持的 ContentType：

| ContentType         | 解码结果                   |
| ------------------- | -------------------------- |
| `application/json`  | 一个 JSON-compatible 值    |
| `application/yaml`  | 一个 JSON-compatible 值    |
| `application/jsonl` | 按文件行顺序解析得到的数组 |
| `text/markdown`     | 开头 YAML frontmatter 对象 |

Markdown 的 Schema 只约束 frontmatter 对象，正文保留原始字节并由 App
解释。无 frontmatter 或空块对应 `{}`；未闭合块及非对象元数据明确失败。
实际 frontmatter 与正文由作者或通用 Template
Bundle 提供，不从 Schema 生成；完整约定见
[Bundle runtime](https://github.com/silvermoon-work/ipab-kernel/blob/main/packages/bundle/README.md)。

JSONL 保留记录顺序和重复值，不添加 `{records: [...]}` 包装。
其 Schema 必须显式声明根 `type: array`，校验完整数组而非只校验单条记录。
空文件对应 `[]`，能否通过由 Schema 决定；坏行和内部空行明确报错，不跳过。

业务 JSON/YAML 可以是对象、数组或其他合法 JSON 值，不要求携带 `$schema`。
公共库当前采用有界解析，拒绝重复 YAML 字段、多文档、未知标签、
非有限数、循环 aliases 和超限展开。具体实现限制不是 CLI 用户必须配置的业务参数。

### 4.3 内容引用扩展

在 JSON Schema 中，使用 `type: string` 和布尔扩展 `x-content-ref`
标注需要作为内容引用处理的字段：

```json
{
  "type": "object",
  "properties": {
    "details": {
      "type": "string",
      "x-content-ref": true
    }
  }
}
```

引用字符串有四种格式：

```text
yaml:{schemaCid}:{relative-path}
json:{schemaCid}:{relative-path}
jsonl:{schemaCid}:{relative-path}
bundle:{relative-path}
```

前三种相当于内联的入口描述：格式、Schema CID 和路径共同确定目标数据。
`bundle:` 指向子 bundle 目录，由子目录的 `.bundle.yaml` 决定入口和契约。

路径始终相对于当前 bundle 根，而不是包含引用的数据文件所在目录。
进入子 bundle 后，子目录成为新的路径基准，不能通过 `..` 访问父 bundle。
路径使用 `/`，拒绝绝对路径、穿越、反斜杠、编码路径及其他歧义形式。

只有 Schema 标注的字段才作为引用处理，普通字符串即使外观相同也不触发读取。
`x-content-ref` 不只是展示注解：验证时必须跟随引用，解析并校验目标。

以下情况全部失败：

- 引用格式无效或路径不安全。
- 文件、子 bundle 或其 manifest 无法访问。
- 对应 Schema 无法取得或无效。
- 内容不符合 Schema。
- 递归验证超过资源限制。

允许引用形成环，通过去重和有界遍历处理，不无限递归。
Schema 的 `$ref` 引用 Schema；`x-content-ref` 字段中的值引用数据，
两者不能混淆。

## 5. JSON Schema 的存储和外部引用

### 5.1 确定性 DAG-CBOR

Schema 先解析为 JSON Schema 值，再编码为一个确定性 DAG-CBOR block，
使用 CIDv1、`dag-cbor` codec 和 SHA-256 生成 CID。
不把 CBOR bytes 包装成 UnixFS 文件后再使用文件 CID。

```text
Schema 源文本
→ Schema 值
→ 确定性 DAG-CBOR bytes
→ Schema CID
```

这样空白、缩进和对象字段顺序不影响 CID。
字段值、描述文字及数组顺序改变仍会改变 CID；
不归并语义等价 Schema，不删掉注解，也不把 CID 当作语义版本号。

### 5.2 `$ref` 规则

`$ref` 在 JSON Schema 标准中是 URI-reference，不要求一定为绝对 URL。
本协议进一步限制：

- 允许当前 Schema 内部的 `#/$defs/item` 等引用。
- 外部引用必须使用 `ipfs://<CID>`，可带目标子 Schema 的 fragment。
- 禁止 HTTP/HTTPS、文件路径或裸 CID 作为外部 `$ref`。
- 每个外部 Schema 同样必须按本协议编码并存入 IPFS 内容存储。

```json
{
  "$ref": "ipfs://<Schema CID>#/$defs/item"
}
```

外部 Schema 的取得、标准化编码和导入由上层或作者工具完成。
`openBundle` 通过 resolver 读取已经按 CID 标识的 blocks，
不隐式把任意 HTTP Schema 下载、转换或上传。

现有公共库使用 JSON Schema 2020-12，并允许本地 anchor。
它明确限制 `$id`、动态引用、异步 Schema 及部分 applicator 形式；
这些是当前实现 profile，不代表已实现完整 JSON Schema 全部能力。
迁移时应保留相应错误语义，并单独讨论扩展，不能静默跳过不支持的引用。

### 5.3 离线闭包不是自动得到的

manifest 的 `schemaCid`、Schema 的 `$ref` 和内容引用都是字符串，
不会因为使用了 DAG-CBOR 就自动变成 IPLD 链接。

因此：

- 内容目录的 UnixFS DAG 不天然包含外部 Schema。
- 导出该根的 CAR 不天然收集所有 Schema 依赖。
- 仅递归 pin 内容根，不保证所有 Schema 和 App 依赖被保留。

离线交付、依赖收集和保留机制需要显式处理这些依赖。
不能把标准 `$ref` 字符串改成 CID 对象来伪造链接，否则会破坏 Schema 语义。

## 6. 公共 content-bundle 包的边界

核心函数是 `openBundle`。输入必须是固定的 UnixFS 目录根 CID，
而不是可变目录或归档路径。

```ts
openBundle(rootCid: CID, options: OpenBundleOptions): Promise<ContentBundle>
```

options 必须提供如何根据 CID 取得原始 block：

```ts
interface OpenBundleOptions {
  resolveCid(cid: CID, options: { signal?: AbortSignal }): Promise<Uint8Array>;
  signal?: AbortSignal;
  limits?: Partial<BundleLimits>;
}
```

resolver 适用于 UnixFS 和 Schema，不只返回已解析的 Schema。
调用者决定存储、网络和缓存来源；公共包负责 CID 核验、codec 解码和验证。

返回前，`openBundle` 完成 manifest、入口数据、Schema 依赖、
content refs 和可达子 bundle 的验证。必要内容缺失或验证未完成时，
不能返回成功对象。未声明 Schema 的附件检查路径及存储完整性，
不凭空赋予业务数据契约。

返回对象保持小而明确：

```ts
interface ContentBundle {
  readonly cid: CID;
  readonly manifest: BundleManifest;
  readFile(
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadableStream<Uint8Array>>;
}
```

- `readFile` 返回原始文件 stream，不根据格式改变返回类型。
- entry 就是 manifest 的一部分，不另设 `readEntry`。
- 图遍历是校验内部机制，不暴露 `resolve` 或独立验证方法。
- bundle 不拥有长期 Store，不要求调用者对 bundle 调用 `close`。
- 单次 stream 的正常结束、取消和错误负责释放该次读取资源。

运行时 exports：

```ts
export {
  openBundle,
  parseBundleManifest,
  parseContentRef,
  encodeSchema,
  ContentBundleError,
};
```

类型 exports：
`ContentBundle`、`OpenBundleOptions`、`BundleLimits`、`BundleManifest`、
`ContentType`、`ContentRef`、`JsonSchema`、`SchemaBlock`、
`ContentBundleErrorCode`。

公共包不负责 snapshot 导入、文件监听、应用匹配、浏览器宿主、
Task 执行、Store 配置、pin 或发布。

文件 stream 避免读取大附件时整体驻留内存，
但通用 JSON Schema 校验仍需要有界解析和全局状态。
stream API 不等于能验证任意大 JSON/YAML 或无限 JSONL 日志。

## 7. Application Bundle 与打开方式

### 7.1 App 是内容处理程序

App 的业务输入只有一个 Content Bundle 根 CID。
优先把它定义为现有 Task Bundle 的 profile，而不是创建第二套执行引擎。

```text
用户选择内容来源
→ 归一到 Content Bundle 根 CID
→ openBundle 校验
→ 识别 entry.schemaCid
→ 选择用户信任的 App CID
→ 启动 App，传入内容根 CID
```

“输入只有 CID”指业务参数，不意味着执行上下文也只有一个字符串。
宿主仍需提供取消、生命周期、运行时资源和受控内容访问能力。
CID 如何落在现有 Task 参数契约中，以及 Node/browser runtime 的具体约束，
需要 App profile 单独定稿。

### 7.2 Default Apps 模型

| 操作系统概念 | IPAB                             |
| ------------ | -------------------------------- |
| 文件类型     | entry 的 Schema CID              |
| 默认应用     | App CID                          |
| Open With    | 本次显式指定 App，不修改默认关联 |

只维护直接的 `Schema CID → App CID` 关联。
ContentType 只用于解码，不用于决定默认应用。
不再引入 alias 注册表加 binding 表的间接命名链。

配置关联和执行应用是不同操作：
保存默认关联不证明应用兼容，不应该执行 JavaScript 来探测它。
找不到默认 App 时应明确提示用户选择，不自动安装并执行未知程序。

`open` 和 `apps` 是已确认的命名方向，但子命令、flags、配置格式、
输出形状和替换行为尚未完成确认，不把早期 viewer 命令树机械重命名为最终接口。

### 7.3 Task Invocation 也可以是内容

一个包装 bundle 可以同时包含 Task Bundle 和输入数据。
它的入口遵循独立的 Task Invocation Schema，
由处理这种 Schema 的 App 使用 Task Engine 执行任务。

```text
调用内容包/
  .bundle.yaml
  invocation.json
  input.json
  task/
    task.yaml
    ...
```

这里描述的是组合方式，不是已确定的字段协议。
如何定位 Task、如何引用输入、如何收集执行依赖及呈现结果仍需设计。
不能仅把任意 Task 子目录标成 `bundle:` 就宣称它符合 Content Bundle 协议；
`bundle:` 的目标必须有自己的 `.bundle.yaml`。

公共内容校验不替代 Task 契约校验：
Task 的完整性、runtime、参数契约、权限和执行结果由 Task 层处理。
希望复用 ipfspawn 背后的执行能力，不要求通过 ipfspawn CLI 子进程完成组合。

## 8. 快照、变化与内容后端

### 8.1 公共包只面对不可变快照

```text
folder / zip / tar / CAR
→ 来源适配层取得或生成目录快照 CID
→ openBundle(CID)
→ 读取同一内容身份下的文件
```

本地内容变化后，由上层观察并生成新的根 CID，再消费新的 bundle。
公共包不监听文件系统，也不让同一个 bundle 对象换到新内容。

固定 CID 保证内容身份，不保证 blocks 永远可用。
后续缺失或损坏必须报错，不能返回另一个版本作为替代。

### 8.2 本地读写能力与上游 Gateway

Store 始终本地，Gateway 仅是只读上游；保留与写入不依赖上游管理权限。

| 用途                   | 能力要求                                  |
| ---------------------- | ----------------------------------------- |
| 打开已有 CID/CAR       | 按 CID 读取，并在使用期间保持来源可用     |
| 根据本地文件生成新快照 | 写入 blocks，保护构建中及活跃内容不被回收 |

局域网共享 Kubo 可以提供 HTTP Gateway；每个 IPAB 节点校验获取的
block 后缓存到自己的 Store。已有 CAR 可以直接提供 resolver，
或显式导入本地，不上传上游。

写入不等于 pin：pin 或等效保留负责抵抗 GC。
没有独立 GC 的会话级存储可以通过持有资源保证可用；
会执行 GC 的后端必须有明确的保护机制。
IPAB 不读写 Kubo RPC、不改变上游 pin 或请求上游 GC。
旧 RPC 配置与保留记录不自动迁移或解除，显式报错并保留元数据。

### 8.3 本地变化处理

此前对持续预览确认的生命周期思路：

```text
监听源变化
→ 合并重复事件
→ 开始受保护的构建
→ 生成并写入 UnixFS blocks
→ 完成根 CID
→ 校验新 bundle
→ 新版本有效后替换展示
→ 旧版本没有读取者后释放本次保留
```

保护必须从构建中间 blocks 开始，不能等根 CID 得到后才进行。
保留范围还要包含所需外部 Schema 和 App 依赖。
失败和过时构建释放自身保护，不删除共享 blocks。
快速变化产生的旧异步结果不能覆盖更新版本。

“一个不可变导入结果”不自动等于“文件系统同一时刻的快照”：
导入期间本地文件也可能变化。来源适配需检测不稳定读取或重建，
不能把混合版本称作已捕获的同一次源快照。
具体一致性保证和实现方案需要单独确认。

### 8.4 通用 App 下不能照搬自动重跑

上述流程最初针对只读 Viewer 的持续预览。
改为通用 App 后，文件变化可能触发有副作用的程序，
所以不能自动把“展示刷新”解释为“Task 再执行一次”。

需要进一步定义：

- App 是否支持接收新的内容 CID。
- 是更新现有实例、重新启动，还是仅提示有新版本。
- 哪些动作要求用户再次授权。
- 如何取消旧任务、展示执行结果和防止重复副作用。

因此，持续预览需求与资源保护思路保留，
但 IPAB 的 `watch` 命令及通用应用更新契约尚未定稿。

## 9. 状态、生命周期与信任边界

应用配置和内容存储分开：

- 应用状态目录保存默认应用关联、打开浏览器偏好等配置。
- Content Bundle、Schema 和 App blocks 复用内容 Store，
  不因为角色不同而各自复制一份存储。
- 监听、HTTP 服务、应用实例、构建和单次读取具有明确所有权与取消方式。
- 只回收本次拥有的资源，不解除用户或其他进程的 pins、不清空共享缓存、
  不停止调用者已有的 daemon。

CID、Schema 验证和默认关联都不是执行权限：
执行 App 必须得到明确的信任和权限授权。
宿主提供的内容访问应限制在批准的快照及必要依赖，
而不是任意本地文件或 Kubo 管理代理。
具体权限表示、浏览器隔离与 Node App 能力由 runtime/profile 设计确定。

HTTP listening、App 启动、实际展示或任务完成是不同状态。
不能把“已取得 URL”或“已通过 Schema”当成执行成功。
错误应提供路径、数据字段位置和引用链，并明确区分读取失败、校验失败、
启动失败、执行失败与清理失败。

最初的预览要求不暴露资源预算为 CLI 参数，
但内部限制和超时仍需执行；未来扩展执行场景时，
是否存在真正的业务参数必须重新建模，不自动继承无限资源假设。

## 10. 代码归属与下一阶段

目前建议的迁移边界：

1. 将 content-bundle 源码、测试、文档和交付声明迁入本仓库，
   建立唯一维护位置，不让两边长期分叉。
2. 新建 IPAB 宿主，选择性复用 ipfsaw 的浏览器宿主、Task 加载、
   流式资源访问和会话清理，不整包照搬旧 CLI 和 Renderer ABI。
3. IPFS Store、Task SDK/Protocol/Builder/Engine 等已有公共包继续作为依赖，
   不复制其实现。
4. Check Viewer 等领域应用按需作为首个 App 示例迁入，
   不作为通用宿主必需依赖。

迁移前要确定包 identity、源码链接、版本和 Trusted Publisher 的仓库绑定；
新仓库建立不代表已有发布授权自动迁移。
本轮只完成工程脚手架，迁移和业务实施均尚未开始。

下一步优先完成：

- App Bundle profile 和唯一 CID 参数的准确契约。
- Content/Schema 到 App 的默认关联及一次性打开方式。
- Task Invocation 内容格式及任务结果处理。
- 内容来源适配、Store 写入和构建期保留。
- 展示与执行两类 App 的生命周期、权限和本地变化行为。
- 在上述模型明确后，重新生成并逐项确认 IPAB CLI Spec。

这些设计应复用现有协议并保持最小边界，
不因为追求统一入口而制造新的执行引擎、通用管理平台或多余配置层。

</details>
