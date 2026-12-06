import { generateKeyPairSync, sign } from "node:crypto";
import type { AssertionContext, CommandResult } from "@ipab/testlab";
import { describe, expect, test } from "vitest";

const cid = "bafybei" + "a".repeat(52);
const other = "bafybei" + "b".repeat(52);
const head = "bafybei" + "c".repeat(52);
const configUrl =
  "https://variables.test:8787/v1/abcdef1234567890/abcdef1234567890";

const ok = (stdout: string, stderr = ""): CommandResult => ({
  exitCode: 0,
  stdout,
  stderr,
});

function ctx(
  id: string,
  steps: Record<string, CommandResult> = {},
): AssertionContext {
  return {
    step: {
      id,
      client: "pivot",
      run: "true",
      expected: "test",
      assert: ["succeeds"],
    },
    steps,
  };
}

function formatMeta(meta: {
  started: number;
  ended: number;
  exitCode: number;
}): string {
  return `started=${meta.started}\nended=${meta.ended}\nexitCode=${meta.exitCode}\n`;
}

describe(
  "conflict and exact-old CAS assertions",
  { tags: ["release-e2e"] },
  () => {
    test("validates onboarding, history decoupling, overlapping race, and exact-old/stale CAS", async () => {
      const assertions = await import("../src/assertions.mjs");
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

      expect(() => {
        assertions.created(ok(JSON.stringify({ configUrl }) + "\n"));
      }).not.toThrow();
      expect(() => {
        assertions.created(ok(JSON.stringify({ configUrl: "http://bad" })));
      }).toThrow();

      const readyStatus = {
        root: head,
        networking: {
          daemon: {
            status: "current",
            verifiedAt: "2026-12-02T00:00:00Z",
            error: null,
          },
          pivots: [{ pivot: true, localStatus: "self" }],
        },
      };
      expect(() => {
        assertions.pivotReady(ok(JSON.stringify(readyStatus) + "\n"));
      }).not.toThrow();
      expect(() => {
        assertions.pivotReady(
          ok(
            JSON.stringify({
              ...readyStatus,
              networking: {
                ...readyStatus.networking,
                daemon: { ...readyStatus.networking.daemon, status: "stale" },
              },
            }),
          ),
        );
      }).toThrow();

      expect(() => {
        assertions.built(ok(JSON.stringify({ cid }) + "\n"));
      }).not.toThrow();
      expect(() => {
        assertions.built(ok(JSON.stringify({ cid: "not-a-cid" })));
      }).toThrow();

      const historySteps = {
        "history-content": ok(JSON.stringify({ cid }) + "\n"),
      };
      expect(() => {
        assertions.historyPublished(
          ok(JSON.stringify({ cid: other, contentCid: cid }) + "\n"),
          ctx("history-publish", historySteps),
        );
      }).not.toThrow();
      expect(() => {
        assertions.historyPublished(
          ok(JSON.stringify({ cid: other, contentCid: cid }) + "\n"),
          ctx("history-publish", {}),
        );
      }).toThrow(/Missing prior step result/);

      expect(() => {
        assertions.historyEvicted(
          ok(`${JSON.stringify({ Ref: other })}\n`),
          ctx("history-evict", historySteps),
        );
      }).not.toThrow();
      expect(() => {
        assertions.historyEvicted(
          ok(`${JSON.stringify({ Ref: cid })}\n`),
          ctx("history-evict", historySteps),
        );
      }).toThrow();
      expect(() => {
        assertions.historyEvicted(
          ok(`${JSON.stringify({ Error: "boom" })}\n`),
          ctx("history-evict", historySteps),
        );
      }).toThrow();

      expect(() => {
        assertions.historyUnavailable({
          exitCode: 1,
          stdout: "",
          stderr: "Error: Cannot read or verify bundle content.",
        });
      }).not.toThrow();
      expect(() => {
        assertions.historyUnavailable(ok(""));
      }).toThrow();

      const onboardingSteps = {
        create: ok(JSON.stringify({ configUrl }) + "\n"),
        "request-a": ok(JSON.stringify({ member: body.member }) + "\n"),
        "request-file-a": ok(JSON.stringify(request) + "\n"),
      };
      expect(() => {
        assertions.requested(
          ok(JSON.stringify(request) + "\n"),
          ctx("request-file-a", onboardingSteps),
        );
      }).not.toThrow();
      expect(() => {
        assertions.approved(
          ok(JSON.stringify({ configUrl }) + "\n"),
          ctx("approve-a", onboardingSteps),
        );
      }).not.toThrow();
      expect(() => {
        assertions.approved(
          ok(JSON.stringify({ configUrl }) + "\n"),
          ctx("approve-a", {
            ...onboardingSteps,
            "request-file-a": ok(
              JSON.stringify({ ...request, signature: "forged" }) + "\n",
            ),
          }),
        );
      }).toThrow();

      expect(() => {
        assertions.activated(
          ok(
            JSON.stringify({
              cid,
              targetCid: cid,
              directory: "/home/lab/root",
            }) + "\n",
          ),
        );
      }).not.toThrow();

      expect(() => {
        assertions.gateCreated(ok("1796230858286\n"));
      }).not.toThrow();
      expect(() => {
        assertions.gateCreated(ok("0\n"));
      }).toThrow();

      const gateSteps = { "race-gate": ok("1796230858286\n") };
      expect(() => {
        assertions.launched(
          ok("pid=326\ngate=1796230858286\n"),
          ctx("launch-a", gateSteps),
        );
      }).not.toThrow();
      expect(() => {
        assertions.launched(
          ok("bad-line\ngate=1\n"),
          ctx("launch-a", gateSteps),
        );
      }).toThrow();
      expect(() => {
        assertions.launched(
          ok("pid=326\ngate=999\n"),
          ctx("launch-a", gateSteps),
        );
      }).toThrow();

      const metaA = { started: 10, ended: 30, exitCode: 0 };
      const metaB = { started: 15, ended: 35, exitCode: 3 };
      const conflictErr = `Error: Path "notes/race" already exists with CID ${cid}; use --expect ${cid} or --replace.`;

      expect(() => {
        assertions.collected(ok(formatMeta(metaA)));
        assertions.collected(ok(formatMeta(metaB)));
      }).not.toThrow();
      expect(() => {
        assertions.collected(ok(formatMeta({ ...metaA, exitCode: 1 })));
      }).toThrow();

      const baseConflictSteps = (
        overrides: Partial<Record<string, CommandResult>> = {},
      ): Record<string, CommandResult> => ({
        "collect-a": ok(formatMeta(metaA)),
        "content-a": ok(JSON.stringify({ cid }) + "\n"),
        "race-stdout-a": ok(JSON.stringify({ cid }) + "\n"),
        "race-stderr-a": ok(""),
        "collect-b": ok(formatMeta(metaB)),
        "content-b": ok(JSON.stringify({ cid: other }) + "\n"),
        "race-stdout-b": ok(""),
        "race-stderr-b": ok(conflictErr),
        "race-head": ok(JSON.stringify({ root: head }) + "\n"),
        "race-winner": ok(JSON.stringify({ cid, targetCid: cid }) + "\n"),
        ...overrides,
      });

      expect(() => {
        assertions.verifyConflict(
          ok("CAS contender a — exact bytes\n"),
          ctx("verify-conflict", baseConflictSteps()),
        );
        assertions.verifyConflict(
          ok("CAS contender b — exact bytes\n"),
          ctx(
            "verify-conflict",
            baseConflictSteps({
              "collect-a": ok(formatMeta({ ...metaA, exitCode: 3 })),
              "race-stdout-a": ok(""),
              "race-stderr-a": ok(conflictErr),
              "collect-b": ok(formatMeta({ ...metaB, exitCode: 0 })),
              "race-stdout-b": ok(JSON.stringify({ cid: other }) + "\n"),
              "race-stderr-b": ok(""),
              "race-winner": ok(
                JSON.stringify({ cid: other, targetCid: other }) + "\n",
              ),
            }),
          ),
        );
      }).not.toThrow();

      for (const [content, overrides] of [
        [
          "CAS contender a — exact bytes\n",
          { "collect-b": ok(formatMeta({ ...metaB, started: 31 })) },
        ],
        [
          "CAS contender a — exact bytes\n",
          {
            "collect-b": ok(formatMeta({ ...metaB, exitCode: 0 })),
            "race-stdout-b": ok(JSON.stringify({ cid: other }) + "\n"),
          },
        ],
        [
          "CAS contender a — exact bytes\n",
          { "race-stderr-b": ok("network unavailable") },
        ],
        ["wrong bytes", {}],
        [
          "CAS contender a — exact bytes\n",
          {
            "race-winner": ok(
              JSON.stringify({ cid: other, targetCid: other }) + "\n",
            ),
          },
        ],
      ] as ReadonlyArray<[string, Partial<Record<string, CommandResult>>]>) {
        expect(() => {
          assertions.verifyConflict(
            ok(content),
            ctx("verify-conflict", baseConflictSteps(overrides)),
          );
        }).toThrow();
      }

      const replacementSteps = {
        "race-winner": ok(JSON.stringify({ cid, targetCid: cid }) + "\n"),
        "content-a": ok(JSON.stringify({ cid }) + "\n"),
        "exact-old-cas": ok(
          JSON.stringify({ cid: other, contentCid: cid }) + "\n",
        ),
        "replacement-head": ok(JSON.stringify({ root: head }) + "\n"),
      };
      expect(() => {
        assertions.replaced(
          ok(JSON.stringify({ cid: other, contentCid: cid }) + "\n"),
          ctx("exact-old-cas", replacementSteps),
        );
        assertions.replacementHead(
          ok(JSON.stringify({ root: head }) + "\n"),
          ctx("replacement-head", replacementSteps),
        );
      }).not.toThrow();
      expect(() => {
        assertions.replacementHead(
          ok(JSON.stringify({ root: other }) + "\n"),
          ctx("replacement-head", replacementSteps),
        );
      }).toThrow();

      expect(() => {
        assertions.staleConflict({
          exitCode: 3,
          stdout: "",
          stderr: "Error: Edit conflict for notes/race",
        });
      }).not.toThrow();
      expect(() => {
        assertions.staleConflict(ok(""));
      }).toThrow();

      const staleSteps = (
        overrides: Partial<Record<string, CommandResult>> = {},
      ): Record<string, CommandResult> => ({
        ...replacementSteps,
        "before-stale-head": ok(JSON.stringify({ root: head }) + "\n"),
        "after-stale-head": ok(JSON.stringify({ root: head }) + "\n"),
        "after-stale-get": ok(JSON.stringify({ cid, targetCid: other }) + "\n"),
        ...overrides,
      });

      expect(() => {
        assertions.stalePreserved(
          ok("CAS contender a — exact bytes\n"),
          ctx("stale-cas-preserved", staleSteps()),
        );
      }).not.toThrow();
      expect(() => {
        assertions.stalePreserved(
          ok("CAS contender a — exact bytes\n"),
          ctx(
            "stale-cas-preserved",
            staleSteps({
              "after-stale-head": ok(JSON.stringify({ root: other }) + "\n"),
            }),
          ),
        );
      }).toThrow();
      expect(() => {
        assertions.stalePreserved(
          ok("CAS contender a — exact bytes\n"),
          ctx(
            "stale-cas-preserved",
            staleSteps({
              "after-stale-get": ok(
                JSON.stringify({ cid, targetCid: cid }) + "\n",
              ),
            }),
          ),
        );
      }).toThrow();

      expect(() => {
        assertions.succeeds({ exitCode: 2, stdout: "", stderr: "diagnostic" });
      }).toThrow("diagnostic");
    });
  },
);
