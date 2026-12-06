import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { connectWebApp } from "@ipab/web-app-sdk/browser";
import { Explorer } from "../shared/Explorer.js";
import {
  parseCurrent,
  parseInspection,
  parseSnapshot,
  parseDirectory,
  text,
  type Actions,
} from "../shared/model.js";
import "./style.css";

void (async () => {
  const root = document.getElementById("explorer");
  const state = document.getElementById("explorer-state");
  if (!root || !state) throw new Error("Explorer bootstrap is missing");
  const initialSnapshot = parseSnapshot(JSON.parse(state.textContent));
  const connection = await connectWebApp();
  const actions: Actions = {
    list: async (path, signal) =>
      parseDirectory(await connection.request("list", path, { signal })),
    inspect: async (name, signal) =>
      parseInspection(await connection.request("inspect", name, { signal })),
    check: async (signal) =>
      parseCurrent(await connection.request("check", null, { signal })),
    view: async (cid, signal) =>
      parseSnapshot(
        JSON.parse(
          text(
            await connection.request("view", cid, { signal }),
            4 * 1024 * 1024,
          ),
        ),
      ),
  };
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
