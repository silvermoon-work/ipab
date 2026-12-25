import { expect, it } from "vitest";
import { createOpenActivityRequest } from "../src/open-request.js";

it(
  "keeps the explicit target identity and caller's lease and session policy",
  { tags: ["unit"] },
  () => {
    const input = {
      appCid: "example-app",
      targetId: "/ipab/apps/system-console",
      argv: ["--app-cid", "example-app", "example-target"],
      singleton: true,
      forceNew: false,
      participantId: "tray-example",
      leaseTtlMs: 2000,
    };
    expect(createOpenActivityRequest(input)).toEqual({
      ...input,
      canonicalTargetIdentity: input.targetId,
    });
  },
);
