import { createElement, type ReactElement } from "react";
import { isTemplateBundleViewData } from "./model.js";
import { TemplateViewer } from "./TemplateViewer.js";

export type TemplateViewerComponent = (props: {
  readonly data: unknown;
}) => ReactElement;

export const viewer: TemplateViewerComponent = ({ data }) => {
  if (!isTemplateBundleViewData(data)) {
    return createElement(
      "p",
      { role: "alert", className: "tv-render-error" },
      "Invalid template viewer payload.",
    );
  }
  return createElement(TemplateViewer, { data });
};
