# H6 → Phase 3：单内核多根 Host 基线

Phase 3 `silvermoon-runtime` 固定 `silvermoon-work/ipab` 的**实际合入提交**，
不得用 `main` 浮动引用、H5、PR 候选或 npm 版本代替。Silvermoon #61 的
landing／acceptance 交付记录最终 40 位 SHA、该 SHA 下的本文和成功的
`main` push CI 链接。没有这些记录或原生矩阵未全绿，不得开始 R1–R5
的基线集成。H6 不发布 npm、不改发包版本，不创建或移动 Git 标签或 dist-tag。

```sh
git fetch --no-tags origin main
git merge-base --is-ancestor "$H6_SHA" origin/main
git switch --detach "$H6_SHA"
git rev-parse HEAD
pnpm install --frozen-lockfile
pnpm build
```

使用 `.node-version` 的 Node `26.15.1` 和 `pnpm@12.29.0`；消费者 Node
下限为 `22.20.0`。`pnpm-lock.yaml` 的 SHA-256 为
`dc94fb20d1e9e04ee9b1e97a9cc2c2122a45d8b69d682a51d3c9dea9c650890e`；
精确包版本及每件 npm 构件的 `resolution.integrity` 以该提交的锁文件为准。
`@ipab/kernel` / `@ipab/kernel-client` 均锁定 `0.4.0-rc.1`，启动须握手 ABI
`2.0.0`；`@ipab/bundle` / `@ipab/bundle-builder` 为 `0.3.0-rc.1`。
内核版本源提交：`silvermoon-work/ipab-kernel@b0a4ec6e43307bfe95345e74fd95d35674065ebb`。

同版本的 `@ipab/kernel-` 可选原生包后缀为 `darwin-arm64`、`darwin-x64`、
`linux-arm64-gnu`、`linux-x64-gnu`、`win32-arm64-msvc`、`win32-x64-msvc`。
这是分发清单，不代表六包均实测。以每个 `Native content round-trip` 和
`H6 real GC` 作业的 `H6 kernel` 记录核对实际 OS/架构、包、二进制路径和
SHA-256、ABI、PID 与 boot cursor。

| 工作区包（均为 `0.2.0-rc.0`）                | 从固定源码构建及消费                                                                                                                                                                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/host` · `@ipab/host`               | `.` → `dist/index`；`./gateway` → `dist/gateway-controller`；`./gateway-client` → `dist/gateway-client`；`./gateway-identity` → `dist/gateway-identity`；`./managed-service` → `dist/managed-service`；私有 Gateway 内嵌到 `dist/internal/gateway/`。 |
| `packages/host-client` · `@ipab/host-client` | `.` → `dist/index`；提供 Host IPC/Workbench/RootClient 与公开类型，零运行期依赖。                                                                                                                                                                     |
| `packages/gateway` · `@ipab/gateway`         | `.` → `dist/index`；`./client` → `dist/client`；`./identity` → `dist/identity`；私有 workspace，不从 npm 获取。                                                                                                                                       |

上表每个 ESM 入口都对应 `.js` 与 `.d.ts`；三个包均导出 `./package.json`。
从同一源码 SHA 执行冻结安装和构建，以 manifest 的 `exports` 检查入口，
不要绕过公开入口依赖 Host 内部模块。

## 契约边界

- 同机、同 OS 用户、同一规范化 `stateDir` 只运行一个受管 Host 和一个
  内核。`main`、默认私根、Home、租约根共享块库，根各自 CAS；不支持跨
  OS 用户共用状态目录。Runtime Home 沿用单 `rootId` 归属，不含 `instanceId`。
- Gateway 固定 `main`，不公开私有根路由、枚举、句柄或私有事件。此边界防
  误操作和跨设备误写，不是同用户保密。已知裸 CID 可以读取和探活，增量
  CAR 可复用库已有块；不再有临时 grants/shards 或“跨根必拒绝／缺失”保证。
  错分域、无效或过期句柄仍被拒。选定私有子路径显式 `expose: true` 后按
  目标 CAS 发布；不能移整私根、跨根 move，亦不是跨根事务。
- `lease.protectedUntil` 是未提前释放的**当前根**保守下界；换出旧头或摘根
  至少保护 15 分钟，上传另有至少一小时保护，续租不再无限重保旧头或未绑定
  上传。临时路由失效不等于裸 CID 消失。普通 Host IPC/Gateway/SDK 不暴露
  GC 管理或全库根枚举。

## #38 复现及证据入口

在仓库根执行（先构建；三平台快速作业、两个 Ubuntu 真实时间长测必须通过）：

```sh
pnpm --filter @ipab/host exec vitest run --root . --config ../../vitest.config.ts --reporter=verbose test/managed-home-e2e.test.ts test/l1-control-plane-e2e.test.ts test/gateway-real-l0.test.ts test/h6-gc-native.test.ts
pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts --reporter=verbose test/kernel-content-e2e.test.ts test/temporary-root-e2e.test.ts
IPAB_H6_GC=1 pnpm --filter @ipab/host exec vitest run --root . --config ../../vitest.config.ts --reporter=verbose test/h6-gc-e2e.test.ts -t '^H6 real GC auto$'
IPAB_H6_GC=1 pnpm --filter @ipab/host exec vitest run --root . --config ../../vitest.config.ts --reporter=verbose test/h6-gc-e2e.test.ts -t '^H6 real GC manual$'
```

日常 PR 和 push CI 只运行三平台原生快测；真实窗口长测从
`.github/workflows/h6-real-gc.yaml` 按需触发。工作流进入默认分支后，
可执行 `gh workflow run h6-real-gc.yaml --ref <branch>`，并核对运行的
`headSha` 与作业的 `git rev-parse HEAD` 均等于要验证的提交。
Ubuntu 矩阵每项恰好跑一条路径，保留真实时间与真实块库，每条约 67–90 分钟；
不改时钟，不用 mock、重启或逻辑计数代替物理回收。若 H6 使用拆分前的已通过
实跑，交付记录须区分实跑 SHA 与候选／合入 SHA，并核对期间 GC 用例、夹具、
运行时代码及锁文件未变。按实跑 SHA 查阅作业日志：

| 证据                                        | 日志定位                                                                                                                                                                                 |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 内核身份与轮次归因                          | `H6 kernel`、`H6 round`；自动路径只靠运行期 `timer`，受控路径核对 `manual`、generation 和非零的原始 U64 计数。                                                                           |
| 孤树（O）及旧头（W）                        | `H6 timeline` 与 `H6 block`：上传、摘根、保护截止和逐 CID 物理版本长度、摘要，清扫后所有版本消失并获 `404 content.notFound`。                                                            |
| 跨根共享（S）、阳性对照（C）及在途文件（F） | `T-released`、`controls-intact`、`F-in-flight`、`target-round-stream-progress`、`F-complete` 和 `F-after-drain-and-next-round`：保留共享闭包、当前 HEAD/字节、尾块跨轮及读完后回收证据。 |
| 权限、Gateway、Bundle                       | `H6 permission`（403/409、短轮保护）、`H6 Gateway SSE`（实时/回放）、`H6 Bundle`（同根、多块及空库导入）。Core 还复用原生分页、派生、CAS 和受控发布场景。                                |

以日常 CI 与真实窗口作业各自的实际日志为准；本文件不是通过证明。#38 由 Master／用户依据
不可变交付记录处理。本次不做 Runtime 实现、Windows 三分钟验收或 1024 根压测。
