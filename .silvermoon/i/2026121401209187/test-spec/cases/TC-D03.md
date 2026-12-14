# TC-D03：真实 `ipab bundle build` 校验合法带预览 Bundle 发布及违规预览/缩略图在构建期拦截

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 4、验收标准 1、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md` 核心设计不变量 4、问题 3、问题 7（7.1
  CLI `ipab bundle build`）。
- **测试类型**：部署测试（端到端／手工）。

## 前置条件与测试数据

在临时工作目录下准备 5 个待打包的 Artifact Bundle 源目录（均含合法
`.bundle.yaml`、`.bundle-type.yaml` 与入口文件）：

1. `valid-card/`：声明 `preview: .bundle-preview.yaml`，含合法 WebP 缩略图
   `preview/cover.webp`，且 `.bundle-ignore` 包含 `*.yaml` 与
   `preview/`（验证打包保护）。
2. `bad-svg/`：`thumbnail.path` 指向含 `<script>alert(1)</script>` 的
   `preview/icon.svg`。
3. `bad-spoof/`：`thumbnail.path` 指向扩展名为 `.png` 但正文为
   `<html><script>alert(1)</script></html>` 的 `preview/cover.png`。
4. `bad-oversize/`：`thumbnail.path` 指向超过 512 KiB（`524_289` B）的
   `preview/huge.png`。
5. `bad-traversal/`：`thumbnail.path` 声明为 `../outside.png`。

## 操作步骤

1. 对 `valid-card/` 执行
   `ipab bundle build ./valid-card -o ./out/valid.car`，记录退出码、产出 CID 与
   `schemaCid`（并与移除 `preview` 字段的对照构建比对 `schemaCid`）。
2. 将 `./out/valid.car` 导入并发布到本地 Swarm（例如
   `ipab://local/build-check/valid-card`），在 System
   Console 卡片视图查看渲染结果。
3. 依次对 4 个违规源目录执行 `ipab bundle build`：
   - `ipab bundle build ./bad-svg -o ./out/bad-svg.car`
   - `ipab bundle build ./bad-spoof -o ./out/bad-spoof.car`
   - `ipab bundle build ./bad-oversize -o ./out/bad-oversize.car`
   - `ipab bundle build ./bad-traversal -o ./out/bad-traversal.car`
4. 检查每次命令的退出码、stderr 错误提示与 `./out/` 目录是否生成损坏 CAR 文件。

## 预期结果

1. `valid-card/` 构建退出码为 `0`，`.bundle-preview.yaml` 与
   `preview/cover.webp` 未被 `.bundle-ignore` 误过滤，产出
   `schemaCid`（TID）与无 `preview` 对照构建完全一致；发布到 Swarm 后，System
   Console 卡片视图正确展示标题、描述与 WebP 缩略图。
2. 4 个违规目录的 `ipab bundle build` 均返回**非零退出码**，不生成目标 `.car`
   文件，并在 stderr 输出清晰可读的错误原因：
   - `bad-svg/`：拒绝不支持的缩略图格式（`CONTENT_INVALID`）；
   - `bad-spoof/`：拒绝后缀与文件头魔数不匹配的伪装载荷（`CONTENT_INVALID`）；
   - `bad-oversize/`：拒绝超出 512 KiB 体积上限（`LIMIT_EXCEEDED`）；
   - `bad-traversal/`：拒绝非法穿越路径（`PATH_INVALID`）。
