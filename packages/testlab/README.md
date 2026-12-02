# IPAB Testlab

Private reusable devtool (`@ipab/testlab`), not an npm deliverable or a test
DSL. Tests are ordinary Vitest programs: run commands on explicitly selected
clients and assert their actual exit codes, stdout and stderr.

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
bounded to one hour. Output is UTF-8, limited to 16 MiB per command. Keep
individual polling operations bounded; `waitFor` also bounds the overall wait.

`lab.copy(fromClient, source, toClient, destination)` transfers a regular file
(up to 8 MiB, binary-safe) between absolute paths under `/home/lab/`. It does
not mount host files or execute shell commands; destination creation is
exclusive. This supports real signed Request file handoff to an Owner.
`lab.address(client, network)` returns that client's data-network IPv4 address
for direct transport assertions. `lab.state` can be persisted and attached with
`new Testlab(state)`; ownership is rechecked before exec/copy/cleanup.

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
