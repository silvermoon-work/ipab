# 部署记录（Ledger）

## 部署版本与环境

- **工作区分支**：`agents/fix-pivot-upload-issue`
- **核心实现提交**：`70351e19c77eeb54688add7840e652c1cc2862d8`（构建产物
  `@ipab/cli@0.1.0-rc.16`，`apps/cli/dist/main.js`）
- **发布与生产状态**：未向 npm 发布新版本，未修改 `tuanzi` 全局 `ipab` 安装或
  `~/.ipab`（等待用户显式授权后再决定是否切 RC 发布）。

## 包交付与质量验证

| 校验项                                              | 结果                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------- |
| `pnpm --filter @ipab/cli lint-package`（publint）   | 通过（`All good!`）                                                 |
| `pnpm typecheck`                                    | 通过（34 Turbo tasks）                                              |
| `pnpm lint`                                         | 通过（0 errors / 0 warnings）                                       |
| `pnpm --filter @ipab/cli test test/hub-mvp.test.ts` | 12/12 通过（覆盖 `TC-01`–`TC-11` 及 13 项代码审查安全／耐久性回归） |
| `pnpm --filter @ipab/cli test-ci`                   | 51 files / 688 passed / 0 failed                                    |

> 注：全仓 `pnpm format-check` 仅余 `202612060348e87a` 中 4 个已由用户
> `consensus`
> 接受的规格文件（`requirements/Spec.md`、`research-scope/Spec.md`、`technical-spec/Spec.md`、`technical-spec/Supplemental.md`）未擅自改写，待用户确认时一并处理。

## 本地构建产物端到端实测（`TC-12` 本地闭环，Node `v26.13.1`）

- 独立状态目录运行
  `hub init`（`swarmId=5fc3099f57815ec4`，Hub 目录不含 Owner 私钥）与
  `hub serve --join-code deploy-verify --trust-proxy`（`GET /` 返回
  `401`，零 UI 路由）。
- Client A 执行 `swarm join` → Owner 远端执行 `hub request list` /
  `review --approve` → 验证 `swarm profile` / `swarm members`。
- 发布 `19,922,944` 字节（>18 MiB）大文件（81 块，分 `2` 批 `<= 16 MiB`
  CARv1 上传）及 `docs/hello.txt`。
- Client B 在零 Kubo 环境下按需 `get docs/hello.txt` 内容一致，本地 `hub-cache`
  仅 `1,474` 字节（9 个文件），未拉取大文件块且未下载／启动 Kubo。
- 并发写入不同路径 `docs/a` 与 `docs/b`
  自动合并成功（`seq=7`、`seq=8`）；并发同路径过旧 `--expect` 返回退出码 `3` 与
  `PATH_CONFLICT`（含最新 `headCid` 与 `seq=9`）。

## 隔离 `tuanzi` 跨机实测（非破坏性，`Linux 7.0.0-38-generic` / Node `v26.14.0`）

- 本地打包 `@ipab/cli@0.1.0-rc.16` 及 4 个工作区依赖包上传至 `tuanzi`
  临时目录隔离安装（`npm install --prefix`）。
- 在 `tuanzi` 启动临时 `ipab hub serve`（`swarmId=7712be31a1e454ed`），经
  `ssh -L` 转发至 Windows 零 Kubo 客户端，完整跑通跨机
  `swarm join`、Owner 审批、`swarm status`、`publish docs/remote-hello.txt`（`seq=3`）与
  `get` 内容比对。
- 测完已彻底停止远端临时进程并删除临时目录，`tuanzi` 全局
  `ipab`（`0.1.0-rc.14`）与 `~/.ipab` 保持原样。

## 待用户最终验收事项

请用户确认上述部署与自测结果并决定是否接受 `deployment`（以及是否授权切 npm
RC 版本并升级 `tuanzi` 长期常驻 Hub）。
