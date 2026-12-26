# IPAB Tray 开发预览

`@ipab/tray` 是独立的可选桌面进程，不随 `@ipab/cli` 安装，也不发布到
npm。退出托盘关闭它的本机客户端，不停止 L1 Host。托盘不会因查询失败而拉起 Host；
未获得可信停止证据时显示异常，而不是未运行。

Host 查询慢或本机桥接管道暂时拥塞时，仍可打开、关闭、重新打开菜单或退出托盘，
无需等查询返回。状态按 3 秒固定节拍单飞采样；目录核验、查询和复采共用 2.5 秒
截止，超时显示异常，迟到结果不会更新状态。桥接无新鲜结果时，原生托盘按上次
有效采样的起点在约 7 秒后清除旧在线状态
及服务数，服务数显示「未知」而不是 `0`，依赖新鲜状态的操作不可用。
桥接仍连接时，后续有效采样会直接更新图标和已有菜单，无需重开。唤醒前的采样
和菜单选择不会在唤醒后重新生效；系统时钟回拨不会阻止后续采样。
若显示 `Local client disconnected; reopen IPAB Tray`，请退出并重新打开托盘；
若仍异常，可用 `ipab host status --json` 检查同一工作台。
Windows 上，退出托盘不会等待桥接写入或管道清理；即使桥接管道已经关闭，
也不影响正常退出。

在仓库使用指定 Node 和 pnpm：

```sh
pnpm exec turbo run build --filter=@ipab/tray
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
安装包。菜单中的
`Start IPAB Tray at login` 默认关闭；启用后在当前用户的 Windows Startup、
macOS LaunchAgents 或 Linux XDG autostart 目录注册预览的绝对路径与工作台，
不改变 Host 的托管设置。移动或移除预览前先取消勾选；退出托盘不清除登录项。
只有当前工作台具备可验证的用户级 Host 注册和适用状态时，托盘才启用相应的
启动、停止和重启操作。需先独立完成 `ipab host service-install`；托盘不会
注册托管或接管前台 Host。停止和重启需确认；停止只暂停本次登录，重启若停机后
无法确认重新启动，不会自动重试。

System Console 必须已安装且已授信。托盘沿用同一工作台的本机 IPC 和既有
`activityOpen`，由系统默认浏览器打开；它不会安装应用或调整授信。文件管理器只
打开当前工作台和已有、可核验的 `logs` 子目录。「Open tray diagnostics」
在线和离线均可用，打开专用的用户私有 `ipab/tray/<scope-key>/logs`；
路径基于 Windows `%LOCALAPPDATA%/IPAB Desktop`、macOS
`~/Library/Application Support` 或 Linux `$XDG_STATE_HOME`
（默认 `~/.local/state`）。诊断只保存时间、状态、匿名代次及动作结果代码，
保留两个各不超过 1 MiB 的文件，不写 Console URL 或应用输出。

无托盘环境、托盘停止或预览不可用时，可直接使用 CLI：

```sh
ipab host status --json
ipab open /ipab/apps/system-console --app system-console --singleton
```

此预览尚未完成 Windows 全链零闪窗实测或 macOS/Linux 目标平台完整回放；
日常 CI 的 macOS 托盘作业编译 AppKit 原生壳、回放菜单协议并校验 Aqua 登录项，
Linux 托盘作业在 Xvfb 和私有 D-Bus 上执行 GTK3 回放及降级测试。
不能用本地构建或无桌面测试替代交付验收。
