import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { connectWebApp } from "@ipab/web-app-sdk/browser";
import { Explorer } from "../shared/Explorer.js";
import { parseSnapshot } from "../shared/model.js";
import { explorerActions } from "./actions.js";
import "./style.css";

void (async () => {
  const root = document.getElementById("explorer");
  const state = document.getElementById("explorer-state");
  if (!root || !state) throw new Error("Explorer bootstrap is missing");
  const initialSnapshot = parseSnapshot(JSON.parse(state.textContent));
  const connection = await connectWebApp();
  const actions = explorerActions((method, input, signal) =>
    connection.request(method, input, { signal }),
  );
  const app = hydrateRoot(
    root,
    createElement(Explorer, { initialSnapshot, actions }),
    { onRecoverableError: console.error },
  );
  window.addEventListener(
    "pagehide",
    () => {
      app.unmount();
      connection.close();
    },
    { once: true },
  );
})().catch((cause: unknown) => {
  console.error(cause);
  const alert = document.createElement("p");
  alert.setAttribute("role", "alert");
  alert.textContent =
    cause instanceof Error ? cause.message : "Explorer startup failed";
  document.body.append(alert);
});
