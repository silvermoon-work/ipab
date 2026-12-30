import { createHash } from "node:crypto";
import path from "node:path";
import { parseStrictJson } from "@ipab/kernel-client";
import { CID } from "multiformats/cid";
import { text as homeText } from "../../managed-home-protocol.js";
import type { HomeOwner } from "../../managed-home-store.js";

export class MigrationError extends Error {
  constructor(
    readonly code: string,
    readonly field: string,
    options?: ErrorOptions,
  ) {
    super(`${code}: ${field}`, options);
  }
}

export function demand(
  condition: unknown,
  code: string,
  field: string,
): asserts condition {
  if (!condition) throw new MigrationError(code, field);
}

export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function strictJson(bytes: Uint8Array, field: string): unknown {
  try {
    return parseStrictJson(bytes, 16 * 1024 * 1024);
  } catch {
    throw new MigrationError("INVALID_JSON", field);
  }
}

export function object(value: unknown, keys: string[], field: string) {
  demand(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "INVALID_OBJECT",
    field,
  );
  for (const key of Object.keys(value)) {
    demand(
      keys.includes(key),
      "UNKNOWN_FIELD",
      `${field}.${key === "instanceId" ? key : "<unknown>"}`,
    );
  }
  for (const key of keys) {
    demand(Object.hasOwn(value, key), "MISSING_FIELD", `${field}.${key}`);
  }
  return value as Record<string, unknown>;
}

export function equal(actual: unknown, expected: unknown, field: string): void {
  if (actual === expected) return;
  if (Array.isArray(actual) && Array.isArray(expected)) {
    demand(actual.length === expected.length, "MISMATCH", `${field}.length`);
    for (const [i, value] of expected.entries())
      equal(actual[i], value, `${field}[${i}]`);
    return;
  }
  if (
    expected !== null &&
    typeof expected === "object" &&
    !Array.isArray(expected)
  ) {
    const got = object(actual, Object.keys(expected), field);
    for (const [key, value] of Object.entries(expected))
      equal(got[key], value, `${field}.${key}`);
    return;
  }
  throw new MigrationError("MISMATCH", field);
}

function text(value: unknown, field: string): string {
  demand(
    typeof value === "string" && value.length > 0 && !/\p{Cc}/u.test(value),
    "INVALID_STRING",
    field,
  );
  return value;
}

function location(value: unknown, field: string): string {
  const found = text(value, field);
  demand(
    path.isAbsolute(found) &&
      path.resolve(found) === found &&
      found !== path.parse(found).root,
    "INVALID_LOCATION",
    field,
  );
  return found;
}

export function checksum(value: unknown, field: string): string {
  demand(
    typeof value === "string" && /^[0-9a-f]{64}$/u.test(value),
    "INVALID_DIGEST",
    field,
  );
  return value;
}

export function contentCid(value: unknown, field: string): string {
  const found = text(value, field);
  try {
    const cid = CID.parse(found);
    demand(
      cid.version === 1 &&
        cid.toString() === found &&
        (cid.code === 0x55 || cid.code === 0x70) &&
        cid.multihash.code === 0x12 &&
        cid.multihash.size === 32,
      "INVALID_CID",
      field,
    );
    return found;
  } catch {
    throw new MigrationError("INVALID_CID", field);
  }
}

const sourceIdPattern = /^[a-z][a-z0-9-]{0,62}$/u;
export const rootIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

interface LegacySource {
  sourceId: string;
  sourceDeviceId: string;
  sourceCid: string;
  car: { path: string; sha256: string } | null;
}

export interface PrivateSource extends LegacySource {
  owner: HomeOwner;
  homeId: string;
}

export interface Workbench {
  source: string;
  backup: string;
  public: LegacySource & { trustDigest: string | null };
  private: PrivateSource | null;
}

function id(value: unknown, field: string) {
  demand(
    typeof value === "string" && sourceIdPattern.test(value),
    "INVALID_SOURCE_ID",
    field,
  );
  return value;
}

function legacy(input: Record<string, unknown>, field: string): LegacySource {
  const car =
    input.car === null
      ? null
      : object(input.car, ["path", "sha256"], `${field}.car`);
  return {
    sourceId: id(input.sourceId, `${field}.sourceId`),
    sourceDeviceId: text(input.sourceDeviceId, `${field}.sourceDeviceId`),
    sourceCid: contentCid(input.sourceCid, `${field}.sourceCid`),
    car: car && {
      path: location(car.path, `${field}.car.path`),
      sha256: checksum(car.sha256, `${field}.car.sha256`),
    },
  };
}

export function parsePlan(value: unknown) {
  const plan = object(
    value,
    [
      "version",
      "legacyTools",
      "ownership",
      "anchors",
      "window",
      "target",
      "selectedPublicId",
      "archiveOnlyIds",
      "workbenches",
    ],
    "plan",
  );
  demand(plan.version === 1, "PLAN_VERSION", "plan.version");
  demand(
    Array.isArray(plan.workbenches) &&
      plan.workbenches.length > 0 &&
      plan.workbenches.length <= 64,
    "INVALID_SOURCES",
    "plan.workbenches",
  );
  const sourceIds = new Set<string>();
  const owners = new Set<string>();
  const ownership = object(
    plan.ownership,
    ["path", "sha256"],
    "plan.ownership",
  );
  const fields = ["sourceId", "sourceDeviceId", "sourceCid", "car"];
  const workbenches = plan.workbenches
    .map((value: unknown, i): Workbench => {
      const field = `plan.workbenches[${i}]`;
      const row = object(
        value,
        ["source", "backup", "public", "private"],
        field,
      );
      const pub = object(
        row.public,
        [...fields, "trustDigest"],
        `${field}.public`,
      );
      const publicSource = {
        ...legacy(pub, `${field}.public`),
        trustDigest:
          pub.trustDigest === null
            ? null
            : checksum(pub.trustDigest, `${field}.public.trustDigest`),
      };
      demand(
        !sourceIds.has(publicSource.sourceId),
        "DUPLICATE_SOURCE",
        publicSource.sourceId,
      );
      sourceIds.add(publicSource.sourceId);
      let privateSource: PrivateSource | null = null;
      if (row.private !== null) {
        const local = object(
          row.private,
          [...fields, "owner", "homeId"],
          `${field}.private`,
        );
        const { owner } = local;
        let homeId: string;
        try {
          homeId = homeText(local.homeId, "homeId");
        } catch {
          throw new MigrationError("INVALID_OWNER", `${field}.private.homeId`);
        }
        demand(
          (owner === "local" && homeId === "default") || owner === "runtime",
          "INVALID_OWNER",
          `${field}.private`,
        );
        privateSource = { ...legacy(local, `${field}.private`), owner, homeId };
        demand(
          !sourceIds.has(privateSource.sourceId),
          "DUPLICATE_SOURCE",
          privateSource.sourceId,
        );
        demand(
          !owners.has(`${owner}/${homeId}`),
          "DUPLICATE_OWNER",
          privateSource.sourceId,
        );
        sourceIds.add(privateSource.sourceId);
        owners.add(`${owner}/${homeId}`);
      }
      return {
        source: location(row.source, `${field}.source`),
        backup: location(row.backup, `${field}.backup`),
        public: publicSource,
        private: privateSource,
      };
    })
    .sort((a, b) => (a.public.sourceId < b.public.sourceId ? -1 : 1));
  demand(owners.size > 0, "NO_PRIVATE_SOURCE", "plan.workbenches");
  const publicIds = workbenches.map((row) => row.public.sourceId);
  const selectedPublicId =
    plan.selectedPublicId === null && publicIds.length === 1
      ? publicIds[0]!
      : plan.selectedPublicId;
  const conflict = publicIds.join(",");
  demand(
    typeof selectedPublicId === "string" &&
      publicIds.includes(selectedPublicId),
    "AMBIGUOUS_PUBLIC",
    conflict,
  );
  const archives = publicIds.filter(
    (sourceId) => sourceId !== selectedPublicId,
  );
  demand(
    Array.isArray(plan.archiveOnlyIds) &&
      plan.archiveOnlyIds.length === archives.length &&
      new Set(plan.archiveOnlyIds).size === archives.length &&
      archives.every((sourceId) =>
        (plan.archiveOnlyIds as unknown[]).includes(sourceId),
      ),
    "AMBIGUOUS_PUBLIC",
    conflict,
  );
  return {
    legacyTools: location(plan.legacyTools, "plan.legacyTools"),
    ownership: {
      path: location(ownership.path, "plan.ownership.path"),
      sha256: checksum(ownership.sha256, "plan.ownership.sha256"),
    },
    anchors: location(plan.anchors, "plan.anchors"),
    window: location(plan.window, "plan.window"),
    target: location(plan.target, "plan.target"),
    selectedPublicId,
    archives,
    workbenches,
  };
}

export type Plan = ReturnType<typeof parsePlan>;
