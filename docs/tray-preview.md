# IPAB Tray 开发预览

`@ipab/tray` 是独立的可选桌面进程，不随 `@ipab/cli` 安装，也不发布到
npm。退出托盘关闭它的本机客户端，不停止 L1 Host。托盘不会因查询失败而拉起 Host；
未获得可信停止证据时显示异常，而不是未运行。

Host 查询慢或本机桥接管道暂时拥塞时，仍可打开、关闭、重新打开菜单或退出托盘，
无需等查询返回。后台约每 10 秒主动采样，打开菜单也会异步请求刷新；同时只进行一轮采样。
目录核验、查询和复采共用 2.5 秒截止，超时显示 `Host: Error · Check timed out`，
迟到结果不会更新状态。状态有效性由主动采样结果决定：成功观察到的状态不会仅因
经过时间而过期；嗅探超时/失败、桥断开或唤醒后重新嗅探失败时才显示错误。菜单打开
与唤醒会异步触发刷新，唤醒前的采样和菜单选择不会在唤醒后重新生效；操作请求仍受
独立的短时授权窗口保护。系统时钟回拨不会阻止后续采样。桥断开后，可退出并重新
打开托盘；若仍异常，可用
`ipab host status --json` 检查同一工作台。
Windows 上，退出托盘不会等待桥接写入或管道清理；即使桥接管道已经关闭，
也不影响正常退出。

在仓库使用指定 Node 和 pnpm：

```sh
pnpm exec turbo run build --filter=@ipab/tray --filter=@ipab/cli
pnpm --filter @ipab/tray run build-native
```

第二条命令输出当前平台的预览目录。Windows 使用 .NET Framework 4.8 x64
编译 `ipab-tray.exe`；macOS 14+ 使用 Swift／AppKit 生成 `IPAB Tray.app`；Linux
复制 `ipab-tray`，运行时需要系统 Python 3、PyGObject、GTK3 和已有本机会话总线
及 StatusNotifier Host。选择工作台用 `--state-dir ABS`，未提供时沿用
`IPAB_STATE_DIR` 和常规工作台默认位置。托盘不会创建工作台。macOS 可用
`open -a "<预览目录>/IPAB Tray.app" --args --state-dir "<绝对路径>"`。

`node-path.txt` 和 `node-version.txt` 绑定构建时的绝对 Node 路径与精确版本。
保留完整预览目录，放在其他普通用户不可修改或替换的本地目录（Windows 使用
支持 ACL 的本地卷）；启动前托盘会校验制品和 Node 路径权限及 Node 版本。
若被拒绝，改用受保护目录和正确的 Node 重新构建，不会回退到 PATH。
`build-manifest.json` 记录工作树提交信息和每个文件的 SHA-256。预览不是已签名
安装包。预览包含与桥配套的 CLI、Host 和目标平台内核依赖，无需全局 `ipab`。
Windows 预览还包含 Host 监督器的 C# 源码；构建会在仓库外的临时副本中
试编译监督器，不注册或启动服务。Windows 的 8.3 短目录名会解析为实际路径，
预览目录及其上级路径仍不得通过目录联接或符号链接重定向。源码缺失或校验失败时，
托盘不提供 `Install Host`，状态显示 `Runtime unavailable`。
首次安装前将预览放到以后仍可访问的受保护位置：Host 注册引用该位置。若要迁移或
移除，先用该预览对应的 CLI 对同一 `--state-dir` 执行 `host service-uninstall`，
再移除或重新注册；卸载注册不清除工作台内容。

## Host 状态和操作

| 状态                                   | 可执行操作                                                                                                           |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `Host: Not installed`                  | `Install Host` 为已初始化的当前工作台注册当前用户的受管 Host 并启动；就绪后直接显示运行状态，不必再点 `Start Host`。 |
| `Host: Stopped`                        | `Start Host` 恢复已有注册，不重复安装。                                                                              |
| `Host: Starting…` 或 `Host: Stopping…` | 等待确认结果；仍可访问 `Diagnostics`。                                                                               |
| `Host: Running · N services`           | `Open Console`、`Restart Host`、`Stop Host` 按实际可用性显示。前台 Host 只读，不会被托盘接管。                       |
| `Host: Error · …`                      | 只在可安全控制时显示 `Restart Host`，日志存在时显示 `Open Logs`。必要时重新打开菜单刷新，或查看 `Diagnostics`。      |

安装、启动、停止或重启失败时，托盘保留实际可用的下一步：仍未注册可重试安装，
已注册且确认停止则用 `Start Host`。遇到 `Conflict`、`Access denied` 或
`Runtime unavailable`，请先检查注册归属、工作台目录权限或重新构建受保护的
完整预览；未知结果不会显示为未安装。停止和重启需确认；停止只暂停本次登录，
重启若停机后无法确认重新启动，不会自动重试。重启期间，若本机 IPC 与受管状态
恰好分别读到换代前后的结果，托盘会在同一采样期限内复核一次再更新菜单；
复核后仍不一致则显示 `Conflict`，不提供受管控制。

`Install Host` 使用当前工作台 `local-trust/root.jwk.json` 的公开 Trust 根，
校验后将其写入受管启动计划，后续启动和登录继续使用同一根。它不会生成密钥、
加入信任域或为应用授信。如果显示 `Check Trust setup`，请对此工作台执行
`ipab --state-dir <路径> trust init`（尚未初始化时），或检查并恢复原有公开根密钥后
重新打开菜单。使用外部 Trust 域时，请通过 CLI 的
`host service-install --trust-root <公开根路径>` 明确指定，托盘不会猜测外部根。
若已用旧版托盘注册了缺少 Trust 根的 Host，先卸载该工作台的旧注册再安装；
卸载不会删除工作台内容或 Trust 文件。

`Start at Login` 只管理托盘的登录启动，默认关闭；启用后在当前用户的 Windows
Startup、
macOS LaunchAgents 或 Linux XDG autostart 目录注册预览的绝对路径与工作台，
不改变 Host 的托管设置。`Install Host` 不勾选托盘登录项。移动或移除预览前先
取消勾选；`Quit` 不清除登录项、不停止 Host。不要混用不同预览的原生壳与桥。

## Console 与诊断

System Console 必须已安装且已授信。托盘沿用同一工作台的本机 IPC 和既有
`activityOpen`，由系统默认浏览器打开；它不会安装应用或调整授信。二级菜单
`Diagnostics` 中，`Workbench` 查看完整路径，`Copy Path` 复制原文，
`State Directory` 和 `Host Logs` 仅在目标存在且可核验时显示。`Open Logs`
与 `Host Logs` 打开同一个当前工作台日志目录。`Tray Diagnostics`
在线和离线均可用，打开专用的用户私有 `ipab/tray/<scope-key>/logs`；
私有目录不可用时改用短提示。诊断目录的
路径基于 Windows `%LOCALAPPDATA%/IPAB Desktop`、macOS
`~/Library/Application Support` 或 Linux `$XDG_STATE_HOME`
（默认 `~/.local/state`）。诊断只保存时间、状态、匿名代次及动作结果代码，
保留两个各不超过 1 MiB 的文件，不写 Console URL 或应用输出。

无托盘环境、托盘停止或预览不可用时，可直接使用 CLI：

```sh
ipab host status --json
ipab open /ipab/apps/system-console --app system-console --singleton
```

日常 CI 在三端构建预览并回放原生菜单协议：Windows 使用 WinForms，macOS 使用
AppKit 并校验 Aqua 登录项，Linux 在 Xvfb 和私有 D-Bus 上执行 GTK3 回放与降级
测试。本地构建或自动回放不能替代隔离桌面上的实际安装和点击验收。
