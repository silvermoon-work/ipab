# 补充设计：Bundle Preview 协议演进（`thumbnail` 与多页/可矢量化 `snapshots`）

> Idea：`20261215071789b2`；alias：`bundle-preview-snapshots`。
> 与核心设计 [Spec.md](./Spec.md) 配套，逐条给出 `research-scope` 中
> `[ ]`（Agent 补充调研）问题的调研结果与工程落地方案。

---

## 1. Safe Static SVG 静态安全校验规范

`@ipab/bundle`
当前依赖列表（`packages/bundle/package.json`）无 XML 解析器。考虑到安全边界需要**确定性、零外部 CVE 面且支持浏览器/Node 双环境**，在
`packages/bundle/src/svg-validator.ts` 中实现严格、自包含的 **Safe Static
SVG 校验器**（先做 UTF-8
/ 体积 / 嵌套深度与词法级严格 XML 扫描，再对标签、属性、URI 与 `<style>`
内容执行白名单/拒绝规则）：

### 1.1 结构与编码前置校验

- 必须是合法 UTF-8 文本（允许可选 UTF-8 BOM，禁止 NUL `\u0000`
  及非法控制字符）；
- 禁止
  `<!DOCTYPE`、`<!ENTITY`、`<!ELEMENT`、`<!ATTLIST`、`<!NOTATION`（彻底杜绝 XXE 与 Billion
  Laughs 实体展开攻击）；
- 禁止 XML Processing Instruction（除首部标准 `<?xml ...?>` 外，禁止
  `<?xml-stylesheet ...?>` 等外链指令）；
- 禁止 `<![CDATA[` 内绕过（若存在 CDATA 仅允许在 `<style>`
  内且同样执行 CSS 安全扫描，其余位置拒绝或按纯文本检查）；
- 文档必须有且仅有单个根元素
  `<svg>`（忽略 XML 声明、注释与空白），标签必须良构闭合，嵌套深度不超过
  `64`，元素总数不超过 `10,000`。

### 1.2 明确拒绝的元素（即使采用白名单也做显式拒绝以输出精确诊断）

- 脚本与嵌入执行：`<script>`、`<foreignObject>`、`<iframe>`、`<object>`、`<embed>`、`<applet>`、`<audio>`、`<video>`、`<canvas>`、`<portal>`、`<handler>`；
- 交互与跳转：`<a>`（或仅拒绝带外部/非片段 `href` 的
  `<a>`；作为静态快照建议直接拒绝 `<a>` 与 `<form>`/`<input>`）；
- SMIL 动态脚本/动画：`<animate>`、`<animateTransform>`、`<animateMotion>`、`<animateColor>`、`<set>`、`<discard>`；
- 外部资源加载：`<image>`（禁止外部引用；若后续确需内嵌安全光栅
  `data:image/png;base64,...` 可按需放开，首期默认禁止 `<image>`
  以保持最小攻击面）、`<feImage>`、`<font-face-uri>`。

### 1.3 元素与属性白名单

- **允许的静态 SVG 元素**：`svg`、`g`、`defs`、`symbol`、`use`、`title`、`desc`、`metadata`、`rect`、`circle`、`ellipse`、`line`、`polyline`、`polygon`、`path`、`text`、`tspan`、`textPath`、`linearGradient`、`radialGradient`、`stop`、`pattern`、`clipPath`、`mask`、`marker`、`filter`、`feGaussianBlur`、`feOffset`、`feMerge`、`feMergeNode`、`feBlend`、`feColorMatrix`、`feComponentTransfer`、`feFuncR`/`G`/`B`/`A`、`feComposite`、`feDropShadow`、`feFlood`、`feMorphology`、`feTile`、`feTurbulence`、`style`、`switch`、`view`（完整覆盖 UML
  / Mermaid / Graphviz / Excalidraw / Slides 矢量导出）。
- **属性规则**：
  - 拒绝所有 `on*` 事件属性（不区分大小写，如
    `onload`、`onclick`、`onmouseover`）；
  - `href` / `xlink:href`：**仅允许文档内片段引用 `#<id>`**（用于
    `<use>`、`<textPath>`、渐变引用等），拒绝任何
    `http:`、`https:`、`javascript:`、`vbscript:`、`data:`、`file:`、`//`
    或相对路径；
  - 所有其他属性值及内联 `style="..."`、`<style>...</style>` 块：
    - 拒绝
      `javascript:`、`vbscript:`、`expression(`、`-moz-binding`、`behavior:`、`@import`；
    - `url(...)` **仅允许文档内片段
      `url(#...)`**（允许可选单/双引号与空白），拒绝任何外部 URL 或 `data:`
      URL。

### 1.4 失败语义

- `validateSafeStaticSvg(bytes)` 返回精确错误码（如
  `SVG_INVALID_XML`、`SVG_DOCTYPE_FORBIDDEN`、`SVG_UNSAFE_ELEMENT`、`SVG_UNSAFE_ATTRIBUTE`、`SVG_UNSAFE_URI`、`SVG_UNSAFE_STYLE`），在构建期严格抛出
  `CONTENT_INVALID`，在运行期按需读取时明确拒绝或映射为对应快照降级原因。

---

## 2. 宿主 SVG 安全交付与渲染边界

Daemon 与前端消费端共同构成纵深防御（Defense-in-Depth）：

1. **Daemon 响应头（`/ui/preview/snapshot/<bundleCid>/<snapshotId>`）**：
   - 静态光栅图：沿用现有 `/ui/preview/thumbnail/<bundleCid>`
     响应头（`Content-Type: image/<type>`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, max-age=31536000, immutable`、`Referrer-Policy: no-referrer`、`Cross-Origin-Resource-Policy: cross-origin`、`Access-Control-Allow-Origin: *`）；
   - Safe Static SVG：
     - `Content-Type: image/svg+xml; charset=utf-8`
     - `X-Content-Type-Options: nosniff`
     - `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`
       > 说明：仅 `default-src 'none'; sandbox` 会拦截 SVG 内部 `<style>`
       > 标签，导致 UML/Mermaid 等带内联样式表的 SVG 样式丢失；追加
       > `style-src 'unsafe-inline'` 同时保留 `default-src 'none'` 与
       > `sandbox`，仍彻底禁止脚本执行、外部样式/字体/图片请求与表单/插件，而
       > `<style>` 内容已由静态校验器禁止 `@import` 与非 `#id` 的 `url(...)`。
     - 其余缓存、ETag、CORP 与 `no-referrer` 头与缩略图端点保持一致。
2. **前端强制 `<img>` 渲染**：
   - 浏览器规范保证通过 `<img>`
     加载的 SVG 处于无脚本、无外部子资源请求的独立文档上下文；
   - 公共组件 `@ipab/bundle-preview-ui` 内部统一使用
     `<img loading="lazy" decoding="async">`，绝不使用
     `innerHTML`、`<object>`、`<embed>` 或 `<iframe>` 渲染快照。

---

## 3. 按需浅读 API 与外部文档精确引用契约

### 3.1 `@ipab/bundle` API 扩展

- **元数据浅读（列表页 / 批量）**：
  - `readBundleCardPreview(rootCid, options)` 与
    `readBundleCardPreviews(rootCids, options)` 沿用
    `openBundle(..., { shallow: true })`，仅解析 `.bundle.yaml` 与
    `.bundle-preview.yaml`，在 `BundleCardPreview` 中新增
    `snapshots: readonly BundleCardPreviewSnapshot[]`；
  - **严格不变量**：上述两个 API 绝不读取任何 `snapshots[*].path`
    指向的文件字节块。
- **单条快照按需浅读（详情页 / 嵌入）**：
  - 新增
    `readBundleSnapshot(rootCid, snapshotId, options): Promise<BundleSnapshotData>`：
    ```ts
    export interface BundleSnapshotData {
      readonly cid: string;
      readonly id: string;
      readonly path: string;
      readonly title: string | null;
      readonly alt: string;
      readonly width: number | null;
      readonly height: number | null;
      readonly mimeType: SafeSnapshotMimeType;
      readonly bytes: Uint8Array;
    }
    ```
  - 实现步骤：浅读预览清单 → 按 `snapshotId`
    定位目标条目 → 仅读取该单条路径的 UnixFS 文件块 → 检查非空、字节上限及魔数（光栅）或
    `validateSafeStaticSvg`（SVG）→ 返回 `BundleSnapshotData`。
  - 未找到 `snapshotId` 时抛出带 `SNAPSHOT_NOT_FOUND` 码的结构化错误。

### 3.2 外部文档精确引用契约

- 外部 Markdown / 报告 / 幻灯片在引用某 Bundle 的特定静态快照时，以**稳定
  `snapshotId`** 作为引用键（而非脆弱的数组下标或内部文件路径）：
  - 在宿主渲染器（如 Open Note / 文档编辑器）中通过组件属性
    `mode="single" activeId="<snapshotId>"` 绑定；
  - 文本/URI 约定推荐使用标准片段参数形态（例如在引用 URI 后附
    `#snapshot=<id>`，供解析器提取 `snapshotId`），同时保持不侵入现有 `ipab://`
    路径解析协议。

---

## 4. 构建期与运行期产出体验（Builder & Open SDK）

### 4.1 `@ipab/bundle-builder`

- 扩展 `BundleCardPreviewInput`（`packages/bundle-builder/src/preview.ts`）：
  ```ts
  export interface BundleCardPreviewInput {
    readonly previewPath: string;
    readonly preview: BundlePreviewMetadata;
    readonly thumbnailBytes?: Uint8Array;
    readonly snapshotFiles?: Readonly<Record<string, Uint8Array>>; // key 为 snapshot.path
  }
  ```
- `withBundleCardPreview(tree, input)` 在既有校验基础上：
  - 校验 `preview.snapshots`（含 `id`
    唯一性、路径安全、扩展名白名单、条数上限）；
  - 若提供了 `snapshotFiles`，校验每个提供的字节载荷满足体积上限、魔数或 Safe
    Static SVG 校验，并叠加写入 `ReadonlyFileTree`；若未在 `snapshotFiles`
    中提供，要求该 `path` 已存在于原始 `tree` 中（严格校验其内容）。

### 4.2 `@ipab/open-sdk`

- 扩展 `CardPreviewPatchInput`（`packages/open-sdk/src/preview.ts`）：
  ```ts
  export interface CardPreviewPatchInput {
    readonly previewPath: string;
    readonly preview: BundlePreviewMetadata;
    readonly thumbnailBytes?: Uint8Array;
    readonly snapshotFiles?: Readonly<Record<string, Uint8Array>>;
  }
  ```
- `createCardPreviewPatch(input)` 对所有 `snapshotFiles`
  执行路径对应校验、体积上限校验与光栅魔数 / Safe Static
  SVG 校验，防篡改拷贝字节并返回冻结 `OpenFilePatch`。
- 下游 App（如 UML Studio、Slides）在 `save` 时一次调用 `createCardPreviewPatch`
  即可原子产出 `.bundle-preview.yaml`、`thumbnail` 与多条 `snapshots`。

---

## 5. 体积与数量预算

| 维度                | 默认值  | 可配置上限 | 说明                                                                                                |
| ------------------- | ------- | ---------- | --------------------------------------------------------------------------------------------------- |
| 预览清单 YAML       | 32 KiB  | 128 KiB    | 原 16 KiB/64 KiB 放宽一倍以舒适容纳最多 64–128 条 snapshot 元数据；显式传入自定义 `limits` 仍受尊重 |
| `thumbnail` 单图    | 512 KiB | 2 MiB      | 保持不变，守住列表网格性能基线                                                                      |
| `snapshots` 条数    | 64      | 128        | 覆盖典型 Slides 演示文稿与大型多视图 UML 文档                                                       |
| 单条光栅 `snapshot` | 1 MiB   | 4 MiB      | 支持 1080p/2K 清晰静态幻灯片与高分图表                                                              |
| 单条 SVG `snapshot` | 512 KiB | 2 MiB      | 矢量图通常 5–100 KiB，2 MiB 上限足以覆盖复杂图表并防止解析 DoS                                      |

---

## 6. 降级与容错语义（Strict vs Graceful）

- **构建期 / `strict` 模式（fail-closed）**：
  - 清单语法错误、未知键、`id`
    格式非法或重复、路径冲突/非法、超过条数/体积上限、缺失目标文件、魔数不匹配或 SVG 静态校验失败，一律明确抛出错误拒绝构建或保存。
- **运行期 / `graceful` 模式（`readBundleCardPreview(s)`）**：
  - 预览清单整体解析失败或超限：沿用既有降级，回退至 `.bundle.yaml`
    基础元数据并记录 `degradedReason`；
  - 若 `thumbnail` 合法但 `snapshots` 字段存在结构性错误（如重复 `id`
    或非法路径）：降级忽略 `snapshots`（返回 `[]`）并保留合法的
    `title`/`description`/`thumbnail`，同时记录新增降级码（如
    `SNAPSHOTS_INVALID`），不破坏列表卡片渲染；
  - 按需读取单条快照（`readBundleSnapshot`）时若该条字节缺失、超限、魔数不匹配或 SVG 校验失败：仅对该次单条请求返回精确错误（Daemon 返回
    `404`/`422`/`413` JSON 错误），不影响同一 Bundle 的 `thumbnail` 或其他合法
    `snapshots`。

---

## 7. Daemon 路由、缓存与作用域授权扩展

- **路由扩展**（`apps/cli/src/daemon-preview-assets.ts`）：
  - 新增 `GET / HEAD / OPTIONS /ui/preview/snapshot/<bundleCid>/<snapshotId>`；
  - 校验 loopback Host、规范化 `bundleCid`、严格校验 `snapshotId` 匹配
    `^[a-z0-9][a-z0-9._-]{0,63}$`（防路径穿越）；
  - 复用现有 `PreviewThumbnailRegistry`（逻辑不变，按 `bundleCid`
    作用域授权：只要列表/详情接口授权过该 `bundleCid`，其下 `thumbnail` 与合法
    `snapshots` 均受同一作用域生命周期管理，随 Session/Run 结束撤销）；
  - 调用 `readBundleSnapshot(bundleCid, snapshotId, { resolveCid })`
    按需浅读并按 §2 响应头返回。
- **缓存策略**：
  - `BundleCardPreviewCache` 继续仅缓存 `BundleCardPreview`（此时包含轻量
    `snapshots` 元数据数组，不含图像字节）；
  - 图像字节不进入内存 LRU 缓存，依靠浏览器 HTTP 不可变缓存（`private, max-age=31536000, immutable` +
    `ETag`）与本地 IPFS 块存储避免重复传输。
- **System Console 投影**（`apps/cli/src/system-console-fs.ts`）：
  - 既有 `cardPreview` 投影新增 `snapshots` 数组（每项附带计算好的
    `url: /ui/preview/snapshot/<bundleCid>/<snapshotId>`），并沿用相同的
    `bundleCid` 作用域授权；
  - 列表项仅传递元数据，不触发任何快照字节读取。

---

## 8. Authoring 路径保护与未适配 App 保存兼容性

- **`apps/cli/src/authoring.ts`**：
  - 扩展 `deriveProtectedPreviewPaths`：除 `manifest.preview` 与
    `thumbnail.path` 外，遍历可解析清单中的所有
    `snapshots[*].path`，将其及祖先目录全部纳入受保护路径，禁止被
    `.bundle-ignore` 或排除规则误删。
- **未适配 App 的 `OpenSession.save`**：
  - 保持现有行为不变：未感知预览的 App 仅返回普通文件补丁时，不隐式改写或推断
    `previewPath`；已适配 App 通过 `createCardPreviewPatch`
    显式产出更新后的预览清单与 `thumbnail`/`snapshots` 字节。

---

## 9. 测试样本与安全负例覆盖策略

1. **`packages/bundle` 单元测试**：
   - `snapshots` Schema 正反例（合法多条光栅 + SVG、空数组、重复 `id`、非法 `id`
     字符、未知键、`null`、超条数上限、非法路径/隐藏段/控制文件冲突、单边
     `width`）；
   - Safe Static SVG 校验正反例：合法 UML/Mermaid/带内联 `<style>` SVG；负例覆盖
     `<script>`、`onload`/`onclick`、`<foreignObject>`、`<animate>`/`<set>`、`<!DOCTYPE`/`<!ENTITY`、`<?xml-stylesheet?>`、`<a href="https://...">`、`<use href="https://...">`、`javascript:`
     URI、`<style>` 中 `@import` 与 `url(https://...)`、非 UTF-8 / 截断 XML
     / 超深嵌套；
   - 按需浅读隔离断言：通过带计数器的 mock `resolveCid`，验证
     `readBundleCardPreview(s)` 对 `snapshots[*].path` 的块读取次数严格为
     `0`，而 `readBundleSnapshot(cid, id)` 仅读取目标 `id` 对应文件块。
2. **`packages/bundle-builder` & `packages/open-sdk` 单元测试**：
   - `withBundleCardPreview` 与 `createCardPreviewPatch` 同时写入
     `thumbnail` + 多条光栅/SVG `snapshots` 的正例，以及非法 SVG
     / 缺失路径 / 超体积负例。
3. **`apps/cli` 集成测试**：
   - `/ui/preview/snapshot/<cid>/<id>`
     的作用域鉴权（未授权 403、撤销后 403）、`Content-Type` / `CSP`（SVG 含
     `style-src 'unsafe-inline'`）/ `nosniff` / `ETag` / `304`、非法
     `snapshotId` 400、不存在 `snapshotId` 404、authoring `.bundle-ignore` 保护
     `snapshots[*].path`。
4. **`packages/bundle-preview-ui` 与 `bundles/system-console` 组件测试**：
   - `<ipab-bundle-snapshots>` 与 `<BundleSnapshotsView />` 在
     `gallery`、`single`、`strip`
     三种模式下的渲染、键盘/按钮翻页、视图切换、按需加载（非激活项不挂
     `src`）、`thumbnail` 回退与加载失败占位；
   - System Console `ArtifactCard` 仅渲染 `thumbnail`、`FileInspector` 接入
     `<BundleSnapshotsView mode="gallery" />` 完成多页/多视图 SVG 与光栅切换。
