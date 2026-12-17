import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { initHub, startHubServer } from "@ipab/hub";
import type { IpfsStore } from "@ipab/ipfs-store";
import { appSchema } from "../src/app-definition.js";
import {
  buildDiscoveryDeclaration,
  discoveryResourcePath,
} from "../src/app-discovery.js";
import { DaemonService } from "../src/daemon-api.js";
import { DAEMON_STATIC_TOOLS, DaemonMcpServer } from "../src/daemon-mcp.js";
import { accountIdentity } from "../src/identity.js";
import { skillType } from "../src/skill-definition.js";
import {
  buildSupportedSchemas,
  supportedSchemasPath,
} from "../src/supported-schemas.js";

const MARKDOWN_SCHEMA: BundleType = {
  contentType: "text/markdown",
  schema: {
    type: "object",
    title: "Markdown Document",
    description: "Collaborative markdown note with headings and checklists.",
    properties: { body: { type: "string" } },
  },
};

const CANVAS_SCHEMA: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    title: "Vector Canvas",
    description: "Interactive vector diagram board.",
    properties: { nodes: { type: "array" } },
  },
};

async function importCarIntoStore(
  store: IpfsStore,
  files: Record<string, string | Uint8Array>,
): Promise<string> {
  const treeMap = new Map<string, Uint8Array>();
  for (const [path, value] of Object.entries(files)) {
    treeMap.set(
      path,
      typeof value === "string" ? new TextEncoder().encode(value) : value,
    );
  }
  const encoded = await encodeBundleCar(memoryTree(treeMap));
  try {
    const blocks: Array<{ cid: typeof encoded.cid; bytes: Uint8Array }> = [];
    const iter = await CarBlockIterator.fromIterable(
      streamChunks(encoded.stream),
    );
    for await (const block of iter) {
      blocks.push({ cid: block.cid.toV1(), bytes: block.bytes });
    }
    const root = encoded.cid.toV1();
    await store.importBlocks(randomUUID(), blocks, root, "fixtures");
    await store.confirmRetained("fixtures", [root.toString()]);
    return root.toString();
  } finally {
    await encoded.close();
  }
}

async function createAppBundleInStore(
  store: IpfsStore,
  options: {
    readonly name: string;
    readonly version?: string;
    readonly description?: string;
    readonly supportedTypes?: readonly BundleType[];
    readonly discovery?: Parameters<typeof buildDiscoveryDeclaration>[0];
    readonly author?: { name: string; email?: string };
    readonly license?: string;
    readonly icon?: string;
    readonly i18n?: Record<string, { name?: string; description?: string }>;
  },
): Promise<string> {
  const files: Record<string, string | Uint8Array> = {
    ".bundle.yaml": JSON.stringify({
      title: options.name,
      description: options.description ?? "",
      entry: "app.json",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": JSON.stringify(appSchema),
    "resources/app.cjs": "module.exports = {};",
  };

  let hasSchemas = false;
  if (options.supportedTypes && options.supportedTypes.length > 0) {
    const entries = new Map<string, Uint8Array>();
    const paths = new Set<string>();
    options.supportedTypes.forEach((type, idx) => {
      const p = `schemas/${String(idx)}.json`;
      entries.set(p, new TextEncoder().encode(JSON.stringify(type)));
      paths.add(p);
    });
    const carBytes = await buildSupportedSchemas(memoryTree(entries), paths);
    if (carBytes) {
      files[supportedSchemasPath] = carBytes;
      hasSchemas = true;
    }
  }

  if (options.discovery !== undefined) {
    const json = buildDiscoveryDeclaration(options.discovery);
    if (json !== undefined) {
      files[discoveryResourcePath] = json;
    }
  }

  const appJson: Record<string, unknown> = {
    name: options.name,
    version: options.version ?? "1.0.0",
    description: options.description ?? `${options.name} description`,
    entry: "resources/app.cjs",
    ...(hasSchemas ? { supportedSchemas: supportedSchemasPath } : {}),
    ...(options.author ? { author: options.author } : {}),
    ...(options.license ? { license: options.license } : {}),
    ...(options.icon ? { icon: options.icon } : {}),
    ...(options.i18n ? { i18n: options.i18n } : {}),
  };
  files["app.json"] = JSON.stringify(appJson);

  return importCarIntoStore(store, files);
}

async function createSkillBundleInStore(
  store: IpfsStore,
  name: string,
  description: string,
): Promise<string> {
  return importCarIntoStore(store, {
    ".bundle.yaml": JSON.stringify({
      title: name,
      description,
      entry: "SKILL.md",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": JSON.stringify(skillType),
    "SKILL.md": `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nDetailed instructions body that must NOT be inlined in list views.\n`,
  });
}

async function createDataBundleInStore(
  store: IpfsStore,
  bundleType: BundleType,
  content: string,
): Promise<string> {
  return importCarIntoStore(store, {
    ".bundle.yaml": JSON.stringify({
      title: "Sample Data",
      entry: "content.dat",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": JSON.stringify(bundleType),
    "content.dat": content,
  });
}

describe(
  "Swarm Bundle Discovery MCP Tools (UT-MCP-01..07)",
  { tags: ["unit"] },
  () => {
    const dirs: string[] = [];
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      for (const fn of cleanups.splice(0).reverse()) {
        await fn().catch(() => {});
      }
      for (const dir of dirs.splice(0)) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    });

    async function createTestEnv(options?: { withHub?: boolean }) {
      const baseDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-mcp-disc-"),
      );
      dirs.push(baseDir);
      const stateDir = join(baseDir, "state");
      const service = await DaemonService.create({
        stateDir,
        env: { ...process.env, IPAB_STATE_DIR: stateDir },
      });
      cleanups.push(() => service.close());
      const mcp = new DaemonMcpServer({
        backend: service.createMcpBackend(),
      });
      cleanups.push(() => mcp.close());
      const store = await service.getStore();

      let hubAlias: string | undefined;
      if (options?.withHub) {
        const hubDir = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-mcp-hub-"),
        );
        dirs.push(hubDir);
        const id = await accountIdentity(
          { ...process.env, IPAB_STATE_DIR: stateDir },
          true,
        );
        await initHub({
          hubDir,
          name: "Discovery Hub",
          ownerIdentity: id,
        });
        const hub = await startHubServer({
          hubDir,
          host: "127.0.0.1",
          port: 0,
        });
        cleanups.push(() => hub.close());
        hubAlias = "hub1";
        await service.hubManager.connect({
          url: hub.url,
          owner: id.publicKey,
          alias: hubAlias,
        });
      }

      return { stateDir, service, mcp, store, hubAlias };
    }

    async function createDiscoveryFixture() {
      const env = await createTestEnv();
      const { mcp, store, service } = env;
      const mdSchemaCid = (await encodeSchema(MARKDOWN_SCHEMA)).cid.toString();
      const canvasSchemaCid = (
        await encodeSchema(CANVAS_SCHEMA)
      ).cid.toString();

      const editorCid = await createAppBundleInStore(store, {
        name: "Markdown Editor",
        version: "2.1.0",
        description: "Full-featured markdown editor with live collaboration.",
        supportedTypes: [MARKDOWN_SCHEMA, CANVAS_SCHEMA],
        discovery: {
          mode: "editor",
          capabilities: ["read", "edit", "collaborate"],
          tags: ["markdown", "notes"],
          summary: "Collaborative Markdown editor",
        },
        author: { name: "Alice", email: "alice@example.com" },
        license: "MIT",
        icon: "icon.svg",
        i18n: { zh: { name: "Markdown 编辑器" } },
      });

      const viewerCid = await createAppBundleInStore(store, {
        name: "Markdown Viewer",
        version: "1.0.0",
        description: "Fast read-only markdown viewer.",
        supportedTypes: [MARKDOWN_SCHEMA],
        discovery: {
          mode: "viewer",
          capabilities: ["read"],
          tags: ["markdown", "preview"],
        },
      });

      const registerApps = async () => {
        for (const [name, appRef] of [
          ["md-editor", editorCid],
          ["md-viewer", viewerCid],
        ]) {
          await mcp.dispatchTool("app_set", { name, appRef });
        }
      };
      const associateEditor = () =>
        mcp.dispatchTool("app_associate", {
          action: "set",
          schemaCid: mdSchemaCid,
          appRef: "md-editor",
        });
      const registerSkill = async () => {
        const mdSkillCid = await createSkillBundleInStore(
          store,
          "markdown-authoring",
          "How to author clean Markdown documents.",
        );
        await service.createMcpBackend().skillSet({
          action: "set",
          name: "markdown-authoring",
          cid: mdSkillCid,
          schemaCid: mdSchemaCid,
        });
      };
      const createSample = () =>
        createDataBundleInStore(store, MARKDOWN_SCHEMA, "# Hello World\n");

      return {
        mcp,
        mdSchemaCid,
        canvasSchemaCid,
        editorCid,
        viewerCid,
        registerApps,
        associateEditor,
        registerSkill,
        createSample,
      };
    }

    it("UT-MCP-03: app_set registers, rejects conflicts, and replaces an existing app", async () => {
      const { mcp, editorCid, viewerCid } = await createDiscoveryFixture();

      const set1 = await mcp.dispatchTool("app_set", {
        name: "md-editor",
        appRef: viewerCid,
      });
      expect(set1.isError).toBeUndefined();
      const set1Data = set1.structuredContent as Record<string, unknown>;
      expect(set1Data.name).toBe("md-editor");
      expect(set1Data.cid).toBe(viewerCid);
      expect(set1Data.updated).toBe(true);
      expect(set1Data.path).toBe("ipab/apps/md-editor");

      // Overwrite different CID without replace -> conflict
      await expect(
        mcp.dispatchTool("app_set", {
          name: "md-editor",
          appRef: editorCid,
        }),
      ).rejects.toThrow(/already exists/i);

      // Overwrite with replace: true -> succeeds
      const set2 = await mcp.dispatchTool("app_set", {
        name: "md-editor",
        appRef: editorCid,
        replace: true,
      });
      expect(set2.isError).toBeUndefined();
      expect((set2.structuredContent as Record<string, unknown>).cid).toBe(
        editorCid,
      );

      // Register second app "md-viewer"
      const setViewer = await mcp.dispatchTool("app_set", {
        name: "md-viewer",
        appRef: viewerCid,
      });
      expect(setViewer.isError).toBeUndefined();
    });

    it("UT-MCP-06: app_associate sets an association by appName and removes it", async () => {
      const { mcp, mdSchemaCid, editorCid, registerApps, associateEditor } =
        await createDiscoveryFixture();
      await registerApps();
      const assoc = await associateEditor();
      expect(assoc.isError).toBeUndefined();
      expect(assoc.structuredContent).toEqual({
        schemaCid: mdSchemaCid,
        appCid: editorCid,
        updated: true,
      });

      const assocRm = await mcp.dispatchTool("app_associate", {
        action: "remove",
        schemaCid: mdSchemaCid,
      });
      expect(assocRm.isError).toBeUndefined();
      expect(assocRm.structuredContent).toEqual({
        schemaCid: mdSchemaCid,
        updated: true,
      });
    });

    it("UT-MCP-01: app_list keeps compatible fields, exposes discovery and filters by query", async () => {
      const {
        mcp,
        mdSchemaCid,
        canvasSchemaCid,
        editorCid,
        viewerCid,
        registerApps,
        associateEditor,
      } = await createDiscoveryFixture();
      await registerApps();
      await associateEditor();

      const listAll = await mcp.dispatchTool("app_list", {});
      expect(listAll.isError).toBeUndefined();
      const listData = listAll.structuredContent as {
        swarm: string;
        appPath: string;
        bindingPath: string;
        apps: Array<Record<string, unknown>>;
      };
      expect(listData.appPath).toBe("ipab/apps");
      expect(listData.bindingPath).toBe("ipab/bindings");
      expect(listData.apps).toHaveLength(2);
      const edEntry = listData.apps.find((a) => a.cid === editorCid)!;
      // Backward-compatible fields
      expect(edEntry.name).toBe("Markdown Editor");
      expect(edEntry.cid).toBe(editorCid);
      expect(edEntry.supportedSchemas).toEqual(
        [mdSchemaCid, canvasSchemaCid].sort(),
      );
      expect(Array.isArray(edEntry.associations)).toBe(true);
      // New fields
      expect(edEntry.appName).toBe("md-editor");
      expect(edEntry.appNames).toEqual(["md-editor"]);
      expect(edEntry.source).toBe("both");
      expect(edEntry.title).toBe("Markdown Editor");
      expect(edEntry.version).toBe("2.1.0");
      expect(edEntry.discoveryStatus).toBe("declared");
      expect(edEntry.defaultForSchemas).toEqual([mdSchemaCid]);
      expect(edEntry.metadataAvailable).toBe(true);
      expect(Array.isArray(edEntry.supportedTypes)).toBe(true);

      // Query filter (multi-token AND)
      const listFiltered = await mcp.dispatchTool("app_list", {
        query: "markdown preview",
      });
      const filteredApps = (
        listFiltered.structuredContent as { apps: Array<{ cid: string }> }
      ).apps;
      expect(filteredApps.map((a) => a.cid)).toEqual([viewerCid]);

      // Unknown param rejected (additionalProperties: false)
      await expect(
        mcp.dispatchTool("app_list", {
          unknownFlag: true,
        }),
      ).rejects.toThrow(/Unknown parameter/i);
    });

    it("UT-MCP-02: app_inspect resolves an appName, ipab:// URI, and exact CID", async () => {
      const { mcp, editorCid, registerApps } = await createDiscoveryFixture();
      await registerApps();
      const inspectByName = await mcp.dispatchTool("app_inspect", {
        app: "md-editor",
      });
      const inspectByCid = await mcp.dispatchTool("app_inspect", {
        app: editorCid,
      });
      const inspectByUri = await mcp.dispatchTool("app_inspect", {
        app: "ipab://local/ipab/apps/md-editor",
      });
      expect(inspectByName.isError).toBeUndefined();
      expect(inspectByCid.isError).toBeUndefined();
      expect(inspectByUri.isError).toBeUndefined();
      expect(inspectByName.structuredContent).toEqual(
        inspectByCid.structuredContent,
      );
      expect(inspectByName.structuredContent).toEqual(
        inspectByUri.structuredContent,
      );
      const inspectedApp = (
        inspectByName.structuredContent as { app: Record<string, unknown> }
      ).app;
      expect(inspectedApp.path).toBe("ipab/apps/md-editor");
      expect(inspectedApp.author).toEqual({
        name: "Alice",
        email: "alice@example.com",
      });
      expect(inspectedApp.license).toBe("MIT");
      expect(inspectedApp.icon).toBe("icon.svg");
      expect(inspectedApp.i18n).toEqual({ zh: { name: "Markdown 编辑器" } });

      // Missing required param & not found
      await expect(mcp.dispatchTool("app_inspect", {})).rejects.toThrow(
        /Missing required/i,
      );
      await expect(
        mcp.dispatchTool("app_inspect", { app: "does-not-exist" }),
      ).rejects.toThrow(/not found/i);
    });

    it("UT-MCP-04: binding_list filters bindings and omits inline schemas and SKILL.md", async () => {
      const {
        mcp,
        mdSchemaCid,
        canvasSchemaCid,
        registerApps,
        associateEditor,
        registerSkill,
      } = await createDiscoveryFixture();
      await registerApps();
      await associateEditor();
      await registerSkill();
      const bindAll = await mcp.dispatchTool("binding_list", {});
      expect(bindAll.isError).toBeUndefined();
      const bindAllData = bindAll.structuredContent as {
        bindingPath: string;
        appPath: string;
        items: Array<Record<string, unknown>>;
      };
      expect(bindAllData.bindingPath).toBe("ipab/bindings");
      expect(bindAllData.appPath).toBe("ipab/apps");
      expect(bindAllData.items).toHaveLength(2);
      const mdBinding = bindAllData.items.find(
        (i) => i.schemaCid === mdSchemaCid,
      )!;
      expect(mdBinding.bundleType).toBeUndefined();
      expect(mdBinding.schemaTitle).toBe("Markdown Document");
      expect((mdBinding.candidateApps as unknown[]).length).toBe(2);
      expect((mdBinding.skill as { name: string }).name).toBe(
        "markdown-authoring",
      );
      expect(JSON.stringify(bindAllData)).not.toContain(
        "Detailed instructions body",
      );

      const bindOnlyBound = await mcp.dispatchTool("binding_list", {
        onlyBound: true,
      });
      expect(
        (
          bindOnlyBound.structuredContent as {
            items: Array<{ schemaCid: string }>;
          }
        ).items.map((i) => i.schemaCid),
      ).toEqual([mdSchemaCid]);

      const bindQuery = await mcp.dispatchTool("binding_list", {
        query: "vector diagram",
      });
      expect(
        (
          bindQuery.structuredContent as { items: Array<{ schemaCid: string }> }
        ).items.map((i) => i.schemaCid),
      ).toEqual([canvasSchemaCid]);
    });

    it("UT-MCP-05: binding_inspect accepts schemaCid, target and builtin://schema and validates mutual exclusion", async () => {
      const {
        mcp,
        mdSchemaCid,
        editorCid,
        registerApps,
        associateEditor,
        registerSkill,
        createSample,
      } = await createDiscoveryFixture();
      await registerApps();
      await associateEditor();
      await registerSkill();
      const sampleMdCid = await createSample();
      const biBySchema = await mcp.dispatchTool("binding_inspect", {
        schemaCid: mdSchemaCid,
      });
      const biByTarget = await mcp.dispatchTool("binding_inspect", {
        target: sampleMdCid,
      });
      const biBuiltin = await mcp.dispatchTool("binding_inspect", {
        schemaCid: "builtin://schema/node-app.v1",
      });
      expect(biBySchema.isError).toBeUndefined();
      expect(biByTarget.isError).toBeUndefined();
      expect(biBuiltin.isError).toBeUndefined();
      const biData = biBySchema.structuredContent as {
        bundleType: BundleType | null;
        defaultApp: { cid: string } | null;
        candidateApps: Array<{ cid: string }>;
        skill: { getHint: string } | null;
      };
      expect(biData.bundleType?.contentType).toBe("text/markdown");
      expect(biData.defaultApp?.cid).toBe(editorCid);
      expect(biData.candidateApps).toHaveLength(2);
      expect(biData.skill?.getHint).toContain("skill_get");
      expect(
        (biBuiltin.structuredContent as { bundleType: BundleType | null })
          .bundleType?.contentType,
      ).toBe("application/json");

      // Mutual exclusion & missing both
      await expect(mcp.dispatchTool("binding_inspect", {})).rejects.toThrow(
        /required/i,
      );
      await expect(
        mcp.dispatchTool("binding_inspect", {
          schemaCid: mdSchemaCid,
          target: sampleMdCid,
        }),
      ).rejects.toThrow(/mutually exclusive/i);
    });

    it("UT-MCP-06: app_resolve returns enriched fields by schemaCid and by target", async () => {
      const {
        mcp,
        mdSchemaCid,
        editorCid,
        registerApps,
        associateEditor,
        registerSkill,
        createSample,
      } = await createDiscoveryFixture();
      await registerApps();
      await associateEditor();
      await registerSkill();
      const sampleMdCid = await createSample();
      const resolvedBySchema = await mcp.dispatchTool("app_resolve", {
        schemaCid: mdSchemaCid,
      });
      const resolvedByTarget = await mcp.dispatchTool("app_resolve", {
        target: sampleMdCid,
      });
      expect(resolvedBySchema.isError).toBeUndefined();
      expect(resolvedByTarget.isError).toBeUndefined();
      const resData = resolvedByTarget.structuredContent as Record<
        string,
        unknown
      >;
      expect(resData.target).toBe(sampleMdCid);
      expect(resData.schemaCid).toBe(mdSchemaCid);
      expect(resData.appCid).toBe(editorCid);
      expect(resData.appName).toBe("Markdown Editor");
      expect(resData.appTitle).toBe("Markdown Editor");
      expect(resData.metadataAvailable).toBe(true);
      expect((resData.candidateApps as unknown[]).length).toBe(2);
      expect((resData.skill as { name: string }).name).toBe(
        "markdown-authoring",
      );
    });

    it("UT-MCP-03: app_rm rejects stale expectCid and reports referenced bindings and warning", async () => {
      const {
        mcp,
        mdSchemaCid,
        editorCid,
        viewerCid,
        registerApps,
        associateEditor,
      } = await createDiscoveryFixture();
      await registerApps();
      await associateEditor();
      await expect(
        mcp.dispatchTool("app_rm", {
          name: "md-editor",
          expectCid: viewerCid,
        }),
      ).rejects.toThrow(/has changed/i);

      const rmOk = await mcp.dispatchTool("app_rm", {
        name: "md-editor",
        expectCid: editorCid,
      });
      expect(rmOk.isError).toBeUndefined();
      const rmData = rmOk.structuredContent as {
        removedCid: string;
        referencedByBindings: string[];
        warning: string | null;
      };
      expect(rmData.removedCid).toBe(editorCid);
      expect(rmData.referencedByBindings).toEqual([mdSchemaCid]);
      expect(rmData.warning).toContain(mdSchemaCid);
    }, 30_000);

    it("UT-MCP-07: enforces readOnlyHint annotations and Local/Hub symmetry across all discovery tools", async () => {
      const { mcp, store, hubAlias } = await createTestEnv({ withHub: true });
      const mdSchemaCid = (await encodeSchema(MARKDOWN_SCHEMA)).cid.toString();

      const editorCid = await createAppBundleInStore(store, {
        name: "Symmetry Editor",
        version: "1.0.0",
        supportedTypes: [MARKDOWN_SCHEMA],
        discovery: { mode: "editor", capabilities: ["read", "edit"] },
      });

      // Check readOnlyHint annotations on tool definitions
      const byName = new Map(DAEMON_STATIC_TOOLS.map((t) => [t.name, t]));
      for (const ro of [
        "app_list",
        "app_inspect",
        "binding_list",
        "binding_inspect",
        "app_resolve",
      ]) {
        expect(byName.get(ro)?.annotations?.readOnlyHint, ro).toBe(true);
      }
      for (const rw of ["app_set", "app_rm", "app_associate"]) {
        expect(byName.get(rw)?.annotations?.readOnlyHint, rw).not.toBe(true);
      }

      // Run identical lifecycle on both Local Swarm and Hub Swarm
      for (const swarm of ["local", hubAlias!]) {
        const setRes = await mcp.dispatchTool("app_set", {
          swarm,
          name: "sym-editor",
          appRef: editorCid,
        });
        expect(setRes.isError, `app_set on ${swarm}`).toBeUndefined();

        const assocRes = await mcp.dispatchTool("app_associate", {
          swarm,
          action: "set",
          schemaCid: mdSchemaCid,
          appRef: "sym-editor",
        });
        expect(assocRes.isError, `app_associate on ${swarm}`).toBeUndefined();

        const listRes = await mcp.dispatchTool("app_list", { swarm });
        expect(listRes.isError, `app_list on ${swarm}`).toBeUndefined();
        const apps = (
          listRes.structuredContent as {
            apps: Array<{ appName: string; source: string }>;
          }
        ).apps;
        expect(apps).toHaveLength(1);
        expect(apps[0]!.appName).toBe("sym-editor");
        expect(apps[0]!.source).toBe("both");

        const inspApp = await mcp.dispatchTool("app_inspect", {
          swarm,
          app: "sym-editor",
        });
        expect(inspApp.isError, `app_inspect on ${swarm}`).toBeUndefined();

        const bindList = await mcp.dispatchTool("binding_list", { swarm });
        expect(bindList.isError, `binding_list on ${swarm}`).toBeUndefined();
        expect(
          (bindList.structuredContent as { items: unknown[] }).items,
        ).toHaveLength(1);

        const bindInsp = await mcp.dispatchTool("binding_inspect", {
          swarm,
          schemaCid: mdSchemaCid,
        });
        expect(bindInsp.isError, `binding_inspect on ${swarm}`).toBeUndefined();

        const resolveRes = await mcp.dispatchTool("app_resolve", {
          swarm,
          schemaCid: mdSchemaCid,
        });
        expect(resolveRes.isError, `app_resolve on ${swarm}`).toBeUndefined();
        expect(
          (resolveRes.structuredContent as { appCid: string }).appCid,
        ).toBe(editorCid);

        const rmRes = await mcp.dispatchTool("app_rm", {
          swarm,
          name: "sym-editor",
        });
        expect(rmRes.isError, `app_rm on ${swarm}`).toBeUndefined();
        expect(
          (rmRes.structuredContent as { referencedByBindings: string[] })
            .referencedByBindings,
        ).toEqual([mdSchemaCid]);
      }
    }, 30_000);

    it("documents local paths on app_set, registry-only CIDs on app_inspect, and uses 'local' in app_resolve errors", async () => {
      const byName = new Map(DAEMON_STATIC_TOOLS.map((t) => [t.name, t]));
      const appSetProps = byName.get("app_set")?.inputSchema.properties as
        Record<string, { description?: string }> | undefined;
      expect(appSetProps?.appRef?.description).toContain(".car");
      expect(appSetProps?.appRef?.description?.toLowerCase()).toContain(
        "directory",
      );

      const appInspectProps = byName.get("app_inspect")?.inputSchema
        .properties as Record<string, { description?: string }> | undefined;
      expect(appInspectProps?.app?.description).toContain("registry-only");
      expect(appInspectProps?.app?.description).toContain("CID");

      const { mcp } = await createTestEnv();
      const unboundSchemaCid = (
        await encodeSchema({
          contentType: "application/json",
          schema: { title: "Unbound Type", type: "object" },
        })
      ).cid.toString();

      await expect(
        mcp.dispatchTool("app_resolve", {
          swarm: "local",
          schemaCid: unboundSchemaCid,
        }),
      ).rejects.toThrow(/in Swarm local\./);

      try {
        await mcp.dispatchTool("app_resolve", {
          swarm: "local",
          schemaCid: unboundSchemaCid,
        });
      } catch (err) {
        expect(String(err)).not.toContain("example.invalid");
      }
    });
  },
);
