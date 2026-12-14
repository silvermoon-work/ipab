# TC-C12：`readBundleCardPreviews` 60+ 卡片批量去重、有界并发、保序与单条故障隔离

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 3、验收标准 2（单屏数十张卡片批量零子进程提取）。
- **覆盖规格**：`technical-spec/Spec.md` 问题 4（4.1
  `readBundleCardPreviews`）；`technical-spec/Supplemental.md`
  补充问题 8（8.2 批量并发与 CID 去重）、补充问题 12。
- **目标模块**：`packages/bundle`（`readBundleCardPreviews`）。

## 前置条件与测试数据

1. 构造 **64 个**输入的批量列表 `rootCids`，混合包含：
   - 30 个带不同合法缩略图（PNG/JPEG/WebP/AVIF）的唯一 Bundle；
   - 20 个存量无 `preview` 的唯一 Bundle；
   - 10 条**重复的 canonical
     CID**（指向上述已有 Bundle，含 CIDv0/CIDv1 或重复引用）；
   - 2 条带损坏缩略图（可优雅降级）的 Bundle；
   - 2 条根块完全缺失 / 非目录块（不可恢复故障）的坏 CID。
2. 构造带异步微延迟与并发观测探针的 `resolveCid`：记录瞬时在途并发数
   `inFlight`、峰值并发 `maxInFlight` 与每个根 CID 被读取的次数
   `rootReadCount.get(cid)`。

## 操作步骤

1. 使用默认选项调用 `readBundleCardPreviews(rootCids, { resolveCid })`（默认
   `concurrency: 8`）。
2. 使用显式 `{ concurrency: 4 }` 再次调用并记录 `maxInFlight`。
3. 传入超限或非法并发选项（如
   `concurrency: 0`、`concurrency: 33`）验证参数边界保护（钳位或抛
   `OPTIONS_INVALID`，按实现契约检查上限不超过 `32`）。

## 预期结果

1. 返回数组长度精确等于输入长度 `64`，且每一项的索引顺序与输入 `rootCids`
   **100% 保序一一对应**。
2. **CID 去重生效**：10 条重复的 canonical
   CID 在单次批次中仅执行 1 次底层读取（`rootReadCount.get(cid) === 1`），且对应位置的返回结果一致。
3. **有界并发生效**：默认调用 `maxInFlight <= 8`；显式 `concurrency: 4` 时
   `maxInFlight <= 4`；并发上限绝不超过 `32`。
4. **单条故障隔离**：2 条根块缺失/非目录的坏 CID 仅在自身条目返回结构化错误（不抛出未捕获异常中断整批），其余 62 条（含 2 条带
   `degradedReason` 的降级卡片）全部正常返回。
