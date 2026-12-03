import type { SlideTemplateManifest } from "@ipab/slides-spec";

export const VIEWER_MARKER = "<!--ipab-viewer-->";
export const STATE_MARKER = "<!--ipab-viewer-state-->";
export const IDENTIFIER_PREFIX = "ipab-slide-template-viewer-";

export interface TemplateViewData {
  readonly manifest: SlideTemplateManifest;
  readonly exampleHtml: string;
  readonly templateCss: string;
  readonly entrySource: string;
  readonly lightThemeCss: string;
  readonly darkThemeCss: string;
  readonly formattedSchema: string;
  readonly formattedExample: string;
}

export type RenderPreviewResult =
  | { readonly ok: true; readonly html: string }
  | { readonly ok: false; readonly errors: readonly string[] };
