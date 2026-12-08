import type { JsonValue } from "@ipab/web-app-sdk";
import {
  parseCurrent,
  parseDirectory,
  parseInspection,
  parseSnapshot,
  text,
  type Actions,
} from "../shared/model.js";

export function explorerActions(
  request: (
    method: string,
    input: JsonValue,
    signal: AbortSignal,
  ) => Promise<unknown>,
): Actions {
  return {
    state: async (signal) =>
      parseSnapshot(
        JSON.parse(text(await request("state", null, signal), 4 * 1024 * 1024)),
      ),
    hub: async (input, signal) =>
      text(await request("hub", JSON.stringify(input), signal), 48 * 1024),
    list: async (path, signal) =>
      parseDirectory(await request("list", path, signal)),
    inspect: async (name, signal) =>
      parseInspection(await request("inspect", name, signal)),
    check: async (signal) => parseCurrent(await request("check", true, signal)),
    view: async (cid, signal) =>
      parseSnapshot(
        JSON.parse(text(await request("view", cid, signal), 4 * 1024 * 1024)),
      ),
  };
}
