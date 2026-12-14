# TC-E22：auto-height 合法性校验、裁剪、死区防抖不震荡与 fixed 模式锁定高度

> 所属模块：MCP Apps
> SDK 嵌入式宿主桥接（控制参数投影、尺寸防震荡与局部故障隔离）
> 建议测试落点：`packages/mcp-apps-sdk/test/embedded-session-host.test.ts`

## 前置条件

1. 启用 `vi.useFakeTimers()`，创建带 `iframe` 与 `onSizeChanged` spy 的
   `createEmbeddedSessionHostBridge`。
2. 已完成 `ui/initialize` 握手进入 `ready` 态，记录
   `iframe.contentWindow.postMessage` 调用历史。

## 测试步骤

1. **`auto-height`
   策略**（`minHeight: 120, maxHeight: 1000, initialHeight: 320`，全局硬上限
   `maxAutoHeightPx: 8192`）：
   - 依次向桥接器发送非法高度通知：`height: NaN`、`height: Infinity`、`height: -50`、`height: 0`、`height: "400"`；
   - 发送 `height: 40`（低于 `minHeight`）并推进 50ms；
   - 发送 `height: 5000`（高于 `maxHeight`）并推进 50ms；
   - 在 30ms 内连续高频发送 `height: 400`、`450`、`480`，然后推进 50ms；
   - 在当前应用高度为 `480` 时发送 `height: 481.5`（差值 `1.5px < 2px`
     死区），推进 100ms；
   - 统计上述所有高度变更过程中是否向子 iframe 反向发送了
     `ui/notifications/host-context-changed`。
2. 验证硬封顶：以 `maxHeight: 20000` 与 `limits.maxAutoHeightPx: 8192` 发送
   `height: 15000`，推进 50ms。
3. **`fixed` 策略**（`height: 520`）：由子 iframe 发送
   `ui/notifications/size-changed`（`height: 900`）并推进 100ms。

## 预期结果

1. 全部非法高度值（`NaN`/`Infinity`/负值/0/非数字）均被静默忽略，iframe 高度保持初始
   `320px`，`onSizeChanged` 不被触发。
2. `height: 40` 被裁剪至 `120px`；`height: 5000` 被裁剪至 `1000px`。
3. 30ms 内连续 3 次上报经 50ms 防抖合并为单次 DOM 高度写入 `480px` 与单次
   `onSizeChanged` 回调。
4. `481.5px` 落入 `< 2px` 死区，直接忽略不改写 DOM 高度。
5. **零震荡闭环断言**：全部 `auto-height` 高度调整期间，桥接器向子 iframe 发送的
   `ui/notifications/host-context-changed` 次数严格为 `0`。
6. 硬封顶场景下最终应用高度被严格封顶在 `8192px`。
7. `fixed` 模式下，`iframe.style.height` 始终锁定在 `520px`
   不随子通知改变（仅可选上报诊断值）。
