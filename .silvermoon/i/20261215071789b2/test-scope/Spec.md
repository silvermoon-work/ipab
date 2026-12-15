# 测试范围：Bundle Preview 协议演进（`thumbnail` 与多页/可矢量化 `snapshots`）

> Idea：`20261215071789b2`；alias：`bundle-preview-snapshots`。
> 对应规格：[requirements/Spec.md](../requirements/Spec.md)、[technical-spec/Spec.md](../technical-spec/Spec.md)、[technical-spec/Supplemental.md](../technical-spec/Supplemental.md)。

## 实现测试（自动化）

- **`@ipab/bundle`：协议 Schema、Safe Static SVG 校验与按需浅读**
  - **`snapshots` 清单 Schema 校验与向后兼容**
    - `TC-01.1`：合法多条光栅 + SVG `snapshots` 与空数组 `[]`
      解析规范化，以及不含 `snapshots` 的存量清单 100% 向后兼容（返回
      `snapshots: []`）
    - `TC-01.2`：`snapshots` 非法结构拒绝（非数组/`null`、重复或非法字符
      `id`、未知键/`null`
      值、超过条数上限、非法路径/隐藏段/控制文件冲突、非白名单扩展名、单边
      `width`/`height`）
    - `TC-01.3`：`strict` 模式 fail-closed 与 `graceful`
      模式优雅降级（`snapshots` 结构非法时忽略快照并记录
      `SNAPSHOTS_INVALID`，保留合法 `title`/`description`/`thumbnail`）
  - **Safe Static SVG 静态安全校验器**
    - `TC-02.1`：合法 Safe Static SVG 通过校验（覆盖 UML/Mermaid/带内联
      `<style>`、文档内 `#id` 与 `url(#...)` 片段引用及可选 UTF-8 BOM）
    - `TC-02.2`：可执行与嵌入攻击载荷拒绝（`<script>`、`on*`
      事件属性、`<foreignObject>`、`<iframe>`/`<object>`/`<embed>`、SMIL
      `<animate>`/`<set>`、`<a>`、`<image>`）
    - `TC-02.3`：XML 实体、处理指令与外部资源攻击载荷拒绝（`<!DOCTYPE`/`<!ENTITY`、`<?xml-stylesheet?>`、非片段
      `href`/`xlink:href`、`javascript:`/`data:` URI、`<style>` 中
      `@import`/`expression(` 与外部 `url(...)`）
    - `TC-02.4`：畸形 XML 与解析 DoS 防护拒绝（非法 UTF-8/NUL 字符、非 `<svg>`
      或多根节点、未闭合标签、嵌套深度超过 `64`、元素总数超过 `10,000`）
  - **按需浅读隔离与单条快照读取**
    - `TC-03.1`：列表浅读零快照字节读取隔离（`readBundleCardPreview` 与
      `readBundleCardPreviews` 对 `snapshots[*].path` 的块读取计数严格为 `0`）
    - `TC-03.2`：`readBundleSnapshot(rootCid, snapshotId)`
      单条按需浅读（仅读取目标 `id` 对应文件块，完成光栅魔数或 Safe Static
      SVG 校验并返回 `BundleSnapshotData`）
    - `TC-03.3`：单条快照异常精确报错与故障隔离（缺失 `id` 抛
      `SNAPSHOT_NOT_FOUND`，缺失块/超体积/魔数不匹配/非法 SVG 拒绝，不影响
      `thumbnail` 或其他合法快照）
- **`@ipab/bundle-builder` 与 `@ipab/open-sdk`：构建期与运行期预览产出**
  - **`@ipab/bundle-builder`：`withBundleCardPreview`**
    - `TC-04.1`：`withBundleCardPreview` 同时写入 `thumbnail` 与多条光栅/SVG
      `snapshotFiles`，并支持引用原始 `tree` 中已存在的快照文件
    - `TC-04.2`：`withBundleCardPreview`
      严格拒绝非法 SVG、缺失或未声明路径、扩展名与内容不匹配及超过体积上限的
      `snapshotFiles`
  - **`@ipab/open-sdk`：`createCardPreviewPatch`**
    - `TC-04.3`：`createCardPreviewPatch` 原子生成包含预览清单、`thumbnail`
      与多条 `snapshotFiles` 的冻结防篡改 `OpenFilePatch`
    - `TC-04.4`：`createCardPreviewPatch`
      严格拒绝非法 SVG、路径不匹配或超过体积上限的 `snapshotFiles`
- **`@ipab/cli`：Daemon 快照安全交付、Authoring 保护与投影**
  - **Daemon `/ui/preview/snapshot/<cid>/<id>` 路由与安全响应头**
    - `TC-05.1`：作用域鉴权与 Host 校验（已授权 `bundleCid` 返回
      `200`，未授权或撤销后返回 `403`，非 loopback Host 拒绝）
    - `TC-05.2`：安全响应头与不可变缓存（SVG 返回
      `image/svg+xml; charset=utf-8`、`nosniff`、`CSP` 含
      `style-src 'unsafe-inline'` 与 `sandbox`；光栅图不含
      `unsafe-inline`；`ETag`/`If-None-Match` 返回 `304`；支持
      `HEAD`/`OPTIONS`）
    - `TC-05.3`：错误状态码精确映射（非法/路径穿越 `snapshotId` 返回
      `400`，不存在 `snapshotId` 返回 `404`，超体积返回
      `413`，魔数或 SVG 校验失败返回 `422`）
  - **Authoring 路径保护与 System Console 投影**
    - `TC-06.1`：`authoring.ts` 的 `deriveProtectedPreviewPaths` 保护所有
      `snapshots[*].path` 及其祖先目录，防止被 `.bundle-ignore` 或排除规则误删
    - `TC-06.2`：`system-console-fs.ts` 在 `cardPreview` 中投影 `snapshots`
      元数据与 `/ui/preview/snapshot/<cid>/<id>` URL，且列表投影零快照字节读取
- **`@ipab/bundle-preview-ui`：跨消费端公共快照渲染组件**
  - **`<ipab-bundle-snapshots>` 与 `<BundleSnapshotsView />`**
    - `TC-07.1`：`gallery`、`single`、`strip`
      三种模式渲染与导航切换（上一张/下一张按钮、`ArrowLeft`/`ArrowRight`
      键盘切换、标签/下拉视图选择器、`onSelect`/`snapshot-select` 回调）
    - `TC-07.2`：按需懒加载与严格 `<img>` 安全渲染边界（`gallery`
      仅挂载当前激活项 `<img src>`，绝不使用内联 SVG DOM、`<object>`、`<embed>`
      或 `<iframe>`）
    - `TC-07.3`：回退、缺失策略与错误重试（无 `snapshots` 回退
      `thumbnail`、均为空展示空态、`single` 模式 `missingPolicy` 的
      `placeholder` 与 `fallback-first`、单条 `onerror`
      展示重试按钮且不影响切换其他快照）
- **`bundles/system-console`：列表卡片隔离与详情检查器集成**
  - **`ArtifactCard` 与 `FileInspector`**
    - `TC-08.1`：`ArtifactCard` 保持仅渲染
      `thumbnail`，不引入快照组件且不触发快照请求
    - `TC-08.2`：`FileInspector` 接入
      `<BundleSnapshotsView mode="gallery" />`，正确切换多条 SVG/光栅快照并兼容无
      `snapshots` 的存量 Bundle 回退

## 部署测试（端到端／手工）

- **本地 Daemon + System Console 多视图 Bundle 端到端验证**
  - **多视图 SVG + 光栅 Bundle 与存量 Bundle 联合验收**
    - `TC-09.1`：列表视图仅展示 `thumbnail`，浏览器 Network 面板确认零
      `/ui/preview/snapshot/*` 请求
    - `TC-09.2`：详情检查器清晰无损切换 SVG 与光栅
      `snapshots`，核验响应安全头（SVG CSP、`nosniff`）与二次切换 `304`
      / 浏览器缓存生效
    - `TC-09.3`：存量无 `snapshots` Bundle 在详情检查器中优雅回退至
      `thumbnail`，无破图与控制台报错
