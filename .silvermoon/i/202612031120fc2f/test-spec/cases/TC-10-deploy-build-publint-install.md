# TC-10：全仓构建、发布产物合规（`publint`）与隔离安装验证

## 范围与代码映射

- **对应
  `test-scope/Spec.md`**：`部署测试 > describe: 全仓构建与发布产物合规验证 > describe: 构建链路与 publint / 隔离安装校验`
- **验证形态**：部署阶段真实终端命令验证（记录命令与输出至 `deployment/` 证据）
- **前置环境**：仓库根目录，Node 版本匹配 `.node-version`，依赖已通过
  `pnpm install` 安装。

---

## TC-10.1：全仓按依赖序构建与内置资产同步

- **前置条件**：
  - 全部实现代码与单元测试已就绪且通过。
- **操作步骤**：
  1. 在仓库根目录按依赖序执行全量构建：`pnpm run build`（验证按
     `@silvermoon-work/silvermoon-core` → `check-project` / `check-idea` /
     `check-commit` → `silvermoon` CLI 顺序构建）。
  2. 读取
     `silvermoon/cli/dist/builtins/manifest.json`，检查其中全部 6 项 CAR 资产文件（`checkRunner`、`projectCheck`、`ideaCheck`、`commitCheck`、`ideaTemplate`、`silvermoonSkill`）与
     `eventSchemas`
     文件（`schema.events.v1.json`、`schema.events.v2.json`）均存在且时间戳/哈希同步。
  3. 核对 `manifest.json.eventSchemas` 中的 `v1`、`v2` CID 与
     `@silvermoon-work/silvermoon-core` 导出的
     `legacyEventSchemaCid`、`eventSchemaCid` 完全一致。
- **预期结果**：
  - `pnpm run build` 以退出码 `0` 完成，无构建错误或缺失产物。
  - `silvermoon/cli/dist/builtins/` 内全部内置 Check
    CAR、Template、Skill 与 v1/v2 Event Schema 资产完整且版本严格同步。

---

## TC-10.2：`silvermoon` npm 包 `publint` 与依赖边界验证

- **前置条件**：
  - 已完成 TC-10.1 构建。
- **操作步骤**：
  1. 执行包合规校验：`pnpm --filter silvermoon run lint-package`（或仓库根
     `pnpm run check` 中对应的 `publint` 检查）。
  2. 检查 `silvermoon/cli/package.json` 的
     `dependencies`、`peerDependencies`、`optionalDependencies` 与
     `devDependencies`。
- **预期结果**：
  - `publint` 通过，无错误级诊断。
  - 私有包 `@silvermoon-work/silvermoon-core` 仅出现在
    `devDependencies`（构建期使用），**未泄露**到运行时 `dependencies` /
    `peerDependencies` / `optionalDependencies`。

---

## TC-10.3：隔离目录安装打包产物

- **前置条件**：
  - 已完成 TC-10.1 与 TC-10.2。
  - 在仓库工作目录外或隔离临时目录（部署阶段于项目可控临时目录清理）准备空白安装目录
    `<isolated-install-dir>`。
- **操作步骤**：
  1. 在 `silvermoon/cli` 执行 `pnpm pack --pack-destination <pack-dir>` 生成
     `.tgz` 打包产物。
  2. 在 `<isolated-install-dir>` 初始化独立 `package.json` 并通过
     `npm install <tarball>`（或 `pnpm add <tarball>`）安装该 `.tgz`。
  3. 在 `<isolated-install-dir>` 运行 `npx silvermoon --help` 与
     `npx silvermoon inspect <V2_CID>`（配合独立 `--state-dir`）。
  4. 清理临时打包与安装目录。
- **预期结果**：
  - 打包与隔离安装均成功，无找不到私有包 `@silvermoon-work/silvermoon-core`
    的错误。
  - 安装后的 `silvermoon` 可正常执行核心子命令并离线解引用内置 v2 Schema。
