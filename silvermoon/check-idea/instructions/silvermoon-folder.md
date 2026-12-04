修复下列 Rules 指出的目录、文件类型或配置内容问题后重试原命令。首个 Idea 创建前
`i` 目录不存在是正常状态。

`.silvermoon/config.yaml` 完整示例：

```yaml
version: 2
primaryRepository: owner/repo
primaryBranch: main
# preferredLanguage: zh-CN
# checkpointAcceptance:
#   test-spec: delegated
#   implementation: delegated
```

字段说明：

- `version`（必填）：固定为 `2`。
- `primaryRepository`（必填）：GitHub `owner/repo`
  标识（不含凭据、query 或 fragment）。
- `primaryBranch`（必填）：主干分支名。
- `preferredLanguage`（可选）：规范 BCP 47 语言标签（如 `zh-CN`、`en-US`）。
- `checkpointAcceptance`（可选）：项目级基线策略，仅允许 7 个推进阶段 ID，值为
  `consensus` 或 `delegated`（项目配置不支持 `null`）；缺省 `test-spec` 与
  `implementation` 为 `delegated`，其余（含 `deployment`）为
  `consensus`。单 Idea
  可通过 `events.jsonl` 中的 `setCheckpointAcceptance` 双向覆盖或以 `null`
  清除覆盖
  回退继承此基线。

这里只处理容器与配置，不扫描、迁移、删除或修复既有 Ideas，不替 CLI 建目录或开始创建事务。
创建、并发复核及失败恢复属于 CLI 写入层职责，不是本检查点的副作用。
