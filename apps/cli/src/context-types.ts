export interface BundleInspection {
  targetCid: string;
  cid: string;
  title: string;
  description: string;
  entry: string;
  contentType: string;
  schemaCid: string;
  files: string[];
  swarm?: string;
}

export interface OpenTargetDescriptor {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

export type SaveOpenTargetResult =
  | {
      readonly status: "saved";
      readonly uri: string;
      readonly cid: string;
      readonly previousCid: string;
    }
  | {
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
    };

export interface OpenPendingDraftDescriptor {
  readonly baseCid: string;
  readonly draftCid: string;
  readonly remoteCid: string;
  readonly updatedAt: string;
}

export interface SaveOpenDraftResult {
  readonly status: "saved";
  readonly draftPath: string;
}
