import path from "node:path";
import { CID } from "multiformats/cid";
import { HostError, type Authority } from "@ipab/host-client";
import type { WorkbenchClient } from "../workbench-client.js";
import { appInspect } from "../kernel-content.js";
import {
  DECISION_JWS_TYP,
  ROSTER_JWS_TYP,
  formatNextHostRunCommand,
  formatU64,
  parseDecisionPayload,
  parseRosterPayload,
  parseU64,
  signEd25519Jws,
  verifyEd25519Jws,
  type Ed25519PublicJwk,
  type RosterPayload,
} from "./local-trust-crypto.js";
import {
  initLocalTrustStore,
  readCounterHighWaterMark,
  readLocalTrustHotPrivate,
  readLocalTrustPublicRoot,
  readLocalTrustRootPrivate,
  withLocalTrustLock,
  writeCounterHighWaterMark,
  type LocalTrustStoreDeps,
} from "./local-trust-store.js";

const TRUST_LIST_PAGE_LIMIT = 16;

export interface TrustInitOutput {
  readonly trustRoot: string;
  readonly rootKeyId: string;
  readonly hotKeyId: string;
  readonly nextCommand: string;
}

export interface TrustEnrollOutput {
  readonly deviceId: string;
  readonly generation: string;
  readonly epoch: string;
  readonly changed: boolean;
}

export interface TrustDecisionOutput {
  readonly appCid: string;
  readonly action: "approve" | "revoke";
  readonly counter: string;
  readonly epoch: string;
  readonly barrier: string;
  readonly trusted: boolean;
}

async function resolveAppCid(
  client: WorkbenchClient,
  appRef: string,
): Promise<string> {
  const trimmed = appRef.trim();
  if (!trimmed) {
    throw new HostError(
      "App CID or name must not be empty.",
      2,
      "INVALID_ARGUMENT",
      "arguments",
    );
  }
  if (trimmed === appRef) {
    try {
      return CID.parse(trimmed).toV1().toString();
    } catch {
      // Not a CID; resolve once as an App name under /ipab/apps.
    }
  }
  const detail = await appInspect(client, appRef);
  return CID.parse(detail.cid).toV1().toString();
}

async function fetchVerifiedHostAndAuthority(
  client: WorkbenchClient,
  expectedRootKeyId: string,
  stateDir: string,
  trustRootPath: string,
  deps: LocalTrustStoreDeps,
): Promise<{ readonly deviceId: string; readonly authority: Authority }> {
  const status = await client.hostStatus();
  if (status.trustUnavailable) {
    const absStateDir = path.resolve(stateDir);
    const nextCommand = formatNextHostRunCommand(
      absStateDir,
      trustRootPath,
      deps.platform,
    );
    throw new HostError(
      `Host is running without L0 Trust enabled (trust.unavailable). Restart the host with trust enabled using the same --state-dir: ${nextCommand}`,
      1,
      "TRUST_UNAVAILABLE",
      "state",
      {
        stateDir: absStateDir,
        trustRoot: trustRootPath,
        nextCommand,
      },
    );
  }
  if (typeof status.deviceId !== "string" || !status.deviceId.trim()) {
    throw new HostError(
      "Host status did not return a valid deviceId.",
      1,
      "LOCAL_TRUST_INVALID_HOST",
      "state",
    );
  }
  const authority = await client.trustInspect();
  if (authority.root !== expectedRootKeyId) {
    throw new HostError(
      `Host trust authority root (${authority.root}) does not match local trust root (${expectedRootKeyId}). Refusing to proceed without resetting authority.`,
      1,
      "LOCAL_TRUST_ROOT_MISMATCH",
      "state",
      {
        hostRoot: authority.root,
        localRoot: expectedRootKeyId,
      },
    );
  }
  return { deviceId: status.deviceId, authority };
}

function verifyInstalledRoster(
  authority: Authority,
  rootKeyId: string,
  rootPublicJwk: Ed25519PublicJwk,
): RosterPayload {
  if (authority.roster === null) {
    throw new HostError(
      'No trust roster is installed yet. Run "ipab trust enroll" first.',
      1,
      "LOCAL_TRUST_NOT_ENROLLED",
      "state",
    );
  }
  const verified = verifyEd25519Jws(
    authority.roster,
    ROSTER_JWS_TYP,
    rootKeyId,
    rootPublicJwk,
    "installed roster",
  );
  const roster = parseRosterPayload(verified.payload);
  if (
    roster.root !== rootKeyId ||
    roster.generation !== authority.generation ||
    roster.epoch !== authority.epoch
  ) {
    throw new HostError(
      "Installed trust roster metadata does not match host authority.",
      1,
      "LOCAL_TRUST_INVALID_ROSTER",
      "state",
    );
  }
  return roster;
}

function isMatchingSingleDeviceRoster(
  roster: RosterPayload,
  deviceId: string,
  hotPublicJwk: Ed25519PublicJwk,
): boolean {
  return (
    roster.members.length === 1 &&
    roster.members[0]!.deviceId === deviceId &&
    roster.members[0]!.key.x === hotPublicJwk.x
  );
}

async function scanObservedMaxCounter(
  client: WorkbenchClient,
  params: {
    readonly appCid: string;
    readonly rootKeyId: string;
    readonly epoch: string;
    readonly hotKeyId: string;
    readonly hotPublicJwk: Ed25519PublicJwk;
  },
): Promise<bigint> {
  let maxCounter = 0n;
  let after: string | null = null;
  let expectedRevision: string | undefined;
  const seenCursors = new Set<string>();

  for (;;) {
    const page = await client.trustList({
      appCid: params.appCid,
      deviceId: null,
      after,
      limit: TRUST_LIST_PAGE_LIMIT,
    });
    if (page.epoch !== params.epoch) {
      throw new HostError(
        "Trust authority epoch changed while enumerating decisions. Retry the command.",
        1,
        "LOCAL_TRUST_CONFLICT",
        "state",
      );
    }
    if (expectedRevision === undefined) {
      expectedRevision = page.revision;
    } else if (page.revision !== expectedRevision) {
      throw new HostError(
        "Trust evidence revision changed while enumerating decisions. Retry the command.",
        1,
        "LOCAL_TRUST_CONFLICT",
        "state",
      );
    }

    for (const record of page.records) {
      let verified;
      try {
        verified = verifyEd25519Jws(
          record,
          DECISION_JWS_TYP,
          params.hotKeyId,
          params.hotPublicJwk,
          "decision evidence",
        );
      } catch {
        continue;
      }
      let payload;
      try {
        payload = parseDecisionPayload(verified.payload);
      } catch {
        continue;
      }
      if (
        payload.root !== params.rootKeyId ||
        payload.epoch !== params.epoch ||
        payload.appCid !== params.appCid ||
        payload.deviceId !== null
      ) {
        continue;
      }
      const counter = parseU64(payload.counter, "decision counter");
      if (counter > maxCounter) {
        maxCounter = counter;
      }
    }

    if (page.next === null) {
      break;
    }
    if (seenCursors.has(page.next)) {
      throw new HostError(
        "Trust evidence pagination cursor did not advance.",
        1,
        "LOCAL_TRUST_PAGINATION_ERROR",
        "state",
      );
    }
    seenCursors.add(page.next);
    after = page.next;
  }

  return maxCounter;
}

export async function runTrustInit(
  stateDir: string,
  deps: LocalTrustStoreDeps = {},
): Promise<TrustInitOutput> {
  const initialized = await initLocalTrustStore(stateDir, deps);
  const absStateDir = path.resolve(stateDir);
  return {
    trustRoot: initialized.trustRoot,
    rootKeyId: initialized.rootKeyId,
    hotKeyId: initialized.hotKeyId,
    nextCommand: formatNextHostRunCommand(
      absStateDir,
      initialized.trustRoot,
      deps.platform,
    ),
  };
}

export async function runTrustEnroll(
  stateDir: string,
  client: WorkbenchClient,
  deps: LocalTrustStoreDeps = {},
): Promise<TrustEnrollOutput> {
  const localRoot = await readLocalTrustPublicRoot(stateDir, deps);
  const localHot = await readLocalTrustHotPrivate(stateDir, deps);
  const { deviceId, authority } = await fetchVerifiedHostAndAuthority(
    client,
    localRoot.rootKeyId,
    stateDir,
    localRoot.trustRootPath,
    deps,
  );

  if (authority.roster !== null) {
    const roster = verifyInstalledRoster(
      authority,
      localRoot.rootKeyId,
      localRoot.rootPublicJwk,
    );
    if (isMatchingSingleDeviceRoster(roster, deviceId, localHot.publicJwk)) {
      return {
        deviceId,
        generation: authority.generation,
        epoch: authority.epoch,
        changed: false,
      };
    }
    throw new HostError(
      'An existing roster with different device or member configuration is already installed. Run "ipab trust inspect" to review it or use "ipab trust install" for manual rotation.',
      1,
      "LOCAL_TRUST_ROSTER_CONFLICT",
      "state",
    );
  }

  const localRootPrivate = await readLocalTrustRootPrivate(
    stateDir,
    localRoot,
    deps,
  );
  const nextGeneration = formatU64(
    parseU64(authority.generation, "authority generation") + 1n,
    "roster generation",
  );
  const nextEpoch = formatU64(
    parseU64(authority.epoch, "authority epoch") + 1n,
    "roster epoch",
  );

  const rosterJws = signEd25519Jws(
    ROSTER_JWS_TYP,
    localRootPrivate.keyId,
    localRootPrivate.privateJwk,
    {
      root: localRootPrivate.keyId,
      generation: nextGeneration,
      epoch: nextEpoch,
      members: [
        {
          deviceId,
          key: localHot.publicJwk,
        },
      ],
    },
  );

  const installed = await client.trustInstall({ roster: rosterJws });
  return {
    deviceId,
    generation: installed.generation,
    epoch: installed.epoch,
    changed: true,
  };
}

export async function runTrustDecision(
  action: "approve" | "revoke",
  appRef: string,
  stateDir: string,
  client: WorkbenchClient,
  deps: LocalTrustStoreDeps = {},
): Promise<TrustDecisionOutput> {
  const localRoot = await readLocalTrustPublicRoot(stateDir, deps);
  const localHot = await readLocalTrustHotPrivate(stateDir, deps);
  const appCid = await resolveAppCid(client, appRef);

  return await withLocalTrustLock(
    stateDir,
    async () => {
      const { deviceId, authority } = await fetchVerifiedHostAndAuthority(
        client,
        localRoot.rootKeyId,
        stateDir,
        localRoot.trustRootPath,
        deps,
      );
      const roster = verifyInstalledRoster(
        authority,
        localRoot.rootKeyId,
        localRoot.rootPublicJwk,
      );
      if (!isMatchingSingleDeviceRoster(roster, deviceId, localHot.publicJwk)) {
        throw new HostError(
          'Installed trust roster does not match this local device and hot key. Run "ipab trust inspect" to review it or use "ipab trust apply" manually.',
          1,
          "LOCAL_TRUST_ROSTER_CONFLICT",
          "state",
        );
      }

      const observedMax = await scanObservedMaxCounter(client, {
        appCid,
        rootKeyId: localRoot.rootKeyId,
        epoch: authority.epoch,
        hotKeyId: localHot.keyId,
        hotPublicJwk: localHot.publicJwk,
      });
      const persistedMax = await readCounterHighWaterMark(
        stateDir,
        localRoot.rootKeyId,
        localHot.keyId,
        deps,
      );
      const baseMax = observedMax > persistedMax ? observedMax : persistedMax;
      const nextCounter = baseMax + 1n;
      const counterStr = formatU64(nextCounter, "decision counter");

      const preVerdict = await client.trustEvaluate({ appCid });
      if (preVerdict.epoch !== authority.epoch) {
        throw new HostError(
          "Trust authority epoch changed before signing decision. Retry the command.",
          1,
          "LOCAL_TRUST_CONFLICT",
          "state",
        );
      }

      // Persist high-water mark BEFORE submitting so retries never reuse counters.
      await writeCounterHighWaterMark(
        stateDir,
        localRoot.rootKeyId,
        localHot.keyId,
        nextCounter,
        deps,
      );

      const decisionPayload: Record<string, unknown> = {
        root: localRoot.rootKeyId,
        epoch: preVerdict.epoch,
        appCid,
        deviceId: null,
        action,
        counter: counterStr,
        ...(action === "approve" ? { barrier: preVerdict.barrier } : {}),
      };
      const decisionJws = signEd25519Jws(
        DECISION_JWS_TYP,
        localHot.keyId,
        localHot.privateJwk,
        decisionPayload,
      );

      await client.trustApply({ decision: decisionJws });

      const postVerdict = await client.trustEvaluate({ appCid });
      const expectedTrusted = action === "approve";
      if (postVerdict.trusted !== expectedTrusted) {
        throw new HostError(
          `Trust ${action} decision was submitted (counter=${counterStr}), but post-operation verdict is trusted=${String(postVerdict.trusted)} (expected ${String(expectedTrusted)}). Inspect with "ipab trust evaluate ${appCid}" and "ipab trust list ${appCid}".`,
          1,
          "LOCAL_TRUST_VERDICT_CONFLICT",
          "state",
          {
            appCid,
            action,
            counter: counterStr,
            epoch: postVerdict.epoch,
            barrier: postVerdict.barrier,
            trusted: postVerdict.trusted,
          },
        );
      }

      return {
        appCid,
        action,
        counter: counterStr,
        epoch: postVerdict.epoch,
        barrier: postVerdict.barrier,
        trusted: postVerdict.trusted,
      };
    },
    deps,
  );
}
