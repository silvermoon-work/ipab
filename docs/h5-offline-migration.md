# H5：旧双库离线迁移与回退演练

H5 只在隔离目录重建当前内容树：从旧版公共库、独立私库导出完整 CAR，在
新共用块库中重建 `main`，直接建立持久私根。不迁移旧历史、事件、设备或 Trust
决定；这些数据保留在旧库和备份。H5 不启用新工作台，不改 Runtime 事实表，也
不是授权开放新写入的步骤。

## 1. 停写并准备两套工具

1. 停止旧、新 Host、自动启动器、独立内核、Runtime 与其他文件或数据库写者。
   演练全程保持停写。不要破锁、杀占用者或把半成品加入服务自动发现目录。
2. 选择专用本地磁盘及仅当前用户可访问的父目录。源、备份、诊断证据、目标、
   回退集、计划及独立记录不得重叠。禁止符号链接、junction、硬链接、网络
   文件系统和跨用户复制。确保足够空间保留整套旧库、两份运行副本、各源 CAR、
   索引和恢复集；空间不足应换盘或扩大容量，不删旧库。
3. 固定旧工具提交 `37af6a1e547de5c38a966add03294d9be1b48553`，在独立 checkout
   使用其冻结锁安装、构建旧 Host；旧 kernel/client 均须为 `0.3.1-rc.1`。
   在候选 checkout 以根 `.node-version` 和 `packageManager` 指定的版本安装并构建
   新 Host（L0 `0.4.0-rc.1`，ABI `2.0.0`）。工具准备完成后可断网演练。

```sh
git worktree add --detach ../ipab-h5-legacy 37af6a1e547de5c38a966add03294d9be1b48553
(cd ../ipab-h5-legacy && pnpm install --frozen-lockfile && pnpm exec turbo run build --filter=@ipab/cli)
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@ipab/cli
node packages/host/dist/internal/h5/cli.js --help
```

不要用新内核打开旧状态目录。固定旧 Host 在只读业务窗口盘点实际公共/私有 HEAD，
然后停机；旧核 `device_id` 是设备证据，`l1-host.sqlite.workspace` 交叉证明
公共工作台。私库应位于 `private-v1`，保留 `private-v1.owner`、
`ipab-private-store` 和 `ipab-private-device`。按可信旧归属记录逐项给出
`local/default` 或 `runtime/<homeId>`，不要从目录名或 CID 推断归属。
旧机如使用外置 Trust 根、外置配置或 Runtime 数据库，须由其管理者在同一冻结点
另行备份并验证，不向新端自动导入。

若暂无旧数据，可在专用测试目录用旧 Host 造样；以下命令使用两个终端。真实旧库
只能做盘点，不能执行示例 `fs set`：

```sh
# 终端 A：前台运行固定旧 Host。
node ../ipab-h5-legacy/apps/cli/dist/main.js --state-dir /protected/legacy/workbench host run
# 终端 B：先等旧宿主就绪；命令成功（退出 0）才进行下一条。
node ../ipab-h5-legacy/apps/cli/dist/main.js --state-dir /protected/legacy/workbench fs ls /
# 在空白演练库写入两份不同文件，盘点，再停写。
node ../ipab-h5-legacy/apps/cli/dist/main.js --state-dir /protected/legacy/workbench fs set /example ./public.txt
node ../ipab-h5-legacy/apps/cli/dist/main.js --state-dir /protected/legacy/workbench fs set /example ./private.txt --private
node ../ipab-h5-legacy/apps/cli/dist/main.js --state-dir /protected/legacy/workbench fs stat / --json
node ../ipab-h5-legacy/apps/cli/dist/main.js --state-dir /protected/legacy/workbench fs stat / --private --json
node ../ipab-h5-legacy/apps/cli/dist/main.js --state-dir /protected/legacy/workbench host stop
```

若就绪命令报告 `HOST_NOT_RUNNING`，保持终端 A 不关闭，每隔一秒重试，
最多等 30 秒；仍不就绪时停止演练并检查前台输出、路径和 ACL。

记录两个 `fs stat` 返回的树根 CID（不是 `/example` 文件 CID），分别读取工作台
根目录及 `private-v1` 内的 `device_id`，去掉尾部换行。候选的父目录和备份、证据、
恢复集的父目录必须已经存在且仅当前用户可访问。Linux/macOS 使用自己拥有的
`0700` 目录；Windows 可通过构建后的受保护目录助手为**尚不存在**的测试父目录
创建当前用户独占 ACL：

```sh
node --input-type=module -e 'import {ensureSecureDirectory} from "./packages/host-client/dist/l1-endpoint.js"; await ensureSecureDirectory(process.argv[1])' "<新测试父目录>"
```

## 2. 写计划并封存备份

`plan.json` 使用严格 UTF-8 JSON，所有位置用绝对规范路径。替换示例中的地址、设备
及 HEAD（示例空根不表示实际数据是空库）。`legacyTools` 指向旧 checkout 的
`packages/host`，`backup` 指向全新或已封存的整工作台目录。无 Trust 子目录填
`null`；有时填该目录的冻结索引摘要（见下方命令）。每个尚未配对的公共库可用
`"private": null`。多个公共候选必须显式任选且仅选一个，其余全部旁路归档，即使
公共 HEAD 相同也不能合并。若已独立导出 CAR，将该项 `car` 改为
`{"path":"绝对CAR文件路径","sha256":"64位小写十六进制文件摘要"}`；仍需冻结
旧库，预导出 CAR 不能补证旧库缺块。

将可信旧归属归档到独立的 `old-ownership.json`。此文件必须根据已有运营记录
核对，每个待迁移私源一行，按 `sourceId` 排序；只有新造的自有夹具可以按造样
事实手工生成。示例：`{"version":1,"claims":[{"sourceId":"old-local","sourceDeviceId":"替换为旧私核设备ID","owner":"local","homeId":"default"}]}`。
用 `sha256sum old-ownership.json` 或 PowerShell
`(Get-FileHash -Algorithm SHA256 old-ownership.json).Hash.ToLowerInvariant()`
取得 `ownership.sha256`。导出后将此归属记录及其封存副本与备份一起保管。

```json
{
  "version": 1,
  "legacyTools": "/protected/ipab-h5-legacy/packages/host",
  "ownership": {
    "path": "/protected/independent/old-ownership.json",
    "sha256": "替换为该文件的64位小写SHA-256"
  },
  "anchors": "/protected/independent/anchors.json",
  "window": "/protected/independent/window.json",
  "target": "/protected/rehearsal/candidate",
  "selectedPublicId": "old-main",
  "archiveOnlyIds": [],
  "workbenches": [
    {
      "source": "/protected/legacy/workbench",
      "backup": "/protected/backups/workbench",
      "public": {
        "sourceId": "old-main",
        "sourceDeviceId": "替换为旧主核设备ID",
        "sourceCid": "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354",
        "trustDigest": null,
        "car": null
      },
      "private": {
        "sourceId": "old-local",
        "sourceDeviceId": "替换为旧私核设备ID",
        "sourceCid": "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354",
        "owner": "local",
        "homeId": "default",
        "car": null
      }
    }
  ]
}
```

已有 `trust` 子目录的摘要，在停写后从候选仓根运行：

```sh
node --input-type=module -e 'import {inventory} from "./packages/host/dist/internal/h5/io.js"; console.log((await inventory(process.argv[1], AbortSignal.timeout(60000))).digest)' /protected/legacy/workbench/trust
```

```sh
node packages/host/dist/internal/h5/cli.js export --plan plan.json --out /protected/rehearsal/evidence
```

成功 stdout 是一个 `{"operation":"export","status":"ok","artifacts":{...}}`。
将 `artifacts` 中的 `planDigest`、`baselineDigest` 独立封存到计划指定的
`anchors.json`，加 `"version":1,"traceDigest":null,"manifestDigest":null`。
回退窗口记录另存为 `window.json`：字段为 `version:1`、同一
`planDigest`、同一 `baselineDigest`、`state:"before-writes"`。操作者保管这些
记录的只读副本，不依赖可随候选覆盖的文件。

PowerShell 捕获回执时不要用 `2>&1`，否则中文进度会混入 JSON。例如：

```powershell
$receipt = & node .\packages\host\dist\internal\h5\cli.js export --plan .\plan.json --out $evidence 2> export.stderr.txt
if ($LASTEXITCODE -ne 0) { throw '导出失败：查看 export.stderr.txt' }
$artifacts = ($receipt | ConvertFrom-Json).artifacts
```

使用同一分流方式获取 `migrate` 和 `verify` 的回执。POSIX Shell 可分别
重定向 `> receipt.json 2> operation.log`。只保留脱敏摘要与回执，不上传旧库、
归属原件、Trust、凭据或私有 CAR。

## 3. 建根、独立核验与交接

```sh
node packages/host/dist/internal/h5/cli.js migrate --plan plan.json --evidence /protected/rehearsal/evidence --target /protected/rehearsal/candidate
node packages/host/dist/internal/h5/cli.js verify --plan plan.json --evidence /protected/rehearsal/evidence --target /protected/rehearsal/candidate --manifest /protected/rehearsal/evidence/manifest.json
```

先运行 `migrate`。成功后把返回的 `traceDigest` 和 `manifestDigest` 补入
独立 `anchors.json`，再另起进程执行上面的 `verify`。`verify` 读取实际根、
归属和内容闭包，交叉核对旧库、备份、独立摘要和写轨迹，不修复目标或清单。
任一操作非零都不能交接；`2` 是用法错，其他非零请按 stderr 的阶段、字段和
错误码排查。`BUSY_OR_UNKNOWN` 要先核查停写与排他锁；`CAR_*` 要从完整旧库重新
导出；`AMBIGUOUS_PUBLIC` 要核对唯一选择与其余归档；出现漂移、回执未知或
半成品时，保留隔离残留，以新路径重新演练，不自动重试。

交接只交已独立验证的清单与独立摘要。`sources` 记录旧设备、HEAD、备份与
Trust 摘要；`selectedPublicId` 和 `archives` 记录唯一公共源及原样留档项；
`public`/`private` 记录源/目标 CID、CAR 字节数、SHA-256、清单顶层 `deviceId`
及各 `rootId`。私根由 `(owner, homeId)` 查到 `(deviceId, rootId)`，同 CID
不同归属仍应有不同根。Phase 3 的 R1/R5 必须再核对 pair、pins、fence 与未
完成操作；不要用此次演练替代 Runtime 交接和开放审批。

## 4. 回退或显式新建空库

开放新写**之前**，在独立窗口记录允许且保持停写时运行：

```sh
node packages/host/dist/internal/h5/cli.js restore --plan plan.json --evidence /protected/rehearsal/evidence --out /protected/rehearsal/restored --confirm-before-writes
```

`restore` 不需要最终迁移清单；用原备份和独立基线核验，在全新目录按公共
`sourceId` 保存完整旧工作台。恢复开始及返回成功前检查候选和仍在场的原工作台
是否离线；锁冲突或状态不明即停止，不破锁、不启动原库。若末次复查失败，输出目录
可能保留隔离残留，不能当作成功恢复集。没有候选或原源时仍可用合法备份恢复。

封存与恢复核验均按固定旧 Host 的规则比对原规范路径与 L1 `stateHash`，不使用
临时副本路径；绑定缺失或不一致会报告 `WORKSPACE_MISMATCH` 及源编号。不要直接
启动字节级恢复集。只改私库标记不能使不同绝对路径的副本可启动；不要修改旧标记
或数据库来绕过此检查。

对本手册创建的**可丢弃夹具**，保持旧 Host 停机，把夹具工作台改名到同一受保护
父目录下未占用的保留位置；从 `restored/<sourceId>` 复制一份运行副本到空出的原
绝对路径（Windows 可用
`Copy-Item -LiteralPath $restoredWorkbench -Destination $originalWorkbench -Recurse`，
Linux/macOS 可用
`cp -pR "$restoredWorkbench" "$originalWorkbench"`；原位置必须不存在）。
以固定旧 Host 和同一原绝对路径启动，等 `fs ls /` 就绪后核对公共和私有
`fs stat /`、实际文件及各 Home。核完停机，把运行副本改名保存，再把原夹具恢复到
原位置。不要对生产源执行改名；需要验证生产备份时应在隔离环境复刻原绝对布局，
保留原源、原备份和字节级恢复集，按另行批准的流程恢复生产服务。

开放前由运维先在候选外持久记录 `state:"writes-opened"`；此后即便 HEAD 没变，
或窗口记录丢失，也不能直接降级。先停写并保全新状态，逐根导出增量或完整
快照，对账后决定重放或前滚。确认参数不能覆盖窗口记录。

无数据保留需求的开发环境可明确选择全新空目录，运行新 checkout 的
`node apps/cli/dist/main.js --state-dir <全新私有目录> host run`，核对公共树为空后
停止；此步骤不读取计划，不是迁移失败的隐式兜底。H5 不删除原源、原备份或归档。
