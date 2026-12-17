# `@ipab/hub` (`ipab-hub`)

Standalone self-hosted IPAB Swarm Hub server and headless CLI.

For full deployment instructions (HTTPS via Cloudflare Tunnel / Tailscale Serve
/ Caddy / Nginx, Owner key separation, `systemd` service setup, and client
onboarding), see
[Self-Hosted Hub Guide](https://github.com/silvermoon-work/ipab/blob/main/docs/self-hosted-hub.md).

## Usage

```sh
# 1. Initialize a new Hub directory (defaults to ~/.ipab/hub)
ipab-hub init --name "My Team"

# 2. Start the headless HTTP API server (defaults to 127.0.0.1:8787)
ipab-hub serve
```

## Commands

- `ipab-hub init [--dir DIR] [--name NAME] [--json]`
- `ipab-hub serve [--dir DIR] [--listen HOST:PORT] [--trust-proxy] [--join-code CODE | --no-join-requests] [--json]`
- Global flags: `-h`/`--help`, `-v`/`--version`, `--json`

> Owner remote administration (`ipab swarm member`, `ipab swarm request`,
> `ipab swarm authority`) lives in `@ipab/cli` (`ipab`), so Owner private keys
> never need to stay on the Hub host after `init`.

## Environment Variables

Precedence: explicit CLI flags > environment variables > defaults.

| Variable                    | Scope   | Default                          | Description                                              |
| --------------------------- | ------- | -------------------------------- | -------------------------------------------------------- |
| `IPAB_HUB_DIR`              | both    | `<HOME>/.ipab/hub`               | Hub data directory                                       |
| `IPAB_HUB_LISTEN`           | `serve` | `127.0.0.1:8787`                 | HTTP listen address (`host:port`)                        |
| `IPAB_HUB_TRUST_PROXY`      | `serve` | `false`                          | Trust reverse-proxy client IP headers (`1`/`true`/`yes`) |
| `IPAB_HUB_JOIN_CODE`        | `serve` | unset                            | Require a join code on join requests                     |
| `IPAB_HUB_NO_JOIN_REQUESTS` | `serve` | `false`                          | Disable join requests (`1`/`true`/`yes`)                 |
| `IPAB_HUB_MAX_HISTORY`      | `init`  | `30`                             | Retained snapshot history count                          |
| `IPAB_HUB_OWNER_KEY_FILE`   | `init`  | `<HOME>/.ipab/identity/key.json` | Owner Ed25519 key file (never read by `serve`)           |
