import { describe, expect, test } from "vitest";
import { parseTestCase } from "@ipab/testlab/case";
import { testcase } from "../src/testcase.js";
import { readJsonField } from "../src/scenario.js";

describe("case source contract", { tags: ["unit"] }, () => {
  test("accepts the scenario without importing assertions or starting Docker", async () => {
    expect(await parseTestCase(testcase)).toEqual(testcase);
    expect(readJsonField("/home/lab/creation.json", "configUrl")).toBe(
      '$(node -p \'JSON.parse(require("fs").readFileSync("/home/lab/creation.json","utf8")).configUrl\')',
    );
    expect(testcase.topology.clients).toEqual(["owner", "writer", "excluded"]);
    const byId = new Map(testcase.steps.map((s) => [s.id, s]));
    const expectedAssertions: Record<string, string> = {
      create: "created",
      "owner-initial-ready": "pivotReady",
      "request-writer": "requestCreated",
      "read-request-writer": "signedRequest",
      "approve-writer": "approvalSucceeded",
      "members-after-writer": "memberApproved",
      "writer-warm-get": "warmHeadFetched",
      "writer-warm-verify": "warmHeadVerified",
      "owner-stop-for-disable": "succeeds",
      "owner-stopped-disable": "succeeds",
      "owner-disable-pivot": "pivotProfileDisabled",
      "members-pivot-disabled": "noPivotMembers",
      "status-pivot-disabled": "pivotDisabledStatus",
      "writer-copy-note": "succeeds",
      "writer-build-note": "noteBuilt",
      "no-pivot": "noPivotDenied",
      "no-pivot-head-unchanged": "noPivotHeadUnchanged",
      "owner-only-grant": "ownerOnlyGrantDenied",
      "grant-head-unchanged": "grantHeadUnchanged",
      "owner-stop-for-restore": "succeeds",
      "owner-stopped-restore": "succeeds",
      "owner-pivot": "pivotProfileEnabled",
      "owner-activate-pivot": "succeeds",
      "owner-ready": "pivotReady",
      "request-excluded": "requestCreated",
      "read-request-excluded": "signedRequest",
      "approve-excluded": "approvalSucceeded",
      "members-after-excluded": "memberApproved",
      "excluded-copy-note": "succeeds",
      "excluded-build-note": "noteBuilt",
      "activate-excluded": "activated",
      "excluded-ready": "pivotReady",
      "writer-publish": "publishedViaReceipt",
      "head-after-publish": "headDiffersFromPayload",
      "exclude-rotate": "excludeCompleted",
      "status-after-rotation": "epochAndHeadRotated",
      "verify-rotated-members": "excludedMemberRemoved",
      "excluded-status-before": "excludedSeesRotation",
      "excluded-denied": "excludedPublishDenied",
      "excluded-head-unchanged": "excludedHeadUnchanged",
      "writer-get": "postRotationFetched",
      "writer-verify-cid": "postRotationCidMatches",
    };
    for (const [id, assertion] of Object.entries(expectedAssertions)) {
      expect(byId.get(id)).toHaveProperty("assert", [assertion]);
    }
    const ids = testcase.steps.map((step) => step.id);
    const phases = [
      "owner-initial-ready",
      "approve-writer",
      "writer-warm-get",
      "writer-warm-verify",
      "owner-disable-pivot",
      "writer-copy-note",
      "writer-build-note",
      "no-pivot",
      "no-pivot-head-unchanged",
      "owner-only-grant",
      "owner-pivot",
      "owner-ready",
      "approve-excluded",
      "excluded-copy-note",
      "excluded-build-note",
      "excluded-ready",
      "writer-publish",
      "exclude-rotate",
      "status-after-rotation",
      "verify-rotated-members",
      "excluded-denied",
      "excluded-head-unchanged",
      "writer-get",
      "writer-verify-cid",
    ];
    expect(phases.map((id) => ids.indexOf(id))).toEqual(
      phases.map((id) => ids.indexOf(id)).sort((a, b) => a - b),
    );
    for (const retryId of [
      "owner-initial-ready",
      "owner-ready",
      "excluded-ready",
    ]) {
      const s = byId.get(retryId);
      expect(s && "run" in s && s.retry).toEqual({
        timeout: 60_000,
        interval: 1_000,
      });
    }
    for (const stopId of ["owner-stopped-disable", "owner-stopped-restore"]) {
      const s = byId.get(stopId);
      expect(s && "run" in s && s.retry).toEqual({
        timeout: 10_000,
        interval: 200,
      });
    }
    const warmGet = byId.get("writer-warm-get");
    expect(warmGet && "run" in warmGet && warmGet.run).toContain(
      "ipab --json get --refresh ipab://work/",
    );
    const warmVerify = byId.get("writer-warm-verify");
    expect(warmVerify && "run" in warmVerify && warmVerify.run).toContain(
      "ipab --json bundle build /home/lab/warm-root --output /home/lab/warm-root.car --no-import",
    );
    const disabled = byId.get("owner-disable-pivot");
    expect(disabled && "run" in disabled && disabled.run).toContain(
      "ipab --json swarm profile --pivot false",
    );
    const noPivot = byId.get("no-pivot");
    expect(noPivot && "run" in noPivot && noPivot.run).toContain(
      "ipab --json publish notes/no-pivot /home/lab/note.car --snapshot",
    );
    const exclude = byId.get("exclude-rotate");
    expect(exclude && "run" in exclude && exclude.run).toContain(
      'ipab --json swarm exclude "$member" --yes',
    );
    const writerVerify = byId.get("writer-verify-cid");
    expect(writerVerify && "run" in writerVerify && writerVerify.run).toContain(
      "ipab --json bundle build /home/lab/received --output /home/lab/received.car --no-import",
    );
    const expectedCopies: Record<string, { from: string; to: string }> = {
      "config-writer": {
        from: "client://owner/home/lab/creation.json",
        to: "client://writer/home/lab/creation.json",
      },
      "request-copy-writer": {
        from: "client://writer/home/lab/writer-request.json",
        to: "client://owner/home/lab/writer-request.json",
      },
      "writer-copy-note": {
        from: "bundle:///fixtures/note",
        to: "client://writer/home/lab/content",
      },
      "config-excluded": {
        from: "client://owner/home/lab/creation.json",
        to: "client://excluded/home/lab/creation.json",
      },
      "request-copy-excluded": {
        from: "client://excluded/home/lab/excluded-request.json",
        to: "client://owner/home/lab/excluded-request.json",
      },
      "excluded-copy-note": {
        from: "bundle:///fixtures/note",
        to: "client://excluded/home/lab/content",
      },
    };
    for (const [id, expectedCopy] of Object.entries(expectedCopies)) {
      const s = byId.get(id);
      expect(s && "copy" in s && s.copy).toEqual(expectedCopy);
    }
    for (const buildId of ["writer-build-note", "excluded-build-note"]) {
      const s = byId.get(buildId);
      expect(s && "run" in s && s.run).toBe(
        "ipab --json bundle build /home/lab/content --output /home/lab/note.car",
      );
    }
    for (const step of testcase.steps) {
      if ("run" in step) {
        expect(step.run).not.toContain("node -e");
        expect(step.run).not.toContain("spawnSync");
        expect(step.run).not.toContain('echo "---');
        expect(step.run).not.toMatch(/\b(for|while|sleep)\s/);
      }
    }
  });
});
