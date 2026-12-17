export type {
  OpenPendingDraftDescriptor,
  OpenSessionReport,
  OpenSessionReportStatus,
  OpenTargetDescriptor,
  SaveOpenDraftParams,
  SaveOpenDraftResult,
  SaveOpenTargetParams,
  SaveOpenTargetResult,
  SessionBackgroundRetention,
  SessionRetentionOwner,
  SetBackgroundRetentionParams,
} from "@ipab/app-protocol";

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
