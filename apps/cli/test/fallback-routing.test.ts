import { HostFailureError, type WorkbenchClient } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import { buildOpenLaunchArgv } from "../src/cli/session-commands.js";
import {
  appRm,
  bindingFallbackInspect,
  bindingFallbackRm,
  bindingFallbackSet,
  formatRouteKey,
  KERNEL_OPEN_FALLBACK_PATH,
  routeKeyToPath,
} from "../src/kernel-content.js";

const HEAD_CID = "bafybeibwzifw52ttrkqlikfzext5akxu7lz4xiwjgwzmqcpdzmp3n5vnbe";
const NEXT_HEAD_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const DIR_CID = "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354";
const EXACT_APP_CID =
  "bafybeif2pall7dybz7vecqka3zo24irdwabwdi4wc55jznaq75q7eaavvu";
const FALLBACK_APP_CID =
  "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const OVERRIDE_APP_CID =
  "bafybeigvgzoolc3drupxhlevdp2ugqcrbcsqfmcek2zxiw5wctk3xjpjwy";
const TARGET_CID =
  "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const SCHEMA_CID =
  "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const UNBOUND_SCHEMA_CID =
  "bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454";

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

interface CatalogHarnessOptions {
  links?: Record<string, string>;
  nonDirPaths?: Set<string>;
  nodes?: Record<
    string,
    {
      kind: "bundle" | "directory" | "file" | "block";
      tid?: string | null;
      invalidManifest?: boolean;
      size?: number;
      title?: string;
    }
  >;
  unreadableCids?: Set<string>;
  advanceHeadOnExactLookup?: boolean;
  treeTargets?: Record<
    string,
    {
      cid: string;
      kind: "bundle" | "directory" | "file" | "block";
      tid?: string | null;
      invalidManifest?: boolean;
      size?: number;
    }
  >;
}

function createCatalogHarness(opts: CatalogHarnessOptions = {}) {
  const links = { ...(opts.links ?? {}) };
  const nonDirPaths = opts.nonDirPaths ?? new Set<string>();
  const nodes = opts.nodes ?? {};
  const unreadableCids = opts.unreadableCids ?? new Set<string>();
  const treeTargets = opts.treeTargets ?? {};
  let head = HEAD_CID;

  const inspect = vi.fn(
    (req: { target: { root: string | null; path: string } }) => {
      const { root, path } = req.target;
      if (root === null && path === "/") {
        return Promise.resolve({
          rootCid: head,
          cid: head,
          node: { kind: "directory", entries: "1", invalidManifest: false },
        });
      }
      if (root === null && path in treeTargets) {
        const t = treeTargets[path]!;
        return Promise.resolve({
          rootCid: head,
          cid: t.cid,
          node: {
            kind: t.kind,
            tid: t.tid ?? null,
            invalidManifest: t.invalidManifest ?? false,
            size: t.size ?? null,
            entries: t.kind === "bundle" || t.kind === "directory" ? "1" : null,
          },
        });
      }
      if ((root === null || root === HEAD_CID) && path in links) {
        const cid = links[path]!;
        if (unreadableCids.has(cid)) {
          return Promise.reject(
            new HostFailureError({
              code: "content.notFound",
              message: `Block ${cid} missing`,
              httpStatus: 404,
              detail: null,
            }),
          );
        }
        const n = nodes[cid] ?? { kind: "bundle" as const };
        return Promise.resolve({
          rootCid: HEAD_CID,
          cid,
          node: {
            kind: n.kind,
            tid: n.tid ?? null,
            invalidManifest: n.invalidManifest ?? false,
            size: n.size ?? null,
            entries: n.kind === "bundle" || n.kind === "directory" ? "1" : null,
          },
        });
      }
      if (root !== null && path === "/") {
        if (unreadableCids.has(root)) {
          return Promise.reject(
            new HostFailureError({
              code: "content.notFound",
              message: `Block ${root} missing`,
              httpStatus: 404,
              detail: null,
            }),
          );
        }
        const n = nodes[root];
        if (n) {
          return Promise.resolve({
            rootCid: root,
            cid: root,
            node: {
              kind: n.kind,
              tid: n.tid ?? null,
              invalidManifest: n.invalidManifest ?? false,
              size: n.size ?? null,
              entries:
                n.kind === "bundle" || n.kind === "directory" ? "1" : null,
            },
          });
        }
      }
      return Promise.reject(
        new HostFailureError({
          code: "content.notFound",
          message: `Path ${path} not found`,
          httpStatus: 404,
          detail: null,
        }),
      );
    },
  );

  const list = vi
    .fn()
    .mockImplementation(
      (req: { target: { root: string | null; path: string } }) => {
        const { root, path } = req.target;
        const snapshot = root ?? head;
        if (opts.advanceHeadOnExactLookup && path === "/ipab/bindings") {
          head = NEXT_HEAD_CID;
        }
        if (nonDirPaths.has(path)) {
          return Promise.reject(
            new HostFailureError({
              code: "content.wrongKind",
              message: `${path} is not a directory`,
              httpStatus: 400,
              detail: null,
            }),
          );
        }
        const prefix = path === "/" ? "/" : `${path}/`;
        const childMap = new Map<
          string,
          { name: string; cid: string; kind: string; size: number | null }
        >();
        for (const nonDir of nonDirPaths) {
          if (!nonDir.startsWith(prefix)) continue;
          const rest = nonDir.slice(prefix.length);
          const slashIdx = rest.indexOf("/");
          if (slashIdx === -1) {
            childMap.set(rest, {
              name: rest,
              cid: TARGET_CID,
              kind: "file",
              size: 10,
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
        for (const [linkPath, linkCid] of Object.entries(links)) {
          if (!linkPath.startsWith(prefix)) continue;
          const rest = linkPath.slice(prefix.length);
          const slashIdx = rest.indexOf("/");
          if (slashIdx === -1) {
            childMap.set(rest, {
              name: rest,
              cid:
                opts.advanceHeadOnExactLookup &&
                linkPath === KERNEL_OPEN_FALLBACK_PATH &&
                snapshot === NEXT_HEAD_CID
                  ? OVERRIDE_APP_CID
                  : linkCid,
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
        if (path !== "/" && childMap.size === 0) {
          const hasPrefix = Object.keys(links).some((k) =>
            k.startsWith(prefix),
          );
          if (!hasPrefix) {
            return Promise.reject(
              new HostFailureError({
                code: "content.notFound",
                message: `Path ${path} not found`,
                httpStatus: 404,
                detail: null,
              }),
            );
          }
        }
        return Promise.resolve({
          rootCid: snapshot,
          cid: DIR_CID,
          entries: [...childMap.values()],
          next: null,
        });
      },
    );

  const commit = vi.fn().mockResolvedValue({
    previousHead: HEAD_CID,
    headCid: NEXT_HEAD_CID,
    cursor: "b:2",
  });

  const activityOpen = vi.fn().mockResolvedValue({
    disposition: "created",
    activityId: "act-1",
    sessionId: "sess-1",
    attachmentId: "att-1",
    webUrl: "http://127.0.0.1:43210/a/act-1#v1.deadbeef",
  });

  const client = {
    activityOpen,
    content: { inspect, list, commit },
  } as unknown as WorkbenchClient;

  return { client, inspect, list, commit, activityOpen };
}

describe(
  "WI94 RouteKey helpers & read-only launch argv guard",
  { tags: ["unit"] },
  () => {
    it("maps RouteKey to canonical catalog paths and display strings", () => {
      expect(routeKeyToPath({ kind: "fallback" })).toBe(
        KERNEL_OPEN_FALLBACK_PATH,
      );
      expect(routeKeyToPath({ kind: "schema", schemaCid: SCHEMA_CID })).toBe(
        `/ipab/bindings/${SCHEMA_CID}`,
      );
      expect(formatRouteKey({ kind: "fallback" })).toBe("fallback");
      expect(formatRouteKey({ kind: "schema", schemaCid: SCHEMA_CID })).toBe(
        `schema(${SCHEMA_CID})`,
      );
    });

    it("injects --read-only when readOnly is true without duplicating it", () => {
      expect(
        buildOpenLaunchArgv(FALLBACK_APP_CID, TARGET_CID, [], {
          readOnly: true,
        }),
      ).toEqual(["--app-cid", FALLBACK_APP_CID, "--read-only", TARGET_CID]);

      expect(
        buildOpenLaunchArgv(FALLBACK_APP_CID, TARGET_CID, ["--read-only"], {
          readOnly: true,
        }),
      ).toEqual(["--app-cid", FALLBACK_APP_CID, TARGET_CID, "--read-only"]);

      expect(
        buildOpenLaunchArgv(
          FALLBACK_APP_CID,
          TARGET_CID,
          ["--mode=read-only", "--theme=dark"],
          { readOnly: true },
        ),
      ).toEqual([
        "--app-cid",
        FALLBACK_APP_CID,
        "--read-only",
        TARGET_CID,
        "--mode=read-only",
        "--theme=dark",
      ]);
    });

    it("rejects passthrough args that attempt to override read-only mode", () => {
      const forbidden: string[][] = [
        ["--no-read-only"],
        ["--no-readonly"],
        ["--read-write"],
        ["--rw"],
        ["--writable"],
        ["--write"],
        ["--read-only=false"],
        ["--read-only=0"],
        ["--readonly=no"],
        ["--ipab-read-only=off"],
        ["--mode=write"],
        ["--mode=rw"],
        ["--ipab-mode=read-write"],
        ["--mode", "write"],
        ["--mode", "rw"],
        ["--read-only", "false"],
      ];
      for (const args of forbidden) {
        expect(
          () =>
            buildOpenLaunchArgv(FALLBACK_APP_CID, TARGET_CID, args, {
              readOnly: true,
            }),
          `args=${JSON.stringify(args)}`,
        ).toThrow(/Cannot override read-only mode/);
      }
    });
  },
);

describe(
  "WI94 ipab binding fallback inspect|set|rm and appRm warnings",
  { tags: ["unit"] },
  () => {
    it("reports NOT_FOUND when fallback is absent", async () => {
      const { client } = createCatalogHarness();
      await expect(bindingFallbackInspect(client)).rejects.toThrow(/Not found/);

      const { io, out } = createTestIO();
      const code = await runCli(
        ["binding", "fallback", "inspect", "--json"],
        io,
        {},
        { workbenchClient: client },
      );
      expect(code).toBe(1);
      expect(out.join("\n")).toContain("Not found");
    });

    it("inspects configured fallback", async () => {
      const { client } = createCatalogHarness({
        links: {
          "/ipab/apps/bundle-inspector": FALLBACK_APP_CID,
          [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
        },
        nodes: {
          [FALLBACK_APP_CID]: { kind: "bundle" },
        },
      });
      const res = await bindingFallbackInspect(client);
      expect(res).toEqual({
        routeKey: { kind: "fallback" },
        path: KERNEL_OPEN_FALLBACK_PATH,
        appCid: FALLBACK_APP_CID,
        kind: "bundle",
      });

      const { io, out, err } = createTestIO();
      const code = await runCli(
        ["binding", "fallback", "inspect", "--json"],
        io,
        {},
        { workbenchClient: client },
      );
      expect(code, err.join("\n")).toBe(0);
      expect(JSON.parse(out.join("\n"))).toMatchObject({
        routeKey: { kind: "fallback" },
        path: KERNEL_OPEN_FALLBACK_PATH,
        appCid: FALLBACK_APP_CID,
      });
    });

    it("sets fallback (create-only by default, --replace / --expect / --expected-head) and rejects builtin URIs", async () => {
      const { client, commit } = createCatalogHarness({
        links: {
          "/ipab/apps/bundle-inspector": FALLBACK_APP_CID,
        },
        nodes: {
          [FALLBACK_APP_CID]: { kind: "bundle" },
        },
      });

      const setRes = await bindingFallbackSet(client, "bundle-inspector", {
        expectedHead: HEAD_CID,
      });
      expect(setRes.path).toBe(KERNEL_OPEN_FALLBACK_PATH);
      expect(setRes.cid).toBe(FALLBACK_APP_CID);
      expect(commit).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedHead: HEAD_CID,
          changes: [
            expect.objectContaining({
              kind: "bind",
              path: KERNEL_OPEN_FALLBACK_PATH,
              cid: FALLBACK_APP_CID,
              expect: { kind: "absent" },
            }),
          ],
        }),
        undefined,
      );

      const { io: ioBad, err: errBad } = createTestIO();
      const badCode = await runCli(
        ["binding", "fallback", "set", "builtin://app/demo"],
        ioBad,
        {},
        { workbenchClient: client },
      );
      expect(badCode).toBe(2);
      expect(errBad.join("\n")).toContain("unsupported");
      expect(errBad.join("\n")).not.toContain("ipab://");

      const { io: schemaIo, err: schemaErr } = createTestIO();
      expect(
        await runCli(
          ["app", "set", "demo", "builtin://schema/node-app.v1"],
          schemaIo,
          {},
          { workbenchClient: client },
        ),
      ).toBe(2);
      expect(schemaErr.join("\n")).toContain("Schema URI, not an App");
      expect(schemaErr.join("\n")).not.toContain("ipab://");
    });

    it("removes fallback via binding fallback rm", async () => {
      const { client, commit } = createCatalogHarness({
        links: {
          [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
        },
        nodes: {
          [FALLBACK_APP_CID]: { kind: "bundle" },
        },
      });

      const rmRes = await bindingFallbackRm(client, {
        expect: FALLBACK_APP_CID,
        expectedHead: HEAD_CID,
      });
      expect(rmRes.path).toBe(KERNEL_OPEN_FALLBACK_PATH);
      expect(commit).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: [
            expect.objectContaining({
              kind: "remove",
              path: KERNEL_OPEN_FALLBACK_PATH,
              expect: { kind: "equal", cid: FALLBACK_APP_CID },
            }),
          ],
        }),
        undefined,
      );
    });

    it("appRm reports referencedByFallback and referencedByRoutes when fallback references the removed app", async () => {
      const { client } = createCatalogHarness({
        links: {
          "/ipab/apps/bundle-inspector": FALLBACK_APP_CID,
          [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
        },
        nodes: {
          [FALLBACK_APP_CID]: { kind: "bundle" },
        },
      });

      const res = await appRm(client, "bundle-inspector");
      expect(res.referencedByBindings).toEqual([]);
      expect(res.referencedByFallback).toBe(true);
      expect(res.referencedByRoutes).toEqual([{ kind: "fallback" }]);
      expect(res.warning).toContain(KERNEL_OPEN_FALLBACK_PATH);
      expect(res.warning).toContain("ipab binding fallback rm");
    });
  },
);

describe(
  "WI94 ipab open routing matrix and fail-closed invariants",
  { tags: ["unit"] },
  () => {
    it("routes non-bound targets to fallback and forwards only named file basenames", async () => {
      const targets: Array<{
        path: string;
        kind: "bundle" | "directory" | "file" | "block";
        tid?: string | null;
        invalidManifest?: boolean;
        targetName?: string;
      }> = [
        { path: "/unbound-bundle", kind: "bundle", tid: UNBOUND_SCHEMA_CID },
        { path: "/malformed-bundle", kind: "bundle", invalidManifest: true },
        { path: "/plain-dir", kind: "directory" },
        { path: "/qa/good.yaml", kind: "file", targetName: "good.yaml" },
        { path: "/qa/notes.txt", kind: "file", targetName: "notes.txt" },
        { path: TARGET_CID, kind: "file" },
        { path: "/raw-block", kind: "block" },
      ];

      for (const t of targets) {
        const { client, activityOpen } = createCatalogHarness({
          links: {
            [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
          },
          nodes: {
            [FALLBACK_APP_CID]: { kind: "bundle" },
            [TARGET_CID]: { kind: t.kind },
          },
          treeTargets: {
            [t.path]: {
              cid: TARGET_CID,
              kind: t.kind,
              tid: t.tid ?? null,
              invalidManifest: t.invalidManifest ?? false,
            },
          },
        });

        const { io, err } = createTestIO();
        const code = await runCli(
          ["open", t.path, "--no-browser", "--json"],
          io,
          {},
          { workbenchClient: client },
        );
        expect(code, `target=${t.path} err=${err.join("\n")}`).toBe(0);
        expect(activityOpen).toHaveBeenCalledWith(
          expect.objectContaining({
            appCid: FALLBACK_APP_CID,
            canonicalTargetIdentity: t.path,
            argv: [
              "--app-cid",
              FALLBACK_APP_CID,
              "--read-only",
              TARGET_CID,
              ...(t.targetName ? [`--ipab-target-name=${t.targetName}`] : []),
            ],
          }),
        );
      }
    });

    it("enforces priority --app > exact schema binding > fallback without injecting --read-only for --app or exact binding", async () => {
      const { client, activityOpen } = createCatalogHarness({
        links: {
          [`/ipab/bindings/${SCHEMA_CID}`]: EXACT_APP_CID,
          [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
        },
        nodes: {
          [EXACT_APP_CID]: { kind: "bundle" },
          [FALLBACK_APP_CID]: { kind: "bundle" },
          [OVERRIDE_APP_CID]: { kind: "bundle" },
        },
        treeTargets: {
          "/typed-bundle": {
            cid: TARGET_CID,
            kind: "bundle",
            tid: SCHEMA_CID,
          },
        },
      });

      // Exact binding beats fallback and does NOT inject --read-only
      const io1 = createTestIO();
      expect(
        await runCli(
          ["open", "/typed-bundle", "--no-browser"],
          io1.io,
          {},
          { workbenchClient: client },
        ),
        io1.err.join("\n"),
      ).toBe(0);
      expect(activityOpen).toHaveBeenLastCalledWith(
        expect.objectContaining({
          appCid: EXACT_APP_CID,
          argv: ["--app-cid", EXACT_APP_CID, TARGET_CID],
        }),
      );

      // Explicit --app beats exact binding and fallback and does NOT inject --read-only
      const io2 = createTestIO();
      expect(
        await runCli(
          ["open", "/typed-bundle", "--app", OVERRIDE_APP_CID, "--no-browser"],
          io2.io,
          {},
          { workbenchClient: client },
        ),
        io2.err.join("\n"),
      ).toBe(0);
      expect(activityOpen).toHaveBeenLastCalledWith(
        expect.objectContaining({
          appCid: OVERRIDE_APP_CID,
          argv: ["--app-cid", OVERRIDE_APP_CID, TARGET_CID],
        }),
      );
    });

    it.each(["/typed-bundle", TARGET_CID, `ipfs://${TARGET_CID}`])(
      "routes %s on one tree HEAD even if it advances after exact lookup",
      async (target) => {
        const { client, activityOpen, list, inspect } = createCatalogHarness({
          advanceHeadOnExactLookup: true,
          links: {
            [`/ipab/bindings/${UNBOUND_SCHEMA_CID}`]: EXACT_APP_CID,
            [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
          },
          treeTargets: {
            "/typed-bundle": {
              cid: TARGET_CID,
              kind: "bundle",
              tid: SCHEMA_CID,
            },
          },
          nodes: {
            [FALLBACK_APP_CID]: { kind: "bundle" },
            [OVERRIDE_APP_CID]: { kind: "bundle" },
            [TARGET_CID]: { kind: "bundle", tid: SCHEMA_CID },
          },
        });

        const { io, err } = createTestIO();
        const code = await runCli(
          ["open", target, "--no-browser"],
          io,
          {},
          { workbenchClient: client },
        );
        expect(code, err.join("\n")).toBe(0);
        for (const path of ["/ipab/bindings", "/ipab/open"]) {
          expect(list).toHaveBeenCalledWith(
            expect.objectContaining({ target: { root: HEAD_CID, path } }),
            undefined,
          );
        }
        expect(
          inspect.mock.calls.filter(
            ([req]) => req.target.root === null && req.target.path === "/",
          ),
        ).toHaveLength(target.startsWith("/") ? 0 : 1);
        expect(activityOpen).toHaveBeenCalledWith(
          expect.objectContaining({
            appCid: FALLBACK_APP_CID,
            argv: ["--app-cid", FALLBACK_APP_CID, "--read-only", TARGET_CID],
          }),
        );
      },
    );

    it("fails closed on dangling exact schema binding instead of falling back", async () => {
      const { client, activityOpen } = createCatalogHarness({
        links: {
          [`/ipab/bindings/${SCHEMA_CID}`]: EXACT_APP_CID,
          [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
        },
        nodes: {
          [FALLBACK_APP_CID]: { kind: "bundle" },
        },
        unreadableCids: new Set([EXACT_APP_CID]),
        treeTargets: {
          "/typed-bundle": {
            cid: TARGET_CID,
            kind: "bundle",
            tid: SCHEMA_CID,
          },
        },
      });

      const { io, err } = createTestIO();
      const code = await runCli(
        ["open", "/typed-bundle", "--no-browser"],
        io,
        {},
        { workbenchClient: client },
      );
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("unreadable");
      expect(activityOpen).not.toHaveBeenCalled();
    });

    it.each([
      { kind: "file", size: 8 },
      { kind: "directory", invalidManifest: true },
    ] as const)(
      "fails closed when the exact binding points to an invalid App (%j)",
      async (node) => {
        const { client, activityOpen } = createCatalogHarness({
          links: {
            [`/ipab/bindings/${SCHEMA_CID}`]: EXACT_APP_CID,
            [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
          },
          nodes: {
            [EXACT_APP_CID]: node,
            [FALLBACK_APP_CID]: { kind: "bundle" },
          },
          treeTargets: {
            "/typed-bundle": {
              cid: TARGET_CID,
              kind: "bundle",
              tid: SCHEMA_CID,
            },
          },
        });

        const { io, err } = createTestIO();
        const code = await runCli(
          ["open", "/typed-bundle", "--no-browser"],
          io,
          {},
          { workbenchClient: client },
        );
        expect(code).toBe(1);
        expect(err.join("\n")).toContain("valid App Bundle");
        expect(activityOpen).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["/plain", "file", null, "WRONG_KIND"],
      ["/untyped", "bundle", null, "WRONG_KIND"],
      ["/typed", "bundle", SCHEMA_CID, "NOT_FOUND"],
    ] as const)(
      "reports why %s cannot be opened without an App route",
      async (path, kind, tid, code) => {
        const { client, activityOpen } = createCatalogHarness({
          treeTargets: { [path]: { cid: TARGET_CID, kind, tid } },
        });
        const { io, out, err } = createTestIO();
        expect(
          await runCli(
            ["open", path, "--json"],
            io,
            {},
            {
              workbenchClient: client,
            },
          ),
        ).toBe(1);
        expect(err).toEqual([]);
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!)).toMatchObject({
          error: {
            code,
            message: expect.stringContaining(
              KERNEL_OPEN_FALLBACK_PATH,
            ) as unknown,
          },
        });
        expect(activityOpen).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["/plain", "file", null],
      ["/untyped", "bundle", null],
    ] as const)(
      "refuses to resolve a schema route for %s without a declared TID",
      async (path, kind, tid) => {
        const { client, inspect } = createCatalogHarness({
          treeTargets: { [path]: { cid: TARGET_CID, kind, tid } },
        });
        const { io, out, err } = createTestIO();
        expect(
          await runCli(
            ["binding", "resolve", path],
            io,
            {},
            {
              workbenchClient: client,
            },
          ),
        ).toBe(1);
        expect(out).toEqual([]);
        expect(err).toEqual([
          `Error: Target "${path}" is not a Content Bundle with a Schema TID.`,
        ]);
        expect(inspect).toHaveBeenCalledTimes(1);
      },
    );

    it("fails closed on dangling /ipab/open/fallback or non-directory /ipab/open", async () => {
      const dangling = createCatalogHarness({
        links: {
          [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
        },
        unreadableCids: new Set([FALLBACK_APP_CID]),
        treeTargets: {
          "/plain.txt": { cid: TARGET_CID, kind: "file" },
        },
      });
      const io1 = createTestIO();
      expect(
        await runCli(
          ["open", "/plain.txt", "--no-browser"],
          io1.io,
          {},
          { workbenchClient: dangling.client },
        ),
      ).toBe(1);
      expect(dangling.activityOpen).not.toHaveBeenCalled();

      const wrongKind = createCatalogHarness({
        nonDirPaths: new Set(["/ipab/open"]),
        treeTargets: {
          "/plain.txt": { cid: TARGET_CID, kind: "file" },
        },
      });
      const io2 = createTestIO();
      expect(
        await runCli(
          ["open", "/plain.txt", "--no-browser"],
          io2.io,
          {},
          { workbenchClient: wrongKind.client },
        ),
      ).toBe(1);
      expect(io2.err.join("\n")).toContain("expected a directory");
      expect(wrongKind.activityOpen).not.toHaveBeenCalled();
    });

    it("rejects passthrough read-only override with exit code 2 without launching", async () => {
      const { client, activityOpen } = createCatalogHarness({
        links: {
          [KERNEL_OPEN_FALLBACK_PATH]: FALLBACK_APP_CID,
        },
        nodes: {
          [FALLBACK_APP_CID]: { kind: "bundle" },
        },
        treeTargets: {
          "/plain.txt": { cid: TARGET_CID, kind: "file" },
        },
      });

      const { io, err } = createTestIO();
      const code = await runCli(
        ["open", "/plain.txt", "--no-browser", "--", "--no-read-only"],
        io,
        {},
        { workbenchClient: client },
      );
      expect(code).toBe(2);
      expect(err.join("\n")).toContain("Cannot override read-only mode");
      expect(activityOpen).not.toHaveBeenCalled();
    });
  },
);

describe("catalog CLI compare-and-swap mutations", { tags: ["mock"] }, () => {
  const schemaPath = `/ipab/bindings/${SCHEMA_CID}`;
  it.each([
    [["binding", "set", SCHEMA_CID, "next"], schemaPath, "bind"],
    [["binding", "rm", SCHEMA_CID], schemaPath, "remove"],
    [["binding", "fallback", "set", "next"], KERNEL_OPEN_FALLBACK_PATH, "bind"],
    [["binding", "fallback", "rm"], KERNEL_OPEN_FALLBACK_PATH, "remove"],
    [["app", "set", "current", OVERRIDE_APP_CID], "/ipab/apps/current", "bind"],
    [["app", "rm", "current"], "/ipab/apps/current", "remove"],
  ] as const)(
    "forwards exact HEAD and previous root for %j",
    async (argv, path, kind) => {
      const { client, commit } = createCatalogHarness({
        links: {
          [schemaPath]: EXACT_APP_CID,
          [KERNEL_OPEN_FALLBACK_PATH]: EXACT_APP_CID,
          "/ipab/apps/current": EXACT_APP_CID,
          "/ipab/apps/next": OVERRIDE_APP_CID,
        },
        nodes: { [OVERRIDE_APP_CID]: { kind: "bundle" } },
      });
      const { io, out } = createTestIO();
      expect(
        await runCli(
          [...argv, "--expect", EXACT_APP_CID, "--expected-head", HEAD_CID],
          io,
          {},
          { workbenchClient: client },
        ),
      ).toBe(0);
      expect(commit).toHaveBeenCalledExactlyOnceWith(
        {
          expectedHead: HEAD_CID,
          changes: [
            {
              kind,
              path,
              expect: { kind: "equal", cid: EXACT_APP_CID },
              ...(kind === "bind" ? { cid: OVERRIDE_APP_CID } : {}),
            },
          ],
        },
        undefined,
      );
      expect(out).toHaveLength(1);
      expect(out[0]).toContain(path);
      expect(out[0]).toContain(NEXT_HEAD_CID);
    },
  );

  it("reports an absent binding without mistaking it for a runtime error", async () => {
    const { client, inspect } = createCatalogHarness();
    const { io, out, err } = createTestIO();
    expect(
      await runCli(
        ["binding", "resolve", SCHEMA_CID],
        io,
        {},
        {
          workbenchClient: client,
        },
      ),
    ).toBe(0);
    expect(out).toEqual([
      `No binding found for schema ${SCHEMA_CID} (${schemaPath}).`,
    ]);
    expect(err).toEqual([]);
    inspect.mockRejectedValueOnce(
      new HostFailureError({
        code: "content.wrongKind",
        message: "Parent is not a directory",
        httpStatus: 409,
        detail: null,
      }),
    );
    out.length = 0;
    expect(
      await runCli(
        ["binding", "resolve", SCHEMA_CID],
        io,
        {},
        {
          workbenchClient: client,
        },
      ),
    ).toBe(1);
    expect(out).toEqual([]);
    expect(err[0]).toContain("Parent is not a directory");
  });
});
