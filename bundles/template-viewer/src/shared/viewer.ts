import { createElement } from "react";
import type { BundleViewer } from "@ipab/bundle-viewer-sdk/browser";
import { isTemplateBundleViewData } from "./model.js";
import { TemplateViewer } from "./TemplateViewer.js";

export const viewer: BundleViewer = ({ data }) => {
  if (!isTemplateBundleViewData(data)) {
    return createElement(
      "p",
      { role: "alert", className: "tv-render-error" },
      "Invalid template viewer payload.",
    );
  }
  return createElement(TemplateViewer, { data });
};
