import { describe, expect, it, vi } from "vitest";
import { runSessionCommand } from "../src/cli/session-commands.js";
import type { CliCommandContext } from "../src/cli/context.js";
import type { WorkbenchClient } from "@ipab/host-client";

function makeCtx(
  activityWait: WorkbenchClient["activityWait"],
  options: Record<string, string | boolean | undefined>,
  json: boolean,
): {
  ctx: CliCommandContext;
  emitted: Array<{ data: unknown; text: string }>;
} {
  const emitted: Array<{ data: unknown; text: string }> = [];
  const client = {
    activityWait,
  } as unknown as WorkbenchClient;
  const ctx = {
    parsed: {
      path: "session wait",
      positional: ["act-1"],
      options,
      json,
    },
    env: {},
    target: { kind: "local" as const },
    first: "act-1",
    json,
    withWorkbench: async (fn: (c: WorkbenchClient) => Promise<unknown>) =>
      fn(client),
    emit: (data: unknown, text: string) => {
      emitted.push({ data, text });
    },
    syntax: (message: string) => {
      throw new Error(message);
    },
    stdout: { write: vi.fn() },
    stderr: { write: vi.fn() },
  } as unknown as CliCommandContext;
  return { ctx, emitted };
}

describe("ipab session wait", { tags: ["unit"] }, () => {
  it("drains multi-page results with snapshotTail and timeoutMs=0", async () => {
    const calls: unknown[] = [];
    const activityWait = vi.fn().mockImplementation((input) => {
      calls.push(input);
      if (calls.length === 1) {
        return Promise.resolve({
          activityId: "act-1",
          events: [
            {
              seq: 1,
              activityId: "act-1",
              kind: "message",
              at: "2026-01-01T00:00:01.000Z",
              payload: { text: "first" },
              submissionId: null,
            },
          ],
          nextSeq: 1,
          snapshotTail: 2,
          hasMore: true,
          timedOut: false,
          terminated: false,
          reason: null,
        });
      }
      return Promise.resolve({
        activityId: "act-1",
        events: [
          {
            seq: 2,
            activityId: "act-1",
            kind: "terminal",
            at: "2026-01-01T00:00:02.000Z",
            payload: { reason: "killed" },
            reason: "killed",
            submissionId: null,
          },
        ],
        nextSeq: 2,
        snapshotTail: 2,
        hasMore: false,
        timedOut: false,
        terminated: true,
        reason: "killed",
      });
    });

    const { ctx, emitted } = makeCtx(
      activityWait,
      { "after-seq": "0", timeout: "10000" },
      true,
    );
    const code = await runSessionCommand(ctx);
    expect(code).toBe(0);
    expect(calls).toEqual([
      { activityId: "act-1", afterSeq: 0, timeoutMs: 10000 },
      { activityId: "act-1", afterSeq: 1, snapshotTail: 2, timeoutMs: 0 },
    ]);
    const payload = emitted[0]!.data as {
      events: Array<{ seq: number }>;
      terminated: boolean;
      reason: string | null;
      nextSeq: number;
    };
    expect(payload.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(payload.terminated).toBe(true);
    expect(payload.reason).toBe("killed");
    expect(payload.nextSeq).toBe(2);
  });

  it("rejects invalid --after-seq and --timeout values", async () => {
    const fn = vi.fn();
    await expect(
      runSessionCommand(makeCtx(fn, { "after-seq": "-1" }, false).ctx),
    ).rejects.toThrow(/--after-seq/);
    await expect(
      runSessionCommand(makeCtx(fn, { timeout: "2147483648" }, false).ctx),
    ).rejects.toThrow(/--timeout/);
    await expect(
      runSessionCommand(makeCtx(fn, { timeout: "abc" }, false).ctx),
    ).rejects.toThrow(/--timeout/);
  });

  it("prints human-readable timeout summary when no events arrive", async () => {
    const activityWait = vi.fn().mockResolvedValue({
      activityId: "act-1",
      events: [],
      nextSeq: 3,
      snapshotTail: 3,
      hasMore: false,
      timedOut: true,
      terminated: false,
      reason: null,
    });
    const { ctx, emitted } = makeCtx(activityWait, { "after-seq": "3" }, false);
    const code = await runSessionCommand(ctx);
    expect(code).toBe(0);
    expect(emitted[0]!.text).toContain("Timed out");
    expect(emitted[0]!.text).toContain("nextSeq=3");
  });

  it.each([
    [true, "Activity act-1 terminated (reason=unknown, nextSeq=4)"],
    [false, "No new events for act-1 (nextSeq=4)"],
  ] as const)(
    "stops draining an empty page (terminated=%s) and reports the final cursor",
    async (terminated, text) => {
      const empty = { activityId: "act-1", events: [], timedOut: false };
      const activityWait = vi
        .fn<WorkbenchClient["activityWait"]>()
        .mockResolvedValueOnce({
          ...empty,
          nextSeq: 3,
          snapshotTail: 4,
          hasMore: true,
          terminated: false,
          reason: null,
        })
        .mockResolvedValueOnce({
          ...empty,
          nextSeq: 4,
          snapshotTail: 4,
          hasMore: true,
          terminated,
          reason: null,
        });
      const { ctx, emitted } = makeCtx(activityWait, {}, false);
      expect(await runSessionCommand(ctx)).toBe(0);
      expect(activityWait).toHaveBeenCalledTimes(2);
      expect(activityWait).toHaveBeenLastCalledWith({
        activityId: "act-1",
        afterSeq: 3,
        snapshotTail: 4,
        timeoutMs: 0,
      });
      expect(emitted).toEqual([
        {
          data: { ...empty, nextSeq: 4, terminated, reason: null },
          text,
        },
      ]);
    },
  );
});

describe("ipab open webUrl & --no-browser", { tags: ["unit"] }, () => {
  it("formats webUrl in human output and honors --no-browser", async () => {
    const emitted: Array<{ data: unknown; text: string }> = [];
    const errs: string[] = [];
    const webUrl = "http://127.0.0.1:43210/a/act-open#v1.deadbeef";
    const client = {
      activityOpen: vi.fn().mockResolvedValue({
        disposition: "created",
        activityId: "act-open",
        sessionId: "sess-1",
        attachmentId: null,
        webUrl,
      }),
      content: {
        inspect: vi.fn().mockResolvedValue({
          cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          node: {
            cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
            kind: "file",
            size: 0,
          },
        }),
      },
    } as unknown as WorkbenchClient;

    const ctx = {
      parsed: {
        path: "open",
        positional: ["/docs/a.md"],
        options: {
          app: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          "no-browser": true,
        },
        json: false,
      },
      env: {},
      target: { kind: "local" as const },
      first: "/docs/a.md",
      json: false,
      io: { err: (m: string) => errs.push(m) },
      withWorkbench: async (fn: (c: WorkbenchClient) => Promise<unknown>) =>
        fn(client),
      emit: (data: unknown, text: string) => {
        emitted.push({ data, text });
      },
      syntax: (message: string) => {
        throw new Error(message);
      },
    } as unknown as CliCommandContext;

    const code = await runSessionCommand(ctx);
    expect(code).toBe(0);
    expect(emitted[0]!.text).toContain("created activity act-open");
    expect(emitted[0]!.text).toContain(`Web UI: ${webUrl}`);
    expect(errs).toEqual([]);
  });

  it("writes a non-fatal note to io.err on unsupported browser platform", async () => {
    const emitted: Array<{ data: unknown; text: string }> = [];
    const errs: string[] = [];
    const webUrl = "http://127.0.0.1:43210/a/act-open2#v1.deadbeef";
    const client = {
      activityOpen: vi.fn().mockResolvedValue({
        disposition: "created",
        activityId: "act-open2",
        sessionId: "sess-2",
        attachmentId: null,
        webUrl,
      }),
      content: {
        inspect: vi.fn().mockResolvedValue({
          cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          node: {
            cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
            kind: "file",
            size: 0,
          },
        }),
      },
    } as unknown as WorkbenchClient;

    const ctx = {
      parsed: {
        path: "open",
        positional: ["/docs/b.md"],
        options: {
          app: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
        json: false,
      },
      env: {},
      target: { kind: "local" as const },
      first: "/docs/b.md",
      json: false,
      io: { err: (m: string) => errs.push(m) },
      localTrustStoreDeps: { platform: "sunos" as NodeJS.Platform },
      withWorkbench: async (fn: (c: WorkbenchClient) => Promise<unknown>) =>
        fn(client),
      emit: (data: unknown, text: string) => {
        emitted.push({ data, text });
      },
      syntax: (message: string) => {
        throw new Error(message);
      },
    } as unknown as CliCommandContext;

    const code = await runSessionCommand(ctx);
    expect(code).toBe(0);
    expect(
      errs.some(
        (e) => e.includes("auto-open unsupported") && e.includes(webUrl),
      ),
    ).toBe(true);
  });

  it("suppresses launchSystemBrowser when IPAB_NO_BROWSER=1 without --no-browser", async () => {
    const emitted: Array<{ data: unknown; text: string }> = [];
    const errs: string[] = [];
    const webUrl = "http://127.0.0.1:43210/a/act-open3#v1.deadbeef";
    const client = {
      activityOpen: vi.fn().mockResolvedValue({
        disposition: "created",
        activityId: "act-open3",
        sessionId: "sess-3",
        attachmentId: null,
        webUrl,
      }),
      content: {
        inspect: vi.fn().mockResolvedValue({
          node: {
            cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
            kind: "file",
            size: 0,
          },
        }),
      },
    } as unknown as WorkbenchClient;

    const ctx = {
      parsed: {
        path: "open",
        positional: ["/docs/c.md"],
        options: {
          app: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        },
        json: false,
      },
      env: { IPAB_NO_BROWSER: "1" },
      target: { kind: "local" as const },
      first: "/docs/c.md",
      json: false,
      io: { err: (m: string) => errs.push(m) },
      localTrustStoreDeps: { platform: "sunos" as NodeJS.Platform },
      withWorkbench: async (fn: (c: WorkbenchClient) => Promise<unknown>) =>
        fn(client),
      emit: (data: unknown, text: string) => {
        emitted.push({ data, text });
      },
      syntax: (message: string) => {
        throw new Error(message);
      },
    } as unknown as CliCommandContext;

    const code = await runSessionCommand(ctx);
    expect(code).toBe(0);
    expect(emitted[0]!.text).toContain(`Web UI: ${webUrl}`);
    expect(errs).toEqual([]);
  });
});
