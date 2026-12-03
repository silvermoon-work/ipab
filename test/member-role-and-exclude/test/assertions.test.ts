import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { AssertionContext, CommandResult } from "@ipab/testlab";

const cid = "bafybei" + "a".repeat(52);
const other = "bafybei" + "b".repeat(52);
const configUrl =
  "https://variables.test:8787/v1/abcdef1234567890/abcdef1234567890";

function makeRequest(role = "ordinary") {
  const pair = generateKeyPairSync("ed25519");
  const body = {
    v: 2,
    requestedAt: "2026-12-02T00:00:00.000Z",
    configUrl,
    owner: "owner",
    member: pair.publicKey.export({ format: "jwk" }).x!,
    role,
  };
  return {
    ...body,
    signature: sign(
      null,
      Buffer.from(JSON.stringify(["IPAB-REQUEST/2", body])),
      pair.privateKey,
    ).toString("base64url"),
  };
}

function makeStatus(overrides: Record<string, unknown> = {}) {
  return {
    configUrl,
    owner: "owner",
    epoch: 1,
    headId: "old",
    root: cid,
    networking: {
      daemon: {
        status: "current",
        verifiedAt: "2026-12-02T00:00:00.000Z",
        error: null,
      },
      pivots: [],
    },
    ...overrides,
  };
}

const cmd = (stdout: string, stderr = "", exitCode = 0): CommandResult => ({
  exitCode,
  stdout,
  stderr,
});

const jsonCmd = (value: unknown, stderr = "", exitCode = 0): CommandResult =>
  cmd(JSON.stringify(value), stderr, exitCode);

const ctx = (
  id: string,
  steps: Record<string, CommandResult> = {},
): AssertionContext => ({
  step: { id, client: "owner", run: "true", expected: "test", assert: ["ok"] },
  steps,
});

describe("role boundary assertions", { tags: ["release-e2e"] }, () => {
  test("accepts valid raw CLI outputs and rejects forged or altered evidence", async () => {
    const assertions = await import("../src/assertions.mjs");
    const ordinary = makeRequest("ordinary");
    const pivot = makeRequest("pivot");
    const selfPivotStatus = makeStatus({
      networking: {
        daemon: {
          status: "current",
          verifiedAt: "2026-12-02T00:00:00.000Z",
          error: null,
        },
        pivots: [{ publicKey: "owner", pivot: true, localStatus: "self" }],
      },
    });
    const noPivotStatus = makeStatus();
    const rotatedStatus = makeStatus({ epoch: 2, headId: "new" });

    // succeeds
    expect(() => {
      assertions.succeeds(cmd(""));
    }).not.toThrow();
    expect(() => {
      assertions.succeeds(cmd("", "diagnostic", 1));
    }).toThrow("diagnostic");

    // created
    expect(() => {
      assertions.created(jsonCmd({ configUrl }));
    }).not.toThrow();
    expect(() => {
      assertions.created(cmd("null"));
    }).toThrow();
    expect(() => {
      assertions.created(jsonCmd({ configUrl: "http://bad" }));
    }).toThrow();

    // pivotReady
    expect(() => {
      assertions.pivotReady(jsonCmd(selfPivotStatus));
    }).not.toThrow();
    expect(() => {
      assertions.pivotReady(jsonCmd(noPivotStatus));
    }).toThrow();
    expect(() => {
      assertions.pivotReady(
        jsonCmd(
          makeStatus({
            networking: {
              daemon: { status: "stale", verifiedAt: null, error: "stale" },
              pivots: [{ pivot: true, localStatus: "self" }],
            },
          }),
        ),
      );
    }).toThrow();

    // requestCreated & signedRequest
    for (const [client, req] of [
      ["writer", ordinary],
      ["excluded", pivot],
    ] as const) {
      const reqResult = {
        member: req.member,
        file: `/home/lab/${client}-request.json`,
      };
      expect(() => {
        assertions.requestCreated(jsonCmd(reqResult), ctx(`request-${client}`));
      }).not.toThrow();
      expect(() => {
        assertions.signedRequest(
          jsonCmd(req),
          ctx(`read-request-${client}`, {
            create: jsonCmd({ configUrl }),
            [`request-${client}`]: jsonCmd(reqResult),
          }),
        );
      }).not.toThrow();
    }
    expect(() => {
      assertions.requestCreated(
        jsonCmd({ member: "", file: "/home/lab/writer-request.json" }),
        ctx("request-writer"),
      );
    }).toThrow();
    expect(() => {
      assertions.requestCreated(
        jsonCmd({ member: ordinary.member, file: "/home/lab/wrong.json" }),
        ctx("request-other"),
      );
    }).toThrow();
    expect(() => {
      assertions.signedRequest(
        jsonCmd({ ...ordinary, signature: "forged" }),
        ctx("read-request-writer", {
          create: jsonCmd({ configUrl }),
          "request-writer": jsonCmd({
            member: ordinary.member,
            file: "/home/lab/writer-request.json",
          }),
        }),
      );
    }).toThrow();
    expect(() => {
      assertions.signedRequest(jsonCmd(ordinary), ctx("read-request-writer"));
    }).toThrow(/Missing prior step output: create/);

    // approvalSucceeded & memberApproved
    expect(() => {
      assertions.approvalSucceeded(
        jsonCmd({ configUrl }),
        ctx("approve-writer", { create: jsonCmd({ configUrl }) }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.approvalSucceeded(
        jsonCmd({ configUrl: "https://variables.test:8787/v1/other/other" }),
        ctx("approve-writer", { create: jsonCmd({ configUrl }) }),
      );
    }).toThrow();
    for (const [client, req] of [
      ["writer", ordinary],
      ["excluded", pivot],
    ] as const) {
      expect(() => {
        assertions.memberApproved(
          jsonCmd({
            configUrl,
            members: [
              { publicKey: "owner", role: "owner", pivot: true },
              {
                publicKey: req.member,
                role: "member",
                pivot: req.role === "pivot",
              },
            ],
          }),
          ctx(`members-after-${client}`, {
            [`read-request-${client}`]: jsonCmd(req),
          }),
        );
      }).not.toThrow();
    }
    expect(() => {
      assertions.memberApproved(
        jsonCmd({
          configUrl,
          members: [
            { publicKey: ordinary.member, role: "member", pivot: true },
          ],
        }),
        ctx("members-after-writer", {
          "read-request-writer": jsonCmd(ordinary),
        }),
      );
    }).toThrow();

    // warmHeadFetched & warmHeadVerified
    const warmGetResult = {
      cid,
      targetCid: cid,
      directory: "/home/lab/warm-root",
    };
    expect(() => {
      assertions.warmHeadFetched(
        jsonCmd(warmGetResult),
        ctx("writer-warm-get", {
          "owner-initial-ready": jsonCmd(selfPivotStatus),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.warmHeadFetched(
        jsonCmd({ ...warmGetResult, cid: other }),
        ctx("writer-warm-get", {
          "owner-initial-ready": jsonCmd(selfPivotStatus),
        }),
      );
    }).toThrow();
    expect(() => {
      assertions.warmHeadVerified(
        jsonCmd({ cid }),
        ctx("writer-warm-verify", {
          "writer-warm-get": jsonCmd(warmGetResult),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.warmHeadVerified(
        jsonCmd({ cid: other }),
        ctx("writer-warm-verify", {
          "writer-warm-get": jsonCmd(warmGetResult),
        }),
      );
    }).toThrow();

    // pivotProfileDisabled, noPivotMembers, pivotDisabledStatus
    expect(() => {
      assertions.pivotProfileDisabled(jsonCmd({ pivot: false }));
    }).not.toThrow();
    expect(() => {
      assertions.pivotProfileDisabled(jsonCmd({ pivot: true }));
    }).toThrow();
    expect(() => {
      assertions.noPivotMembers(
        jsonCmd({
          configUrl,
          members: [
            { publicKey: "owner", role: "owner", pivot: false },
            { publicKey: ordinary.member, role: "member", pivot: false },
          ],
        }),
        ctx("members-pivot-disabled", {
          "owner-initial-ready": jsonCmd(selfPivotStatus),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.noPivotMembers(
        jsonCmd({
          configUrl,
          members: [
            { publicKey: "owner", role: "owner", pivot: true },
            { publicKey: ordinary.member, role: "member", pivot: false },
          ],
        }),
        ctx("members-pivot-disabled", {
          "owner-initial-ready": jsonCmd(selfPivotStatus),
        }),
      );
    }).toThrow();
    expect(() => {
      assertions.pivotDisabledStatus(
        jsonCmd(noPivotStatus),
        ctx("status-pivot-disabled", {
          "owner-initial-ready": jsonCmd(selfPivotStatus),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.pivotDisabledStatus(
        jsonCmd(selfPivotStatus),
        ctx("status-pivot-disabled", {
          "owner-initial-ready": jsonCmd(selfPivotStatus),
        }),
      );
    }).toThrow();

    // noteBuilt, noPivotDenied, noPivotHeadUnchanged
    expect(() => {
      assertions.noteBuilt(jsonCmd({ cid }));
    }).not.toThrow();
    expect(() => {
      assertions.noteBuilt(jsonCmd({ cid: "not-a-cid" }));
    }).toThrow();
    expect(() => {
      assertions.noPivotDenied(
        cmd("", "Error: No Pivot nodes are declared.", 1),
      );
    }).not.toThrow();
    expect(() => {
      assertions.noPivotDenied(
        cmd("", "Error: No Pivot nodes are declared.", 0),
      );
    }).toThrow();
    expect(() => {
      assertions.noPivotDenied(
        cmd("", `Content acquisition timed out for block ${cid}`, 1),
      );
    }).toThrow();
    expect(() => {
      assertions.noPivotHeadUnchanged(
        jsonCmd(noPivotStatus),
        ctx("no-pivot-head-unchanged", {
          "writer-warm-get": jsonCmd(warmGetResult),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.noPivotHeadUnchanged(
        jsonCmd(selfPivotStatus),
        ctx("no-pivot-head-unchanged", {
          "writer-warm-get": jsonCmd(warmGetResult),
        }),
      );
    }).toThrow();

    // ownerOnlyGrantDenied & grantHeadUnchanged
    expect(() => {
      assertions.ownerOnlyGrantDenied(
        cmd("", "Error: Only the pinned Owner can manage membership.", 1),
      );
    }).not.toThrow();
    expect(() => {
      assertions.ownerOnlyGrantDenied(
        cmd("", "Error: Only the pinned Owner can manage membership.", 0),
      );
    }).toThrow();
    expect(() => {
      assertions.grantHeadUnchanged(
        jsonCmd(noPivotStatus),
        ctx("grant-head-unchanged", {
          "no-pivot-head-unchanged": jsonCmd(noPivotStatus),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.grantHeadUnchanged(
        jsonCmd(makeStatus({ root: other })),
        ctx("grant-head-unchanged", {
          "no-pivot-head-unchanged": jsonCmd(noPivotStatus),
        }),
      );
    }).toThrow();

    // pivotProfileEnabled & activated
    expect(() => {
      assertions.pivotProfileEnabled(jsonCmd({ pivot: true }));
    }).not.toThrow();
    expect(() => {
      assertions.pivotProfileEnabled(jsonCmd({ pivot: false }));
    }).toThrow();
    expect(() => {
      assertions.activated(
        jsonCmd({ cid, targetCid: cid, directory: "/home/lab/root" }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.activated(
        jsonCmd({ cid, targetCid: other, directory: "/home/lab/root" }),
      );
    }).toThrow();

    // publishedViaReceipt & headDiffersFromPayload
    expect(() => {
      assertions.publishedViaReceipt(
        jsonCmd(
          { cid, contentCid: cid },
          "Received HEAD write receipt from Pivot",
        ),
        ctx("writer-publish", { "writer-build-note": jsonCmd({ cid }) }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.publishedViaReceipt(
        jsonCmd({ cid, contentCid: cid }, ""),
        ctx("writer-publish", { "writer-build-note": jsonCmd({ cid }) }),
      );
    }).toThrow();
    expect(() => {
      assertions.headDiffersFromPayload(
        jsonCmd(makeStatus({ root: other })),
        ctx("head-after-publish", { "writer-build-note": jsonCmd({ cid }) }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.headDiffersFromPayload(
        jsonCmd(makeStatus({ root: cid })),
        ctx("head-after-publish", { "writer-build-note": jsonCmd({ cid }) }),
      );
    }).toThrow();

    // excludeCompleted, epochAndHeadRotated, excludedMemberRemoved
    expect(() => {
      assertions.excludeCompleted(jsonCmd({ completed: true }));
    }).not.toThrow();
    expect(() => {
      assertions.excludeCompleted(jsonCmd({ completed: false }));
    }).toThrow();
    expect(() => {
      assertions.epochAndHeadRotated(
        jsonCmd(rotatedStatus),
        ctx("status-after-rotation", {
          "owner-ready": jsonCmd(selfPivotStatus),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.epochAndHeadRotated(
        jsonCmd(makeStatus({ epoch: 2, headId: "old" })),
        ctx("status-after-rotation", {
          "owner-ready": jsonCmd(selfPivotStatus),
        }),
      );
    }).toThrow();
    expect(() => {
      assertions.excludedMemberRemoved(
        jsonCmd({
          configUrl,
          members: [{ publicKey: "owner", role: "owner", pivot: true }],
        }),
        ctx("verify-rotated-members", {
          "members-after-excluded": jsonCmd({
            configUrl,
            members: [
              { publicKey: "owner", role: "owner", pivot: true },
              { publicKey: pivot.member, role: "member", pivot: true },
            ],
          }),
          "read-request-excluded": jsonCmd(pivot),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.excludedMemberRemoved(
        jsonCmd({
          configUrl,
          members: [
            { publicKey: "owner", role: "owner", pivot: true },
            { publicKey: pivot.member, role: "member", pivot: true },
          ],
        }),
        ctx("verify-rotated-members", {
          "members-after-excluded": jsonCmd({
            configUrl,
            members: [
              { publicKey: "owner", role: "owner", pivot: true },
              { publicKey: pivot.member, role: "member", pivot: true },
            ],
          }),
          "read-request-excluded": jsonCmd(pivot),
        }),
      );
    }).toThrow();

    // excludedSeesRotation, excludedPublishDenied, excludedHeadUnchanged
    expect(() => {
      assertions.excludedSeesRotation(
        jsonCmd(rotatedStatus),
        ctx("excluded-status-before", {
          "status-after-rotation": jsonCmd(rotatedStatus),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.excludedSeesRotation(
        jsonCmd(noPivotStatus),
        ctx("excluded-status-before", {
          "status-after-rotation": jsonCmd(rotatedStatus),
        }),
      );
    }).toThrow();
    expect(() => {
      assertions.excludedPublishDenied(cmd("", "Error: membership removed", 1));
    }).not.toThrow();
    expect(() => {
      assertions.excludedPublishDenied(cmd("", "Error: membership removed", 0));
    }).toThrow();
    expect(() => {
      assertions.excludedHeadUnchanged(
        jsonCmd(rotatedStatus),
        ctx("excluded-head-unchanged", {
          "excluded-status-before": jsonCmd(rotatedStatus),
        }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.excludedHeadUnchanged(
        jsonCmd(makeStatus({ epoch: 2, headId: "new", root: other })),
        ctx("excluded-head-unchanged", {
          "excluded-status-before": jsonCmd(rotatedStatus),
        }),
      );
    }).toThrow();

    // postRotationFetched & postRotationCidMatches
    expect(() => {
      assertions.postRotationFetched(
        jsonCmd({ cid, targetCid: cid, directory: "/home/lab/received" }),
        ctx("writer-get", { "writer-build-note": jsonCmd({ cid }) }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.postRotationFetched(
        jsonCmd({
          cid: other,
          targetCid: cid,
          directory: "/home/lab/received",
        }),
        ctx("writer-get", { "writer-build-note": jsonCmd({ cid }) }),
      );
    }).toThrow();
    expect(() => {
      assertions.postRotationCidMatches(
        jsonCmd({ cid }),
        ctx("writer-verify-cid", { "writer-build-note": jsonCmd({ cid }) }),
      );
    }).not.toThrow();
    expect(() => {
      assertions.postRotationCidMatches(
        jsonCmd({ cid: other }),
        ctx("writer-verify-cid", { "writer-build-note": jsonCmd({ cid }) }),
      );
    }).toThrow();
  });
});
