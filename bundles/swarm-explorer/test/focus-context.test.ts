import { describe, expect, it } from "vitest";
import { formatExplorerFocusContext } from "../src/web/focus-context.js";
import { cid, other } from "./data.js";

describe("formatExplorerFocusContext", { tags: ["unit"] }, () => {
  it("formats v7 root and subdirectory focus without selection and omits stale selection fields", () => {
    const rootContext = formatExplorerFocusContext({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/",
      directoryCid: cid,
      selection: null,
    });
    expect(rootContext.content).toEqual([
      {
        type: "text",
        text: [
          "[IPAB Focus Context]",
          "app: ipab-swarm-explorer",
          "readOnly: true",
          "stateVersion: 7",
          `rootCid: ${cid}`,
          "directoryPath: /",
          `directoryCid: ${cid}`,
          "selectionState: none",
        ].join("\n"),
      },
    ]);
    expect(rootContext.structuredContent).toEqual({
      kind: "ipab-focus-context",
      app: "ipab-swarm-explorer",
      readOnly: true,
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/",
      directoryCid: cid,
      selection: null,
    });

    const subContext = formatExplorerFocusContext({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/notes/2026",
      directoryCid: other,
      selection: null,
    });
    const subText = subContext.content![0]!.text;
    expect(subText).toContain("directoryPath: /notes/2026");
    expect(subText).toContain(`directoryCid: ${other}`);
    expect(subText).toContain("selectionState: none");
    expect(subText).not.toContain("selectionPath:");
    expect(subText).not.toContain("selectionCid:");
    expect(subText).not.toContain("artifactPayloadCid:");
    expect(subText).not.toContain("bundleTitle:");
  });

  it.each([
    {
      kind: "folder" as const,
      path: "notes",
      name: "notes",
      target: other,
    },
    {
      kind: "file" as const,
      path: "notes/readme.md",
      name: "readme.md",
      target: cid,
    },
    {
      kind: "bundle" as const,
      path: "notes/plan",
      name: "plan",
      target: other,
    },
  ])(
    "formats v7 selected $kind entry with exact path, name, kind, and CID",
    ({ kind, path, name, target }) => {
      const result = formatExplorerFocusContext({
        stateVersion: 7,
        rootCid: cid,
        directoryPath: "/notes",
        directoryCid: cid,
        selection: { path, name, kind, cid: target },
      });
      const text = result.content![0]!.text;
      expect(text).toContain("selectionState: selected");
      expect(text).toContain(`selectionPath: ${path}`);
      expect(text).toContain(`selectionName: ${name}`);
      expect(text).toContain(`selectionKind: ${kind}`);
      expect(text).toContain(`selectionCid: ${target}`);
      expect(text).not.toContain("artifactPayloadCid:");
      expect(text).not.toContain("bundleTitle:");
      expect(result.structuredContent).toMatchObject({
        directoryPath: "/notes",
        selection: { path, name, kind, cid: target },
      });
    },
  );

  it("includes local inspected Artifact payload CID and Bundle title only when present", () => {
    const artifact = formatExplorerFocusContext({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/",
      directoryCid: cid,
      selection: {
        path: "reports/q4",
        name: "q4",
        kind: "artifact",
        cid,
        artifactPayloadCid: other,
        bundleTitle: "Quarterly Report",
      },
    });
    const artifactText = artifact.content![0]!.text;
    expect(artifactText).toContain("selectionKind: artifact");
    expect(artifactText).toContain(`selectionCid: ${cid}`);
    expect(artifactText).toContain(`artifactPayloadCid: ${other}`);
    expect(artifactText).toContain("bundleTitle: Quarterly Report");
    expect(artifact.structuredContent).toMatchObject({
      selection: {
        kind: "artifact",
        cid,
        artifactPayloadCid: other,
        bundleTitle: "Quarterly Report",
      },
    });

    const directBundle = formatExplorerFocusContext({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/",
      directoryCid: cid,
      selection: {
        path: "docs/design",
        name: "design",
        kind: "bundle",
        cid: other,
        bundleTitle: "Design Doc",
      },
    });
    expect(directBundle.content![0]!.text).toContain("bundleTitle: Design Doc");
    expect(directBundle.content![0]!.text).not.toContain("artifactPayloadCid:");
  });

  it("formats v5/v6 flat Names view without directoryCid", () => {
    const unselected = formatExplorerFocusContext({
      stateVersion: 6,
      rootCid: cid,
      directoryPath: "/",
      selection: null,
    });
    expect(unselected.content![0]!.text).toContain("stateVersion: 6");
    expect(unselected.content![0]!.text).toContain("directoryPath: /");
    expect(unselected.content![0]!.text).not.toContain("directoryCid:");
    expect(unselected.structuredContent).not.toHaveProperty("directoryCid");

    const selected = formatExplorerFocusContext({
      stateVersion: 6,
      rootCid: cid,
      directoryPath: "/",
      selection: {
        path: "notes/field",
        name: "field",
        kind: "name",
        cid: other,
      },
    });
    expect(selected.content![0]!.text).toContain("selectionPath: notes/field");
    expect(selected.content![0]!.text).toContain("selectionName: field");
    expect(selected.content![0]!.text).toContain("selectionKind: name");
    expect(selected.content![0]!.text).toContain(`selectionCid: ${other}`);
  });
});
