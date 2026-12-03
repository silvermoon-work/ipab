import type { CaseStep, StepRetry, TestCase } from "@ipab/testlab/case";

const poll: StepRetry = { timeout: 60_000, interval: 1_000 };

const step = (
  id: string,
  client: string,
  run: string,
  expected: string,
  assertion = "succeeds",
  options: { timeout?: number; retry?: StepRetry } = {},
): CaseStep => ({
  id,
  client,
  run,
  expected,
  assert: [assertion],
  timeout: options.timeout ?? 120_000,
  ...(options.retry ? { retry: options.retry } : {}),
});

const networkCheck = (client: "a" | "b" | "pivot") => {
  const peerLookup =
    client === "pivot"
      ? [
          "set -- $(getent ahostsv4 a) && printf '%s\\n' \"$1\" > /home/lab/peer-a.ip",
          "set -- $(getent ahostsv4 b) && printf '%s\\n' \"$1\" > /home/lab/peer-b.ip",
        ]
      : [];
  return step(
    `network-${client}`,
    client,
    [
      'export IPAB_POINTERS_API_KEY="$TESTLAB_API_KEY"',
      ...peerLookup,
      "ip -j addr",
      "printf '\\n---ROUTES---\\n'",
      "ip -j route",
      "printf '\\n---FORWARDING---\\n'",
      "cat /proc/sys/net/ipv4/ip_forward /proc/sys/net/ipv6/conf/all/forwarding",
    ].join(" &&\n"),
    `${client} has only its declared data LAN(s) plus its isolated service bridge; forwarding is disabled.`,
    "networkShape",
  );
};

const isolation = (client: "a" | "b", suffix = "") => {
  const peerFile =
    client === "a" ? "/home/lab/peer-b.ip" : "/home/lab/peer-a.ip";
  return step(
    `isolation-${client}${suffix}`,
    client,
    [
      `remote=$(cat ${peerFile}) &&`,
      "ping -c 1 -W 2 pivot &&",
      `printf '\\n---ISOLATION---\\nremote=%s\\n' "$remote" &&`,
      "if ping -c 1 -W 2 \"$remote\" 2>&1; then printf 'isolated=false\\n'; false; else printf 'isolated=true\\n'; fi",
    ].join("\n"),
    `${client} reaches the dual-LAN Pivot over ICMP but cannot reach the other client's LAN address.`,
    "isolated",
  );
};

const onboarding = (client: "a" | "b"): CaseStep[] => [
  {
    id: `copy-config-${client}`,
    copy: {
      fromClient: "pivot",
      source: "/home/lab/creation.json",
      toClient: client,
      destination: "/home/lab/creation.json",
    },
    expected: "Only the public Swarm Config URL crosses to the applicant.",
    assert: ["succeeds"],
  },
  step(
    `configure-${client}`,
    client,
    [
      "ipab config set swarm.pivot false &&",
      "ipab config set swarm.syncInterval 86400 &&",
      `CONFIG_URL=$(node -p 'JSON.parse(require("fs").readFileSync("/home/lab/creation.json","utf8")).configUrl') &&`,
      'ipab swarm set work "$CONFIG_URL"',
    ].join("\n"),
    `${client} configures itself as an ordinary member using the Pivot's public Config URL.`,
  ),
  step(
    `request-${client}`,
    client,
    [
      `ipab swarm request work --output /home/lab/request-${client}.json &&`,
      `cat /home/lab/request-${client}.json`,
    ].join("\n"),
    `${client} creates its own signed ordinary-member Request.`,
    "signedRequest",
  ),
  {
    id: `copy-request-${client}`,
    copy: {
      fromClient: client,
      source: `/home/lab/request-${client}.json`,
      toClient: "pivot",
      destination: `/home/lab/request-${client}.json`,
    },
    expected:
      "Only the signed membership Request crosses the host copy channel.",
    assert: ["succeeds"],
  },
  step(
    `approve-${client}`,
    "pivot",
    `ipab --json swarm approve /home/lab/request-${client}.json --yes`,
    `Owner verifies and authorizes ${client} as an ordinary member, not another Pivot.`,
  ),
  step(
    `get-root-${client}`,
    client,
    "ipab --json get --refresh ipab://work/ --output /home/lab/initial-root",
    `${client} fetches the initial Swarm root directory.`,
    "gotCid",
  ),
  step(
    `root-entry-${client}`,
    client,
    "cat /home/lab/initial-root/entry.json",
    `${client} reads the v7 Swarm root entry matching the Pivot's Config URL.`,
    "v7Entry",
  ),
  step(
    `join-${client}`,
    client,
    "ipab --json swarm status --refresh",
    `${client} has a live ordinary-member daemon with a reachable selected Pivot.`,
    "joined",
    { retry: poll },
  ),
];

export const testcase: TestCase = {
  version: 1,
  title: "Dual-LAN Pivot Receipt publish, remote search and isolated export",
  topology: {
    clients: ["a", "pivot", "b"],
    networks: {
      "lan-a": { clients: ["a", "pivot"] },
      "lan-b": { clients: ["pivot", "b"] },
    },
  },
  assertions: "assertions.mjs",
  steps: [
    networkCheck("a"),
    networkCheck("b"),
    networkCheck("pivot"),
    {
      id: "copy-peer-b-ip",
      copy: {
        fromClient: "pivot",
        source: "/home/lab/peer-b.ip",
        toClient: "a",
        destination: "/home/lab/peer-b.ip",
      },
      expected: "Only b's LAN IP crosses to a for the isolation check.",
      assert: ["succeeds"],
    },
    {
      id: "copy-peer-a-ip",
      copy: {
        fromClient: "pivot",
        source: "/home/lab/peer-a.ip",
        toClient: "b",
        destination: "/home/lab/peer-a.ip",
      },
      expected: "Only a's LAN IP crosses to b for the isolation check.",
      assert: ["succeeds"],
    },
    isolation("a"),
    isolation("b"),
    step(
      "create-swarm",
      "pivot",
      [
        "ipab config set swarm.pivot true &&",
        "ipab config set swarm.syncInterval 2 &&",
        'ipab --json swarm create --name "Dual LAN bridge" --alias work > /home/lab/creation.json &&',
        "cat /home/lab/creation.json",
      ].join("\n"),
      "Owner creates a v7 UnixFS Swarm with Pivot mode enabled.",
      "swarmCreated",
    ),
    step(
      "get-root-pivot",
      "pivot",
      "ipab --json get --refresh ipab://work/ --output /home/lab/initial-root",
      "Pivot fetches the initial Swarm root directory.",
      "gotCid",
    ),
    step(
      "root-entry-pivot",
      "pivot",
      "cat /home/lab/initial-root/entry.json",
      "Initial Swarm root entry is v7 and matches the created Config URL.",
      "v7Entry",
    ),
    step(
      "pivot-ready",
      "pivot",
      "ipab --json swarm status --refresh",
      "Owner runs the sole authorized Pivot Receipt service on both LANs.",
      "pivotReady",
      { retry: poll },
    ),
    ...onboarding("a"),
    ...onboarding("b"),
    step(
      "write-bundle-a",
      "a",
      [
        "mkdir -p /home/lab/content &&",
        `printf '{"message":"Across isolated LANs — 经 Pivot","configUrl":"%s"}\\n' "$CONFIG_URL" > /home/lab/content/entry.json &&`,
        "printf 'title: Overlap bridge evidence\\ndescription: Receipt-persisted content from a\\nentry: entry.json\\ntype: .bundle-type.yaml\\n' > /home/lab/content/.bundle.yaml",
      ].join("\n"),
      "a writes the typed JSON Content Bundle entry and manifest.",
    ),
    step(
      "write-bundle-type-a",
      "a",
      [
        "printf '%s\\n' \\",
        "  'contentType: application/json' \\",
        "  'schema: { type: object, required: [message, configUrl], properties: { message: { type: string }, configUrl: { type: string } }, additionalProperties: false }' \\",
        "  > /home/lab/content/.bundle-type.yaml",
      ].join("\n"),
      "a writes the Bundle type schema.",
    ),
    step(
      "build-a",
      "a",
      "ipab --json bundle build /home/lab/content --output /home/lab/content.car",
      "a builds the Content Bundle CAR and records its deterministic CID.",
      "gotCid",
    ),
    step(
      "publish-a",
      "a",
      "ipab --json publish notes/overlap /home/lab/content --snapshot",
      "a publishes the built Bundle directly at notes/overlap via Receipt-backed CAS.",
      "published",
    ),
    step(
      "status-after-publish-a",
      "a",
      "ipab --json swarm status --refresh",
      "Swarm HEAD writer is the sole Pivot Owner, not ordinary member a.",
      "receiptPublished",
    ),
    step(
      "pivot-status-after",
      "pivot",
      "ipab --json swarm status --refresh",
      "Pivot observes the committed HEAD authored by itself as sole Pivot Owner.",
      "pivotStatusAfter",
    ),
    step(
      "pivot-search",
      "pivot",
      'ipab --json search "Overlap bridge evidence" --prefix notes/overlap --kind bundle --refresh',
      "Pivot indexes the committed HEAD and finds the published Bundle.",
      "searched",
      { retry: poll },
    ),
    step(
      "pivot-get-local",
      "pivot",
      "ipab --json get --no-refresh ipab://work/notes/overlap --output /home/lab/pivot-verified",
      "Pivot retains the published Bundle in its local store.",
      "matchesBuiltCid",
    ),
    step(
      "status-b-after",
      "b",
      "ipab --json swarm status --refresh",
      "Non-Pivot b observes the committed HEAD with its selected Pivot.",
      "memberStatusAfter",
    ),
    step(
      "remote-search-b",
      "b",
      'ipab --json search "Overlap bridge evidence" --prefix notes/overlap --kind bundle --refresh',
      "Non-Pivot b remotely searches the Pivot's current v7 index and finds the exact path and Bundle title.",
      "searched",
      { retry: poll },
    ),
    step(
      "get-b",
      "b",
      [
        "test ! -e /home/lab/received &&",
        "ipab --json get --refresh ipab://work/notes/overlap --output /home/lab/received",
      ].join("\n"),
      "b gets/exports the exact published CID through Pivot availability.",
      "matchesBuiltCid",
    ),
    step(
      "rebuild-b",
      "b",
      "ipab --json bundle build /home/lab/received --output /home/lab/received.car --no-import",
      "Rebuilding b's exported Bundle yields the exact same CID as a's build, proving byte-for-byte integrity across isolated LANs.",
      "rebuiltMatchesBuiltCid",
    ),
    isolation("a", "-after"),
    isolation("b", "-after"),
  ],
};
