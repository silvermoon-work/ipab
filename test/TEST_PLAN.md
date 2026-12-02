# E2E Test Plan

顶层 `test/` 目录存放项目级 E2E 测试源码 workspace packages。

- **定位**：这些用例用于手工触发运行（基于 `@ipab/testlab`
  真实 Docker 容器、Kubo 与 Variables Worker），**不作为任何自动 CI 或 release
  gate**。
- **结构**：每个子目录是一个由
  [bundles/testcase-template](../bundles/testcase-template/README.md)
  渲染生成的 private workspace
  package；源码受版本管理，构建产物（`dist/`）与运行报告（`.test-work/`）不提交 Git。
- **时限边界**：各业务步骤的合理超时在用例源码（`src/testcase.ts`）中按 step 声明；Docker 启动与健康就绪时限由 Testlab 命令默认（120s）及
  `--startup-timeout` 控制，不写进用例 YAML。

## 进度总览

- [x] **基线验证**：[`shell-smoke`](./shell-smoke/README.md)
      — 单节点基础 Shell 状态保持与断言链路（已实现并实测通过）
- [ ] **第一梯队（核心组网与发布）**
  - [x] [`swarm-onboarding-publish`](./swarm-onboarding-publish/README.md) —
        19 步真实 Docker 验证及清理通过，覆盖 v7、Receipt、搜索与准确内容获取
  - [ ] [`pivot-bridge-overlap`](./pivot-bridge-overlap/README.md) —
        20 步用例与断言已实现，本地检查通过，跨网段完整实测待验收
  - [ ] [`pivot-search-incremental`](./pivot-search-incremental/README.md)
        — 用例与断言已实现，本地检查通过，更新后索引 HEAD 的实测仍受阻
- [ ] **第二梯队（权限、角色与并发）**
  - [ ] [`member-role-and-exclude`](./member-role-and-exclude/README.md)
        — 已实现，本地检查通过，串行 Docker 验收中
  - [ ] [`publish-cas-conflict`](./publish-cas-conflict/README.md)
        — 已实现，本地检查通过，串行 Docker 验收中
- [ ] **第三梯队（Daemon 与生态同步）**
  - [ ] [`daemon-sync-assets`](./daemon-sync-assets/README.md)
        — 已实现，本地检查通过，等待串行 Docker 验收
  - [ ] [`bundle-app-roundtrip`](./bundle-app-roundtrip/README.md)
        — 已实现，本地检查通过，等待串行 Docker 验收

## 用例规划

### 基线

#### 1. `shell-smoke`（已完成）

- **拓扑**：单节点 `a`，无额外数据网络。
- **验证点**：验证模板渲染、Test Case
  Bundle 构建、原生 Shell 会话状态保持、宿主断言执行与自动清理全链路。

---

### 第一梯队：核心组网与发布

#### 2. `swarm-onboarding-publish`（实测通过）

- **拓扑**：单网段 `lan: [owner, member]`。
- **验证点**：
  - `owner` 创建 v7 UnixFS 根 Swarm 并作为授权 Pivot 启动/运行 daemon。
  - `member` 生成加入 Request，通过 Testlab `copy` 步骤交由 `owner`
    审批（`swarm approve`）。
  - `member` 加入并完成同步，经由 Pivot Receipt 发布本地构建的 Content
    Bundle 到 Swarm Name。
  - 对端通过 `ipab search` / `ipab get`
    获取发布内容，断言路径、内容与 CID 一致。

#### 3. `pivot-bridge-overlap`（已实现，完整实测待验收）

- **拓扑**：重叠双网段 `lan-a: [a, pivot]`、`lan-b: [pivot, b]`（`a` 与 `b`
  网络完全隔离）。
- **验证点**：
  - `pivot` 同时位于两个隔离网段并作为授权 Pivot；`a` 与 `b`
    分别加入同一 Swarm。
  - `a` 经由 `pivot` 签发 Receipt 并持久复制发布 Content Bundle。
  - 处于隔离网段的 `b` 通过 `pivot` 获取该内容（`ipab get`），并通过远端
    `ipab search` 命中刚发布的路径与标题。

#### 4. `pivot-search-incremental`（已实现，完整实测受阻）

- **拓扑**：单网段 `lan: [pivot, member]`。
- **验证点**：
  - 连续发布多层路径、嵌套 Bundle、覆盖更新同名以及删除路径（自动裁剪空父目录）。
  - 验证 Pivot 增量 SQLite 搜索索引及远端 `ipab search` 的
    `q`、`prefix`、`kind`、`schemaCid` 与分页。
  - 验证无可用 Pivot 时显式报错，不静默回退到局部遍历。

### 第一梯队阶段性验证记录

以下为本分支用例实现阶段的结果，不等同于全部 E2E 验收通过。
报告仅保存在各用例忽略的 `.test-work/` 中，不提交含运行输出的报告。

- `swarm-onboarding-publish`：`onboarding-20261202-2341.json` 的 19 步及清理
  全部通过；9 项本地测试通过，四项覆盖率均为 100%。
- `pivot-bridge-overlap`：6 项本地测试通过，四项覆盖率均为 100%。
  最后串行 `report-20261202-2354-serialized.json` 通过 15/20 步及清理，
  已完成两端加入、发布和 Pivot 索引／pin 命令；随后修正对 Kubo
  `indirect through <HEAD CID>` 的错误拒绝，并通过真实输出的断言重放。
  原始报告仍为失败，不以重放替代完整运行；b 侧搜索／准确内容导出及最终
  隔离检查尚未执行。该轮镜像早于随后合入的 main，不作为新生产源码的实测证据。
- `pivot-search-incremental`：7 项本地测试通过，四项覆盖率均超过 90%。
  最后一次串行 `report-07.json` 完成加入与初始 HEAD 的真实远端搜索；
  发布和模板写入成功后，索引 HEAD 在 90 秒轮询内仍未更新，清理通过。
  随后源码恢复两秒 Pivot 同步周期并重新构建，未再次实跑；无 Pivot
  阶段的最终实现也尚未实测通过。删除使用现有 `templates remove`
  验证模板路径删除及空目录裁剪，不宣称覆盖尚无公共命令的任意 Name 删除。
- 并发实跑曾出现 Worker 连接拒绝及命令超时；后续 Docker 验收应串行运行，
  不把疑似资源竞争当作已确认的生产缺陷，也不通过放宽断言或静默跳过取得通过。

---

### 第二梯队：权限、角色与并发

#### 5. `member-role-and-exclude`（已实现，Docker 验收中）

- **拓扑**：单网段 `lan: [owner, writer, excluded]`。
- **验证点**：
  - 验证普通成员与授权 Pivot 的权限边界，以及无可用 Pivot 时普通发布明确失败。
  - `owner` 执行 `swarm exclude` 踢出 `excluded`
    并完成轮换后，被踢出节点无法继续发布或写入 HEAD。

#### 6. `publish-cas-conflict`（已实现，Docker 验收中）

- **拓扑**：单网段 `lan: [pivot, a, b]`。
- **验证点**：
  - 验证同名发布冲突检测与 `--expect` CAS 语义。
  - 验证新发布不依赖无关历史内容的在线可用性（历史解耦）。

---

### 第三梯队：Daemon 与生态同步

#### 7. `daemon-sync-assets`（已实现，待 Docker 验收）

- **拓扑**：单网段 `lan: [owner, member]`。
- **验证点**：
  - `owner` 发布 Template Bundle、App Bundle（含 `register set`）与 Skill。
  - 验证 `member` 侧 `ipab daemon` 周期同步到本地 Store，且
    `ipab templates render` 等后续流程可用。

#### 8. `bundle-app-roundtrip`（已实现，待 Docker 验收）

- **拓扑**：单网段 `lan: [owner, consumer]`。
- **验证点**：
  - `owner` 发布一个真实 App Bundle 及其对应类型的内容。
  - `consumer` 通过 Swarm Name 拉取并执行 `ipab exec` /
    `ipab open`（无浏览器模式），验证“发布 → 发现 → 执行”闭环。

### 后续梯队阶段性验证记录

四个 workspace 均通过真实 Template CAR 渲染，已完成构建、类型检查、
type-aware lint、格式、unit/mock 与本地完整断言测试，四项覆盖率均为 100%；
这些结果不替代 Docker 验收。第三梯队每个 workspace 的本地完整测试为 6 项。

后续实跑显式使用从合入 main 后的源码准备的独立镜像
`ipab-testlab:bundles-395ce4a6`，不改动已有 `ipab-testlab:local` 标签；
镜像 ID 为
`sha256:868b568bf565acf246eae309bbdfc44c8cfb7e06dd1099069514e392bde59e48`。
所有 Docker 场景串行执行，每个场景最多两次诊断／修正尝试，保留失败证据，
不更改生产代码、测试门槛或用静态断言重放冒充真实通过。

### 根检查记录

合入 main 后的 34 项构建、45 项类型任务、全仓 type-aware lint
均通过；本轮新增／修改测试 workspace 的定向检查通过。
完整 `pnpm check` 仍未通过：上游已有的
`bundles/silvermoon-project-check/test/handlers.test.ts`
在本机触发 5 秒超时及临时 Git 目录清理 `EBUSY`，定向重跑也可复现。
该上游文件没有本分支改动，不为本轮测试 bundle 工作增加 timeout、跳过测试或
修改无关实现；阶段提交不代表根检查或所有 Docker 验收通过。

## 手工构建与运行

从仓库根目录执行：

```powershell
# 1. 构建测试包（生成 dist/case/ 与 dist/testcase.car）
pnpm exec turbo run build --filter=@ipab/test-<name>

# 2. 手工运行（需已准备 ipab-testlab:local 镜像）
node packages\testlab\dist\bin.js run test\<name>\dist\case --trust --json
```

如宿主机 Docker 冷启动较慢，可附加 `--startup-timeout 180000`
仅放宽基础设施启动阶段时限。
