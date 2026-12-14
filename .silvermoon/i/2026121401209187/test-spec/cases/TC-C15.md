# TC-C15：CLI `authoring.ts` 保护 `manifest.preview` 与 `thumbnail.path` 免受 `.bundle-ignore` 与 `--output` 破坏

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 4、验收标准 1、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md` 问题 7（7.1 第 2 点 CLI
  `apps/cli/src/authoring.ts`）。
- **目标模块**：`apps/cli/src/authoring.ts`（`selectedTree`、`buildBundle`）。

## 前置条件与测试数据

在临时目录（项目工作区内的 Vitest 临时夹具目录）创建合法 Bundle 源目录：

- `.bundle.yaml`：`title: "Doc"`, `description: "Desc"`, `entry: "doc.json"`,
  `type: ".bundle-type.yaml"`, `preview: "meta/card.yaml"`；
- `.bundle-type.yaml`、`doc.json`；
- `meta/card.yaml`：引用
  `thumbnail: { path: "preview/cover.png", alt: "封面" }`；
- `preview/cover.png`：合法 1×1 PNG；
- `scratch/tmp.log`：应被忽略的普通临时文件；
- `.bundle-ignore`：刻意写入宽泛忽略规则：
  ```gitignore
  meta/
  *.yaml
  preview/
  *.png
  scratch/
  ```

## 操作步骤

1. 调用 `selectedTree(root, outputCarPath, undefined, {})`
   列举打包选中文件列表（使用 `listTree`）。
2. 调用 `buildBundle` 将该源目录正常打包为 `dist/bundle.car`，并验证打包产物包含
   `meta/card.yaml` 与 `preview/cover.png`。
3. 调用 `buildBundle` 分别指定：
   - `--output` 指向源目录内的 `meta/card.yaml`（无论是否携带 `--replace`）；
   - `--output` 指向源目录内的 `preview/cover.png`（无论是否携带 `--replace`）。
4. 另准备一份未在 `.bundle.yaml` 声明 `preview`、但根目录存在
   `.bundle-preview.yaml` 且 `.bundle-ignore` 包含 `.bundle-preview.yaml`
   的源目录，调用 `selectedTree`。

## 预期结果

1. 声明了 `manifest.preview` 的源目录经 `selectedTree` 过滤后，**强制保留**
   `.bundle.yaml`、`.bundle-type.yaml`、`doc.json`、`meta/card.yaml` 与
   `preview/cover.png`；同时正确过滤掉 `scratch/tmp.log` 与 `.bundle-ignore`。
2. 正常 `buildBundle` 成功产出合法 CAR，打开后 `readBundleCardPreview` 返回
   `source === "preview-file"` 且 `thumbnail.mimeType === "image/png"`。
3. 当 `--output` 指向 `manifest.preview`（`meta/card.yaml`）或
   `thumbnail.path`（`preview/cover.png`）时，即使传入
   `--replace: true`，`buildBundle` 也明确拒绝并抛出
   `HostError`，原预览文件与缩略图字节保持未被覆写。
4. 对未声明 `manifest.preview` 的源目录，`.bundle-preview.yaml`
   属于普通文件，遵循 `.bundle-ignore`
   正常被排除（遵守显式引用不变量，不硬编码保护未被引用的
   `.bundle-preview.yaml`）。
