import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "vitest";

const cid = "bafybei" + "a".repeat(52),
  other = "bafybei" + "b".repeat(52),
  head = "bafybei" + "c".repeat(52);
const configUrl =
  "https://variables.test:8787/v1/abcdef1234567890/abcdef1234567890";
const actual = (value: unknown) => ({
  exitCode: 0,
  stdout: JSON.stringify(value),
  stderr: "",
});
describe(
  "conflict and exact-old CAS evidence",
  { tags: ["release-e2e"] },
  () => {
    test("accepts real overlap and rejects sequential, double-win, stale-HEAD and corrupted-byte proofs", async () => {
      const { evidence, succeeds } = await import("../src/assertions.mjs");
      const pair = generateKeyPairSync("ed25519");
      const body = {
        v: 2,
        requestedAt: "2026-12-02T00:00:00Z",
        configUrl,
        owner: "owner",
        member: pair.publicKey.export({ format: "jwk" }).x!,
        role: "ordinary",
      };
      const request = {
        ...body,
        signature: sign(
          null,
          Buffer.from(JSON.stringify(["IPAB-REQUEST/2", body])),
          pair.privateKey,
        ).toString("base64url"),
      };
      const a = {
        started: 10,
        ended: 30,
        exitCode: 0,
        stdout: JSON.stringify({ cid, contentCid: cid }),
        stderr: "",
        build: { cid },
      };
      const b = {
        started: 15,
        ended: 35,
        exitCode: 3,
        stdout: "",
        stderr: "Error: Edit conflict for notes/race; requires EXACT_OLD_CID",
        build: { cid: other },
      };
      const race = {
        kind: "race",
        a,
        b,
        head: { root: head },
        result: { cid, targetCid: cid },
        content: "CAS contender a — exact bytes\n",
      };
      const replacement = {
        result: { cid: other, contentCid: cid },
        head: { root: head },
      };
      const stale = {
        kind: "stale",
        result: { exitCode: 3, stderr: "Error: Edit conflict for notes/race" },
        before: { root: head },
        after: { root: head },
        get: { cid, targetCid: other },
        replacement,
        content: "CAS contender a — exact bytes\n",
      };
      const examples = [
        { kind: "created", result: { configUrl } },
        { kind: "request", request, result: { member: body.member } },
        { kind: "approved", request, result: { configUrl } },
        {
          kind: "activated",
          result: { cid, targetCid: cid, directory: "/home/lab/root" },
        },
        {
          kind: "ready",
          swarm: {
            running: true,
            receiptRpc: { active: true },
            sync: { lastSuccessAt: "2026-12-02T00:00:00Z" },
          },
        },
        { kind: "built", build: { cid } },
        {
          kind: "history",
          build: { cid },
          result: { cid: other, contentCid: cid },
        },
        {
          kind: "unavailable",
          history: { build: { cid } },
          probe: { exitCode: 1, stderr: "not found" },
          absent: true,
        },
        { kind: "gate", gate: { at: 1 } },
        { kind: "launched", pid: 1, gate: 1, cid },
        { kind: "collected", race: a },
        { kind: "collected", race: b },
        { kind: "saved" },
        race,
        {
          ...race,
          a: { ...a, exitCode: 3, stderr: b.stderr },
          b: {
            ...b,
            exitCode: 0,
            stdout: JSON.stringify({ cid: other }),
            build: { cid: other },
          },
          result: { cid: other, targetCid: other },
          content: "CAS contender b — exact bytes\n",
        },
        {
          kind: "replaced",
          result: { cid: other, contentCid: cid },
          build: { cid },
          head: { root: head },
          old: cid,
        },
        stale,
      ];
      for (const e of examples)
        expect(() => {
          evidence(actual(e));
        }).not.toThrow();
      for (const e of [
        { kind: "unknown" },
        { ...race, b: { ...b, started: 31 } },
        { ...race, b: { ...b, exitCode: 0 } },
        { ...race, b: { ...b, stderr: "network unavailable" } },
        { ...race, content: "wrong bytes" },
        { ...race, result: { cid: other, targetCid: other } },
        { ...stale, after: { root: other } },
        { ...stale, get: { cid, targetCid: cid } },
        {
          kind: "unavailable",
          history: { build: { cid } },
          probe: { exitCode: 0, stderr: "" },
          absent: true,
        },
        {
          kind: "approved",
          request: { ...request, signature: "forged" },
          result: { configUrl },
        },
        { kind: "built", build: { cid: "not-a-cid" } },
      ])
        expect(() => {
          evidence(actual(e));
        }).toThrow();
      expect(() => {
        succeeds({ ...actual({}), exitCode: 2, stderr: "diagnostic" });
      }).toThrow("diagnostic");
    });
  },
);
