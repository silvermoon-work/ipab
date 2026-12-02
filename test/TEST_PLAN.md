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
  - [ ] [`swarm-onboarding-publish`](./swarm-onboarding-publish/README.md)
        — 已生成骨架，待补充用例步骤、断言与实测
  - [ ] [`pivot-bridge-overlap`](./pivot-bridge-overlap/README.md)
        — 已生成骨架，待补充用例步骤、断言与实测
  - [ ] `pivot-search-incremental` — 待创建
- [ ] **第二梯队（权限、角色与并发）**
  - [ ] `member-role-and-exclude` — 待创建
  - [ ] `publish-cas-conflict` — 待创建
- [ ] **第三梯队（Daemon 与生态同步）**
  - [ ] `daemon-sync-assets` — 待创建
  - [ ] `bundle-app-roundtrip` — 待创建

## 用例规划

### 基线

#### 1. `shell-smoke`（已完成）

- **拓扑**：单节点 `a`，无额外数据网络。
- **验证点**：验证模板渲染、Test Case
  Bundle 构建、原生 Shell 会话状态保持、宿主断言执行与自动清理全链路。

---

### 第一梯队：核心组网与发布

#### 2. `swarm-onboarding-publish`（骨架就绪）

- **拓扑**：单网段 `lan: [owner, member]`。
- **验证点**：
  - `owner` 创建 v7 UnixFS 根 Swarm 并作为授权 Pivot 启动/运行 daemon。
  - `member` 生成加入 Request，通过 Testlab `copy` 步骤交由 `owner`
    审批（`swarm approve`）。
  - `member` 加入并完成同步，经由 Pivot Receipt 发布本地构建的 Content
    Bundle 到 Swarm Name。
  - 对端通过 `ipab search` / `ipab get`
    获取发布内容，断言路径、内容与 CID 一致。

#### 3. `pivot-bridge-overlap`（骨架就绪）

- **拓扑**：重叠双网段 `lan-a: [a, pivot]`、`lan-b: [pivot, b]`（`a` 与 `b`
  网络完全隔离）。
- **验证点**：
  - `pivot` 同时位于两个隔离网段并作为授权 Pivot；`a` 与 `b`
    分别加入同一 Swarm。
  - `a` 经由 `pivot` 签发 Receipt 并持久复制发布 Content Bundle。
  - 处于隔离网段的 `b` 通过 `pivot` 获取该内容（`ipab get`），并通过远端
    `ipab search` 命中刚发布的路径与标题。

#### 4. `pivot-search-incremental`（待创建）

- **拓扑**：单网段 `lan: [pivot, member]`。
- **验证点**：
  - 连续发布多层路径、嵌套 Bundle、覆盖更新同名以及删除路径（自动裁剪空父目录）。
  - 验证 Pivot 增量 SQLite 搜索索引及远端 `ipab search` 的
    `q`、`prefix`、`kind`、`schemaCid` 与分页。
  - 验证无可用 Pivot 时显式报错，不静默回退到局部遍历。

---

### 第二梯队：权限、角色与并发

#### 5. `member-role-and-exclude`（待创建）

- **拓扑**：单网段 `lan: [owner, writer, excluded]`。
- **验证点**：
  - 验证普通成员与授权 Pivot 的权限边界，以及无可用 Pivot 时普通发布明确失败。
  - `owner` 执行 `swarm exclude` 踢出 `excluded`
    并完成轮换后，被踢出节点无法继续发布或写入 HEAD。

#### 6. `publish-cas-conflict`（待创建）

- **拓扑**：单网段 `lan: [pivot, a, b]`。
- **验证点**：
  - 验证同名发布冲突检测与 `--expect` CAS 语义。
  - 验证新发布不依赖无关历史内容的在线可用性（历史解耦）。

---

### 第三梯队：Daemon 与生态同步

#### 7. `daemon-sync-assets`（待创建）

- **拓扑**：单网段 `lan: [owner, member]`。
- **验证点**：
  - `owner` 发布 Template Bundle、App Bundle（含 `register set`）与 Skill。
  - 验证 `member` 侧 `ipab daemon` 周期同步到本地 Store，且
    `ipab templates render` 等后续流程可用。

#### 8. `bundle-app-roundtrip`（待创建）

- **拓扑**：单网段 `lan: [owner, consumer]`。
- **验证点**：
  - `owner` 发布一个真实 App Bundle 及其对应类型的内容。
  - `consumer` 通过 Swarm Name 拉取并执行 `ipab exec` /
    `ipab open`（无浏览器模式），验证“发布 → 发现 → 执行”闭环。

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
