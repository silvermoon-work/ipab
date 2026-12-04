# TC-08：`silvermoon` CLI 构建产物与 `ensureBuiltins` 两阶段幂等注入

## 范围与代码映射

- **对应 `test-scope/Spec.md`**：
  - `实现测试 > describe: silvermoon CLI、内置资产注入与文档一致性 > describe: silvermoon/cli/scripts/build.mjs 内置资产构建`
  - `实现测试 > describe: silvermoon CLI、内置资产注入与文档一致性 > describe: ensureBuiltins 两阶段幂等注入`
- **映射代码测试位置**：`silvermoon/cli/test/cli.test.ts`（`describe("builtin event schemas manifest & ensureBuiltins")`）
- **目标执行命令**：`pnpm --filter silvermoon test`

## 公共夹具与约定

- 独立临时目录作为隔离的 `TASK_CONTENT_CONFIG` /
  `--state-dir`（不污染宿主机用户主目录或默认 IPAB Store）。
- 通过 `@silvermoon-work/silvermoon-core` 获取权威 `trustedEventSchemas()`（`v1`
  与 `v2` 原始字节与 CID）。

---

## TC-08.1：生成受信任 Event Schema 文件与 `manifest.json`

- **前置条件**：
  - 已按顺序完成 `silvermoon/core`、`check-*` 与 `silvermoon/cli` 构建（运行
    `silvermoon/cli/scripts/build.mjs`）。
- **具体输入数据／夹具**：
  - 读取 `silvermoon/cli/dist/builtins/manifest.json`、
    `silvermoon/cli/dist/builtins/schema.events.v1.json`、
    `silvermoon/cli/dist/builtins/schema.events.v2.json`。
- **操作步骤**：
  1. 解析 `manifest.json`，检查 `eventSchemas` 数组与
     `currentEventSchemaLocalName`。
  2. 读取 `schema.events.v1.json` 与 `schema.events.v2.json` 原始字节，分别计算
     `computeRawCidV1(bytes)`。
  3. 与 `trustedEventSchemas()` 逐项比对字节、`version`、`cid` 与 `localName`。
- **预期结果**：
  - `manifest.json.eventSchemas`
    长度为 2，按版本升序排列：`v1`（`file: "schema.events.v1.json"`，`localName: ".silvermoon/schemas/events/v1"`）在前，`v2`（`file: "schema.events.v2.json"`，`localName: ".silvermoon/schemas/events/v2"`）在后。
  - `manifest.json.currentEventSchemaLocalName === ".silvermoon/schemas/events/current"`。
  - 两个文件的原始字节与 `core` 字节级一致，且计算得到的 raw CIDv1 严格等于
    `entry.cid` 与 `core` 导出 CID。

---

## TC-08.2：阶段 A raw block 写入与防 GC 保护

- **前置条件**：
  - 全新隔离 `stateDir`（无预先存在的 IPAB blocks）。
- **操作步骤**：
  1. 首次调用 `ensureBuiltins`（或阶段 A raw
     block 注入函数），随后二次调用验证幂等。
  2. 打开同一 `IpfsStore`，显式触发 `await store.gc()`。
  3. 在 GC 后通过 `store.read(CID.parse(v1Cid))` 与
     `store.read(CID.parse(v2Cid))` 读取内容，并核对原始字节。
- **预期结果**：
  - 首次与二次调用均成功无错误，不重复报错。
  - 即使执行 `store.gc()`（包括即使本地 Swarm 名称尚未绑定或已被删除），因
    `retainDirect("silvermoon:builtin:event-schemas", allSchemaCids)` 与
    `confirmDirectRetained` 生效，v1 与 v2 的 raw block 均未被回收，读取字节与
    `core` 原始字节完全一致。

---

## TC-08.3：阶段 B 本地 Swarm 路径绑定与 CAS 升级

- **前置条件**：
  - 全新隔离 `stateDir`，初始化本地 Swarm。
- **操作步骤**：
  1. **首次注入**：调用 `ensureBuiltins`，随后调用
     `ipab --swarm local --json fs stat` 检查
     `.silvermoon/schemas/events/v1`、`.silvermoon/schemas/events/v2`、`.silvermoon/schemas/events/current`，并读取
     `silvermoon-injected.json`。
  2. **幂等重跑**：再次调用 `ensureBuiltins`。
  3. **CAS 升级模拟**：将 `.silvermoon/schemas/events/current` 与
     `silvermoon-injected.json` 中记录的旧托管 CID 预置为 `v1Cid`（模拟旧版
     `silvermoon` 曾写入 `current -> v1`），再调用 `ensureBuiltins`。
- **预期结果**：
  - 首次注入：三条本地路径均绑定成功（`v1 -> v1Cid`、`v2 -> v2Cid`、`current -> v2Cid`），结果记为
    `injected`，`silvermoon-injected.json` 记录对应 `eventSchemas` 映射。
  - 幂等重跑：三条路径均记为 `unchanged`，不执行多余写入。
  - CAS 升级：`.silvermoon/schemas/events/current` 通过 `--expect <v1Cid>`
    原子更新为 `v2Cid`，结果记为 `updated`，`silvermoon-injected.json`
    同步刷新为 `v2Cid`。

---

## TC-08.4：用户手改本地路径冲突保护

- **前置条件**：
  - 隔离 `stateDir` 已完成一次 `ensureBuiltins`（`silvermoon-injected.json` 记录
    `current -> v2Cid`）。
  - 模拟用户手动写入另一个合法 block（如 `v1Cid` 或自定义 raw block
    `userCid`）并执行
    `ipab --swarm local fs set .silvermoon/schemas/events/current <userCid>`。
- **操作步骤**：
  1. 再次调用 `ensureBuiltins` 并捕获返回的冲突列表与警告输出。
  2. 调用
     `ipab --swarm local --json fs stat .silvermoon/schemas/events/current`。
  3. 在同一 `IpfsStore` 中直接按 `v2Cid` 读取 raw block。
- **预期结果**：
  - `ensureBuiltins` 不覆盖用户绑定的
    `.silvermoon/schemas/events/current`（`fs stat` 仍返回 `<userCid>`）。
  - 冲突路径记入 `skippedConflicts` 并输出明确 Warning。
  - 阶段 A 仍保证 `v2Cid`
    原始 block 保留在本机 Store 中且可直接按精确 CID 完整读取。
