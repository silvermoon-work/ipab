# Artifact Bundle

> **历史术语对照**：在仓库较早期的文档与代码中，本概念曾称为 **Content
> Bundle**（简称 Bundle）。现统一使用 **Artifact Bundle** 作为
> **IPAB（InterPlanetary Artifact Bench）** 中的核心不可变内容载体概念。

## 定位与定义

**Artifact Bundle** 是 IPAB 中共享、传递、校验与操作的基本内容单元。

在底层，它是一个**通过 IPAB 协议校验的 UnixFS 目录文件树**。任何符合协议的文档、
结构化数据、可执行应用（Node App）、模板（Template）、技能（Skill）以及 Swarm
State，本质上都是不同精确类型的 Artifact Bundle。

每个 Artifact Bundle 由其根 **CID（Content Identifier，CIDv1 / SHA-256）** 唯
一且不可变地标识：内容的任何字节变化都会产生新的 CID，不会就地改写旧版本。

## 核心组成

一个合法的 Artifact Bundle 在根目录下包含三部分：

1. **实例描述文件（Instance Manifest：`.bundle.yaml`）**
   描述当前这一份内容实例的元数据与文件入口，仅允许以下字段：
   - `title`：必填，非空字符串，标识实例标题。
   - `description`：可选字符串，缺省归一化为空字符串 `""`（拒绝 `null`）。
   - `entry`：必填，指向入口内容文件的安全相对路径。
   - `type`：必填，指向纯类型定义文件的安全相对路径（通常为
     `.bundle-type.yaml`）。
   - `preview`：可选，指向声明式卡片预览元数据文件的安全相对路径（惯例为
     `.bundle-preview.yaml`，存量 Bundle 省略即可）。

   `entry`、`type`、`preview`（若声明）、`.bundle.yaml` 与 `.bundle-ignore`
   在大小写折叠后均不得相等或存在父子目录重叠。

   示例：

   ```yaml
   title: Project Plan
   description: Q2 milestone plan
   entry: plan.json
   type: .bundle-type.yaml
   preview: .bundle-preview.yaml # 可选；存量 Bundle 省略
   ```

   **显式引用原则（Explicit-Only References）**：除唯一运行时根入口
   `.bundle.yaml` 与构建期 `.bundle-ignore` 外，Bundle 内所有协议引用均必须通
   过显式路径声明。若 `.bundle.yaml` 未声明 `preview`，即使根目录存在名为
   `.bundle-preview.yaml` 的文件，协议层也将其视作普通不透明文件，绝不隐式探
   测或加载。

2. **纯类型定义文件（Pure Type，通常为 `.bundle-type.yaml`）**
   声明这份内容的格式与结构约束，仅允许以下两个字段：
   - `contentType`：必填，合法的 MIME 类型。内置结构化解析支持
     `application/json`、`application/yaml`、`application/jsonl` 与
     `text/markdown`（仅解析并校验开头的 YAML frontmatter）；其他 MIME 视为不透
     明字节。
   - `schema`：可选，只包含校验规则的自包含标准 JSON Schema Draft 2020-12 对
     象或布尔值，仅用于校验解码后的 `entry` 数据；省略表示不对入口数据施加
     Schema 约束。

   示例：

   ```yaml
   contentType: application/json
   schema:
     type: object
     required: [title]
     properties:
       title:
         type: string
   ```

3. **入口内容与附加资源**
   - `entry` 指定的入口文件必须存在且位于 Bundle 根内，不得与 `.bundle.yaml`、
     `.bundle-ignore` 等控制路径冲突。
   - 目录下可以附带图片、附属 Markdown、代码或嵌套 CAR 等其他资源文件；底层协
     议仅保证其存储完整性与安全路径，不对附加资源做递归业务解析。

4. **可选声明式卡片预览文件（由 `manifest.preview` 显式引用，通常为
   `.bundle-preview.yaml`）**
   用于在列表、卡片网格或检索结果中**免启动子应用、零自定义代码执行**地批量展
   示卡片标题、摘要与静态缩略图。文件为纯数据单文档 YAML（默认上限 16 KiB，
   自定义上限 ≤ 64 KiB），仅允许以下字段（严格拒绝任何未知键，如 `caption`）：
   - `title`：可选字符串（`trim()` 后非空，≤ 200 字符）；省略时回退至
     `.bundle.yaml` 的 `title`。
   - `description`：可选字符串（≤ 1000 字符，拒绝 `null`）；省略时回退至
     `.bundle.yaml` 的 `description`。
   - `layout`：可选 `"compact" | "large"`；省略时有有效缩略图解析为
     `"large"`，否则为 `"compact"`。
   - `thumbnail`：可选对象（拒绝 `null` 与未知键），仅允许：
     - `path`：必填，指向 Bundle 内静态光栅图像的安全相对路径。禁止任何以 `.`
       开头的隐藏/控制路径段，禁止与 `manifest.type` 或 `manifest.preview` 冲
       突；允许图片类 Artifact 直接复用合法的 `manifest.entry` 避免字节重复。
     - `alt`：可选字符串（≤ 256 字符，拒绝 `null`），缺省归一化为 `""`。
     - `width` / `height`：可选正整数（`1..16384`），必须成对同时声明或同时省
       略，缺省归一化为 `null`。

   示例：

   ```yaml
   title: Q2 产品里程碑计划
   description: 覆盖核心交付物、跨设备同步验证与发布窗口安排
   layout: large
   thumbnail:
     path: preview/cover.webp
     alt: Q2 里程碑甘特图缩略图
     width: 1200
     height: 630
   ```

   **静态缩略图安全边界**：
   - 仅允许 4 种静态光栅图像 MIME 白名单：`image/png`（`.png`）、
     `image/jpeg`（`.jpg`/`.jpeg`）、`image/webp`（`.webp`）与静态
     `image/avif`（`.avif`，明确排除动画序列品牌 `avis`）。
   - 明确拒绝 `image/svg+xml`、`image/gif`、HTML/JS、远程 URL 与 `data:`
     URI，并强制执行扩展名与文件头魔数双一致校验。
   - 禁止 0 字节空文件；默认体积上限 512 KiB（自定义上限 ≤ 2 MiB）。
   - 构建期与完整校验（非 shallow `openBundle` / `validateContentBundle`）对
     非法预览元数据或缩略图 fail-closed 拒绝；运行期批量卡片提取
     （`readBundleCardPreview` / `readBundleCardPreviews`）则跳过
     `manifest.entry` 浅层读取，并在预览或缩略图异常时优雅回退并报告精确降级
     原因。

## CID 与 TID

每个 Artifact Bundle 同时具备两个明确区分的身份——**CID** 与 **TID**：

- **CID（Content Identifier，内容身份）**：Artifact Bundle 根 UnixFS 目录树的
  CID，唯一标识这份不可变快照。修改 `title`、`description`、`preview`、预览文
  件、缩略图、入口数据、资源文件，甚至源 YAML 排版，都会改变 CID。
- **TID（Type Identifier，类型身份）**：将纯类型对象（仅 `contentType` 与可选
  `schema`）直接编码为 canonical DAG-CBOR block（CIDv1 / DAG-CBOR / SHA-256，
  编码后不超过 1 MiB）得到的精确 CID。
  - **只有 `contentType` 和 `schema` 的变化会影响 TID**。
  - 实例的 `title`、`description`、`entry`/`type`/`preview` 文件路径、预览元数
    据与缩略图、实际入口数据、字段顺序和 YAML 注释均不影响 TID。
  - TID 是系统匹配应用与注册默认打开方式（Registry）的唯一精确键。

> 注：在旧文档和代码中，TID 也常写作 Type CID / Schema Key。

## 关键不变量与边界

- **Schema 只包含校验规则**：加载与校验仅按 Schema 规则判断合法性，不会从
  `default` 生成数据、不会补全或删除字段，也不会执行 Schema 中的任何代码。
- **Schema 完全自包含**：所有 `$ref` 必须在这份 `schema` 文件内部封闭解析（仅
  支持文档内的局部 JSON Pointer 与 anchor）。既不允许通过网络拉取外部 Schema，
  也不允许通过任何路径（本地路径、Bundle 内其他文件或网络路径）引用其他文件中
  的 Schema。
- **附加资源不透明**：除协议校验的 manifest、类型文件与入口外，其余资源及子
  Bundle 的引用格式与业务语义完全交给具体 App 解释。
- **不可变快照，不含版本链**：Artifact Bundle 本身只表达“某一确定时刻的完整内
  容”。版本演进关系由 [Version Bundle](./version-bundle.md) 表达。
- **CID 不是保留承诺**：拥有或导入一个 Artifact Bundle 的 CID，并不自动意味着
  它已在本地持久 pin 或已跨设备可用。

## 与相关概念的关系

- **与 [Version Bundle](./version-bundle.md) 的关系**：Artifact Bundle 是承载
  实际内容的不可变快照；Version Bundle 是一种特殊类型的 Artifact Bundle，用来
  把多个 Artifact Bundle 快照串联成版本历史链。
