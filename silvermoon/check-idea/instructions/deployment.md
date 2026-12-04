完成 `deployment/Ledger.md` 及支撑材料：记录部署了哪些内容与 Agent
自测验了哪些结果。`deployment` 默认采用 `consensus`（先由 Agent 自验实际部署结
果，再由用户实际操作并通过 `accept`（`authority=user`）明确验收）；仅在用户显式
授权将本 Idea 的 `deployment` 调整为 `delegated` 后，Agent 方可在真实验证部署结
果并保留可核查证据后记录 `authority=delegate` 的 `accept` 事件。即使
`deployment`
设为 `delegated`，生产环境变更、版本发布、付费操作、破坏性操作、Git 推送／强制操
作及工具安装等运维行为仍须各自取得独立明确授权。不再另设独立的 `user-acceptance`
检查点。`Ledger.md` 是主入口提示，而非机器强制的模板要求。

追加最小化的 `submit` 事件 `{at, type, object, revision, upstream}`；`accept` 在
此基础上增加 `authority=user|delegate`，且必须匹配完全相同的元组。默认仅
`test-spec` 和 `implementation` 为 `delegated`，其余阶段均为 `consensus`。
`consensus` 只认可 `user`，`delegated` 认可 `user` 或 `delegate`，绝不推断接受。

Check 只观察事件状态、当前 `revision`、直接 `upstream`、策略、历史与同步，不判断
测试、CI、报告、完整性、受测代码、部署真实性或声明的 commit/路径绑定。按普通 Git
流程同步材料与事件并保留完整历史；文件夹或前置阶段发生变更后需重新提交，不做回滚。

将下方占位符替换为最新观察到的完整 ID 与规范 UTC 时间：

```json
{
  "at": "<UTC>",
  "type": "submit",
  "object": "deployment",
  "revision": "<deployment-folder-tree>",
  "upstream": "<direct-predecessor-folder-tree>"
}
```

仅在获得实际授权的接受后，追加相同元组的 `accept` 事件：

```json
{
  "at": "<UTC>",
  "type": "accept",
  "object": "deployment",
  "revision": "<deployment-folder-tree>",
  "upstream": "<direct-predecessor-folder-tree>",
  "authority": "user"
}
```

示例中的 `authority`
按默认策略填写；实际执行须遵循当前阶段生效策略（Idea 覆盖 > 项目配置 > 内置默认）与真实接受来源。
