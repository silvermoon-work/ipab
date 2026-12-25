# @ipab/cli

Command-line client and stdio MCP bridge for IPAB (InterPlanetary Artifact
Bench), a content-addressed workbench for human-agent co-creation. Node.js
`>=22.20.0` is required. **IPAB is not a sandbox:** only run Apps you trust.

## Command architecture

- **L0 `ipab-kernel`** owns the single content tree and Trust decisions. Use
  `fs` for tree paths, `bundle` to build, inspect or import Bundles, `app` for
  the registry at `/ipab/apps/<name>`, and `binding` for exact type-to-App links
  at `/ipab/bindings/<schemaCid>`.
- **L1 Host** manages the kernel, services and interactive activities. `host`
  manages the local Host; `service` manages long-running Apps; `open`, `exec`
  and `session` manage activities; `trust` reads or administers L0 Trust. `mcp`
  connects stdio clients to a running Host.
- **Workbench selection and diagnostics:** `config` and `doctor` are local.
  `gateway` manages local Gateway status and identities; `remote` manages
  aliases for optional mTLS Gateway access to a remote workbench.

```text
ipab [--state-dir PATH | --remote NAME] [--json] COMMAND [ARGS...]
```

`--state-dir` overrides `IPAB_STATE_DIR` and the default local state directory.
`--remote` selects a configured remote workbench; it cannot be combined with
`--state-dir`, never falls back to local, and does not synchronize content.
Global options can go before the command or after its subcommand, but not after
`--`. Use `--` before arguments that should go straight to an App. `fs cat` and
`mcp` do not support `--json`.

## Quick start

Start the Host in one terminal. It manages L0 and listens for local control
requests over a Unix domain socket or Windows named pipe. Client commands do not
implicitly start it.

```sh
ipab --version
ipab doctor
ipab host run
```

In another terminal, with the same state directory:

```sh
ipab host status --json
ipab fs set /notes/welcome ./README.md
ipab fs stat /notes/welcome --json
ipab fs cat /notes/welcome
```

`fs set PATH SOURCE_OR_CID` binds a local file, directory, CAR or existing CID.
To update an existing path, use `--expect OLD_CID` or explicitly opt out of that
path check with `--replace`; `--expected-head HEAD_CID` checks the tree head. A
CAS conflict exits with code `3`.

Given a trusted App's CAR at `./app.console.car`, register it and, on a local
development workbench with Trust enrolled, approve the registered App before
launching it:

```sh
ipab app set console ./app.console.car
ipab trust approve console
ipab exec console --no-browser --json
```

`exec` accepts the registered name or the App's exact CID. Registration does not
grant execution rights or special Host privileges. To open content by type,
configure a binding with `ipab binding set SCHEMA_CID APP`, then pass the
content tree path or CID to `ipab open`. See the
[Open App guide](../../docs/open-app.md) for routing and lifecycle details.

## Offline Bundle comparison

`ipab bundle diff BASE TARGET` compares old to new. Both inputs may be local
Bundle directories, `.car` files, or Bundle root CIDs in the selected
`--state-dir`. No running Host is required. Directory/CAR inputs need no store
and CID reads never fall back to another store or the network.

```sh
ipab bundle diff ./before ./after.car --json
```

Changes and no changes both exit `0`; runtime failures exit `1`, and syntax
errors exit `2`. See the
[Bundle diff reference](../../docs/reference.md#bundle-diff--离线版本对比) for
the v1 JSON schema, resource limits, and CID example.

See the [command reference](../../docs/reference.md) for command syntax, local
Trust setup, JSON output and exit codes.
