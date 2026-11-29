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
