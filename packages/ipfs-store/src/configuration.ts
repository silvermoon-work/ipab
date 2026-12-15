import { defaultContentLimits, type ContentLimits } from "./dag.js";
import type {
  RetentionCoordinationEvent,
  RetentionSqlEvent,
} from "./retention.js";

interface CommonConfiguration {
  limits?: Partial<ContentLimits>;
  coordinationDir?: string;
  singleProcessCoordination?: boolean;
  onCoordinationEvent?: (event: RetentionCoordinationEvent) => void;
  onSqlEvent?: (event: RetentionSqlEvent) => void;
}
export interface StoreConfiguration extends CommonConfiguration {
  backend: "local";
  dataDir: string;
  gateway?: string | readonly string[];
}
export type LegacyStoreOptions = Omit<
  Extract<StoreConfiguration, { backend: "local" }>,
  "backend"
>;
export type IpfsStoreOptions = StoreConfiguration | LegacyStoreOptions;

export function validateConfiguration(value: unknown): StoreConfiguration {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid IPFS store configuration.");
  const record = value as Record<string, unknown>;
  const backend = Object.hasOwn(record, "backend") ? record.backend : "local";
  if (backend === "kubo")
    throw new Error(
      "Kubo Store RPC is no longer supported. Configure a local dataDir and an HTTP gateway; existing Kubo pins are not migrated or released.",
    );
  const fields =
    backend === "local"
      ? [
          "backend",
          "dataDir",
          "gateway",
          "limits",
          "coordinationDir",
          "singleProcessCoordination",
          "onCoordinationEvent",
          "onSqlEvent",
        ]
      : [];
  if (
    !fields.length ||
    Object.keys(record).some((key) => !fields.includes(key))
  )
    throw new Error("Unknown or conflicting IPFS backend configuration field.");
  for (const key of ["dataDir", "coordinationDir"])
    if (
      (key === "dataDir" && backend === "local") ||
      Object.hasOwn(record, key)
    )
      if (typeof record[key] !== "string" || !record[key].trim())
        throw new Error(`IPFS store ${key} must be a nonempty directory path.`);
  if (
    record.singleProcessCoordination !== undefined &&
    typeof record.singleProcessCoordination !== "boolean"
  )
    throw new Error("IPFS store singleProcessCoordination must be a boolean.");
  if (
    record.onCoordinationEvent !== undefined &&
    typeof record.onCoordinationEvent !== "function"
  )
    throw new Error("IPFS store onCoordinationEvent must be a function.");
  if (
    record.onSqlEvent !== undefined &&
    typeof record.onSqlEvent !== "function"
  )
    throw new Error("IPFS store onSqlEvent must be a function.");
  const url = (value: unknown) => {
    if (typeof value !== "string" || !value.trim())
      throw new Error("Invalid IPFS URL.");
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error("Invalid IPFS URL.");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.hash)
      throw new Error("IPFS URL must use HTTP(S) without a fragment.");
  };
  if (record.gateway !== undefined) {
    const gateways = Array.isArray(record.gateway)
      ? record.gateway
      : [record.gateway];
    if (!gateways.length)
      throw new Error("Content gateway list must not be empty.");
    for (const gateway of gateways) url(gateway);
  }
  if (record.limits !== undefined) {
    if (
      !record.limits ||
      typeof record.limits !== "object" ||
      Array.isArray(record.limits)
    )
      throw new Error("Invalid IPFS content capacity.");
    for (const [key, limit] of Object.entries(record.limits))
      if (
        !Object.hasOwn(defaultContentLimits, key) ||
        (!(limit === Infinity && ["bytes", "blocks"].includes(key)) &&
          (!Number.isSafeInteger(limit) || limit <= 0))
      )
        throw new Error("Invalid IPFS content capacity.");
  }
  return { ...record, backend } as StoreConfiguration;
}
