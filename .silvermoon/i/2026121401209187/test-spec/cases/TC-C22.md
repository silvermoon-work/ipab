# TC-C22：`system-console-fs.ts` 内联 `cardPreview`、会话作用域授权注册与 Bundle 内部文件透明展示

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 2、目标 3、验收标准 2、验收标准 3、验收标准 5。
- **覆盖规格**：`technical-spec/Spec.md`
  核心设计不变量 1、问题 1（1.3 第 3 点 Bundle 内部目录透明展示）、问题 4（4.3 第 1 点）；`technical-spec/Supplemental.md`
  补充问题 9（9.2）。
- **目标模块**：`apps/cli/src/system-console-fs.ts`（`inspectConsoleFsEntry`、`console_fs_ls`、`console_fs_stat`、`console_fs_search`）。

## 前置条件与测试数据

在临时本地 Swarm 中准备 4 个目录型条目与 1 个普通文件：

1. `/artifacts/custom-preview`：Bundle，`.bundle.yaml` 声明
   `type: "schemas/t.yaml"` 与自定义 `preview: "meta/card.yaml"`，含合法 PNG
   `preview/cover.png` 与 `doc.json`。
2. `/artifacts/default-preview`：Bundle，`.bundle.yaml` 声明
   `preview: ".bundle-preview.yaml"`，含合法 WebP 缩略图。
3. `/artifacts/unreferenced-preview`：存量 Bundle，`.bundle.yaml` **未声明
   `preview`**，但根目录包含一个普通文件
   `.bundle-preview.yaml`（验证普通目录浏览不隐式加载该文件，且进入内部目录时与其余控制文件一并透明可见）。
4. `/artifacts/plain-file.txt`：普通 UnixFS 文件（非 Bundle）。
5. 构造测试 `PreviewThumbnailRegistry` 与会话 `scopeId = "console-s1"`，传入
   `baseOrigin = "http://127.0.0.1:43210"`。

## 操作步骤

1. 在 `scopeId = "console-s1"` 上下文下依次调用：
   - `console_fs_ls`（路径 `artifacts`）；
   - `console_fs_stat`（路径 `artifacts/custom-preview` 与
     `artifacts/plain-file.txt`）；
   - `console_fs_search`（检索关键字匹配上述 Bundle）。
2. 检查返回的每个 `ConsoleFsEntry.cardPreview` 与 `PreviewThumbnailRegistry` 中
   `scopeId = "console-s1"` 的授权 CID 集合；释放 `"console-s1"`
   后再次检查授权状态。
3. **验证进入 Bundle 内部目录（`isInsideBundle`）透明展示全部真实文件**：
   - 调用 `console_fs_ls` 进入 `artifacts/custom-preview` 根目录及
     `artifacts/custom-preview/meta`、`artifacts/custom-preview/schemas`
     子目录；
   - 调用 `console_fs_ls` 进入 `artifacts/default-preview` 根目录；
   - 调用 `console_fs_ls` 进入 `artifacts/unreferenced-preview` 根目录。

## 预期结果

1. `console_fs_ls`、`console_fs_stat` 与 `console_fs_search` 中：
   - `custom-preview` 与 `default-preview` 均内联
     `cardPreview`（`source: "preview-file"`，`thumbnail.url === "http://127.0.0.1:43210/ui/preview/thumbnail/<canonicalCid>"`，无 base64），且两个 CID 均已注册至
     `scopeId = "console-s1"`；
   - `unreferenced-preview` 返回
     `cardPreview.source === "manifest-fallback"`、`thumbnail === null`、`degradedReason === null`（不隐式加载
     `.bundle-preview.yaml`）；
   - 普通文件 `plain-file.txt` 的 `cardPreview === null`。
2. 释放会话 `"console-s1"` 后，该作用域下注册的缩略图 CID 授权立即清空。
3. **进入 Bundle 内部目录（`isInsideBundle`）时不隐藏任何内部文件，全部真实文件透明可见**：
   - `artifacts/custom-preview` 内部透明展示
     `.bundle.yaml`、`doc.json`、`preview/cover.png` 以及
     `schemas/t.yaml`（`manifest.type`）与
     `meta/card.yaml`（`manifest.preview`），无任何文件被过滤或隐藏；
   - `artifacts/default-preview` 内部透明展示
     `.bundle.yaml`、`.bundle-type.yaml`、`.bundle-preview.yaml`
     以及入口与缩略图文件；
   - `artifacts/unreferenced-preview` 内部透明展示
     `.bundle.yaml`、`.bundle-type.yaml`、未被 `manifest.preview` 引用的
     `.bundle-preview.yaml` 以及全部其余真实文件。
