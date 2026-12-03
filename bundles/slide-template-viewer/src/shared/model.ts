import type { SlideTemplateManifest } from "@ipab/slides-spec";

export interface TemplateViewData {
  readonly manifest: SlideTemplateManifest;
  readonly exampleHtml: string;
  readonly templateCss: string;
  readonly entrySource: string;
  readonly lightThemeCss: string;
  readonly darkThemeCss: string;
}
