import { describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { HostError } from "../src/host-error.js";
import type { CliCommandContext } from "../src/cli/context.js";
import { runCatalogCommand } from "../src/cli/catalog-commands.js";

function makeCtx(overrides: {
  path: string;
  first?: string;
  second?: string;
  positional?: string[];
  options?: Record<string, unknown>;
  flags?: { json?: boolean; swarm?: string; refresh?: boolean };
  bindingSwarms?: string[];
  schemas?: string[];
  agents?: string[];
  parameters?: string[];
  selectedSwarm?: string;
  explicitRefresh?: boolean;
  tty?: boolean;
  confirmResult?: boolean;
  client?: Record<string, unknown>;
}) {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const emitted: Array<{ payload: unknown; text: string }> = [];

  const ctx = {
    parsed: {
      path: overrides.path,
      positional: overrides.positional ?? [],
      options: overrides.options ?? {},
      flags: {
        json: overrides.flags?.json ?? false,
        ...(overrides.flags?.swarm !== undefined
          ? { swarm: overrides.flags.swarm }
          : {}),
        ...(overrides.flags?.refresh !== undefined
          ? { refresh: overrides.flags.refresh }
          : {}),
      },
      bindingSwarms: overrides.bindingSwarms,
      schemas: overrides.schemas,
      agents: overrides.agents,
      parameters: overrides.parameters,
    },
    io: {
      tty: overrides.tty ?? false,
      out: (line: string) => outLines.push(line),
      err: (line: string) => errLines.push(line),
      confirm: vi.fn(() => Promise.resolve(overrides.confirmResult ?? true)),
    },
    client: overrides.client ?? {},
    emit: (payload: unknown, text: string) => {
      emitted.push({ payload, text });
    },
    resolveSwarm: (ref: string) =>
      ref === "local" ? LOCAL_SWARM_URL : `https://${ref}.example`,
    value: (key: string) => (key === "bundle.outputDir" ? ".out" : ""),
    selectedSwarm: overrides.selectedSwarm,
    requireSwarm: () => overrides.selectedSwarm ?? LOCAL_SWARM_URL,
    explicitRefresh: overrides.explicitRefresh,
    first: overrides.first,
    second: overrides.second,
  } as unknown as CliCommandContext;

  return { ctx, outLines, errLines, emitted };
}

describe(
  "CLI catalog commands formatting and option branches",
  { tags: ["mock"] },
  () => {
    it("formats template show when tree is undefined", async () => {
      const { ctx, outLines } = makeCtx({
        path: "template show",
        first: "starter",
        client: {
          swarms: {
            fsStat: vi.fn(() =>
              Promise.resolve({
                item: {
                  selector: "starter",
                  name: "starter",
                  title: "Starter",
                  description: "",
                  templateCid: "bafkrei111",
                  targetCid: "bafkrei222",
                  definition: { parameters: [] },
                },
                tree: undefined,
                alias: null,
              }),
            ),
          },
        },
      });
      await runCatalogCommand(ctx);
      expect(outLines.join("\n")).toContain("(no output files)");
      expect(outLines.join("\n")).toContain("Target CID (--expect)");
    });

    it("formats app list, app inspect (rich & invalid discovery), app set, and app rm branches", async () => {
      // app list with null alias, unregistered appName, missing title, null discovery
      const listCtx = makeCtx({
        path: "app list",
        client: {
          swarms: {
            appsList: vi.fn(() =>
              Promise.resolve({
                alias: null,
                swarm: LOCAL_SWARM_URL,
                appPath: "ipab/apps",
                apps: [
                  {
                    appName: null,
                    name: "raw-name",
                    title: "",
                    discovery: null,
                    supportedTypes: [],
                    defaultForSchemas: [],
                    source: "swarm",
                    cid: "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  },
                ],
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(listCtx.ctx)).toBe(0);
      expect(listCtx.emitted[0]?.text).toContain("(no local alias)");
      expect(listCtx.emitted[0]?.text).toContain("(unregistered)");

      // app inspect with aliases, author+email, license, discovery mode=null, empty capabilities/tags, contentType & bare schemaCid
      const inspectRich = makeCtx({
        path: "app inspect",
        first: "demo",
        explicitRefresh: true,
        client: {
          swarms: {
            appsInspect: vi.fn(() =>
              Promise.resolve({
                app: {
                  title: "",
                  name: "demo-app",
                  appName: "demo",
                  appNames: ["demo", "demo-alias"],
                  path: "ipab/apps/demo",
                  cid: "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  version: null,
                  source: "swarm",
                  description: null,
                  author: { name: "Bob", email: "bob@example.com" },
                  license: "MIT",
                  discovery: {
                    mode: null,
                    capabilities: [],
                    tags: [],
                    summary: null,
                  },
                  discoveryStatus: "valid",
                  supportedTypes: [
                    {
                      title: null,
                      contentType: "application/json",
                      schemaCid:
                        "bafkrei111111111111111111111111111111111111111111",
                      isDefault: false,
                      skill: null,
                    },
                    {
                      title: null,
                      contentType: null,
                      schemaCid:
                        "bafkrei222222222222222222222222222222222222222222",
                      isDefault: true,
                      skill: { name: "sk" },
                    },
                  ],
                },
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(inspectRich.ctx)).toBe(0);
      expect(inspectRich.emitted[0]?.text).toContain(
        "Aliases: demo, demo-alias",
      );
      expect(inspectRich.emitted[0]?.text).toContain(
        "Author: Bob <bob@example.com>",
      );
      expect(inspectRich.emitted[0]?.text).toContain("License: MIT");

      // app inspect with invalid discovery and author without email
      const inspectInvalid = makeCtx({
        path: "app inspect",
        first: "broken",
        client: {
          swarms: {
            appsInspect: vi.fn(() =>
              Promise.resolve({
                app: {
                  title: "Broken",
                  name: "broken",
                  appName: null,
                  appNames: [],
                  path: null,
                  cid: "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  version: "1.0.0",
                  source: "local",
                  description: "desc",
                  author: { name: "Carol", email: null },
                  license: null,
                  discovery: null,
                  discoveryStatus: "invalid",
                  discoveryError: null,
                  degradedReason: null,
                  supportedTypes: [],
                },
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(inspectInvalid.ctx)).toBe(0);
      expect(inspectInvalid.emitted[0]?.text).toContain("Discovery: invalid");
      expect(inspectInvalid.emitted[0]?.text).toContain("Author: Carol");

      // app set with --expect, unchanged=true, invalid discovery warning
      const setCtx = makeCtx({
        path: "app set",
        first: "demo",
        second: "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        options: { expect: "bafkreiold", replace: true },
        client: {
          swarms: {
            appsSet: vi.fn(() =>
              Promise.resolve({
                path: "ipab/apps/demo",
                cid: "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                updated: false,
                app: {
                  discoveryStatus: "invalid",
                  discoveryError: null,
                  degradedReason: null,
                },
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(setCtx.ctx)).toBe(0);
      expect(setCtx.emitted[0]?.text).toContain("(unchanged)");
      expect(setCtx.emitted[0]?.text).toContain("validation failed");

      // app rm with --expect and warning
      const rmCtx = makeCtx({
        path: "app rm",
        first: "demo",
        options: { expect: "bafkreiold" },
        client: {
          swarms: {
            appsRm: vi.fn(() =>
              Promise.resolve({
                path: "ipab/apps/demo",
                removedCid: "bafkreiold",
                warning: "Still referenced by binding.",
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(rmCtx.ctx)).toBe(0);
      expect(rmCtx.emitted[0]?.text).toContain("Warning: Still referenced");
    });

    it("handles binding inspect, binding resolve, binding list/set/rm errors and multi-swarm failure", async () => {
      // binding inspect with named swarm ref, refresh, candidateApps without appName, skill without description, no bundleType
      const inspectCtx = makeCtx({
        path: "binding inspect",
        first: "hub/doc",
        explicitRefresh: true,
        client: {
          swarms: {
            bindingsInspect: vi.fn(() =>
              Promise.resolve({
                target: null,
                schemaCid: "bafkrei111111111111111111111111111111111111111111",
                schemaTitle: null,
                contentType: null,
                schemaDescription: null,
                defaultApp: null,
                candidateApps: [
                  {
                    name: "viewer",
                    appName: null,
                    isDefault: false,
                    cid: "bafkrei222222222222222222222222222222222222222222",
                  },
                ],
                skill: {
                  name: "doc-skill",
                  cid: "bafkrei333333333333333333333333333333333333333333",
                  description: null,
                  getHint: "ipab skill get doc-skill",
                },
                bundleType: null,
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(inspectCtx.ctx)).toBe(0);

      // binding resolve without swarm and without optional fields
      const resolveCtx = makeCtx({
        path: "binding resolve",
        first: "bafkrei111111111111111111111111111111111111111111",
        client: {
          swarms: {
            resolveBinding: vi.fn(() =>
              Promise.resolve({
                target: null,
                schemaCid: "bafkrei111111111111111111111111111111111111111111",
                schema: null,
                appCid: "bafkrei222222222222222222222222222222222222222222",
                appName: "bafkrei222222222222222222222222222222222222222222",
                source: LOCAL_SWARM_URL,
                candidateApps: [],
                skill: null,
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(resolveCtx.ctx)).toBe(0);

      // binding list with no selectedSwarm and no bindingSwarms throws
      const noSwarm = makeCtx({ path: "binding list" });
      await expect(runCatalogCommand(noSwarm.ctx)).rejects.toThrow(
        /requires a selected Swarm/,
      );

      // binding list with refresh, contentType-only item, and non-HostError failure on binding rm
      const listCtx = makeCtx({
        path: "binding list",
        selectedSwarm: "local",
        explicitRefresh: true,
        client: {
          swarms: {
            bindingsList: vi.fn(() =>
              Promise.resolve({
                alias: "local",
                items: [
                  {
                    schemaTitle: null,
                    contentType: "text/markdown",
                    schemaCid:
                      "bafkrei111111111111111111111111111111111111111111",
                    defaultApp: null,
                    candidateApps: [],
                    skill: null,
                  },
                ],
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(listCtx.ctx)).toBe(0);
      expect(listCtx.emitted[0]?.text).toContain("text/markdown");

      // binding rm fails with plain Error -> wrapped as REGISTRY_FAILED with completed swarms
      const rmFail = makeCtx({
        path: "binding rm",
        first: "bafkrei111",
        bindingSwarms: ["local", "hub"],
        client: {
          swarms: {
            fsRm: vi
              .fn()
              .mockResolvedValueOnce({ removed: "bafkrei111" })
              .mockRejectedValueOnce(new Error("network down")),
          },
        },
      });
      await expect(runCatalogCommand(rmFail.ctx)).rejects.toMatchObject({
        code: "REGISTRY_FAILED",
      });
    });

    it("handles skill list (!ok), skill set (unchanged target), skill sync (identity match + error text), and bundle/template outputs", async () => {
      // skill list returning ok=false -> exit 1
      const skList = makeCtx({
        path: "skill list",
        client: {
          swarms: {
            fsLs: vi.fn(() =>
              Promise.resolve({
                ok: false,
                swarm: LOCAL_SWARM_URL,
                items: [],
                orphaned: [],
                typeSkills: [],
              }),
            ),
          },
        },
      });
      expect(await runCatalogCommand(skList.ctx)).toBe(1);

      // skill set with changed=true and one unchanged target
      const skSet = makeCtx({
        path: "skill set",
        first: "bafkreiskill",
        options: { global: true },
        client: {
          swarms: {
            fsSet: vi.fn(() =>
              Promise.resolve({
                changed: true,
                identity: "my-skill",
                cid: "bafkreiskill",
                headCid: "bafkreihead",
                targets: [
                  {
                    scope: "global",
                    name: "my-skill",
                    changed: false,
                    previousCid: null,
                  },
                ],
              }),
            ),
          },
        },
      });
      await runCatalogCommand(skSet.ctx);
      expect(skSet.emitted[0]?.text).toContain("(unchanged)");

      // skill sync interactive tty matching by identity + result with error
      const skSync = makeCtx({
        path: "skill sync",
        tty: true,
        confirmResult: true,
        positional: ["id-1"],
        client: {
          host: {
            syncSkills: vi
              .fn()
              .mockResolvedValueOnce({
                ok: true,
                installer: "skills@1.9.1",
                items: [
                  {
                    name: "sk-name",
                    identity: "id-1",
                    cid: "bafkrei1",
                    status: "outdated",
                    problems: [],
                    agents: [{ status: "install" }],
                  },
                ],
                orphaned: [],
                results: [],
              })
              .mockResolvedValueOnce({
                ok: true,
                installer: "skills@1.9.1",
                items: [],
                orphaned: [],
                results: [
                  {
                    name: "sk-name",
                    agent: "copilot",
                    status: "failed",
                    error: "permission denied",
                  },
                ],
              }),
          },
        },
      });
      await runCatalogCommand(skSync.ctx);
      expect(skSync.emitted[0]?.text).toContain("permission denied");

      // bundle assemble with no positional (uses cwd), validation=null, imported=false
      const assembleCtx = makeCtx({
        path: "bundle assemble",
        options: { "no-import": true },
        client: {
          store: {
            import: vi.fn(() =>
              Promise.resolve({
                cid: "bafkrei1",
                schemaCid: "bafkrei2",
                output: "out.car",
                validation: null,
                imported: false,
              }),
            ),
          },
        },
      });
      await runCatalogCommand(assembleCtx.ctx);
      expect(assembleCtx.emitted[0]?.text).toContain("not-applicable");
      expect(assembleCtx.emitted[0]?.text).toContain("not imported");

      // template render returning project-init with non-array files and no templateCid
      const renderCtx = makeCtx({
        path: "template render",
        first: "starter",
        second: "my-app",
        options: { output: "./dest-dir" },
        client: {
          store: {
            export: vi.fn(() =>
              Promise.resolve({
                kind: "project-init",
                directory: "./dest-dir",
                files: null,
                templateCid: null,
              }),
            ),
          },
        },
      });
      await runCatalogCommand(renderCtx.ctx);
      expect(renderCtx.emitted[0]?.text).toBe("Created project: ./dest-dir");

      // Ensure HostError preservation on binding failure
      const hostFail = makeCtx({
        path: "binding rm",
        first: "bafkrei1",
        selectedSwarm: "local",
        client: {
          swarms: {
            fsRm: vi.fn(() =>
              Promise.reject(new HostError("boom", 3, "CUSTOM_CODE", "swarm")),
            ),
          },
        },
      });
      await expect(runCatalogCommand(hostFail.ctx)).rejects.toMatchObject({
        code: "CUSTOM_CODE",
        exitCode: 3,
      });
    });
  },
);
