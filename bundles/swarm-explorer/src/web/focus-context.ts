import type { McpAppModelContextParams } from "@ipab/open-sdk/mcp-apps/view";
import type { ExplorerFocus } from "../shared/model.js";

export function formatExplorerFocusContext(
  focus: ExplorerFocus,
): McpAppModelContextParams {
  const lines = [
    "[IPAB Focus Context]",
    "app: ipab-swarm-explorer",
    "readOnly: true",
    `stateVersion: ${String(focus.stateVersion)}`,
    `rootCid: ${focus.rootCid}`,
    `directoryPath: ${focus.directoryPath}`,
  ];
  if (focus.directoryCid) {
    lines.push(`directoryCid: ${focus.directoryCid}`);
  }
  if (focus.selection) {
    lines.push(
      "selectionState: selected",
      `selectionPath: ${focus.selection.path}`,
      `selectionName: ${focus.selection.name}`,
      `selectionKind: ${focus.selection.kind}`,
      `selectionCid: ${focus.selection.cid}`,
    );
    if (focus.selection.artifactPayloadCid) {
      lines.push(`artifactPayloadCid: ${focus.selection.artifactPayloadCid}`);
    }
    if (focus.selection.bundleTitle) {
      lines.push(`bundleTitle: ${focus.selection.bundleTitle}`);
    }
  } else {
    lines.push("selectionState: none");
  }

  const structuredContent: Record<string, unknown> = {
    kind: "ipab-focus-context",
    app: "ipab-swarm-explorer",
    readOnly: true,
    stateVersion: focus.stateVersion,
    rootCid: focus.rootCid,
    directoryPath: focus.directoryPath,
    ...(focus.directoryCid ? { directoryCid: focus.directoryCid } : {}),
    selection: focus.selection
      ? {
          path: focus.selection.path,
          name: focus.selection.name,
          kind: focus.selection.kind,
          cid: focus.selection.cid,
          ...(focus.selection.artifactPayloadCid
            ? { artifactPayloadCid: focus.selection.artifactPayloadCid }
            : {}),
          ...(focus.selection.bundleTitle
            ? { bundleTitle: focus.selection.bundleTitle }
            : {}),
        }
      : null,
  };

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent,
  };
}
