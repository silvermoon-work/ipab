import { HostFailureError, type WorkbenchClient } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { buildOpenLaunchArgv } from "../src/cli/session-commands.js";
import { runCli, type IO } from "../src/cli.js";

const APP_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const TARGET_CID =
  "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const REBOUND_FILE_CID =
  "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const OVERRIDE_APP_CID =
  "bafybeif2pall7dybz7vecqka3zo24irdwabwdi4wc55jznaq75q7eaavvu";
const SCHEMA_CID =
  "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

function createTestIO(): { io: IO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      tty: false,
      confirm: () => Promise.resolve(true),
    },
  };
}

const HEAD_CID = "bafybeibwzifw52ttrkqlikfzext5akxu7lz4xiwjgwzmqcpdzmp3n5vnbe";
const DIR_CID = "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354";

function createMockClient(
  inspectImpl: (req: {
    target: { root: string | null; path: string };
  }) => unknown,
  catalogLinks: Record<string, string> = {},
): {
  client: WorkbenchClient;
  activityOpen: ReturnType<typeof vi.fn>;
  inspect: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
} {
  const inspect = vi
    .fn()
    .mockImplementation(
      (req: { target: { root: string | null; path: string } }) => {
        const res = inspectImpl(req);
        if (res && typeof res === "object" && !("rootCid" in res)) {
          return { rootCid: req.target.root ?? HEAD_CID, ...res };
        }
        return res;
      },
    );
  const list = vi
    .fn()
    .mockImplementation(
      (req: { target: { root: string | null; path: string } }) => {
        const prefix = req.target.path === "/" ? "/" : `${req.target.path}/`;
        const childMap = new Map<
          string,
          { name: string; cid: string; kind: string; size: number | null }
        >();
        for (const [linkPath, linkCid] of Object.entries(catalogLinks)) {
          if (!linkPath.startsWith(prefix)) continue;
          const rest = linkPath.slice(prefix.length);
          const slashIdx = rest.indexOf("/");
          if (slashIdx === -1) {
            childMap.set(rest, {
              name: rest,
              cid: linkCid,
              kind: "directory",
              size: null,
            });
          } else {
            const dirName = rest.slice(0, slashIdx);
            if (!childMap.has(dirName)) {
              childMap.set(dirName, {
                name: dirName,
                cid: DIR_CID,
                kind: "directory",
                size: null,
              });
            }
          }
        }
        return Promise.resolve({
          rootCid: req.target.root ?? HEAD_CID,
          cid: DIR_CID,
          entries: [...childMap.values()],
          next: null,
        });
      },
    );
  const activityOpen = vi.fn().mockResolvedValue({
    disposition: "created",
    activityId: "act-viewer-1",
    sessionId: "sess-viewer-1",
    attachmentId: "att-viewer-1",
    webUrl: "http://127.0.0.1:43210/a/act-viewer-1#v1.deadbeef",
  });
  const client = {
    activityOpen,
    content: { inspect, list },
  } as unknown as WorkbenchClient;
  return { client, activityOpen, inspect, list };
}

describe("ipab open launch argv", { tags: ["unit"] }, () => {
  it("buildOpenLaunchArgv prepends --app-cid and targetCid without duplicating explicit --app-cid", () => {
    expect(buildOpenLaunchArgv(APP_CID, TARGET_CID, [])).toEqual([
      "--app-cid",
      APP_CID,
      TARGET_CID,
    ]);
    expect(buildOpenLaunchArgv(APP_CID, TARGET_CID, ["--no-open"])).toEqual([
      "--app-cid",
      APP_CID,
      TARGET_CID,
      "--no-open",
    ]);
    expect(
      buildOpenLaunchArgv(APP_CID, TARGET_CID, ["--app-cid", OVERRIDE_APP_CID]),
    ).toEqual([TARGET_CID, "--app-cid", OVERRIDE_APP_CID]);
    expect(
      buildOpenLaunchArgv(APP_CID, TARGET_CID, [
        `--app-cid=${OVERRIDE_APP_CID}`,
      ]),
    ).toEqual([TARGET_CID, `--app-cid=${OVERRIDE_APP_CID}`]);
    expect(
      buildOpenLaunchArgv(APP_CID, TARGET_CID, [
        "--",
        "--app-cid",
        OVERRIDE_APP_CID,
      ]),
    ).toEqual([
      "--app-cid",
      APP_CID,
      TARGET_CID,
      "--",
      "--app-cid",
      OVERRIDE_APP_CID,
    ]);
  });

  it("resolves Swarm path target CID and forwards --app-cid + targetCid for explicit --app", async () => {
    const { client, activityOpen } = createMockClient(({ target }) => {
      if (target.root === null && target.path === "/ipab/apps/bug-viewer") {
        return {
          cid: APP_CID,
          node: {
            kind: "bundle",
            manifest: {
              title: "Bug Viewer",
              entry: "dist/entry.mjs",
              tid: SCHEMA_CID,
            },
          },
        };
      }
      if (target.root === null && target.path === "/qa/bug") {
        return {
          cid: TARGET_CID,
          node: {
            kind: "bundle",
            manifest: {
              title: "Sample Bug",
              entry: "bug.json",
              tid: SCHEMA_CID,
            },
          },
        };
      }
      throw new Error(`Unexpected inspect target: ${JSON.stringify(target)}`);
    });

    it.each([
      ["/qa/good.yaml", "/qa/good.yaml", "file", "good.yaml"],
      ["/qa/notes.txt", "/qa/notes.txt", "file", "notes.txt"],
      [`ipfs://${HEAD_CID}/qa/good.yaml`, "/qa/good.yaml", "file", "good.yaml"],
      [REBOUND_FILE_CID, "/", "file", undefined],
      ["/qa", "/qa", "directory", undefined],
    ] as const)(
      "forwards only a named fallback file's basename when opening %s",
      async (input, path, kind, name) => {
        const { client, activityOpen } = createMockClient(
          ({ target }) => {
            if (target.root === APP_CID && target.path === "/") {
              return {
                cid: APP_CID,
                node: {
                  kind: "bundle",
                  manifest: { title: "Inspector", entry: "index.js" },
                },
              };
            }
            if (target.root === null && target.path === "/") {
              return { cid: HEAD_CID, node: { kind: "directory", entries: 2 } };
            }
            if (target.path === path) {
              return kind === "file"
                ? { cid: REBOUND_FILE_CID, node: { kind, size: 12 } }
                : { cid: DIR_CID, node: { kind, entries: 2 } };
            }
            throw new Error(
              `Unexpected inspect target: ${JSON.stringify(target)}`,
            );
          },
          { "/ipab/open/fallback": APP_CID },
        );
        const { io, err } = createTestIO();
        const code = await runCli(
          ["open", input, "--no-browser", "--json"],
          io,
          {},
          { workbenchClient: client },
        );
        expect(code, err.join("\n")).toBe(0);
        expect(activityOpen).toHaveBeenCalledWith(
          expect.objectContaining({
            canonicalTargetIdentity: input,
            argv: [
              "--app-cid",
              APP_CID,
              "--read-only",
              kind === "file" ? REBOUND_FILE_CID : DIR_CID,
              ...(name ? [`--ipab-target-name=${name}`] : []),
            ],
          }),
        );
      },
    );

    const { io, out, err } = createTestIO();
    const code = await runCli(
      ["open", "/qa/bug", "--app", "bug-viewer", "--no-browser", "--json"],
      io,
      {},
      { workbenchClient: client },
    );

    expect(code, err.join("\n")).toBe(0);
    expect(activityOpen).toHaveBeenCalledTimes(1);
    expect(activityOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        appCid: APP_CID,
        targetId: "/qa/bug",
        canonicalTargetIdentity: "/qa/bug",
        argv: ["--app-cid", APP_CID, TARGET_CID],
      }),
    );
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      activityId: "act-viewer-1",
    });
  });

  it("resolves bound App and target CID when --app is omitted", async () => {
    const { client, activityOpen } = createMockClient(
      ({ target }) => {
        if (target.root === null && target.path === "/qa/bug") {
          return {
            cid: TARGET_CID,
            node: {
              kind: "bundle",
              tid: SCHEMA_CID,
              manifest: {
                title: "Sample Bug",
                entry: "bug.json",
                tid: SCHEMA_CID,
              },
            },
          };
        }
        if (target.root === APP_CID && target.path === "/") {
          return {
            cid: APP_CID,
            node: {
              kind: "bundle",
              tid: SCHEMA_CID,
              manifest: {
                title: "Bug Viewer",
                entry: "dist/entry.mjs",
                tid: SCHEMA_CID,
              },
            },
          };
        }
        throw new Error(`Unexpected inspect target: ${JSON.stringify(target)}`);
      },
      { [`/ipab/bindings/${SCHEMA_CID}`]: APP_CID },
    );

    const { io, err } = createTestIO();
    const code = await runCli(
      ["open", "/qa/bug", "--no-browser", "--json"],
      io,
      {},
      { workbenchClient: client },
    );

    expect(code, err.join("\n")).toBe(0);
    expect(activityOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        appCid: APP_CID,
        targetId: "/qa/bug",
        canonicalTargetIdentity: "/qa/bug",
        argv: ["--app-cid", APP_CID, TARGET_CID],
      }),
    );
  });

  it("accepts ipfs:// CID targets and trailing -- ARGS...", async () => {
    const { client, activityOpen } = createMockClient(({ target }) => {
      if (target.root === APP_CID && target.path === "/") {
        return {
          cid: APP_CID,
          node: {
            kind: "bundle",
            tid: SCHEMA_CID,
            manifest: {
              title: "Webapp Viewer",
              entry: "dist/entry.mjs",
              tid: SCHEMA_CID,
            },
          },
        };
      }
      if (target.root === TARGET_CID && target.path === "/") {
        return {
          cid: TARGET_CID,
          node: {
            kind: "bundle",
            tid: SCHEMA_CID,
            manifest: {
              title: "Webapp Demo",
              entry: "index.html",
              tid: SCHEMA_CID,
            },
          },
        };
      }
      throw new Error(`Unexpected inspect target: ${JSON.stringify(target)}`);
    });

    const { io, err } = createTestIO();
    const code = await runCli(
      [
        "open",
        `ipfs://${TARGET_CID}`,
        "--app",
        APP_CID,
        "--no-browser",
        "--",
        "--no-open",
      ],
      io,
      {},
      { workbenchClient: client },
    );

    expect(code, err.join("\n")).toBe(0);
    expect(activityOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        appCid: APP_CID,
        targetId: `ipfs://${TARGET_CID}`,
        canonicalTargetIdentity: `ipfs://${TARGET_CID}`,
        argv: ["--app-cid", APP_CID, TARGET_CID, "--no-open"],
      }),
    );
  });

  it("fails cleanly without launching activity when target does not exist", async () => {
    const { client, activityOpen } = createMockClient(({ target }) => {
      if (target.root === APP_CID && target.path === "/") {
        return {
          cid: APP_CID,
          node: {
            kind: "bundle",
            tid: SCHEMA_CID,
            manifest: {
              title: "Bug Viewer",
              entry: "dist/entry.mjs",
              tid: SCHEMA_CID,
            },
          },
        };
      }
      if (target.root === null && target.path === "/qa/missing") {
        throw new HostFailureError({
          code: "content.notFound",
          message: "Path /qa/missing not found",
          httpStatus: 404,
          detail: null,
        });
      }
      throw new Error(`Unexpected inspect target: ${JSON.stringify(target)}`);
    });

    const { io, err } = createTestIO();
    const code = await runCli(
      ["open", "/qa/missing", "--app", APP_CID, "--no-browser"],
      io,
      {},
      { workbenchClient: client },
    );

    expect(code).toBe(1);
    expect(err.join("\n")).toContain("/qa/missing");
    expect(activityOpen).not.toHaveBeenCalled();
  });

  it("WI62: derives binding TID and argv CID from one target inspection even if path is rebound", async () => {
    let targetReads = 0;
    const { client, activityOpen } = createMockClient(
      ({ target }) => {
        if (target.root === null && target.path === "/qa/bug") {
          targetReads += 1;
          if (targetReads === 1) {
            return {
              cid: TARGET_CID,
              node: {
                kind: "bundle",
                tid: SCHEMA_CID,
                manifest: {
                  title: "Bundle A",
                  entry: "bug.json",
                  tid: SCHEMA_CID,
                },
              },
            };
          }
          return {
            cid: REBOUND_FILE_CID,
            node: {
              kind: "file",
              size: 42,
            },
          };
        }
        if (target.root === APP_CID && target.path === "/") {
          return {
            cid: APP_CID,
            node: {
              kind: "bundle",
              tid: SCHEMA_CID,
              manifest: {
                title: "App A",
                entry: "dist/entry.mjs",
                tid: SCHEMA_CID,
              },
            },
          };
        }
        throw new Error(`Unexpected inspect target: ${JSON.stringify(target)}`);
      },
      { [`/ipab/bindings/${SCHEMA_CID}`]: APP_CID },
    );

    const { io, err } = createTestIO();
    const code = await runCli(
      ["open", "/qa/bug", "--no-browser", "--json"],
      io,
      {},
      { workbenchClient: client },
    );

    expect(code, err.join("\n")).toBe(0);
    expect(targetReads).toBe(1);
    expect(activityOpen).toHaveBeenCalledTimes(1);
    expect(activityOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        appCid: APP_CID,
        targetId: "/qa/bug",
        canonicalTargetIdentity: "/qa/bug",
        argv: ["--app-cid", APP_CID, TARGET_CID],
      }),
    );
  });

  it("WI62: rejects non-Bundle target when --app is omitted without launching", async () => {
    const { client, activityOpen } = createMockClient(({ target }) => {
      if (target.root === null && target.path === "/qa/plain.txt") {
        return {
          cid: REBOUND_FILE_CID,
          node: {
            kind: "file",
            size: 12,
          },
        };
      }
      throw new Error(`Unexpected inspect target: ${JSON.stringify(target)}`);
    });

    const { io, err } = createTestIO();
    const code = await runCli(
      ["open", "/qa/plain.txt", "--no-browser"],
      io,
      {},
      { workbenchClient: client },
    );

    expect(code).toBe(1);
    expect(err.join("\n")).toContain("not a Content Bundle with a Schema TID");
    expect(activityOpen).not.toHaveBeenCalled();
  });

  it("WI63: rejects extra positional arguments before -- with exit 2 and no launch", async () => {
    const { client, activityOpen, inspect } = createMockClient(() => {
      throw new Error("Should not inspect when CLI syntax is invalid");
    });

    for (const argv of [
      ["open", "/qa/bug", "extra", "--no-browser"],
      ["open", "/qa/bug", "extra", "--", "--no-open"],
      ["open", "--", "--no-open"],
    ]) {
      const { io, err } = createTestIO();
      const code = await runCli(argv, io, {}, { workbenchClient: client });
      expect(code, `argv=${JSON.stringify(argv)}`).toBe(2);
      expect(err.join("\n")).toContain("Invalid argument count");
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(activityOpen).not.toHaveBeenCalled();
  });
});
