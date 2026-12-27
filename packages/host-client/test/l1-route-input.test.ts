import { describe, expect, it } from "vitest";
import {
  compact,
  optStr,
  optStrArray,
  parseActivitiesAttachBody,
  parseActivitiesHeartbeatBody,
  parseActivitiesLogsBody,
  parseActivitiesNotifyBody,
  parseActivitiesOpenBody,
  parseActivitiesRequestBody,
  parseActivitiesWaitBody,
  parseContentCommitBody,
  parseContentInspectBody,
  parseContentListBody,
  parseContentProbeBody,
  parseContentTargetQuery,
  parseNotesSetBody,
  parseRawEventFilter,
  parseServicesRegisterBody,
  parseServicesUpdateBody,
  parseTargetField,
  parseTrustApplyBody,
  parseTrustEvaluateBody,
  parseTrustInstallBody,
  parseTrustListBody,
  reqStr,
} from "../src/l1-route-input.js";

describe("l1-route-input parsers", { tags: ["unit"] }, () => {
  it("parses primitive helpers and rejects invalid inputs", () => {
    expect(reqStr({ a: "ok" }, "a")).toBe("ok");
    expect(() => reqStr({ a: "" }, "a")).toThrow();
    expect(() => reqStr({}, "a")).toThrow();

    expect(optStr({}, "a")).toBeUndefined();
    expect(optStr({ a: "x" }, "a")).toBe("x");
    expect(() => optStr({ a: 123 }, "a")).toThrow();

    expect(optStrArray({}, "a")).toBeUndefined();
    expect(optStrArray({ a: ["x", "y"] }, "a")).toEqual(["x", "y"]);
    expect(() => optStrArray({ a: "x" }, "a")).toThrow();
    expect(() => optStrArray({ a: [1] }, "a")).toThrow();

    expect(compact({ a: 1, b: undefined, c: "ok" })).toEqual({ a: 1, c: "ok" });
  });

  it("parses target fields and content target queries", () => {
    expect(parseTargetField({ root: null, path: "/a" })).toEqual({
      root: null,
      path: "/a",
    });
    expect(parseTargetField({ root: "bafy123", path: "/b" })).toEqual({
      root: "bafy123",
      path: "/b",
    });
    expect(() => parseTargetField(null)).toThrow();
    expect(() => parseTargetField([])).toThrow();
    expect(() => parseTargetField({ root: 1, path: "/a" })).toThrow();
    expect(() => parseTargetField({ root: null, path: 1 })).toThrow();

    expect(parseContentTargetQuery("?root=head&path=%2Fdoc.txt")).toEqual({
      root: null,
      path: "/doc.txt",
    });
    expect(parseContentTargetQuery("root=bafy1&path=%2Fdoc.txt")).toEqual({
      root: "bafy1",
      path: "/doc.txt",
    });
    expect(
      parseContentTargetQuery("?&&extra=1&flag&root=head&path=%2Fdoc.txt"),
    ).toEqual({
      root: null,
      path: "/doc.txt",
    });
    expect(() => parseContentTargetQuery("?root=head")).toThrow();
    expect(() => parseContentTargetQuery("?path=%2Fa")).toThrow();
    expect(() => parseContentTargetQuery("?root=head&path=%2Fa#frag")).toThrow(
      /fragment/,
    );
    expect(() => parseContentTargetQuery("?root=head&path=%2F%GG")).toThrow(
      /percent-encoding/,
    );
    expect(() =>
      parseContentTargetQuery("?root=head&root=head&path=%2Fa"),
    ).toThrow(/Duplicate query parameter/);
  });

  it("distinguishes literal JSON paths from single-pass HTTP queries", () => {
    for (const [encoded, path] of [
      ["%2FC%23%2F%2520literal.txt", "/C#/%20literal.txt"],
      ["%2FC%23%2F%20literal.txt", "/C#/ literal.txt"],
      ["%2Fnotes%2Fa%25GGb.txt", "/notes/a%GGb.txt"],
      ["%2Fa+b", "/a+b"],
      ["%2Fa%2Bb", "/a+b"],
    ]) {
      const target = { root: null, path };
      expect(parseTargetField(target)).toEqual(target);
      expect(parseContentTargetQuery(`root=head&path=${encoded}`)).toEqual(
        target,
      );
    }
  });

  it("enforces logical path limits in bytes and preserves valid astral characters", () => {
    const exact = `/${Array<string>(16).fill("x".repeat(255)).join("/")}`;
    const segments = "/a".repeat(256);
    const multibyte = `/${"\u00e9".repeat(127)}`;
    for (const path of [
      exact,
      segments,
      `${multibyte}#`,
      "/emoji-\u{1f680}%",
    ]) {
      expect(parseTargetField({ root: null, path }).path).toBe(path);
    }
    for (const path of [
      `${exact.slice(0, -1)}/a`,
      `${segments}/#`,
      `${multibyte}#%`,
      "/cafe\u0301#1.txt",
      "/issue #\ud800.md",
      "/100%\udc00.txt",
    ]) {
      expect(() => parseTargetField({ root: null, path })).toThrow();
    }
  });
  it("parses content inspect, list, probe, and commit bodies", () => {
    expect(
      parseContentInspectBody({ target: { root: null, path: "/" } }),
    ).toEqual({ target: { root: null, path: "/" } });

    expect(
      parseContentListBody({
        target: { root: null, path: "/" },
        after: "c1",
        limit: 10,
      }),
    ).toEqual({
      target: { root: null, path: "/" },
      after: "c1",
      limit: 10,
    });
    expect(
      parseContentListBody({
        target: { root: null, path: "/" },
        after: null,
        limit: 5,
      }),
    ).toEqual({ target: { root: null, path: "/" }, after: null, limit: 5 });
    expect(() =>
      parseContentListBody({
        target: { root: null, path: "/" },
        after: 123,
        limit: 5,
      }),
    ).toThrow();
    expect(() =>
      parseContentListBody({
        target: { root: null, path: "/" },
        after: null,
        limit: 1.5,
      }),
    ).toThrow();

    expect(parseContentProbeBody({ cids: ["bafy1", "bafy2"] })).toEqual({
      cids: ["bafy1", "bafy2"],
    });
    expect(() => parseContentProbeBody({ cids: "bad" })).toThrow();
    expect(() => parseContentProbeBody({ cids: [1] })).toThrow();

    expect(
      parseContentCommitBody({
        expectedHead: "bafy-base",
        changes: [],
      }),
    ).toEqual({ expectedHead: "bafy-base", changes: [] });
    expect(parseContentCommitBody({ expectedHead: null, changes: [] })).toEqual(
      { expectedHead: null, changes: [] },
    );
    expect(() =>
      parseContentCommitBody({ expectedHead: 123, changes: [] }),
    ).toThrow();
    expect(() =>
      parseContentCommitBody({ expectedHead: null, changes: "bad" }),
    ).toThrow();
  });

  it("parses raw event filters", () => {
    expect(parseRawEventFilter("?topics=*&sessions=*", undefined)).toEqual({
      topics: "*",
      sessions: "*",
      rawQuery: "topics=*&sessions=*",
    });
    expect(
      parseRawEventFilter("topics=trust.changed&flagonly&sessions=s1", "42"),
    ).toEqual({
      topics: "trust.changed",
      sessions: "s1",
      rawQuery: "topics=trust.changed&flagonly&sessions=s1",
      lastEventId: "42",
    });
    expect(parseRawEventFilter("", ["7"])).toEqual({
      topics: "",
      sessions: "",
      rawQuery: "",
      lastEventId: "7",
    });
  });

  it("parses services register/update and activities/notes bodies", () => {
    expect(
      parseServicesRegisterBody({
        serviceId: "svc1",
        appCid: "bafy-app",
        argvTemplate: ["--flag"],
        restartPolicy: "on-failure",
        contractVersion: "1",
      }),
    ).toEqual({
      serviceId: "svc1",
      appCid: "bafy-app",
      argvTemplate: ["--flag"],
      restartPolicy: "on-failure",
      contractVersion: "1",
    });

    expect(
      parseServicesUpdateBody({
        serviceId: "svc1",
        appCid: "bafy-app2",
        argvTemplate: [],
        restartPolicy: "never",
      }),
    ).toEqual({
      serviceId: "svc1",
      patch: {
        appCid: "bafy-app2",
        argvTemplate: [],
        restartPolicy: "never",
      },
    });

    expect(
      parseActivitiesOpenBody({
        appCid: "bafy-app",
        stableAppIdentity: "id1",
        targetId: "t1",
        canonicalTargetIdentity: "ct1",
        argv: ["a"],
        contractVersion: "1",
        singleton: true,
        forceNew: false,
        participantId: "p1",
        leaseTtlMs: 5000,
      }),
    ).toMatchObject({ appCid: "bafy-app", targetId: "t1", leaseTtlMs: 5000 });
    expect(parseActivitiesOpenBody({ appCid: "bafy-app" })).toMatchObject({
      appCid: "bafy-app",
      targetId: null,
      canonicalTargetIdentity: null,
      leaseTtlMs: undefined,
    });

    expect(
      parseActivitiesAttachBody({
        activityId: "act-1",
        participantId: "p1",
        leaseTtlMs: 1000,
      }),
    ).toEqual({ activityId: "act-1", participantId: "p1", leaseTtlMs: 1000 });
    expect(
      parseActivitiesAttachBody({ activityId: "act-1", participantId: "p1" }),
    ).toEqual({ activityId: "act-1", participantId: "p1" });

    expect(
      parseActivitiesHeartbeatBody({ attachmentId: "att-1", leaseTtlMs: 2000 }),
    ).toEqual({ attachmentId: "att-1", leaseTtlMs: 2000 });
    expect(parseActivitiesHeartbeatBody({ attachmentId: "att-1" })).toEqual({
      attachmentId: "att-1",
    });

    expect(
      parseActivitiesRequestBody({
        activityId: "act-1",
        payload: { kind: "json", value: 1 },
        timeoutMilliseconds: 500,
        expectedSessionId: "sess-1",
      }),
    ).toEqual({
      activityId: "act-1",
      payload: { kind: "json", value: 1 },
      timeoutMilliseconds: 500,
      expectedSessionId: "sess-1",
    });
    expect(
      parseActivitiesRequestBody({ activityId: "act-1", payload: null }),
    ).toEqual({ activityId: "act-1", payload: null });
    expect(() =>
      parseActivitiesRequestBody({
        activityId: "act-1",
        payload: null,
        expectedSessionId: 123,
      }),
    ).toThrow();

    expect(
      parseActivitiesNotifyBody({ activityId: "act-1", payload: null }),
    ).toEqual({ activityId: "act-1", payload: null });
    expect(
      parseActivitiesNotifyBody({
        activityId: "act-1",
        payload: { data: "e30" },
        expectedSessionId: "sess-2",
      }),
    ).toEqual({
      activityId: "act-1",
      payload: { data: "e30" },
      expectedSessionId: "sess-2",
    });
    expect(() =>
      parseActivitiesNotifyBody({
        activityId: "act-1",
        payload: null,
        expectedSessionId: "",
      }),
    ).toThrow();

    expect(
      parseActivitiesLogsBody({ activityId: "act-1", offset: "10", limit: 50 }),
    ).toEqual({ activityId: "act-1", offset: "10", limit: 50 });
    expect(parseActivitiesLogsBody({ activityId: "act-1" })).toEqual({
      activityId: "act-1",
      offset: null,
    });

    expect(
      parseActivitiesWaitBody({
        activityId: "act-1",
        afterSeq: 5,
        timeoutMs: 1000,
        maxBytes: 4096,
        snapshotTail: 10,
      }),
    ).toEqual({
      activityId: "act-1",
      afterSeq: 5,
      timeoutMs: 1000,
      maxBytes: 4096,
      snapshotTail: 10,
    });
    expect(
      parseActivitiesWaitBody({ activityId: "act-1", afterSeq: null }),
    ).toEqual({ activityId: "act-1" });
    expect(() =>
      parseActivitiesWaitBody({ activityId: "act-1", timeoutMs: 1.5 }),
    ).toThrow(/safe integer/);
    expect(() =>
      parseActivitiesWaitBody({ activityId: "act-1", maxBytes: "10" }),
    ).toThrow(/safe integer/);

    expect(
      parseNotesSetBody({
        activityId: "act-1",
        operationId: "op-1",
        expectedVersion: 0,
        text: "hello",
        author: "alice",
      }),
    ).toEqual({
      activityId: "act-1",
      operationId: "op-1",
      expectedVersion: 0,
      text: "hello",
      author: "alice",
    });
    expect(
      parseNotesSetBody({
        activityId: "act-1",
        operationId: "op-2",
        text: null,
      }),
    ).toEqual({
      activityId: "act-1",
      operationId: "op-2",
      expectedVersion: -1,
      text: null,
    });
    expect(() =>
      parseNotesSetBody({
        activityId: "act-1",
        operationId: "op-3",
        text: 123,
      }),
    ).toThrow();
  });

  it("parses trust evaluate, list, install, and apply bodies", () => {
    expect(
      parseTrustEvaluateBody({ appCid: "bafy1", deviceId: "dev-1" }),
    ).toEqual({ appCid: "bafy1", deviceId: "dev-1" });
    expect(parseTrustEvaluateBody({ appCid: "bafy1" })).toEqual({
      appCid: "bafy1",
    });
    expect(parseTrustListBody({ kind: "all" })).toEqual({ kind: "all" });
    expect(parseTrustInstallBody({ roster: "jws-1" })).toEqual({
      roster: "jws-1",
    });

    expect(parseTrustApplyBody({ decision: "dec-1" }, false)).toEqual({
      decision: "dec-1",
    });
    expect(parseTrustApplyBody({ roster: "jws-2" }, true)).toEqual({
      roster: "jws-2",
    });
    expect(() =>
      parseTrustApplyBody({ decision: "d", roster: "r" }, true),
    ).toThrow();
    expect(() => parseTrustApplyBody({ roster: "jws-2" }, false)).toThrow();
    expect(() => parseTrustApplyBody({ roster: "   " }, true)).toThrow();
    expect(() => parseTrustApplyBody({}, false)).toThrow();
    expect(() =>
      parseTrustApplyBody({ decision: "d", root: "did:key:zExtra" }, true),
    ).toThrow(/Unknown field "root"/);
    expect(() =>
      parseTrustApplyBody({ roster: "jws-2", path: "/etc/passwd" }, true),
    ).toThrow(/Unknown field "path"/);
  });
});
