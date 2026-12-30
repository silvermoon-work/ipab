# 受管 Host 的 Home 持久根

`@ipab/host/managed-service` 的 `connectManagedHome()` 为本机 Runtime
调用方选定并连接同一 OS 用户的受管 Host。冷启动按账户串行；已有健康 Host
直接复用。Home 不接管 Watchdog，也没有停止共享 Host 的权限。CLI、MCP 和
Tray 的默认工作台使用同一账户位置；显式独立工作台不是此 Home 入口。

```ts
import { randomUUID } from "node:crypto";
import { connectManagedHome } from "@ipab/host/managed-service";

const client = await connectManagedHome();
try {
  // 首次初始化前，先将初始化号持久保存到调用方自己的 Home。
  const initId = randomUUID();
  const binding = await client.initialize("example-home", initId);
  // 保存 binding.identity。后续只用 client.resume(已保存的身份)。
  const { headCid } = await binding.snapshot();
  // 使用 headCid 作为 commit 的 expectedHead，且仅绑定已有的 CID。
  console.log(headCid);
  await binding.release();
} finally {
  client.close();
}
```

同一 Home 已有活跃写者时返回 `HOME_BUSY`。连接断开即撤销旧权；正在运行的原子
提交仍可能完成，后继绑定在旧请求排空后才获得写权。持久归属不随重启丢失，
但租约不能恢复。丢失初始化响应时仅凭原初始化号取回身份；`HOME_INIT_UNCERTAIN`
或 `HOME_COMMIT_UNCERTAIN` 时不要创建替代根或重放提交。重新绑定后先读取当前头，
再决定是否提交。

该入口仅限同用户本机 IPC。Home 的归属和租约不属于 `main`、Gateway、MCP、
内容发布或同步的一部分，也不替换现有的 `localContent.private`。
