import { describe, expect, test } from "vitest";
import { fixtures, payload } from "../src/fixtures.mjs";

const actual = (value: unknown) => ({
  exitCode: 0,
  stdout: JSON.stringify(value),
  stderr: "",
});
const fixture = await fixtures();
const head = `bafybei${"a".repeat(52)}`;
const url = "https://variables.test:8787/v1/scope/config";
describe("trusted roundtrip assertions", { tags: ["release-e2e"] }, () => {
  test("rejects unsuccessful commands, malformed envelopes and invalid public origins", async () => {
    const a = await import("../src/assertions.mjs");
    expect(() => {
      a.succeeds({ ...actual({}), exitCode: 1 });
    }).toThrow();
    expect(() => a.result(actual([]))).toThrow();
    expect(() => a.result({ ...actual({}), stdout: "noise" })).toThrow();
    expect(() => {
      a.created(actual({ configUrl: url }));
    }).not.toThrow();
    expect(() => {
      a.created(actual({ configUrl: "https://other.invalid" }));
    }).toThrow();
    const swarm = {
      role: "pivot",
      running: true,
      receiptRpc: { active: true },
      sync: { lastSuccessAt: "2026-12-02T00:00:00Z" },
    };
    expect(() => {
      a.pivotReady(actual({ v: 1, swarms: [swarm] }));
    }).not.toThrow();
    expect(() => {
      a.pivotReady(
        actual({ v: 1, swarms: [{ ...swarm, receiptRpc: { active: false } }] }),
      );
    }).toThrow();
  });
  test("separates exact snapshot payloads from HEAD and rejects stale discovery", async () => {
    const a = await import("../src/assertions.mjs");
    const published = {
      app: { cid: fixture.app.cid, contentCid: fixture.app.cid },
      content: { cid: fixture.content.cid, contentCid: fixture.content.cid },
      head: { root: head },
    };
    await expect(a.published(actual(published))).resolves.toBeUndefined();
    await expect(
      a.published(actual({ ...published, head: { root: fixture.app.cid } })),
    ).rejects.toThrow();
    await expect(
      a.published(
        actual({
          ...published,
          content: { cid: fixture.content.cid, contentCid: head },
        }),
      ),
    ).rejects.toThrow();
    const match = {
      swarm: url,
      name: "apps/calculator",
      kind: "bundle",
      targetCid: fixture.app.cid,
      reference: `ipab://${encodeURIComponent(url)}/apps/calculator`,
    };
    const discovery = {
      search: { matches: [match], swarms: [{ headCid: head }] },
      creation: { configUrl: url },
      head: { root: head },
    };
    await expect(a.discovered(actual(discovery))).resolves.toBeUndefined();
    await expect(
      a.discovered(
        actual({
          ...discovery,
          search: {
            matches: [match],
            swarms: [{ headCid: fixture.content.cid }],
          },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      a.discovered(
        actual({
          ...discovery,
          search: {
            matches: [{ ...match, targetCid: head }],
            swarms: [{ headCid: head }],
          },
        }),
      ),
    ).rejects.toThrow();
    const download = {
      get: {
        cid: fixture.content.cid,
        targetCid: fixture.content.cid,
        directory: "/home/lab/input",
      },
      payload,
    };
    await expect(a.downloaded(actual(download))).resolves.toBeUndefined();
    await expect(
      a.downloaded(actual({ ...download, payload: payload.trim() })),
    ).rejects.toThrow();
  });
  test("rejects wrong execution argv, arithmetic, browser mode and unsuccessful persistent results", async () => {
    const a = await import("../src/assertions.mjs");
    const output = {
      inputCid: fixture.content.cid,
      message: "Swarm Node roundtrip — exact UTF-8",
      sum: 31,
      mode: "headless",
      browserOpened: false,
      argv: [fixture.content.cid],
      outputCid: fixture.content.cid,
    };
    await expect(a.opened(actual(output))).resolves.toBeUndefined();
    await expect(
      a.executed(actual({ ...output, argv: [...output.argv, "--no-open"] })),
    ).resolves.toBeUndefined();
    for (const mutation of [
      { sum: 30 },
      { browserOpened: true },
      { outputCid: head },
      { argv: [] },
    ])
      await expect(
        a.opened(actual({ ...output, ...mutation })),
      ).rejects.toThrow();
    const run = {
      appCid: fixture.app.cid,
      outputCid: fixture.content.cid,
      status: "succeeded",
      appExitCode: 0,
      error: null,
      retention: { state: "retained" },
    };
    const history = {
      items: [
        { ...run, id: "exec-id", origin: "exec" },
        { ...run, id: "open-id", origin: "open" },
      ],
    };
    await expect(
      a.history(actual({ ...history, details: history.items })),
    ).resolves.toBeUndefined();
    await expect(
      a.history(
        actual({
          ...history,
          details: [
            { ...run, id: "exec-id", origin: "exec" },
            { ...run, id: "open-id", origin: "open", appExitCode: 9 },
          ],
        }),
      ),
    ).rejects.toThrow();
    await expect(a.history(actual(history))).rejects.toThrow();
    await expect(
      a.history(
        actual({
          ...history,
          details: [{ ...run, id: "wrong" }, history.items[1]],
        }),
      ),
    ).rejects.toThrow();
  });
});
