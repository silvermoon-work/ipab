export interface LocalSwarmObservation {
  status: "current" | "stale" | "unavailable";
  updatedAt: string | null;
  verifiedAt: string | null;
  error: string | null;
}

export const observationMaxAge = 90_000;
