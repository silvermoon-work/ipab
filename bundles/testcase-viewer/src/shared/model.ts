import type { TestCase } from "@ipab/testlab/case";

export interface CaseViewData {
  testcase: TestCase;
  assertionSource: string;
}

export type CaseRegionKind =
  "topology" | "step" | "assertion" | "client-filter";

export interface CaseFocusRegion {
  readonly id: string;
  readonly kind: CaseRegionKind;
  readonly label: string;
  readonly excerpt: string;
}

export const CASE_WEB_STATE_ID = "ipab-case-state" as const;
export const CASE_WEB_VIEWER_PREFIX = "ipab-case-" as const;

export function formatFocusContext(options: {
  readonly appName: string;
  readonly bundleCid: string;
  readonly revision: number;
  readonly region: CaseFocusRegion | null;
  readonly fallbackOverview?: string;
}): string {
  const { appName, bundleCid, revision, region, fallbackOverview } = options;
  if (!region) {
    return [
      "[IPAB Focus Context]",
      `app: ${appName}`,
      `bundleCid: ${bundleCid}`,
      `revision: ${String(revision)}`,
      "readOnly: true",
      "selectionId: none",
      "selectionKind: overview",
      "selectionLabel: 全局视图",
      `excerpt:\n${fallbackOverview ?? "未选中特定区块"}`,
    ].join("\n");
  }
  return [
    "[IPAB Focus Context]",
    `app: ${appName}`,
    `bundleCid: ${bundleCid}`,
    `revision: ${String(revision)}`,
    "readOnly: true",
    `selectionId: ${region.id}`,
    `selectionKind: ${region.kind}`,
    `selectionLabel: ${region.label}`,
    `excerpt:\n${region.excerpt}`,
  ].join("\n");
}
