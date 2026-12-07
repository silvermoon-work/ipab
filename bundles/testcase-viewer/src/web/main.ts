import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { hydrateBundleViewer } from "@ipab/bundle-viewer-sdk/browser";
import {
  CASE_WEB_STATE_ID,
  CASE_WEB_VIEWER_PREFIX,
  type CaseViewData,
} from "../shared/model.js";
import { CaseViewer, viewer } from "../shared/viewer.js";
import "./style.css";

const MAX_STATE_BYTES = 6 * 1024 * 1024;

export function hydrateCaseWebViewer(): { close(this: void): void } {
  const container = document.getElementById("ipab-viewer");
  const state = document.getElementById(CASE_WEB_STATE_ID);
  if (!container || !state) {
    throw new Error("Missing SSR case viewer or state");
  }
  const source = state.textContent;
  if (new TextEncoder().encode(source).byteLength > MAX_STATE_BYTES) {
    throw new Error("Case viewer state exceeds its encoded byte limit");
  }
  const data = JSON.parse(source) as CaseViewData;
  const root = hydrateRoot(container, createElement(CaseViewer, data), {
    identifierPrefix: CASE_WEB_VIEWER_PREFIX,
    onRecoverableError(error) {
      console.error("Case Viewer hydration failed", error);
    },
  });
  return {
    close() {
      root.unmount();
    },
  };
}

const startup: Promise<unknown> = document.getElementById(CASE_WEB_STATE_ID)
  ? Promise.resolve().then(() => hydrateCaseWebViewer())
  : hydrateBundleViewer(viewer);

void startup.catch((error: unknown) => {
  console.error(error);
  const alert = document.createElement("p");
  alert.setAttribute("role", "alert");
  alert.textContent =
    error instanceof Error ? error.message : "Viewer startup failed.";
  document.body.append(alert);
});
