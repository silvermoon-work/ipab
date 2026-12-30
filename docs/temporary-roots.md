# 临时根：隔离修改、预览与显式发布

临时根由本机 Host 持有，初始 HEAD 是调用者已获授权的目录或 Bundle CID。
`RootClient`、`TemporaryRoot` 和 `TemporaryRootLease` 均从
`@ipab/host-client` 导出，不需要安装或升级 App。旧 Host 不认识专用路由；
远端工作台不提供工厂。两者均不会回退到主根。

```ts
import {
  createL1WorkbenchClient,
  L1IpcClient,
  type RootClient,
} from "@ipab/host-client";

const wb = createL1WorkbenchClient(new L1IpcClient({ stateDir }));
const { cid: base } = await wb.content.inspect({
  target: { root: null, path: "/project" },
});

async function writeNote(root: RootClient, text: string) {
  const { headCid } = await root.content.snapshot();
  const { cid } = await root.uploadFile(Buffer.from(text));
  return root.content.commit({
    expectedHead: headCid,
    changes: [
      { kind: "bind", path: "/notes/current", cid, expect: { kind: "any" } },
    ],
  });
}

const draft = await wb.createTemporaryRoot({ cid: base });
try {
  await writeNote(draft.client, "草稿");
  const { headCid: candidate } = await writeNote(draft.client, "定稿");
  const preview = await draft.derive(candidate);
  try {
    await preview.client.content.list({
      target: { root: null, path: "/notes" },
      after: null,
      limit: 20,
    });
  } finally {
    await preview.release();
  }
  const index = await wb.uploadFile(Buffer.from(candidate));
  await wb.content.commit({
    expectedHead: null,
    changes: [
      {
        kind: "bind",
        path: "/project",
        cid: candidate,
        expect: { kind: "equal", cid: base },
      },
      {
        kind: "bind",
        path: "/index/project",
        cid: index.cid,
        expect: { kind: "absent" },
      },
    ],
  });
} finally {
  await draft.release();
}
```

`RootClient` 同时接受工作台主根和 `draft.client`。控制面为 `snapshot`、
`inspect`、`list`、`probe`、`commit`；数据面为文件及 CAR 的上传和下载。
`root: null` 每次捕获当前实例 HEAD；跨提交分页请固定为首次读取的 `rootCid`。
所有路径使用 `/` 开头的逻辑路径，相对于选中的根解析。显式根、探测、绑定、派生
以及省块 CAR 的外部引用都受实例 CID 权限约束；不同实例不继承彼此的授权。已知
某个 CID 并不赋予在临时根中访问它的权限。本机工厂遵循当前用户 IPC 的主内容面
权限，不区分同用户进程；不要把另持全权工作台客户端的代码当作已被沙箱隔离。
只读预览应只调用读方法，不把完整的可写客户端交给不可信代码。

通过临时根下载完整格式（未指定 Range）的 HAMT 目录 CAR 时，Host 验证目标根块，
并在当前实例内记录该块直接引用的内部子分片。可用
`downloadCar({ target: { root: shardCid, path: "/" } })`
逐层读取这些子分片；每次仅返回该子分片块的 CAR，不展开后代。
这类授权不适用于路径解析、Range 请求、其他操作或其他实例；普通目录 CAR
仍按原样流式返回。

临时提交只有实例可见，没有正式挂载路径和主根事件。变更使用结构共享，不上传
未改子树；内核可能在响应首条记录前预读后续块，Host 在解析目标根记录后取消，
不消费后续记录。消除内核预读的公开单块读取或仅根 CAR 导出由独立内核任务跟进。
正式发布只能显式提交到主根；`expectedHead: null` 让路径 CAS 在最新主树上执行，
保留无关并发更新。若必须锁定整个主根，则传明确的主 `expectedHead`。

## 本机私有空间

将示例中的 `wb.content`、`wb.uploadFile` 和 `wb.createTemporaryRoot` 分别替换为
`wb.localContent.private` 上的同名入口，即可在本机私有空间完成同样的操作。
私有临时根在同一块库中查找基线，可使用空私有树的 `snapshot().headCid`，
或先导入一个空目录 CAR。句柄不能在不同空间混用，但已知候选 CID 可能由普通
内容接口读取或探活。候选必须通过私有路径 CAS 才能成为私有树中的路径：
更新现有绑定用 `equal(A)`，首次绑定用 `absent`。私有操作不修改共享 HEAD，
也不产生共享 SSE 事件。临时句柄不得在私有与共享路由之间混用；
远端 Gateway 不提供私有临时根操作。

## 生命周期、失败与重启

默认租期 5 分钟，可在 `1_000` 到 `900_000` 毫秒间指定整数
`ttlMs`。长任务在剩余约一半时主动续期（流进行中也可并行 `renew`）。
续期保留基线、历次成功 HEAD 与上传根；失败不会延长有效期。不要在正式 CAS 返回
前释放唯一保护租约；若冲突后需要保留候选，应持租或先派生。`release()` 幂等，
释放、到期或 Host 重启后句柄不可复用。已发布内容仍从主树可达。未发布内容
在最后有限保护结束且没有其他引用后可被回收；释放不撤销已发的保护回执。
真实物理清扫由独立 `ipab-kernel` 跟进，不可把过期等同于删除或 `missing`。

非法请求返回 `protocol.invalidRequest`；授权、终态、额度和保护不足分别为
`temporaryRoot.forbidden`、`temporaryRoot.gone`、`temporaryRoot.limit`、
`temporaryRoot.protectionUnavailable`。`content.headConflict` 和
`content.pathConflict` 区分 HEAD 与路径条件，后者含首个冲突的原始索引；
`content.incomplete` 表示已获准依赖闭包缺失。明确的拒绝不推进 HEAD；
超时、断流或丢失响应时先读取快照和正式绑定，不假定已回滚。

恢复时保存 CID、目标路径和原 CAS 条件，不保存临时句柄：

```ts
const availability = await wb.content.probe({ cids: [savedCandidate] });
switch (availability.states[0]) {
  case "complete":
    if (!(Date.parse(availability.protectedUntil) > Date.now())) {
      throw new Error("候选保护窗口未知或已结束");
    }
    // 可重新派生，或在保护有效时按原条件执行主根 CAS。
    break;
  case "partial":
  case "missing":
    // 先补传或重新准备，不发布不完整候选。
    break;
  default:
    throw new Error("未知的可用性回执");
}
```

权限、传输或协议错误继续作为未知结果处理。`probe` 本身可能延长有限保护，
因此不能用反复探测来证明候选已经退出保护。
恢复私有候选时使用 `wb.localContent.private.content.probe`。
