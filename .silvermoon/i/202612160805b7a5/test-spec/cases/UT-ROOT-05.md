# UT-ROOT-05：Hub 受保护根文件不可覆盖

- 目标测试文件：`apps/hub/test/server.test.ts`

## 前置条件

已通过 `initHub` 初始化并启动测试 Hub
HTTP 服务，持有合法写权限凭证与测试用有效 CID。

## 操作步骤

1. 依次通过 Hub `/v1/fs/mutate` 接口尝试写入或删除根路径
   `entry.json`、`.bundle.yaml`、`.bundle-type.yaml`。
2. 读取变更前后的 `fsRootCid` 与 `entry.json` 内容进行比对。

## 预期结果

1. 对 `entry.json`、`.bundle.yaml`、`.bundle-type.yaml`
   的所有用户写入／删除请求均被拒绝并返回明确错误状态码与错误码。
2. Hub `fsRootCid` 与 `v: 8` `entry.json` 内容保持未被篡改。
