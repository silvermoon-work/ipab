# IPAB Testlab

Private reusable devtool (`@ipab/testlab`), not an npm deliverable. Use ordinary
Vitest programs or trusted YAML test-case Content Bundles: execute commands on
explicitly selected clients and assert actual exit codes, stdout and stderr.

## Prepare, run, remove

Requires the repository's exact Node/pnpm and a Linux Docker Engine supporting
isolated internal bridges (Docker 28+; Docker Desktop Linux containers works).
No host networking, privileged containers, host mounts or host routing changes.

From the repository root:

```sh
pnpm install
pnpm exec turbo run build --filter=@ipab/testlab
node packages/testlab/dist/bin.js prepare
node packages/testlab/dist/bin.js up packages/testlab/examples/overlap.json --json
node packages/testlab/dist/bin.js exec a -- node -p process.version
node packages/testlab/dist/bin.js ipab a -- --json pin list
node packages/testlab/dist/bin.js down --json
```

`prepare` is explicitly online: Docker base image, Linux packages, exact pnpm,
locked dependencies, workspace CLI build, workerd, and the CLI's pinned,
checksum-verified managed Kubo. It uses the active `npm config get registry` via
an ephemeral Docker build secret, not a committed registry setting. Re-run it
after changing workspace source or when the one-year, test-only TLS certificate
expires. Ordinary builds/typechecks/tests never prepare an image. Each explicit
preparation refreshes the TLS certificate using a build nonce; the dependency
installation and managed Kubo layers remain cacheable.

`up` requires that prepared local image (`--image` selects another tag); it
never pulls/builds/downloads. Every run gets random, labelled Docker names, an
independent Worker with SQLite Durable Objects, and independent client
HOME/state/Store/Kubo repositories. No developer HOME/Store is mounted. Kubo is
installed in advance, not downloaded on first Swarm use. Runtime npm is offline;
missing optional tools fail rather than download. Clients trust the local
certificate; production `canonicalService` is unchanged. All clients use
**`https://variables.test:8787`**, including request signatures. The built
`ipab` command is also on each client's PATH for generic exec and explicit shell
scripts.

The CLI stores an exclusive receipt at `.test-work/testlab.json` (or `--state`).
It writes the run identity before allocating resources, so failed startup can be
cleaned with `down --state FILE`. Startup rolls back partial allocation and
reports cleanup failures. `down` only removes resources with both this run's
label and namespace, containers before networks; it never prunes Docker. The
receipt remains for safe repeated cleanup. Choose a new `--state` for the next
run, or remove the old receipt **after successful down**. Do not delete a
receipt while its resources still exist.

`--help`/`-h` works for every command; `help COMMAND` also works. `--json` emits
a version-1 object on stdout. Errors are version-1 error objects on stderr in
JSON mode; progress/build diagnostics also stay on stderr. `exec`/`ipab` return
the client's exit code, not a blanket success. Without JSON their stdout/stderr
remain separate, and piped UTF-8 stdin is forwarded. With JSON the result is
`{version,exitCode,stdout,stderr}`. Scripts should use JSON, not parse human
status messages. Schema changes require an explicit version change; additive
fields may be added.

## Topology is only network membership

Topology files accept JSON or YAML (duplicate mapping keys are rejected). The
typed API accepts the same data object:

```json
{
  "clients": ["a", "b", "c"],
  "networks": {
    "lan-a": { "clients": ["a", "b"] },
    "overlay": { "clients": ["b", "c"] }
  }
}
```

IDs are lowercase ASCII `[a-z][a-z0-9-]{0,31}`. There are at most 32 clients and
32 networks. A network contains 1–32 distinct, declared clients; clients may
belong to no data network. Unknown fields, duplicate clients, invalid IDs and
missing references fail before allocation. Swarm membership, identities,
authorization and Pivot roles belong **only to the test scenario**; topology
never configures them.

Each named network is an internal, isolated Docker bridge. Overlapping client
`b` has interfaces on both bridges, but **does not route or forward packets**.
Every client and the Worker explicitly have IPv4 forwarding disabled, all Linux
capabilities dropped, and no-new-privileges enabled. Docker isolated gateway
mode avoids a bridge-address path to host services. There is no default external
data-plane route.

Service access does **not** put clients on one shared service bridge. Each
client has its own internal point-to-point service bridge containing only that
client and the multihomed Worker. The Worker has no IP forwarding. Consequently,
access to the same Variables API does not provide a direct client-client
transport path. Public Variables remain a shared control plane, as in
production; do not use them to carry test payloads around the topology.

**Network membership is not NAT simulation.** This MVP proves reachability and
isolation between bridge groups, not real WAN latency, firewall behavior, NAT
mappings, hole punching, or circuit-relay content delivery. Docker's host
administrator remains trusted. Tests execute trusted code, not hostile tenants;
this is not a security sandbox.

## Typed API

```ts
import { Testlab, waitFor } from "@ipab/testlab";

const lab = await Testlab.up({
  clients: ["owner", "member"],
  networks: { lan: { clients: ["owner", "member"] } },
});
try {
  const result = await lab.exec(
    "owner",
    ["node", "-p", "process.env.EXAMPLE"],
    {
      env: { EXAMPLE: "literal ; no shell" },
      cwd: "/home/lab",
      stdin: "",
      timeout: 5000,
    },
  );
  expect(result).toEqual({
    exitCode: 0,
    stdout: "literal ; no shell\n",
    stderr: "",
  });
  const creation = await lab.ipab("owner", [
    "--json",
    "swarm",
    "create",
    "--name",
    "Example",
    "--alias",
    "work",
  ]);
  expect(creation.exitCode, creation.stderr).toBe(0);
  // Scenario code can request/approve membership and configure Pivot normally.
  await waitFor(
    async () =>
      (await lab.exec("member", ["test", "-f", "/home/lab/.ready"]))
        .exitCode === 0,
    { timeout: 5000, interval: 100 },
  );
} finally {
  await lab.down();
}
```

`lab.exec(client, argv, {stdin, env, cwd, timeout})` is the primary primitive.
It directly executes argv, never interpolates shell text. For an intentional
pipeline, trusted tests may explicitly execute `["sh","-c","..."]`. `lab.ipab`
is only shorthand for the built workspace CLI. Each exec is independent: shell
variables do not survive into later execs, and clients never implicitly share
environment variables. Nonzero child results are returned unchanged for
assertions. Docker failures, missing executables, timeouts, malformed responses
and output-budget failures throw as infrastructure failures. Timed-out command
process groups are killed. Execution failures retain partial captured results in
the Error's `cause`. Default command timeout is 30 seconds; overrides are
bounded to one hour. Docker startup and readiness steps default to 120 seconds
(`startupTimeout` / `--startup-timeout` on `up` and `run`), keeping per-step
case timeouts in YAML independent of host container startup speed. Output is
UTF-8, limited to 16 MiB per command. Keep individual polling operations
bounded; `waitFor` also bounds the overall wait.

`lab.copy(fromClient, source, toClient, destination)` transfers a regular file
(up to 8 MiB, binary-safe) between absolute paths under `/home/lab/`.
`lab.copyFromHost(hostPath, toClient, destination)` transfers a local regular
file or directory tree (each regular file up to 8 MiB, rejecting symlinks) into
a client path under `/home/lab/`. Neither mounts host files or executes shell
commands; destination file creation is exclusive. This supports real signed
Request file handoff to an Owner and seeding fixtures from a Test Case Bundle.
`lab.address(client, network)` returns that client's data-network IPv4 address
for direct transport assertions. `lab.state` can be persisted and attached with
`new Testlab(state)`; ownership is rechecked before exec/copy/cleanup.

## YAML test-case Content Bundles

For version-controlled monorepo case source, use the standard
[Test Case Workspace Template](../../bundles/testcase-template/README.md). It
renders a private `test/<name>` source package, whose explicit build creates the
directory/CAR below; the template itself is not a test case. The first rendered
project is [`test/shell-smoke`](../../test/shell-smoke). Build and ordinary
checks never prepare Docker or execute its assertion module. Explicit image
preparation includes `test/*` manifests/source in the same allowlisted workspace
context; build outputs and reports remain excluded.

The executor is a private developer tool, **not an App Bundle**. Use the
[Test Case Viewer App](../../bundles/testcase-viewer) to inspect a case's
topology, commands, intent and assertion source without granting execution
trust. `@ipab/testlab/case` exposes the shared type, interfaces and semantic
parser without loading Docker, shell sessions or assertion workers.

After image preparation, run the complete local example offline:

```sh
node packages/testlab/dist/bin.js run packages/testlab/examples/shell-case --trust --json --report .test-work/reports/example.json
```

Only **local Bundle directories** are supported, not CAR files, CIDs, URLs or
Swarm names. The directory has the ordinary `.bundle.yaml` manifest with `entry`
and `type: .bundle-type.yaml`. The exact v1 type is
[`examples/shell-case/.bundle-type.yaml`](examples/shell-case/.bundle-type.yaml);
the API exports the same `testcaseType`. Copy all four example files, edit
`testcase.yaml` and the named ESM assertion functions in `assertions.mjs`.
Manifest, type and entry use the existing Bundle parsers/schema validator, not a
second Bundle protocol. Duplicate YAML keys, unknown fields, invalid bounds,
references, duplicate IDs and paths escaping the directory (including symlinks)
are rejected before allocating containers. All named exports are checked in an
isolated worker before allocation. The module must be a confined `.mjs` file.

```yaml
version: 1
title: Native shell values
topology:
  clients: [a]
  networks: {}
assertions: assertions.mjs
steps:
  - id: remember
    client: a
    run: |
      token='plain shell variable'
      cd /home/lab
    expected: Client a remembers an unexported variable and its directory.
    assert: [succeeds]
  - id: check
    client: a
    run: printf '%s' "$token"
    expected: The exact value is printed without a trailing newline.
    assert: [exactValue]
```

```js
import assert from "node:assert/strict";
export function succeeds(actual) {
  assert.equal(actual.exitCode, 0, actual.stderr);
}
export function exactValue(actual, context) {
  succeeds(actual);
  assert.equal(actual.stdout, "plain shell variable", context.step.expected);
}
```

`runCase(directory, {trust:true, report?, image?, signal?})` returns a typed,
version-1 `CaseReport`; `run` returns exit 0 only for a passed report. Untrusted
invocations are rejected **before reading/importing the case or allocating
resources**. `--trust` is explicit authorization, not a sandbox: shell runs
inside the clients, while assertion ESM runs on the **host under your OS
account** with filesystem, environment and network access. Review imports and
code, too. Each assertion invocation gets a fresh worker, `actual` (`exitCode`,
`stdout`, `stderr`) and `{step, steps}` (where `steps` maps each completed prior
step ID to its `{exitCode, stdout, stderr}` result). Throw/reject or return
`false` to fail; other returned values pass. No assertion-module state persists
between invocations. Workers are terminated on completion, cancellation or
deadline, including infinite loops. Their stdout/stderr cannot corrupt the CLI
JSON stream. There is no AI service or natural-language interpretation in
execution.

Each client gets one actual persistent POSIX `/bin/sh` process per case, via
`docker exec -i`, without a TTY. Unexported variables, cwd, functions and shell
options survive later steps on that client, not other clients. There is no
`${steps...}` expression language, implicit variable export or environment
snapshot/reconstruction. `lab.shell(client)` exposes the same separate session
API (`run(script, {timeout,maxOutput,signal})`, `close()`); existing `lab.exec`
and `lab.ipab` remain independent. Steps run in the current shell, not a
subshell. Standard input defaults to `/dev/null`; use shell heredocs for data.
Scripts should wait for their own background work before returning. Persistent
redirection, `exit`, `exec`, `set -e` failures and container stop/restart can
destroy the session; they never cause a silent shell restart. Infrastructure
loss aborts the case. Random per-command binary delimiters preserve Unicode,
missing trailing newlines, and marker-like output independently on both streams.

Case bounds: `timeout` defaults to 30000 ms (1–3600000, per-run-step override);
`retry` on a run step accepts `{timeout: 1..3600000, interval?: 50..60000}`
(default `interval` 1000 ms) to repeat the command and assertions until all
assertions pass or the deadline expires; `maxOutput` defaults to 1048576 bytes
combined stdout/stderr (1–16777216); `assertionTimeout` defaults to 2000 ms
(1–30000, includes module import). There are at most 256 steps and 32 named
assertions per step. Existing bounded Worker startup/readiness and copy limits
still apply. Timeout, cancellation and closure kill the owned shell process
group, including command descendants. On cancellation during startup, existing
bounded startup finishes/rolls back before cleanup; no further scenario step
starts.

For Request approval or fixture seeding, an explicit `copy` step replaces
`client`/`run` using URI endpoints `{ from, to }`:

```yaml
- id: seed-fixture
  copy:
    from: bundle:///fixtures/app
    to: client://owner/home/lab/app
  expected: The fixture directory is copied from the Test Case Bundle.
  assert: [succeeds]
- id: request-handoff
  copy:
    from: client://member/home/lab/request.json
    to: client://owner/home/lab/request.json
  expected: The signed Request reaches the owner without shared environment.
  assert: [succeeds]
```

`from` accepts either `bundle:///<relpath>` (a regular file or directory inside
the Test Case Bundle, confined without symlinks escaping the bundle) or
`client://<clientId>/home/lab/<path>`. `to` must be
`client://<clientId>/home/lab/<path>` (`bundle:///` is read-only). Copy uses the
existing bounded regular-file primitive (up to 8 MiB per file). Its successful
`actual` is `{exitCode:0,stdout:"",stderr:""}`; verify content in a subsequent
run step. Topology remains only clients and network groups: configure
identities, Swarms, approval and Pivot roles explicitly in shell commands, as
the example does.

Reports retain each step's natural-language `expected`, actual command/client
(or copy operands), exit/stdout/stderr, and independent named assertion
status/error. A nonzero command exit is recorded unchanged; assertion code
decides whether it was expected. A failed assertion always fails the automatic
report, even if its prose claims success. Default execution stops after the
failed step; other assertions on that step are still evaluated. Agent/human
review conclusions belong outside the automatic result. Session crashes and
timeouts retain a best-effort partial report/output.

Cleanup runs in `finally` and only removes the run's labelled resources. Failure
reports survive cleanup; cleanup errors fail the report and retain `lab` as the
safe receipt for `new Testlab(report.lab).down()`. No keep mode. `--report FILE`
exclusively creates a local account-protected file, refuses overwrite, and never
uploads anything. Reports may contain secrets; JSON stdout also contains command
output, so protect redirected output and avoid publishing reports.
Report-writing errors are explicit failures, not silently ignored.

## Validation

```sh
pnpm --filter @ipab/testlab typecheck
pnpm --filter @ipab/testlab test-ci
# Explicit online prerequisite, then real offline Docker tests (no skip fallback):
node packages/testlab/dist/bin.js prepare
pnpm --filter @ipab/testlab test
pnpm --filter @ipab/testlab test-coverage
```

The shared Vitest config, strict TypeScript, type-aware root lint, and all four
90% global coverage gates apply unchanged. `test-ci` runs only unit/mock;
`test`/`test-coverage` include `release-e2e` and require prepared Docker.
Release validation explicitly prepares the image before full validation. Turbo
recognizes CLI/Worker workspace dependencies and all standard tasks. New
workspace script entries follow the colon-free same-name Node interface;
existing members' direct tooling scripts are not refactored.

See `test/docker.test.ts` for an actual command-by-command scenario covering
overlap, nonshared/service-only isolation, arbitrary execution, bounded
execution, real Worker provisioning, independent clients, Request transfer,
Owner approval, Pivot configuration, fresh A→B receipt replication, and a
subsequent B get/export. The Pivot already holds Kubo blocks after issuing the
receipt; this is not a claim of an uncached Kubo/Bitswap get. That content
transfer uses the shared LAN; it does not claim transitive content delivery
through an overlapping client. The scenario uses a long periodic sync interval
and bounded initial-daemon readiness to separate background refresh from the
receipt/payload assertion.
