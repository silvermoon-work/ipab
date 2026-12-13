# MCP Apps Capability Probe & Benchmark Suite

零依赖、自包含的实验性 MCP App（标准 MCP
Server + 内置多宿主 CSP 仿真器），用于在 **VS Code、Claude
Desktop、Cursor 及本地浏览器**中实测 **MCP Apps（`io.modelcontextprotocol/ui` /
`text/html;profile=mcp-app`）** 的真实前端能力边界（实验 A–E）。

## 文件组成

- `server.mjs`：零第三方依赖的 Node.js >=22 ESM MCP
  Server，支持 stdio（标准 MCP）与 `--http`（Streamable HTTP
  `/mcp` + 多宿主 CSP 仿真器 `/`），并自动启动本地回环 `127.0.0.1:0`
  CORS 探针服务供实验 D 使用。
- `probe-html.mjs`：自包含 HTML5 MCP App（零外部网络依赖），内置 JSON-RPC 2.0
  `postMessage` 握手、宿主指纹与 `SecurityPolicyViolation`
  实时捕获、实验 A–E 自动化探针与 JSON 报告导出。
- `REPORT.md`：协议规范、主流宿主源码实证分析与 IPAB 前端扩展可行路线矩阵。

---

## 方式一：接入 VS Code 实测（推荐）

在工作区的 `.vscode/mcp.json`（或用户级 MCP 配置）中加入：

```json
{
  "servers": {
    "mcp-apps-probe": {
      "type": "stdio",
      "command": "node",
      "args": [
        "D:\\Code\\ipab.worktrees\\mcp-apps-research-experiments\\experiments\\mcp-apps-probe\\server.mjs"
      ]
    }
  }
}
```

配置完成后，在 VS Code Copilot Chat 中调用：

1. `open_capability_probe` — 打开 **Strict CSP**
   探针视图（`ui://probe/strict`，CSP 四域全部为空数组）
2. `open_relaxed_probe` — 打开 **Relaxed CSP**
   探针视图（`ui://probe/relaxed`，将本机回环探针源声明到 `connectDomains` /
   `resourceDomains` / `frameDomains`）

打开后页面会自动完成 `ui/initialize` 握手并依次运行实验 A–E。你可以：

- 展开 **Host Fingerprint** 面板查看真实
  `hostInfo`、`hostCapabilities`、`hostContext`、`window.origin` 以及宿主注入的
  `<meta http-equiv="Content-Security-Policy">`；
- 展开 **Captured SecurityPolicyViolation Events**
  查看每条被浏览器拦截的精确 CSP 指令与 `blockedURI`；
- 点击 **Copy JSON Report** 复制完整结构化实测数据，或点击 **Send to Model
  Context** 通过 `ui/update-model-context` 直接回传给当前对话的 Agent。

---

## 方式二：接入 Claude Desktop 实测

在 Claude Desktop 的 `claude_desktop_config.json` 中加入：

```json
{
  "mcpServers": {
    "mcp-apps-probe": {
      "command": "node",
      "args": [
        "D:\\Code\\ipab.worktrees\\mcp-apps-research-experiments\\experiments\\mcp-apps-probe\\server.mjs"
      ]
    }
  }
}
```

重启 Claude Desktop 后，让 Claude 调用 `open_capability_probe` 或
`open_relaxed_probe` 即可。

---

## 方式三：本地浏览器多宿主 CSP 仿真器（免配置即时对比）

直接启动内置仿真宿主：

```bash
node experiments/mcp-apps-probe/server.mjs --http 3947
```

在浏览器打开
`http://127.0.0.1:3947/`，顶部下拉菜单可一键切换 4 套与真实源码一致的
`sandbox` + HTTP CSP 策略并立即对比实验 A–E 的结果：

1. **IPAB Browser Host**（复刻 `apps/cli/src/daemon-browser-host.ts`）
2. **VS Code**（复刻 `microsoft/vscode` `chatMcpAppModel.ts`）
3. **MCP Apps Spec Default**（复刻 SEP-1865 `2026-01-26` 默认策略）
4. **ext-apps basic-host**（复刻 `modelcontextprotocol/ext-apps`
   `examples/basic-host/serve.ts`）

---

## 探针清单（实验 A–E）

| 编号   | 探针内容                                                       | 验证目标                                                                |
| ------ | -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **A1** | Inline `<script type="module">` + top-level `await`            | 单 HTML 内联 ESM 与 TLA 可用性                                          |
| **A2** | Shadow DOM (`attachShadow`) + 宿主 CSS 变量穿透                | 样式隔离与主题变量继承                                                  |
| **A3** | 50x Web Components (`customElements.define`) 挂载基准          | 高密度自定义内容块渲染开销                                              |
| **B1** | `resources/read` / `tools/call` → `Blob` → `import(blobUrl)`   | 动态插件脚本经 `blob:` 加载是否被 CSP 放行                              |
| **B2** | `import("data:text/javascript;base64,...")`                    | 动态脚本经 `data:` URL 加载是否被 CSP 放行                              |
| **B3** | `new Function()` / `eval` 检测                                 | 区分是否携带 `'unsafe-eval'`                                            |
| **C1** | 1 层嵌套 `<iframe sandbox="allow-scripts allow-forms" srcdoc>` | 复刻 `ui://ipab/session-host` 嵌套链路、`postMessage` 与 `event.source` |
| **C2** | 2 层嵌套 `srcdoc` iframe 双向中继 + 高度回传                   | 多层嵌套下的消息中继与自适应高度                                        |
| **C3** | 带 `allow-same-origin` 的 `srcdoc` iframe                      | 检测 VS Code `postMessageRehoist` 改写 `event.source` 的边界陷阱        |
| **D1** | 相对路径 `fetch('./probe-relative.json')`                      | 沙箱 origin 下相对路径解析行为                                          |
| **D2** | 回环 `fetch('http://127.0.0.1:<port>/ping')`                   | 实测 `connectDomains` 在 strict vs relaxed 下的真实放行/拦截            |
| **D3** | 未声明外域 `https://example.com` vs `data:image/svg+xml`       | 验证默认外链拦截与内联 `data:` 图像放行                                 |
| **D4** | 回环 ESM `import('http://127.0.0.1:<port>/module.js')`         | 实测 `resourceDomains` 对 `script-src` 的真实放行/拦截                  |
| **E1** | Blob Web Worker (`new Worker(blobUrl)`)                        | 复现 VS Code #331633（缺 `worker-src`）                                 |
| **E2** | Canvas 2D & WebGL / WebGL2 上下文                              | 图形与 GPU 渲染能力                                                     |
| **E3** | `WebAssembly.instantiate`（41 字节 `add(a,b)`）                | 复现 `ext-apps` #605（缺 `wasm-unsafe-eval`）                           |
| **E4** | `tools/call` 大载荷基准（10KB / 100KB / 512KB / 1MB）          | 宿主 JSON-RPC 传输吞吐与上限探测                                        |
