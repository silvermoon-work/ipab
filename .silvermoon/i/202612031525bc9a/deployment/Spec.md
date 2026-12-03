# 部署交付物：新版 `@ipab/slides-app` 注册至 `shazhou-fleet` 与大 Deck 端到端自测

## 1. 基线与部署产物

- **前置实现交付物**：[implementation/Spec.md](../implementation/Spec.md)（tree
  ID `ae7ab78125b3765f2146e82d98bbda47d4b84b3b`，实现 commit
  `3cad5d5eae08159a939438ce6aae5b47ba218c68`）
- **构建产物**：
  - CAR 文件：`bundles/slides-app/dist/app.car`
  - App Bundle
    CID：`bafybeieswyh7unuz5wv2jdzgjhu22ziyvbb3qsrgeucrqlf54y6u3gwm5y`（Entry
    validation: `validated`）
  - 关联 Content Type
    CID（`slideDeckType`）：`bafyreid6jwbwmwsupftufqnuz4vikinttpqkdd63g4cq7jqudzjdxujqsq`
  - 目标 Swarm：`shazhou-fleet`（Config URL
    `https://variables.shazhou.work/v1/b1443f8bd3111d93/c8c0b697b18b4cbe`）

## 2. 发布与注册操作记录

1. 注册新版 `@ipab/slides-app` 至 `shazhou-fleet`：
   ```sh
   ipab register set bafyreid6jwbwmwsupftufqnuz4vikinttpqkdd63g4cq7jqudzjdxujqsq bundles\slides-app\dist\app.car --swarm shazhou-fleet --replace
   ```
2. 本机持久化保留新 App CID：
   ```sh
   ipab pin bafybeieswyh7unuz5wv2jdzgjhu22ziyvbb3qsrgeucrqlf54y6u3gwm5y
   ```
3. 核查注册结果（`ipab --swarm shazhou-fleet register list`）：
   - `bafyreid6jwbwmwsupftufqnuz4vikinttpqkdd63g4cq7jqudzjdxujqsq` →
     `bafybeieswyh7unuz5wv2jdzgjhu22ziyvbb3qsrgeucrqlf54y6u3gwm5y`（原旧版 CID 为
     `bafybeigjy5shpcsadqvvay3rxfe6ywvmzyz2mnlx43fek6oc6dhaalcgea`，如需回滚可通过
     `ipab register set ... --replace` 切回）。

## 3. 真实环境端到端自测证据（`ipab://shazhou-fleet/documents/silvermoon-sharing-deck`）

通过
`ipab open --refresh ipab://shazhou-fleet/documents/silvermoon-sharing-deck`
启动注册的新版
`@ipab/slides-app`（`appCid: bafybeieswyh7unuz5wv2jdzgjhu22ziyvbb3qsrgeucrqlf54y6u3gwm5y`，目标 Deck
`bundleCid: bafybeicm5hzayibj7lkymcgg4ixdycs7nvju6ijrsu5fdivmfrpzf5bvta`），完成 HTTP/RPC 与真实浏览器双维度自测：

1. **RPC 与流式传输实测数据**：
   - `getDeckRevision`：返回 `{ revision: 0 }`；
   - `getDeckState`：成功返回 `type: "result"`（无 `MethodFailed`），响应体积
     `77,661` 字节（已移除全部内联 base64、冗余 `slides[].html` 与未消费
     `templates`，可见仅 21 页中文 DOM + 样式本身即超原 64
     KiB，验证了分级响应上限的必要性）；
   - 幻灯片与章节：`21 slides` / `4 sections`，标题
     `Silvermoon：给 Agent 装个导航`；
   - 流式图片资源：全部 `12` 张 SVG 均通过 `/resources/bundle/...`
     流式直出，12/12 返回 HTTP `200`（`image/svg+xml`），资源总大小 `25,249`
     字节；
   - 流式离线导出：`GET /resources/export.html` 返回 HTTP
     `200`、`Content-Disposition: attachment; filename="silvermoon-agent.html"`、体积
     `92,781` 字节（90.6 KiB），完整内联全部 `12` 张
     `data:image/svg+xml;base64,...`。
2. **真实浏览器界面自测**：
   - 打开 Web App 页面正常渲染，无白屏报错；
   - 全部 `12` 张 SVG `<img>`
     均完成加载（`complete === true && naturalWidth > 0`）；
   - **Author View**：正常展开侧边大纲栏与底部 Speaker
     Notes 栏，点击大纲条目可跳转至第 2 页等对应幻灯片；
   - **Overview**：正常进入与退出总览视图；
   - **Export HTML**：点击按钮触发
     `connection.download("/resources/export.html")`，状态提示
     `Exporting HTML...`，同源 `GET /resources/export.html`
     校验 200 返回完整离线 HTML。

## 4. 用户亲手验收检查清单

请在你本机终端与桌面浏览器中亲手操作验证以下各项；全部确认无误后，请明确回复接受本
`deployment` 交付物，以便记录最终 `authority: "user"` 的 `accept` 事件：

1. 运行
   `ipab open --refresh ipab://shazhou-fleet/documents/silvermoon-sharing-deck`，确认浏览器正常打开全部 21 页与 12 张 SVG（无
   `MethodFailed` 白屏）；
2. 点击 **Author View**，确认大纲导航与讲稿 Notes 显示及切页同步正常；
3. 点击 **Overview (O)**，确认总览视图正常展开与跳转；
4. 点击 **Export HTML**，确认桌面浏览器正常下载
   `silvermoon-agent.html`，并且离线双击打开该 HTML 文件后 21 页与 12 张 SVG 均可正常展示。
