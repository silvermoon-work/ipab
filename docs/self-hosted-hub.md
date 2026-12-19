# 自托管 IPAB Hub 指南（单人多设备 / Agent Team）

本指南面向**单人 2–3 台设备（或 Agent
Team）**的跨设备协作场景，介绍如何独立部署轻量无头服务端
`@ipab/hub`（`ipab-hub`），并通过 HTTPS 安全接入多台零 Kubo 的
`@ipab/cli`（`ipab`）客户端。

## 1. 组件分工与安装

IPAB 将**服务端**与**客户端**拆分为两个独立包：

- **`@ipab/hub`（命令：`ipab-hub`）**：轻量无头 HTTP
  API 服务端，部署在服务器、NAS 或常开主机上，永不挂载 Web
  UI，也不包含 MCP/esbuild/React 等客户端依赖。
- **`@ipab/cli`（命令：`ipab`）**：安装在每台协作设备上的客户端与 Owner 远程管理工具（包含
  `ipab swarm`、`ipab fs set` / `fs get`、`ipab swarm request` / `member` /
  `authority`）。

Node.js 版本要求：`>= 22.20.0`。

```sh
# 在 Hub 主机上安装独立服务端
npm install --global @ipab/hub

# 在每台协作设备（含 Owner 个人设备）上安装客户端
npm install --global @ipab/cli
```

## 2. 两步快速启动

在 Hub 主机上执行：

```sh
# 1. 初始化一个新的 Hub 数据目录（默认 ~/.ipab/hub）
ipab-hub init --name "My Team"

# 2. 启动无头 HTTP API 服务（默认监听 127.0.0.1:8787）
ipab-hub serve
```

常用参数与环境变量（优先级：**显式 CLI 参数 > 环境变量 > 默认值**）：

| CLI 参数             | 环境变量                    | 默认值                      | 说明                                         |
| -------------------- | --------------------------- | --------------------------- | -------------------------------------------- |
| `--dir DIR`          | `IPAB_HUB_DIR`              | `~/.ipab/hub`               | Hub 数据目录（`blocks/`、`hub-state.json`）  |
| `--name NAME`        | —                           | `ipab-hub`                  | Swarm 显示名称（仅 `init`）                  |
| `--listen HOST:PORT` | `IPAB_HUB_LISTEN`           | `127.0.0.1:8787`            | HTTP 监听地址（仅 `serve`）                  |
| `--trust-proxy`      | `IPAB_HUB_TRUST_PROXY`      | `false`                     | 反代后识别真实来源 IP（限流必需）            |
| `--join-code CODE`   | `IPAB_HUB_JOIN_CODE`        | 无（开放申请）              | 入群申请口令（与 `--no-join-requests` 互斥） |
| `--no-join-requests` | `IPAB_HUB_NO_JOIN_REQUESTS` | `false`                     | 关闭公开入群申请，仅允许 Owner 直接加人      |
| —                    | `IPAB_HUB_MAX_HISTORY`      | `30`                        | 保留的历史快照数量（仅 `init`）              |
| —                    | `IPAB_HUB_OWNER_KEY_FILE`   | `~/.ipab/identity/key.json` | 初始化时使用的 Owner 私钥路径（仅 `init`）   |

> **已有数据目录兼容**：此前通过旧版 `ipab hub init` 创建的目录（含
> `hub-identity.json`、`hub-state.json`、`blocks/`）无需迁移，直接
> `ipab-hub serve --dir <DIR>` 即可启动。

## 3. Owner 私钥保护最佳实践

`ipab-hub init` 仅在初始化阶段读取（或生成）Owner Ed25519 私钥，用于签发初始
`HubAuthority` 与根 `HEAD`。

- **运行期零接触**：`ipab-hub serve` 永远不会读取 Owner 私钥，只使用
  `<dir>/hub-identity.json` 里的 Hub 自身密钥。
- **冷存迁回**：如果 Hub 运行在云服务器或共享主机上，初始化完成后建议将
  `~/.ipab/identity/key.json`
  拷贝回你的个人主设备（若已存在则无需覆盖，初始化时可直接通过
  `IPAB_HUB_OWNER_KEY_FILE`
  指定已有公钥对应密钥），随后**从服务器上删除 Owner 私钥文件**。
- **远程管理**：日常审批、成员增删与 Hub 密钥轮换全部在你的个人设备上通过
  `@ipab/cli` 远程签名完成（支持 `--swarm <ALIAS>` 或直连
  `--hub-url <HUB_URL> --owner-key <OWNER_PUBKEY>`）：
  - `ipab swarm request list --hub-url https://hub.example.com --owner-key <OWNER_PUBKEY>`
  - `ipab swarm request approve <REQUEST_ID> --permissions read,write --hub-url https://hub.example.com --owner-key <OWNER_PUBKEY>`
  - `ipab swarm request reject <REQUEST_ID> --hub-url https://hub.example.com --owner-key <OWNER_PUBKEY>`
  - `ipab swarm member list|set|rm --hub-url https://hub.example.com --owner-key <OWNER_PUBKEY>`
  - `ipab swarm authority update <HUB_PUBLIC_KEY> --hub-url https://hub.example.com --owner-key <OWNER_PUBKEY>`

## 4. 三种推荐 HTTPS 接入方案

`ipab-hub serve` 默认仅监听
`127.0.0.1:8787`，建议始终通过 TLS/HTTPS 暴露给远程设备。

### 方案 A：Cloudflare Tunnel（零公网 IP，适合家用 NAS / 内网机器）

无需公网 IP 或防火墙端口映射；暴露公网域名时务必配合 `--trust-proxy` 与
`--join-code`（或 `--no-join-requests`）防止陌生人刷入群请求。

```sh
# 1. 启动 Hub（开启反代 IP 识别 + 入群口令）
ipab-hub serve \
  --listen 127.0.0.1:8787 \
  --trust-proxy \
  --join-code "my-secret-code"

# 2. 通过 cloudflared 将 https://hub.example.com 转发至本机 8787
cloudflared tunnel run --url http://127.0.0.1:8787 <TUNNEL_NAME>
```

或在 `~/.cloudflared/config.yml` 中声明 ingress：

```yaml
tunnel: <TUNNEL_ID>
credentials-file: /etc/cloudflared/<TUNNEL_ID>.json
ingress:
  - hostname: hub.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
```

### 方案 B：Tailscale Serve / Funnel（私网零端口暴露，最适合单人 2–3 台设备）

如果你的 2–3 台设备都在同一个 Tailnet 内，使用 **Tailscale Serve**
可获得自动 HTTPS 证书且完全不暴露公网端口：

```sh
# 1. 仅监听本机回环
ipab-hub serve --listen 127.0.0.1:8787

# 2. 在 Tailnet 内部暴露为 https://<machine>.<tailnet>.ts.net
tailscale serve --bg http://127.0.0.1:8787
```

如需偶尔从 Tailnet 外部访问，可改用
`tailscale funnel --bg http://127.0.0.1:8787` 并同时给 `ipab-hub serve` 加上
`--trust-proxy --join-code <CODE>`。

### 方案 C：Caddy / Nginx 反向代理（自有域名自动 TLS）

**Caddy（自动申请并续期 Let's Encrypt 证书）**：

```caddyfile
hub.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

**Nginx**：

```nginx
server {
  listen 443 ssl http2;
  server_name hub.example.com;

  ssl_certificate     /etc/letsencrypt/live/hub.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/hub.example.com/privkey.pem;

  client_max_body_size 64m;

  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

搭配 Caddy / Nginx 时，请以 `--trust-proxy` 启动
`ipab-hub serve`（必要时同时启用 `--join-code` 或 `--no-join-requests`）。

## 5. 后台保活示例（systemd）

在 Linux 服务器上可使用 `systemd` 托管 `ipab-hub serve`（收到 `SIGTERM`
时会优雅关闭监听与块存储）：

```ini
# /etc/systemd/system/ipab-hub.service
[Unit]
Description=IPAB Self-Hosted Swarm Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ipab
WorkingDirectory=/var/lib/ipab-hub
Environment=IPAB_HUB_DIR=/var/lib/ipab-hub
Environment=IPAB_HUB_LISTEN=127.0.0.1:8787
Environment=IPAB_HUB_TRUST_PROXY=1
Environment=IPAB_HUB_JOIN_CODE=change-me
ExecStart=/usr/bin/env ipab-hub serve
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

启用并启动服务：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now ipab-hub
sudo systemctl status ipab-hub
```

## 6. 客户端接入闭环

以下演示新设备（设备 B）接入自托管 Hub 并与设备 A 协作的完整流程：

```sh
# 1. 设备 B：准备本机身份并提交入群申请（如启用口令可加 --join-code）
ipab doctor --fix --yes
ipab swarm join https://hub.example.com --owner-key <OWNER_PUBKEY> --alias team --join-code "my-secret-code"

# 2. Owner 设备：查看并批准申请
ipab swarm request list --hub-url https://hub.example.com --owner-key <OWNER_PUBKEY>
ipab swarm request approve <REQUEST_ID> --permissions read,write --hub-url https://hub.example.com --owner-key <OWNER_PUBKEY>

# 3. 设备 B：完成连接并设为默认 Swarm
ipab swarm connect https://hub.example.com --owner-key <OWNER_PUBKEY> --alias team
ipab swarm use team

# 4. 跨设备读写与迭代
ipab fs set notes/hello --source ./hello.md
ipab fs get ipab://team/notes/hello
```

> 写入必须在线连接 Hub；离线时仅支持只读本机已缓存的内容。不同路径的并发发布会自动合并，同路径并发冲突会返回
> `PATH_CONFLICT`。

## 7. 未来演进：多 Hub P2P 同步与异地灾备

当前版本聚焦单主自托管 Hub（`ipab-hub init` /
`ipab-hub serve`）。后续 Post-GA 阶段将在同一命令面平行引入
`ipab-hub join <HUB_URL> --owner <OWNER_PUBLIC_KEY>`：

- 备用 `ipab-hub` 节点无需 Owner 私钥即可验证双跳信任链并拉取完整 UnixFS Merkle
  DAG 块到本地 `<dir>/blocks`（标准内容寻址 CID 块）；
- 通过 Hub 间 P2P 同步持续追平主 Hub 的 `HEAD` 与新增块；
- 故障切主时，Owner 在个人设备上使用既有
  `ipab swarm authority update <NEW_HUB_PUBLIC_KEY> --swarm team` 递增
  `authorityEpoch`
  即可无脑裂接管，客户端自动校验新授权无缝切换。
