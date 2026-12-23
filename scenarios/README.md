# IPAB Scenario Bundles (`scenarios/`)

`scenarios/` 存放 IPAB 的 **Tier 2 黑盒 E2E** 与 **Tier 3 Agent Evaluation**
共享场景（标准目录态 IPAB Bundle，自身零 Vitest 依赖）。

## 目录结构

```text
scenarios/
├── vitest.scenarios.config.ts   # 外层黑盒 Vitest 配置（串行、零覆盖率、独立超时）
├── scenarios.runner.test.ts     # 发现、筛选（空集/未知 ID 硬失败）与生命周期串联
├── harness/                     # 产品专用环境适配层
│   ├── env-isolation.mjs        # 独立临时根目录、白名单 env、fixtures 可写复制与 execIpab
│   ├── host-lifecycle.mjs       # 显式 L1 Host 启停与只读观察阶段临时宿主辅助函数
│   ├── process-ownership.mjs    # 追踪子进程与 detached Host/Kernel、优雅停机、兜底强杀与零残留校验
│   └── diagnostics.mjs          # 分阶段超时预算、结构化诊断与严格失败语义
└── <scenario-id>/               # 单个目录态 Scenario Bundle
    ├── .bundle.yaml             # 标准 IPAB Bundle 清单
    ├── .bundle-type.yaml        # Scenario Bundle 纯类型声明
    ├── scenario.yaml            # id、suites、mode（dual/e2e-only）、evalSeries、budgets、platforms
    ├── fixtures/                # 不可变初始资产（每次运行复制为独立可写 workDir）
    ├── run.mjs                  # Tier 2 E2E 确定性驱动（含精确过程/时序/错误码断言）
    ├── observe.mjs              # 共同只读结果观察器
    ├── invariants.mjs           # 共同业务不变量（E2E 与 Eval 共享，允许合法多路径）
    └── eval/                    # 仅 mode=dual 存在（prompt.md + rubric.yaml）
```

## 一题两用（共享观察器、分层判定）

- **Tier 2 E2E**：执行
  `prepare → run.mjs → observe.mjs → invariants.mjs → cleanup`。
  `run.mjs` 验证精确过程、时序与错误码（如 CAS 冲突、stdio 协议纯洁性）；
  `observe.mjs` + `invariants.mjs` 验证最终可观察业务结果与无非预期残留；
  `cleanup` 必执行且清理失败直接判整体失败。
- **Tier 3 Agent Eval**：在三区物理隔离下仅向 Agent 投放 `eval/prompt.md` 与可写
  `fixtures/` 副本，执行后复用同一套 `observe.mjs` + `invariants.mjs` 判定结果
  （允许合法替代路径），并结合 `eval/rubric.yaml` 产出人工评审报告。

## 运行命令

```sh
# 必须先构建 CLI
pnpm build

# 精选核心回归集（core-regression）
pnpm test-e2e-core

# 完整产品旅程集（full-journey）
pnpm test-e2e

# 按单个场景 ID 运行
node scripts/run-scenarios.mjs --scenario content-fs-cas
```
