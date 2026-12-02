import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "vitest";

const cid = "bafybei" + "a".repeat(52);
const other = "bafybei" + "b".repeat(52);
const configUrl =
  "https://variables.test:8787/v1/abcdef1234567890/abcdef1234567890";
function request(role = "ordinary") {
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
const result = (value: unknown) => ({
  exitCode: 0,
  stdout: JSON.stringify(value),
  stderr: "",
});
describe("role boundary evidence", { tags: ["release-e2e"] }, () => {
  test("accepts each meaningful proof and rejects altered authorization, signatures, HEAD and bytes", async () => {
    const { evidence, succeeds } = await import("../src/assertions.mjs");
    const ordinary = request(),
      pivot = request("pivot");
    const before = {
      epoch: 1,
      headId: "old",
      members: [{ publicKey: "owner" }, { publicKey: pivot.member }],
      root: cid,
      networking: { pivots: [] },
    };
    const after = {
      epoch: 2,
      headId: "new",
      members: [{ publicKey: "owner" }],
      root: cid,
      networking: { pivots: [] },
    };
    const examples = [
      { kind: "created", result: { configUrl } },
      ...[ordinary, pivot].map((r) => ({
        kind: "request",
        request: r,
        result: {
          member: r.member,
          file: `/home/lab/${r.role === "pivot" ? "excluded" : "writer"}-request.json`,
        },
      })),
      ...[ordinary, pivot].map((r) => ({
        kind: "approval",
        request: r,
        result: { configUrl },
        config: {
          v: 3,
          members: [
            {
              publicKey: r.member,
              role: r.role,
              pivotAuthority: r.role === "pivot" ? {} : undefined,
            },
          ],
        },
      })),
      { kind: "profile", result: { pivot: true } },
      {
        kind: "ready",
        swarm: {
          running: true,
          role: "pivot",
          receiptRpc: { active: true },
          sync: { lastSuccessAt: "2026-12-02T00:00:00Z" },
        },
      },
      {
        kind: "activated",
        result: { cid, targetCid: cid, directory: "/home/lab/root" },
      },
      {
        kind: "warm",
        result: { cid, targetCid: cid, directory: "/home/lab/warm-root" },
        rebuilt: { cid },
        before,
        after: before,
        state: { v: 7, configUrl },
        configUrl,
      },
      {
        kind: "disabled",
        result: { pivot: false },
        config: {
          v: 3,
          owner: "owner",
          members: [
            { publicKey: "owner", role: "ordinary" },
            { publicKey: ordinary.member, role: "ordinary" },
          ],
        },
        stoppedPid: 123,
        daemonStopped: true,
        before,
        after: before,
      },
      {
        kind: "published",
        result: {
          exitCode: 0,
          stderr: "Received HEAD write receipt from Pivot",
        },
        published: { cid, contentCid: cid },
        build: { cid },
        head: { root: other },
      },
      {
        kind: "rotated",
        result: { completed: true },
        before,
        after,
        member: pivot.member,
      },
      ...[
        ["no-pivot", "No Pivot nodes"],
        ["owner", "Only the pinned Owner"],
        ["excluded", "membership removed"],
      ].map(([reason, stderr]) => ({
        kind: "denied",
        reason,
        result: { exitCode: 1, stderr },
        before,
        after,
        warm: { root: cid },
      })),
      {
        kind: "download",
        result: { cid, targetCid: cid },
        build: { cid },
        rebuilt: { cid },
        content: "member role boundary — exact bytes\n",
      },
    ];
    for (const example of examples)
      expect(() => {
        evidence(result(example));
      }).not.toThrow();
    const invalid = [
      null,
      { kind: "unknown" },
      {
        kind: "warm",
        result: { cid, targetCid: cid, directory: "/home/lab/warm-root" },
        rebuilt: { cid: other },
        before,
        after: before,
        state: { v: 7, configUrl },
        configUrl,
      },
      {
        kind: "disabled",
        result: { pivot: false },
        config: {
          v: 3,
          owner: "owner",
          members: [
            { publicKey: "owner", role: "pivot" },
            { publicKey: ordinary.member, role: "ordinary" },
          ],
        },
        stoppedPid: 123,
        daemonStopped: true,
        before,
        after: before,
      },
      ...[
        {
          stderr: "Content acquisition timed out for block " + cid,
          pivots: [],
        },
        { stderr: "No Pivot nodes", pivots: [{ publicKey: "still-declared" }] },
      ].map(({ stderr, pivots }) => ({
        kind: "denied",
        reason: "no-pivot",
        result: { exitCode: 1, stderr },
        before: { ...before, networking: { pivots } },
        after,
        warm: { root: cid },
      })),
      {
        kind: "request",
        request: { ...ordinary, signature: "forged" },
        result: {},
      },
      {
        kind: "approval",
        request: ordinary,
        result: { configUrl },
        config: { members: [] },
      },
      {
        kind: "approval",
        request: ordinary,
        result: { configUrl },
        config: {
          members: [
            { publicKey: ordinary.member, role: "pivot", pivotAuthority: {} },
          ],
        },
      },
      {
        kind: "denied",
        reason: "no-pivot",
        result: { exitCode: 0, stderr: "No Pivot nodes" },
        before,
        after,
      },
      {
        kind: "denied",
        reason: "excluded",
        result: { exitCode: 1, stderr: "membership removed" },
        before,
        after: { ...after, root: other },
      },
      {
        kind: "rotated",
        result: { completed: true },
        before,
        after: { ...after, headId: "old" },
        member: pivot.member,
      },
      {
        kind: "published",
        result: { exitCode: 0, stderr: "" },
        published: { cid, contentCid: cid },
        build: { cid },
        head: { root: cid },
      },
      {
        kind: "download",
        result: { cid, targetCid: cid },
        build: { cid },
        rebuilt: { cid },
        content: "wrong bytes",
      },
    ];
    for (const example of invalid)
      expect(() => {
        evidence(result(example));
      }).toThrow();
    expect(() => {
      succeeds({ ...result({}), exitCode: 1, stderr: "diagnostic" });
    }).toThrow("diagnostic");
  });
});
