通过 `git rev-parse --path-format=absolute --git-path hooks`
定位 Git 实际使用的 hooks 目录，再追加 `pre-commit`
文件名，避免 Git 提前解析文件符号链接；尊重 `core.hooksPath` 与 linked
worktree。
检查本身只读文件，不执行 hook，也不自动修改 Git 配置或安装 hook。
用户授权配置后，保留已有逻辑，采用下列可验证的 shell 前缀：

```sh
#!/bin/sh
# BEGIN Silvermoon check-changes
silvermoon check-changes --staged --audience agent || exit $?
# END Silvermoon check-changes
```

已有兼容的 sh hook 可在此前缀后保留原脚本正文；不能覆盖或丢弃原逻辑。
若原 hook 使用其他解释器或 hook manager，先明确集成方式，不擅自转换。
非 Windows 设备须为 hook 设置执行权限。配置后的 hook 使用设备级 silvermoon，不使用项目依赖或源码路径。失败必须向 Git 返回非零，不能使用
`|| true`、后续命令或只检查工作区来掩盖暂存候选失败。
若 hook 作为仓库文件管理，按普通授权流程提交并同步后重试原命令。
