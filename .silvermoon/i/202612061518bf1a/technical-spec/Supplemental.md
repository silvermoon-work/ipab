# 补充设计：接口、失败、预算与兼容

## 1. 最小宿主只读接口

AppContext 增加窄的 Explorer 读取桥接，使用有界 IPC 与可取消请求，
不增加通用任意 HTTP 代理。操作为本机来源列表、明确授权的 HEAD 验证、
准确 CID 块读取和本地存储状态查询。来源与观测使用可序列化类型；
block 默认 local-only，远端读必须带已确认来源和本次操作的明确授权。
宿主复用 accountIdentity、HubClient、hub-store 与现有 hub-cache，
不将身份文件、私钥或 Daemon token 返回 App UI。

App 内构建基于该块端口的浅 Bundle reader，避免普通 inspectBundle／readFile
隐含的上游读取或完整递归 retain。既有通用 Context API 的默认行为保持不变。
宿主随包块优先本地读取，普通 Store 与 hub-cache 分开标识；
状态查询不调用 retain／pin／confirm／GC。

## 2. 失败与并发

沿用 M1 Owner -> HubAuthority -> Hub key -> HEAD 背书验证。
登记提供 Swarm ID、已知 epoch 与 seq 的下限；显式输入首次验证后在本 Session
固定身份，下次检查不得回退或同 seq 产生另一 HEAD。
读取失败保留有效快照；身份变更需要重新选来源，旧观测作废。
未完成或取消的检查不授予切换资格；并发操作串行或校验代际，拒绝过期回写。
错误文本区分来源未知、离线、缺块、鉴权、CID 校验、预算、不支持与取消，
不把缺块显示为空目录。

## 3. 有界读取

保留现有目录上限：64 层、1000 个直接子项、单块 64 KiB、
单次目录累计 4 MiB、响应 48 KiB、请求 20 秒；不支持 HAMT 时明确失败。
Bundle entry、类型与 Artifact 读取同样有界，previous 最多 64 节点并防循环。
仅请求所浏览目录及分类所需的直接子项元数据，不完整下载无关子树。
本地闭包可用性检查也设块数／字节预算，超限显示未知及原因，不伪造完整可用。
测试同时计数远端请求和读取字节，而不只断言 UI 标签。

## 4. 兼容与能力协商

准确 State 类型仍从 `@ipab/bundle/swarm-state/contract` 取得，
不接受仅 entry.v 匹配的相似 Bundle。local 仍为单机离线来源；
真实旧 Scope URL 通过原显式检查路径访问，占位 URL 不推断 Hub。
当前 Hub /v1/info 无 capabilities，不改变其精确响应契约。
后续 FS API 可通过可选能力声明适配到同一固定根 reader；在未实现前始终使用
经 CID 验证的块层，不能静默改用最新 HEAD 或跳过用户授权。

## 工程与证据

新增逻辑使用既有严格类型、type-aware lint、单轮测试及四项 90% 覆盖率门禁，
不排除未覆盖源码。定向测试在各 package 显式 root/config 下运行；
最终执行根 check 与完整覆盖率，缺少工具或环境按失败报告。
真实端到端使用隔离 HOME、state-dir、Store 与 loopback Hub，测试只关闭自身进程，
不更改用户既有 Swarm、身份或常驻 Daemon。deployment 台账记录准确构建、
CLI／Daemon MCP 自测与 VS Code 用户验收步骤，最终只记录 submit。
