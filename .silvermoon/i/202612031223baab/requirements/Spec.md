# 需求规格：基于 Testlab 的多容器 Pivot 组网韧性 E2E 测试用例（Test Case Bundle）

## 问题背景

目前针对 Pivot 协议监听自愈（Idea `2026120310435e41`）、纯 `Bootstrap`
热更新去重启（Idea `2026120310442de8`）以及非 Pivot Owner 冷启动 `replicate`
点灯与连接观测机制的自动化验证主要停留在 Vitest 单测与本机回环 `release-e2e`
层。本机回环无法真实还原多主机／跨网段 Docker 拓扑下真实 `ipab daemon` + Kubo +
Variables Worker 的协同行为。

## 预期目标

1. 在顶层 `test/` 目录下通过 `bundles/testcase-template` 新增一个标准 Test Case
   Content Bundle workspace，使用 `@ipab/testlab`
   在真实多容器 Docker 拓扑中验证 Pivot 组网韧性全链路：
   - **非 Pivot
     Owner 冷启动点灯**：`owner`（`pivot: false`，不公布可拨号地址）建域并批准多个 Pivot 后，主动
     `replicate`（含自动／手动路径）点亮至少一个 Pivot，其余 Pivot 自动互拉补齐，且
     `swarm status` 如实区分连接状态与复制就绪状态。
   - **Kubo 监听自愈**：主动通过 `p2p/close` 清除 Pivot 侧 `/x/ipab-pivot/1.0.0`
     监听或异常终止受管 Kubo 进程，验证 `ipab daemon`
     在巡检周期内自动拉起／重挂载监听且远端 RPC（`status`/`search`/`receipt`）恢复正常。
   - **纯 `Bootstrap`
     热更新免重启**：触发候选 Pivot 不可达进入 cooldown 与恢复出 cooldown，验证健康 Pivot 与普通节点的受管 Kubo
     `PID` 保持不变、既有连接与内容传输不被打断。
2. 更新 `test/TEST_PLAN.md` 记录该场景的拓扑、验证点与实测状态。
3. 保持该用例符合 `test/*` 约定：仅手工触发（不进入自动 CI / release
   gate），源码静态检查与 unit/mock 纳入根 `pnpm check`。
