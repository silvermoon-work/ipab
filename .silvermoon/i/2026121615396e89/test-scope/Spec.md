# 测试范围：单父会话并发嵌入上限

> Idea：`2026121615396e89`；alias：`configurable-embed-limit`。

## 实现测试（自动化）

- **配置解析与优先级（`config.ts`）**
  - **默认值与合法值解析**
    - `embed.maxPerParent 默认值与合法输入`：验证默认值为
      `4`，支持正整数、`0`、`"unlimited"`（归一化为 `0`）与
      `"default"`（归一化为 `4`）。
    - `IPAB_EMBED_MAX_PER_PARENT 优先级`：验证 `env > user > default`
      优先级及环境变量解析行为。
  - **非法输入拒绝**
    - `拒绝非法配置值`：验证负数、小数、前导零、空字符串、含空白字符串、未知文本、非安全整数、`null`
      与布尔值均被 `parseValue` / `effectiveConfig` 拒绝。
- **嵌入配额引擎（`daemon-embed-session.ts`）**
  - **静态配置与校验**
    - `resolveEmbedLimitsConfig 支持 0 并拒绝非法值`：验证
      `maxEmbedsPerParent: 0` 合法且返回 `0`，负数/小数/`NaN` 仍抛出
      `VALIDATION_ERROR`。
  - **并发挂载与配额边界**
    - `有限自定义上限 N 与诊断`：验证配置为自定义正整数 `N` 时最多并发挂载 `N`
      个，第 `N + 1` 个返回 `EMBED_QUOTA_EXCEEDED` 且错误信息携带实际 `N`。
    - `关闭上限（0）允许超过默认值挂载并正常清理`：验证 `maxEmbedsPerParent: 0`
      时可并发挂载 `>= 5` 个子会话不触发 `EMBED_QUOTA_EXCEEDED`，且 `detach`
      与父会话关闭级联清理正常生效，防环/防自嵌入仍生效。
- **Daemon 动态配置免重启闭环（`daemon-api.ts` / `SessionRegistry`）**
  - **免重启热更新与调低行为**
    - `HTTP PUT/DELETE /v1/host/config/embed.maxPerParent 免重启实时生效`：验证运行中 Daemon 通过宿主配置接口调高、设为
      `0`/`unlimited`、调低与 `reset` 后无需重启即刻对后续 `open`
      生效；调低上限时不强制驱逐已挂载子会话但阻断新挂载。

## 部署测试（端到端／手工）

- **本机构建 CLI 与 Daemon 实测**
  - **配置读写与无重启生效验证**
    - `CLI config get/set/reset 与运行中 Daemon 实测`：验证
      `ipab config get/set/reset embed.maxPerParent`（含
      `unlimited`、`0`、自定义正整数与非法输入拒绝）在隔离 `--state-dir`
      的真实 Daemon 上免重启生效。
