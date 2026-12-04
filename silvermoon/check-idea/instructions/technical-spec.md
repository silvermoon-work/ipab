完成 `technical-spec/` 下的两篇文档：核心设计 `Spec.md`（回应 `research-scope`
中标记为「用户关注」的问题调研结果）与补充设计 `Supplemental.md`（回应 Agent
认为有必要调研、但不在用户关注范围内的其他补充问题调研结果）。`Spec.md`
是主入口提示，而非机器强制的模板要求。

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
  "object": "technical-spec",
  "revision": "<technical-spec-folder-tree>",
  "upstream": "<direct-predecessor-folder-tree>"
}
```

仅在获得实际授权的接受后，追加相同元组的 `accept` 事件：

```json
{
  "at": "<UTC>",
  "type": "accept",
  "object": "technical-spec",
  "revision": "<technical-spec-folder-tree>",
  "upstream": "<direct-predecessor-folder-tree>",
  "authority": "user"
}
```

示例中的 `authority`
按默认策略填写；实际执行须遵循当前阶段生效策略（Idea 覆盖 > 项目配置 > 内置默认）与真实接受来源。
