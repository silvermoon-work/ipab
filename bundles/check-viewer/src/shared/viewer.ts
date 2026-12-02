import { createElement } from "react";
import { CheckBundleViewer, validateCheckView } from "@ipab/check-spec";
import type { BundleViewer } from "@ipab/bundle-viewer/browser";
import { CheckExecutionBar } from "./runner-panel.js";

export const viewer: BundleViewer = ({ data }) => {
  const parsed = validateCheckView(data);
  return createElement(
    "div",
    { className: "cbv-fill cv-root" },
    parsed.valid
      ? createElement(CheckExecutionBar, { spec: parsed.spec })
      : null,
    createElement(
      "div",
      { className: "cv-viewer-body" },
      createElement(CheckBundleViewer, { spec: data, preserveSelection: true }),
    ),
  );
};
