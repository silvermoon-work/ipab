# 补充设计：运行期一致性与交付边界

接续[核心设计](./Spec.md)，回答[调研范围](../research-scope/Spec.md) Q8、Q9。

## Q8：并发和释放

`daemon-embed-session.ts` 已有 `validateAndRegisterAttachment` 同步终检、
`reconcileLifecycleOnAttach`、宽限计时及通道关闭回调。
`daemon-session-registry.ts` 的 `spawnOpenTargetForEmbed` 预留容量并共享
`inFlightOpenByKey`；不能仅凭相同 reuseKey 推导授权。按以下顺序修改：

1. **先占用，再异步。** 以父 session 和通道世代记录 pending open。同步检查
   `已挂载 + 正在打开 < maxEmbedsPerParent` 并预占一个附件槽；取消、超时或失败
   只释放一次。授权解析后，同一 scoped 键只允许一个启动任务；等待者各持自己的
   附件槽，只有创建者调用 `reserveCapacitySlot`。预留的 CLI 父记录也计入全局，
   补齐 MCP 时不得重复计数。全局满时保留既有容量错误及释放逻辑。
2. **再确认。** 每次异步返回后检查通道世代、父 run 存活与授权、取消信号。
   挂载前对父子及 Q4 范围、配额和图作最终同步复核，不在复核与登记之间 await。
   将当前预占转换成一条边，原子更新父 `childEmbedIds`、子 `embeddedViewports`、
   订阅和生命周期。`newSession` 不覆盖已有索引。失败不提前转 managed、
   不影响已成功的等待者；只有当前任务仍拥有索引时才删除它。
3. **撤销优先。** 关闭 endpoint、CLI 断流、run finish/cancel、关闭接受后、
   kill 或终态先标记该作用域不可再登记；取消长轮询、待开请求，清掉 HTTP
   token、视图票据、SSE 和订阅。对该代附件幂等 detach；旧通道的延迟回调
   不得清掉新通道的边。会话关闭被拒绝时不得提前撤销。embed 通道关闭不终止
   仍有效的 MCP 连接；仅有预留父且 run 结束时释放记录及容量。
4. **按引用回收。** 等待者仅取消自己的等待。启动成功后若所有请求均失效，
   清理该次新建且无其他视口、客户端或等待者的临时子会话。
   正常最后一次 detach 后沿用宽限期；重挂载取消计时，定时器触发时再次检查
   当前世代、所有者、引用及 `ephemeralLifecycle`。Console 既有合法多父、
   独立客户端接管或 managed 子会话不由普通父代关。仅应回收的临时会话
   以 `embed_parent_cleanup` 关闭并向下释放；不跳过既有 dirty/关闭协商。
5. **保存与撤销竞态。** 在派发 save 前取得子 run 生命周期引用，串行处理
   同子保存及结果交接；不能在 `callTool` 与 `retain` 之间释放子 owner。
   retain 前后重验父 run 和附件，已撤销则不投递；父结束时等待在途交接清理，
   不向后继 run 转移。CAS 已写入而交接失败时，在子 run 内按附件和版本记录待交接
   结果；同附件下次 `events` 可重试交接并在成功时发布，不自动重复写入。
   暂存只在活跃附件及其在途操作内有效，最终失败必须显式返回，不将
   宽限期、history、draft 或子 owner 视为父保留。父持有的成功版本独立于此暂存。

## Q9：契约、排障与验证入口

- 协议维持 `ipab.embed/v1`、`ipab:embed/v1` 及 `open/rpc/events/detach`。
  `daemon-embed-session.ts` 和
  `packages/mcp-apps-sdk/src/embedded-session-types.ts`
  同步追加可选 `retainedBundleCid` 至附件的 events 快照，在生成响应时合成，
  不写入全局 Session 状态；SDK 不得过滤新字段。旧客户端仍读标准 `save` 结果。
  兼容旧深度配置和错误码的解析，不再在新引擎中产生基于层数的拒绝。
- `docs/open-app.md`、应用构建参考和相关 SDK README 补齐声明与宿主名单示例、
  重启生效、升级后重新授权、通道调用与卸载、同 CID 不拼接 URL、只读与保存寿命。
  Console 权限迁移表只描述宿主内部授权，不把它包装成作者可请求的权限全集。
  不修改已归档的 Idea、具体外部容器或旧 EmbeddedView 协议。
- 旧宿主可能不支持通道或不认识名称；新宿主未授权返回 `CHANNEL_FORBIDDEN`，
  不能通过改走 Console 入口重试。`EMBED_FORBIDDEN` 表示范围/归属拒绝，
  已撤销用 `EMBED_REVOKED`，无匹配 App 用 `EMBED_NO_APP_BOUND`，
  无可用视图与超额分别处理 `EMBED_NO_UI`、`EMBED_QUOTA_EXCEEDED`。
  保留内层 JSON-RPC 错误与外层通道错误区别，错误和遥测不带票据、
  未授权目标解析结果或其他活跃会话信息。

### 后续验证落点（非已通过声明）

| 证据                                                              | 主要入口                                                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 旧产物、资源碰撞、声明和默认拒绝，Console 四项签发/拒绝及同名分权 | `apps/cli/test` 的 `app-authoring`、`daemon-api`、`system-console`、`session-notes`                                              |
| 双传输、先后开通道、断流、归属、受限复用、深链和容量竞态          | `cli-daemon-branches`、`daemon-session-registry`、`daemon-embed-session` 及其 `boundaries`                                       |
| 同 CID 并发授权与未授权、两种入口、失效和缓存、真实多层 iframe    | `daemon-static-assets`、`daemon-browser-host`、`daemon-embed-http`、SDK `embedded-session-host` 与浏览器集成                     |
| 保存后取得、回收后父仍读得完整文件，错误、冲突及父释放            | 实际普通容器夹具配合 `bundles/open-note`、Open SDK 的 MCP `save`，断开后强制完成宽限回收并检查父 owner，排除历史保留造成的假阳性 |

托管验证分别经过 MCP 工具和真实 CLI 命令；另以启用 channels 的
`runs.prepare` 对接 `runPreparedApp`，验证 HTTP 开流、双向帧和关闭，
不能仅 mock 注册或只测 `sessions.open`。覆盖正负两条链路，记录错误码和
浏览器实际加载结果；最终执行根 `pnpm check`，另跑未被日常 unit/mock 门禁
包含的集成及端到端用例。执行证据属于后续交付阶段。
