# 调研范围

> 本文件是 `research-scope`
> 阶段的主入口模板（非机器强制），可按需调整或在本目录增设支撑文档。默认
> `consensus`：只列出需要调研的关键问题列表（不写技术风险、不确定点或调研结论），提交后请用户逐项确认是否关注，并补充用户关注的其他问题。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [x]      | **只读静态资源的 HTTP 路由如何设计？**（包含直接基于前端 Assets Bundle CID 的 URL 路径结构、活跃 Session 声明与放行校验、入口 HTML 路径解析与相对路径子资源读取、安全边界与 Cookie/Token 方案对比，以及如何兼容现有静态 App 与消除动态 HTML）    |
| [ ]      | **主流 MCP Host（VS Code Desktop / Claude Desktop）对 `frameDomains` 本地回环（如 `http://127.0.0.1:*`）及 Daemon 动态端口缓存的实际支持情况如何？**                                                                                             |
| [ ]      | **内层 iframe 保持 `sandbox="allow-scripts allow-forms"`（不加 `allow-same-origin`）时，相对路径 `<script type="module">`、动态 `import()`、Blob Web Worker、WebAssembly 所需的 HTTP 响应头（CSP / CORS / MIME / `Referrer-Policy`）如何组合？** |
| [ ]      | **薄壳从 HTTP iframe 主路径自动降级到 `srcdoc` 兜底路径的触发条件、握手超时阈值与状态机如何设计，才能避免白屏或重复初始化？**                                                                                                                    |
| [ ]      | **CLI 浏览器伪 Host（`daemon-browser-host.ts`）与薄壳（`daemon-mcp-shell.ts`）如何复用同一套基于 CID 的只读静态资源路由，并保持各自的外层桥接（SSE `/events` vs `session_ui_wait`）与安全边界互不干扰？**                                        |
