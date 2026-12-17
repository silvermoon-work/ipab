import { IPAB_STATIC_CHANNEL_NAME } from "@ipab/app-protocol/protocol";

export const STATIC_CONTENT_ROUTE_PREFIX = "/ui/s/" as const;
export { IPAB_STATIC_CHANNEL_NAME };

export const DEFAULT_MAX_STATIC_MOUNTS_PER_SESSION = 32;
export const DEFAULT_MAX_GLOBAL_STATIC_MOUNTS = 512;
export const DEFAULT_MAX_STATIC_EXCLUDE_PATHS = 32;

export type StaticContentMode = "assets" | "document";

export interface StaticContentChannelMetadata {
  readonly modes?: readonly StaticContentMode[];
}

export interface StaticContentRegisterParams {
  readonly cid: string;
  readonly mode?: StaticContentMode;
  readonly subpath?: string;
  readonly entry?: string;
  readonly fileName?: string;
  readonly excludeControlFiles?: boolean;
  readonly excludeManifestEntry?: boolean;
  readonly excludePaths?: readonly string[];
}

export interface StaticContentMountInfo {
  readonly mountId: string;
  readonly mode: StaticContentMode;
  readonly targetKind: "file" | "directory";
  readonly cid: string;
  readonly subpath?: string;
  readonly entry?: string;
  readonly fileName?: string;
  readonly baseUrl: string;
  readonly entryUrl?: string;
}

export interface StaticContentUnregisterParams {
  readonly mountId: string;
}

export interface StaticContentUnregisterResult {
  readonly removed: boolean;
}

export interface StaticContentListResult {
  readonly mounts: readonly StaticContentMountInfo[];
}

export interface StaticContentSessionGrantInfo {
  readonly sessionToken: string;
  readonly modesKey: string;
  readonly assetsPrefix?: string;
  readonly documentPrefix?: string;
}
