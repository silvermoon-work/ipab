# IPAB System Console (`@ipab/system-console`)

Unified IPAB System Console App Bundle covering Runtime & Sessions, Swarm & Hub
Connections, Storage & Retention Attribution, and Client Write Conflict
Diagnostics.

- **Built-in CAR delivery**: packaged with `@ipab/cli` at
  `apps/cli/dist/builtins/app.system-console.car` via
  `apps/cli/src/builtin-apps.ts` and `builtins.ts`.
- **Protected built-in name**: launch offline via
  `ipab exec builtin:app.system-console` (or `ipab exec system-console`) or
  Daemon MCP
  `session_exec({ app: "builtin:app.system-console", openBrowser: false })`.
- **Dual UI**: renders native MCP Apps UI inside Daemon `ui://ipab/session-host`
  and serves an independent loopback Web UI, sharing one typed query/close core.
- **Least privilege**: host verifies the exact packaged App CID before issuing a
  scoped capability grant; Daemon Bearer tokens are never exposed to the browser
  or ordinary Apps.
