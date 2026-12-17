# Swarm Explorer：需求与设计

## M3：自托管 Hub、宿主内置 App 与单轨 MCP App Session

Explorer 保持独立标准 App Bundle。CLI 构建时使用通用内置 App 声明，
预编译至 `apps/cli/dist/builtins/app.swarm-explorer.car`；宿主提供只读
`builtin://swarm-explorer` 内置块源，不把 App 强制写入远端 Swarm。
安装 CLI 即可离线使用，随 CLI 升级。四种准确 State 类型默认回退到本机
Explorer；State 自身 Registry 的显式定制关联优先，关联损坏必须报错。

```sh
ipab exec builtin://swarm-explorer STATE_CID
ipab open STATE_CID
```

应用基于单轨 `@ipab/open-sdk/mcp-apps`（底层经零端口 `openChannel("ipab.mcp")`
通信，不自建独立 Web Server），在 MCP Agent Host 中通过 Daemon 的
`session_open`／`session_exec` 和通用 `ui://ipab/session-host` 容器渲染，在
CLI（`ipab open` /
`ipab exec builtin://swarm-explorer`）中通过 Daemon 本地浏览器伪 Agent Host
（Standalone MCP App Host）渲染同一套 `ui://` MCP App UI，并同时提供文本工具。
所有入口共享同一 Session 导航状态。视口卸载、关闭浏览器标签页和取消单次请求
不等于结束 Session；结束须显式调用宿主 Session close 或退出 CLI。Daemon 不包
含 Explorer 专属 UI。在 MCP App 视图中，当前浏览目录与选中条目的只读焦点元数据
会通过 `ui/update-model-context`（`[IPAB Focus Context]`）经防抖与去重同步给
宿主，切换目录、取消选中、切换根快照或卸载视口时即时更新/清空，全过程零网络
访问。

### 自托管 Hub 与旧 Scope 协议不能混用

本机注册发现只读取本机记录，或由用户输入可信 Hub URL／Owner。确认来源不
联网；准确占位 `configUrl` 不作为 Hub 地址。每次联网均须显式授权：

1. **检查 HEAD**：验证 Owner／Authority／Hub 签名链及已知 epoch、序号水位，
   只取得验证链块，不取整树、不切换根。
2. **取元数据**：对准确已观测根或已检查绑定／payload／previous CID 单次
   授权，限额取块到独立 Hub cache，不持久 pin、不重新检查 HEAD。
3. **切换视图**：只切换到该次已观测的准确 `fsRootCid`，失败保留原视图。

M1 链为 `/v1/info.headCid → HubHead.current → HubSnapshot.fsRootCid`；
只有最后一层是 v7 UnixFS 文件树。成员／资料变化可改变前两层但不改变文件树。
界面同时显示三层 CID、Swarm ID、seq、Authority epoch 和检查时间；不同 CID
不等于版本新旧关系。Swarm ID 不是公钥，Hub Snapshot history 不是 Artifact 链。
下文 Variable／Publication 内容只描述历史 Scope 协议，不适用于 M1 Hub。

### 本地只读边界与可用性

应用依赖宿主专用 `explorerRead` 能力：默认仅读本机普通块目录、内置块和
Hub cache。缺块明确报错，不降级到可能联网的通用 host reader；旧宿主提示升级。
只读能力不暴露私钥，也不提供未来 `hub-fs-api` 的写接口。

FS direct binding 原样检查；只有准确 Artifact 类型才展示 `value`、timestamp
及逐次读取的 `previous`。历史检测循环并限制 64 层，不自动追踪 payload。
本地 availability 的 complete／partial／missing／unknown 与 Pin／hold
保留记录独立展示；记录不表示本次已确认持久性，缓存不表示 persistent pin。
IPLD closure 检查不沿 JSON 字符串形式的 Artifact 链。

读请求保持 20 秒、64 层、1,000 项、64 KiB 单块、4 MiB 累计和 48 KiB
响应边界。不支持或超限返回明确错误／unknown 原因，不伪造空结果。

## 最新 v7 文件浏览器

v7 UnixFS 根使用普通文件管理器布局：文件夹侧栏、返回／前进／上一级、
可点击的面包屑、文件夹优先的 Name／Type／CID 列表及选择详情。
双击文件夹、按 Enter 或点击打开按钮进入目录；Bundle 作为可浏览的文件夹，
内部文件和嵌套 Bundle 均可继续访问。支持当前目录搜索、按名称／类型排序、
隐藏文件开关；不虚构文件大小或修改时间。根元数据也遵守隐藏文件规则。
来源和远端检查收进顶部 State and origin 按钮打开的弹窗，仍须先明确同意联系来源。

v7 页面采用占满视口的 Fixed 布局，不随内容增长产生整页滚动。桌面文件夹侧栏、
文件列表和选择详情分别在区域内滚动；工具栏、列标题和项目计数保持可见。
State and origin 属于整个快照的全局信息，不随文件选择变化；弹窗限制高度并
独立滚动，不挤占文件浏览区域。支持 Close／Escape 关闭并将焦点返回入口。
窄屏将浏览器与详情上下排列，文件夹快捷入口
横向滚动，仍保持同一固定页面壳层。v5／v6 旧 Names 布局不变。

只为最新 v7 提供文件树模式；v5／v6 保留下文旧 Names 界面，不迁移数据。
目录逐层按需读取，验证 SHA-256 CID，不再递归发现／静默遗漏整树路径。
列表中的 Bundle 标记仅表示存在 manifest，准确类型由显式 Inspect 校验。
只读，不导出文件、不执行目标、不注册、不发布；仅经显式授权缓存有界元数据。

目录请求限定 20 秒、64 层路径、1,000 个直接子项、单块 64 KiB、
总读取 4 MiB、响应 48 KiB；暂不支持 HAMT 分片目录。
读取失败、超限或不支持的目录明确报错，保留当前目录，不返回部分成功列表。
下文名称分组及 v5／v6 契约作为旧快照行为和历史设计保留；
v7 HEAD 直接指向 UnixFS 根，不经过 Publication。

## 1. 产品定位与范围

Swarm Explorer 是用于浏览 Swarm State Bundle 的普通 IPAB Web App。
第一版只读，后续可在同一应用中增加经授权的写操作，不因增加编辑能力而改名。

它解决三个问题：

1. 收到一个准确 State CID 后，查看这个快照有哪些 Names，以及它们指向什么。
2. 通过快照记录的稳定 Swarm 地址，主动查询远端当前 State，并切换查看。
3. 为将来“基于这个快照编辑并发布回原 Swarm”保留来源和版本校验基础。

打开快照不等于连接实时管理后台。State 是不可变内容，远端 Swarm 则可能继续
变化；界面必须始终区分“正在查看的 State”和“最近一次检查到的当前 State”。

### 第一版必须提供

- 通过准确 State Bundle CID 启动，验证准确类型和 entry。
- 浏览、搜索完整 Names；按 State 自己配置的前缀提供分类。
- 查看完整 Name、target CID、State CID 和根配置；允许复制。
- 用户主动选择后检查 target，区分直接 Bundle 与 Artifact payload。
- 对带来源地址的 State，经用户明确操作后查询远端当前 State。
- 查询成功后显示准确 CID 比较结果，并允许查看检查到的 State。
- 保持只读：不发布、不注册、不执行目标应用，不替用户修改 Swarm。
- 支持桌面和手机布局、键盘操作，以及加载、空内容和失败状态。

### 第一版不提供

- 自动轮询 HEAD、后台同步或自动切换页面内容。
- 修改 Names、模板、Registry、Skills 或根配置。
- 成员审批、权限管理、密钥轮换或服务部署。
- 自动安装、执行、发布或注册 Explorer 自身及所浏览的内容。
- 自动迁移已有 Swarm，或为旧快照猜测来源地址。
- 把 CID 不同解释成“更旧／更新”，或提供未经验证的历史先后排序。

## 2. 系统术语与来源地址

现有系统有四类 Variable；这些是用途名称，不是服务端资源 ID 的字面名称。

| 用途     | 现有字段                 | 内容与作用                                                                                                                                     |
| -------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Config   | `configId` / `configUrl` | Swarm 全局配置，包括 Owner、当前 `headId`、epoch 与拍平的成员目录（`publicKey`/`role`/`profileId`/`approvalId`，`peerId` 由 `publicKey` 推导） |
| HEAD     | `headId`                 | `{ "root": "PUBLICATION_CID" }`                                                                                                                |
| Approval | `approvalId`             | 单名非 Owner 成员的 2 字段 `{ v: 2, ciphertext }` 双 ECDH 认证加密授权信封（Owner 无此 Variable，`approvalId: null`）                          |
| Profile  | `profileId`              | 成员公开资料和网络地址                                                                                                                         |

Scope 持有不可变 Owner 信任根，不属于上述 Variable。N 个成员（包含 Owner）的正常
Swarm 有 `2N + 1` 个存活 Variable（1 Config + 1 HEAD + `N` Profile + `N - 1`
Approval）。Scope ID 和 Variable ID 都是服务端分配的 16 位小写十六进制随机 ID，
不是 `config`、`head` 等可读名称。

**State 不是 Variable。** HEAD 指向 publication，publication 引用准确 State
CID，并可链接前一个 publication。

因此采用系统已有命名 `configUrl`，表示完整的、稳定的 Config Variable URL：

```text
https://SERVICE/v1/{scopeId}/{configId}
```

选择 Config URL 而不是 HEAD URL，是因为成员移除时 HEAD／key／epoch 可能轮换，
而 Config URL 保持不变。入口也不记录本机 Swarm alias，因为它不是跨设备身份。

来源解析关系为：

```text
State.entry.configUrl
        |
        v
Config Variable -- headId --> HEAD Variable
                                  |
                                  | root
                                  v
                              Publication
                                  |
                                  | state
                                  v
                            当前 State CID
```

资源和授权的完整协议见 [Onboarding](onboarding.md)。

## 3. State Bundle 契约

### 新 State entry

新建 Swarm 使用 v6，示例如下：

```json
{
  "v": 6,
  "configUrl": "https://example.invalid/v1/0123456789abcdef/fedcba9876543210",
  "templatePath": "ipab/template",
  "registryPath": "ipab/registry",
  "skillPath": "ipab/skills",
  "names": {}
}
```

- 所有字段必填，拒绝未知字段。完整准确类型以
  [State 协议](swarm-meta.md#exact-state-bundle-type) 为准。
- `configUrl` 必须是 canonical Config URL；沿用 Scope 服务的 HTTPS 或 HTTP
  loopback 规则，拒绝凭据、query、fragment、尾斜杠和非 canonical 写法。
- 三个路径是本 Swarm 内安全的普通 Name 前缀，不是外域 URI。
- `names` 是扁平 Name 到准确 canonical CID 字符串的映射。
- `ipab` 与 `ipab/template/node` 可以并存；前者不是后者的目录或根配置覆盖项。
- 普通 Names 写入、CAS 重试和 Owner rotation 均须保留 `configUrl`。
- 在已选择 Swarm 的读取／写入上下文中，State 声明的 URL 不得与所选域错配。

Bundle 外层仍使用普通 manifest、纯类型和 JSON entry。新增字段改变准确类型
CID，因此不能只向旧类型的 JSON 中添加字段，也不引入新的 App 类型。

### 共享代码与兼容

CLI 和 Explorer 复用 `@ipab/bundle/swarm-state` 的类型描述及语义 parser，
不分别维护一套可漂移的 State 定义。CJS 构建和浏览器可使用不含异步 Schema
初始化的 `@ipab/bundle/swarm-state/contract`。

| State 格式           | CLI                      | Explorer 第一版                      |
| -------------------- | ------------------------ | ------------------------------------ |
| v7，UnixFS 根目录    | 正常浅读写并保留来源     | 浏览已发现路径，直接校验 dag-pb HEAD |
| v6，含 `configUrl`   | 正常读写并保留来源       | 浏览，允许显式检查当前状态           |
| v5，含 `skillPath`   | 保留原准确类型和字段写入 | 浏览，明确提示来源不可用             |
| v5，不含 `skillPath` | 保留原准确类型和字段写入 | 浏览，提示 Skills 未配置且来源不可用 |
| 旧 v2／v3／v4 State  | 保持既有兼容行为         | 不作为本版支持的 State Bundle 输入   |

不自动给旧 State 增加 `configUrl` 或 `skillPath`，也不从本机默认 Swarm 推断。
旧 creation journal 继续恢复原格式和原 seed，不因升级 CLI 改写。

## 4. 创建顺序与恢复设计

原顺序是在创建 Config Variable 之前固定 seed State。若 seed 要包含最终
`configUrl`，必须先取得 Config ID；而完整 Config 又依赖尚未分配的 HEAD 等资源。
这是资源分配顺序问题，不应通过临时有效 HEAD 或伪造 ID 解决。

新创建流程使用现有通用 Variable API：

1. 持久记录 creation operation、身份及 v6 格式选择。
2. 分配 Scope；创建明确的 Config reservation Variable，持久保存其 ID 和准确
   value CID。此时已知最终 Config URL。
3. 构造包含该 URL、模板和 Skill Names 的 seed；保存自足 CAR、publication root
   和依赖 roots，完成后才允许分配 HEAD。
4. 首个 HEAD 直接指向保存的最终 seed publication，不经历临时 State。
5. 创建 Profile、Member 和完整 Config 所需的记录。
6. 用 reservation 的准确 value CID 做 CAS，将其替换为完整 Config。
7. 完成既有内容保留、提供和本机登记后，才报告创建成功。

reservation 的明确数据形状是：

```text
{v:1, kind:"ipab-config-reservation", owner:OWNER_PUBLIC_KEY, operation:CREATION_ID}
```

它不是有效 Config，也不提供可用的成员授权入口。读取它应明确报告 Swarm
正在初始化，指引 Owner 恢复创建，而不是返回一个“成功但缺字段”的 Swarm。

恢复必须满足：

- 分配操作复用保存的幂等键；已分配资源不能因重试重复创建。
- 已保存的 seed CAR/root 原字节重用，不重新读取新版 CLI 的 seed 资源。
- 最终 CAS 应答丢失时，比较远端准确 Config value CID，识别已经成功的提交。
- reservation 被无关内容替换时停止，不能覆盖它或把冲突当作成功。
- 老 journal 沿用原分配顺序和 seed；不自动转换为新创建流程。
- 不扩大 Worker API，也不改变现有成员授权和 publication 历史协议。

## 5. Web UI 与交互

### 信息架构

采用名称浏览器而不是统计看板。最常用的信息是“有哪些名称、指向哪里”，
而不是成员数、运行次数等 State 本身不包含的指标。

```text
+--------------------------------------------------------------------+
| Swarm Explorer   Read-only                Names at a fixed State CID |
+------------------+--------------------------+-----------------------+
| All              | 分类与匹配数量           | Selection inspector   |
| Content          | Search Names             | 完整 Name             |
| Templates        |                          | Name target CID       |
| Apps registry    | 名称列表                 | 显式检查按钮          |
| Skills           | Name / 分类 / target     | Bundle / payload 详情 |
|                  +--------------------------+-----------------------+
| Configured       | State and origin                                 |
| prefixes         | State CID / Config URL / 来源提示                 |
|                  | 用户确认 / 检查当前状态 / 查看检查到的 State      |
+------------------+--------------------------------------------------+
```

宽屏中列表与 inspector 并排；中等宽度 inspector 排在列表下方；手机中分类、
列表、详情和来源信息顺序排列。长 Name、CID 和 URL 可以换行或在列表中省略，
详情区保留完整可复制值，不造成整页横向滚动。

### 分类、搜索与选择

- `All` 展示所有 Names。
- `Templates`、`Apps registry`、`Skills` 使用当前 State 中的实际前缀。
- 匹配规则是 Name 等于前缀，或以 `前缀/` 开头，不能仅按字符串开头误分组。
- 配置前缀重叠时最长匹配优先；长度相同依次优先 Templates、Apps registry、
  Skills，规则在界面说明。
- 其他 Names 归入 `Content`；这些分类只是命名约定，不证明 target 的准确类型。
- 按 Name 排序，搜索使用不区分大小写的字面子串，与当前分类共同过滤。
- 空 State 与“搜索无匹配”分别给出解释和下一步，不显示空白成功页面。
- 选择一项仅显示已加载的 Name 和 target，不自动下载或执行 target。
- 用户点击 `Inspect selected target` 后才调用 host 检查；若为 Artifact，
  同时区分原 target CID 和解析后的 payload CID，不能把它们混称为同一个版本。

### 视觉方向

| 元素       | 选择                                                       |
| ---------- | ---------------------------------------------------------- |
| 工作区背景 | 冷浅蓝 `#edf3fa`                                           |
| 阅读面板   | 白色 `#ffffff`                                             |
| 主文字     | 深蓝 `#17324d`                                             |
| 主要操作   | 钴蓝 `#245bd6`                                             |
| 辅助强调   | 青绿 `#137d79`                                             |
| 次要文字   | 石板色 `#617489`                                           |
| 字体       | 本机人文无衬线，优先 Segoe UI；仅 Name／CID 等值使用等宽体 |

整体左对齐，使用紧凑分类导航和安静的阅读面板。不加入装饰性 hero、渐变、
统计卡片、外部字体或远程图片。颜色用于选择和状态，不作为唯一的信息提示。
按钮、搜索框和勾选框须有明确标签、键盘焦点和禁用状态；不依赖自动动画传递信息。

## 6. 当前状态查询与信任边界

### 触发和验证流程

打开 Bundle 时只加载所选快照，不自动访问它声明的 `configUrl`。用户先核对
完整地址并勾选愿意联系该服务，再点击 `Check current State`。

随后由 Node 后端而不是 author iframe 执行：

1. 经现有 Scope 客户端公开读取 Config 和 Scope Owner 信任根。
2. 校验 Config 的 Scope／Owner 绑定、当前 `headId` 和 epoch。
3. 读取该 HEAD，验证其值及服务返回的内容 CID／ETag。
4. 通过有界 host block-read 读取 publication，复核 SHA-256 CID 和记录结构。
5. 解析 publication 的 State 引用，用 host 检查准确 Bundle 类型及 entry，
   并核对其 `configUrl` 与当前来源一致。
6. 返回当前 State CID、publication CID 和远端 Owner；不使用成员凭据写入。

`configUrl` 只是来源定位信息，不是快照所属关系、作者身份或写权限的证明。
Scope／Config 一致只证明该服务返回的数据内部一致，不能代替可信渠道提供的
Owner 指纹或已建立的本机信任。第一版持续显示来源尚未由外部信任确认，
不因为点击勾选框就宣称身份已验证。

远端检查反映读取时观察到的状态，不是锁住 HEAD 的事务快照。HEAD 在检查后仍可
变化，因此结果统一带有“最近一次检查”的语义。

### 状态表达

| 情况                    | 界面语义                                   |
| ----------------------- | ------------------------------------------ |
| 尚未查询                | 未检查；不能显示“已是最新”                 |
| 正在查询                | 显示进度状态，禁止重复发起                 |
| 当前 State CID 相同     | 最近一次检查时为当前 State                 |
| 当前 State CID 不同     | 与当前 State 不同，不推断历史顺序          |
| 用户选择查看检查结果    | 明确切换到该准确 CID，并重置名称选择／过滤 |
| 离线、超时或远端失败    | 未能确定当前状态，继续保留原快照           |
| 内容缺失或校验失败      | 查询失败，不显示旧缓存为本次成功结果       |
| v5 无来源或 host 不支持 | 明确说明能力不可用，保留本地浏览           |

`View current State` 打开的是最近一次检查返回的准确 CID；按钮点击时远端可能已经
再次变化，不承诺持续跟随。只有检查成功的目标才允许通过这条导航路径加载。

### I/O 和生命周期边界

- Config／HEAD 读取公开 HTTP 元数据，但 publication／State 内容仍需要本机 Store
  或配置的内容源可获取；只有地址不保证内容可达。
- `ipab.readBlock` 只接受准确 canonical CID；默认和最大返回值均为 65536 字节，
  支持更小的正整数上限及取消。Explorer 另行验证 publication 的哈希和结构。
- State entry 读取上限为 4 MiB；当前状态检查有 20 秒总超时。
- Web App 沿用现有有界 MessagePort 和 opaque iframe，不开放通用浏览器 CID、
  任意文件或任意网络代理。
- 初始页面由 Node SSR，同一 React 组件在浏览器 hydration；服务端和浏览器状态
  使用同一契约，不把大 State 当作普通小 RPC 响应传输。
- 当前原型中，切换 State 的序列化结果最多为 48 KiB；超过时明确提示通过 CLI
  打开该准确 CID，不静默截断。分块导航是后续可改进项，不宣称本版已支持。
- 页面关闭、操作取消和服务退出应终止在途工作；测试与预览使用隔离 HOME／Store。
- 在途操作显示 `Cancel request`；取消后保留所查看快照，迟到结果不得更新页面或
  后端导航基线。State 输入必须是准确 canonical Bundle CID，不接受共享 URI、
  CIDv0 或由 Artifact 隐式解包得到的 State。
- App 仍拥有运行用户的 Node 权限，IPAB 不是安全沙箱。

底层接口见 [App 开发参考](reference.md#app-开发上层-node-profile) 和
[Web App SDK](../packages/web-app/README.md)。

## 7. 后续写操作方案

本节是演进方向，不是第一版已经提供的功能，也不预先新增 CLI 命令或授权接口。

写入应是“基于快照提出变更，再向当前 Swarm 提交”，不是修改不可变 Bundle：

1. 记录编辑基线：Config URL、准确 State CID、publication CID 和目标 Name
   的准确旧 target CID；编辑始终与这条基线关联。
2. 复用已有本机身份、已登记 Swarm 和证书校验，确认域与写权限；不能将 key、
   certificate 或服务 API key 下发给浏览器。
3. 提交前重新读取 Config、epoch 和 HEAD，验证来源绑定与权限仍然成立。
4. 若远端已变化，明确展示冲突，允许刷新或按操作语义合并；不把旧快照整份覆盖
   到新 HEAD。Name 替换仍使用准确旧 target 前置条件。
5. 在最新合法基线上应用明确变更，保留根配置及来源，构建新 State/publication，
   经既有内容保留与 HEAD CAS 发布路径提交。
6. CAS 冲突必须重新验证前置条件，不得无条件自动覆盖；成功后显示新准确 CID，
   失败或提交结果不确定时保留编辑并明确报告，不伪装成保存成功。

首批可讨论的写能力是 Name 发布／移除、模板和 Registry 关联管理；成员与密钥管理
属于独立的 Owner 工作流，不能因为 Explorer 能写 Names 就默认获得管理权限。
具体交互、合并规则和权限授权需在实现前另行确认。

## 8. 交付与验收

### 工程交付

- 应用位于 `bundles/swarm-explorer`，包名 `@ipab/swarm-explorer`，保持 private。
- 构建产出 App CAR 和 source CAR，不加入 npm 发布清单。
- `supportedSchemas` 声明三种准确 State Bundle 类型；构建检查声明与共享契约
  的规范类型 CID 一致，不在构建中改写源码 Schema 文件。
- 使用既有 `exec`／`register set`／`open`，不新增 `ipab swarm explorer` 命令。
- 用户显式导入、pin、发布或建立关联；普通构建不触碰设备现有 Store／Swarm，
  也不把 Explorer 自动加入新 Swarm seed。

### 验收清单

- 三种受支持准确类型均可浏览；错误类型、非法路径、非 canonical CID 和来源错配
  明确失败；旧 State 写入和旧 journal 恢复不被隐式升级。
- 新建首个 State 含最终 Config URL；验证分配中断、seed 固定后恢复、最终 Config
  CAS 应答丢失，以及无关修改冲突；不出现可用的临时 HEAD。
- Names CAS 重试与 Owner rotation 保留来源，正常操作不跨域写入。
- 分类验证自定义前缀、边界、重叠和同长优先级；搜索、空结果和 target/payload
  区分正确。
- 打开快照不联系 Config；显式检查覆盖相同／不同 CID、服务失败、缺块、
  哈希损坏、来源错配和取消，失败不能显示当前状态已确认。
- 大数据超过读取／RPC 预算时明确失败，不扩大传输上限、截断或显示伪成功。
- 真实 App CAR 启动后验证 SSR、hydration、搜索、目标检查、窄屏无横向溢出，
  关闭后结束服务并清理本次隔离资源。
- typecheck、lint、format-check、相关测试、适用的包检查及根 `pnpm check`
  全部通过；新增源码保留共享覆盖率范围和四项 90% 门槛。

第一版只读实现、构建产物、显式运行与隔离预览命令见
[Swarm Explorer](../bundles/swarm-explorer/README.md)。
成员 `test-coverage` 验证全部测试（包括真实 CAR 启动／SSR hydration）及共享四项
90% 门槛；根 `pnpm check` 验证日常静态检查、unit/mock 与交付包。
真实浏览器还需核验搜索、显式目标检查、窄屏布局及关闭清理。
这些本地检查不代替发布前完整矩阵，也不授权自动发布、迁移或写入现有 Swarm。
